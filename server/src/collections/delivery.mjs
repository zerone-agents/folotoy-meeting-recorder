import {reserveWecomSlot} from '../subscriptions.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {createCollectionShare,collectionSnapshotInTx} from './shares.mjs';
import {databaseNow} from '../recording-lifecycle.mjs';
import {buildWecomCard,cleanMeetingTitle,sendWecom} from '../wecom.mjs';
const fail=code=>{const e=Error(code);e.code=code;throw e};
const contentEvent='meeting.minutes.completed';
export function configureCollectionSubscription(store,id,{mode,capabilityConfirmed=false}){
 if(!['legacy','collections'].includes(mode)||typeof capabilityConfirmed!=='boolean')fail('invalid');return store.tx(()=>{
 const s=store.db.prepare("SELECT * FROM meeting_subscriptions WHERE id=? AND status IN ('pending','approved')").get(id);if(!s)fail('not_found');
 if(mode==='legacy'&&store.collections.mode()==='on'&&s.status==='approved')fail('collections_active');
 if(mode==='collections'&&s.channel==='webhook'&&!s.collection_capability&&!capabilityConfirmed)fail('capability_required');
 store.db.prepare('UPDATE meeting_subscriptions SET collection_mode=?,collection_capability=? WHERE id=?').run(mode,s.collection_capability||capabilityConfirmed||s.channel==='wecom'?1:0,id);return {id,mode};
 })
}
export function collectionsModeStatus(store){const blockers=store.db.prepare("SELECT id,name,channel,collection_mode AS mode,collection_capability AS capability FROM meeting_subscriptions WHERE status='approved' AND (collection_mode!='collections' OR (channel='webhook' AND collection_capability!=1))").all().map(s=>({...s,reason:s.mode!=='collections'?'subscription_mode_required':'capability_required'}));return {enabled:store.collections.mode()==='on',blockers}}
export function activateCollections(store){return store.tx(()=>{const {blockers}=collectionsModeStatus(store);if(blockers.length)return {enabled:false,blockers};store.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();return {enabled:true,blockers:[]}})}
export function materializeCollectionDelivery(store,eventId,subscriptionId,{baseUrl}){return store.tx(()=>{
 const db=store.db,event=db.prepare('SELECT * FROM collection_events WHERE event_id=?').get(eventId),out=db.prepare('SELECT * FROM collection_outbox WHERE event_id=? AND subscription_id=?').get(eventId,subscriptionId),sub=db.prepare('SELECT * FROM meeting_subscriptions WHERE id=?').get(subscriptionId);
 if(!event||!out||!sub||['cancelled','delivered','failed'].includes(out.state))return null;
 const content=event.event===contentEvent;let body=JSON.parse(event.details);
 if(content){if(!baseUrl)return null;if(sub.status!=='approved'||sub.collection_mode!=='collections'||!sub.collection_capability)return null;
  const c=store.collections.get(event.collection_id);if(c.lifecycle!=='active'||event.source_version<=c.revoked_through_version)return null;
  const frozen=collectionSnapshotInTx(store,event.collection_id,body.snapshot?.revision);if(frozen.snapshot.snapshotId!==body.snapshot?.snapshotId||frozen.snapshot.inputHash!==body.snapshot?.inputHash)fail('not_found');
 }
 if(out.payload){body=JSON.parse(out.payload);if(content&&databaseNow(db)>=body.shareExpiresAt){db.prepare("UPDATE collection_outbox SET state='failed',payload=NULL,last_error='share_expired' WHERE event_id=? AND subscription_id=?").run(eventId,subscriptionId);return null}}
 else {
  if(content){const share=createCollectionShare(store,{collectionId:event.collection_id,revision:body.snapshot.revision,includeTranscript:Boolean(sub.include_transcript),allowDownload:Boolean(sub.allow_download),days:sub.share_days,contentSource:'machine'});body={...body,title:cleanMeetingTitle(body.title,event.collection_id),shareUrl:baseUrl+'/collection-share#'+share.token,shareExpiresAt:share.expiresAt};if(sub.allow_download)body.downloadUrls={minutes:baseUrl+'/collection-share/download/minutes',...(sub.include_transcript?{transcript:baseUrl+'/collection-share/download/transcript'}:{})}}
  const payload=JSON.stringify(body),digest=createHash('sha256').update(payload).digest('hex');db.prepare('UPDATE collection_outbox SET payload=?,payload_hash=? WHERE event_id=? AND subscription_id=?').run(payload,digest,eventId,subscriptionId);
 }
 // Remember the target before network IO, including failed/lost acknowledgements.
 db.prepare('INSERT INTO delivered_sources(subscription_id,source_type,source_id,highest_version) VALUES(?,?,?,?) ON CONFLICT(subscription_id,source_type,source_id) DO UPDATE SET highest_version=max(highest_version,excluded.highest_version)').run(subscriptionId,body.sourceType,body.collectionId??body.meetingId,body.sourceVersion??0);
 return {body:JSON.stringify(body),callbackUrl:sub.callback_url,channel:sub.channel,headers:{'content-type':'application/json',...(sub.callback_token?{authorization:'Bearer '+sub.callback_token}:{})},content};
})}
export function collectionDeliveryStatus(store){return store.db.prepare('SELECT o.event_id AS eventId,o.subscription_id AS subscriptionId,e.collection_id AS collectionId,e.recording_id AS recordingId,e.event,o.state,o.attempts,o.last_error AS lastError FROM collection_outbox o JOIN collection_events e ON e.event_id=o.event_id ORDER BY e.created_at,e.source_version').all()}
export async function drainCollectionDeliveries(store,{baseUrl,fetchImpl=fetch,timeoutMs=10000,limit=20,now=()=>Math.floor(Date.now()/1000)}={}){
 const db=store.db,rows=db.prepare("SELECT o.*,e.event FROM collection_outbox o JOIN collection_events e ON e.event_id=o.event_id WHERE (o.state='queued' AND o.retry_at<=?) OR (o.state='sending' AND o.lease_until<=?) ORDER BY CASE WHEN e.event='meeting.minutes.completed' THEN 1 ELSE 0 END,e.created_at,e.source_version LIMIT ?").all(now(),now(),limit);let attempted=0;
 for(const row of rows){if(!baseUrl&&row.event===contentEvent)continue;const token=randomUUID();const claimed=store.tx(()=>db.prepare("UPDATE collection_outbox SET state='sending',lease_token=?,lease_until=? WHERE event_id=? AND subscription_id=? AND ((state='queued' AND retry_at<=?) OR (state='sending' AND lease_until<=?))").run(token,now()+Math.ceil(timeoutMs/1000)+15,row.event_id,row.subscription_id,now(),now()).changes);if(!claimed)continue;
 let delivery;try{delivery=materializeCollectionDelivery(store,row.event_id,row.subscription_id,{baseUrl})}catch(e){if(e.code==='snapshot_too_large_split_required'){db.prepare("UPDATE collection_outbox SET state='failed',last_error=?,payload=NULL,lease_token=NULL,lease_until=NULL WHERE event_id=? AND subscription_id=? AND lease_token=?").run(e.code,row.event_id,row.subscription_id,token);continue}if(!['not_found','content_unavailable'].includes(e.code))throw e}
 if(!delivery){db.prepare("UPDATE collection_outbox SET state='cancelled',payload=NULL,lease_token=NULL,lease_until=NULL WHERE event_id=? AND subscription_id=? AND lease_token=? AND state='sending'").run(row.event_id,row.subscription_id,token);continue}
 if(delivery.channel==='wecom'&&!reserveWecomSlot(db,delivery.callbackUrl,now()).ok){db.prepare("UPDATE collection_outbox SET state='queued',retry_at=?,lease_token=NULL,lease_until=NULL WHERE event_id=? AND subscription_id=? AND lease_token=?").run(now()+3,row.event_id,row.subscription_id,token);continue}
 attempted++;let result;
 if(delivery.channel==='wecom'){const b=JSON.parse(delivery.body),payload=delivery.content?buildWecomCard({title:b.title,meetingId:b.collectionId,completedAt:b.completedAt,shareUrl:b.shareUrl,shareExpiresAt:b.shareExpiresAt}):{msgtype:'text',text:{content:'会议来源内容已变更或撤回，请勿继续使用之前的会议卡片，原分享链接可能已失效。'}};result=await sendWecom({callbackUrl:delivery.callbackUrl,payload,fetchImpl,timeoutMs})}
 else try{const r=await fetchImpl(delivery.callbackUrl,{method:'POST',headers:delivery.headers,body:delivery.body,signal:AbortSignal.timeout(timeoutMs),redirect:'error'});result={ok:r.ok,code:'http_'+r.status};await r.body?.cancel()}catch{result={ok:false,code:'network_error'}}
 const attempts=row.attempts+1,state=result.ok?'delivered':delivery.content&&(attempts>=8||result.code==='http_413')?'failed':'queued';
 db.prepare("UPDATE collection_outbox SET state=?,attempts=?,retry_at=?,last_error=?,lease_token=NULL,lease_until=NULL,payload=CASE WHEN ? IN ('delivered','failed') THEN NULL ELSE payload END WHERE event_id=? AND subscription_id=? AND lease_token=? AND state='sending'").run(state,attempts,now()+Math.min(300,5*2**Math.min(attempts-1,6)),result.ok?null:result.code==='http_413'?'snapshot_too_large_split_required':result.code,state,row.event_id,row.subscription_id,token);
 }return attempted;
}

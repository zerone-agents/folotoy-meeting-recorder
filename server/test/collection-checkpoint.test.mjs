import {test} from 'node:test';
import {strict as a} from 'node:assert';
import {collectionFixture,addAudioSource} from './collection-fixtures.mjs';
import {processOne,drainOnce} from '../src/worker.mjs';
import {processCollectionOne} from '../src/collections/worker.mjs';
import {activateCollections,configureCollectionSubscription,materializeCollectionDelivery} from '../src/collections/delivery.mjs';
import {SubscriptionStore} from '../src/subscriptions.mjs';
import {createCollectionShare,readCollectionShare} from '../src/collections/shares.mjs';
import {MeetingStore} from '../src/store.mjs';

const raw=summary=>({summary,discussion:[],decisions:[],actions:[],openQuestions:[],changes:[]});
async function legacyPair(t,options){
 const {store:s,path}=collectionFixture(t,options);let asrCalls=0,legacyCalls=0;
 for(const [id,start] of [['b',1796000061],['a',1796000000]]){
  addAudioSource(s,id,{start});await processOne(s,id,'queued',{asr:async()=>{asrCalls++;return id+' 原文'}});
  await processOne(s,id,'minutes_queued',{minutes:async()=>{legacyCalls++;return raw(id+' 机器纪要')}});
 }
 const target=s.collections.forRecording('b').id,source=s.collections.forRecording('a').id;
 a.equal(activateCollections(s).enabled,true);
 return {s,path,target,source,asrCalls,legacyCalls};
}
function merge(s){const change={type:'merge',recordingIds:['a','b']},preview=s.collections.previewMembership(change);return s.collections.applyMembership(change,preview.expectedEpochs)}

async function failedLaterPair(t,options){
 const {store:s,path}=collectionFixture(t,options);const calls={asr:[],standalone:[],cumulative:[]};
 addAudioSource(s,'b',{start:1796000061});
 for(let i=0;i<3;i++){
  s.db.prepare("UPDATE meetings SET retry_at=0 WHERE id='b'").run();
  await processOne(s,'b','queued',{asr:async()=>{calls.asr.push('b');throw Error('asr_provider_error')}});
 }
 a.equal(s.adminGet('b').state,'failed');
 addAudioSource(s,'a');await processOne(s,'a','queued',{asr:async()=>{calls.asr.push('a');return 'a 原文'}});
 await processOne(s,'a','minutes_queued',{minutes:async()=>{calls.standalone.push('a');return raw('a 机器纪要')}});
 const target=s.collections.forRecording('b').id,source=s.collections.forRecording('a').id;
 const subscriptions=new SubscriptionStore(s.db),subscriber=subscriptions.apply('cockpit','https://cockpit.example/hook').id;
 configureCollectionSubscription(s,subscriber,{mode:'collections',capabilityConfirmed:true});subscriptions.review(subscriber,true,undefined,{includeTranscript:true,allowDownload:true});
 activateCollections(s);merge(s);
 return {s,path,target,source,subscriber,calls};
}
const completedEvents=(s,id)=>s.db.prepare("SELECT * FROM collection_events WHERE collection_id=? AND event='meeting.minutes.completed' ORDER BY source_version").all(id);

test('a failed later ASR still publishes the valid first checkpoint through worker scheduling, once across restart',async t=>{
 const {s,path,target,source,subscriber,calls}=await failedLaterPair(t);
 const retention=s.adminGet('a').retention_started_at;
 const adapters={collectionMinutes:async data=>{calls.cumulative.push(data.next.recordingId);return raw('累计纪要')}};
 await drainOnce(s,adapters);
 const detail=s.collections.detail(target),page=s.collections.page().meetings.find(x=>x.id===target);
 a.equal(detail.coveredCount,1);a.equal(detail.members.length,2);a.equal(detail.minutes.summary,'a 机器纪要');
 a.deepEqual(detail.snapshot.members.map(x=>x.recordingId),['a']);a.equal(detail.snapshot.collectionId,target);
 a.equal(page.coveredCount,1);a.equal(page.memberCount,2);a.equal(page.state,'failed');a.equal(s.collections.get(source).lifecycle,'merged');
 a.deepEqual(calls,{asr:['b','b','b','a'],standalone:['a'],cumulative:[]});
 const events=completedEvents(s,target);a.equal(events.length,1);const event=JSON.parse(events[0].details);
 a.deepEqual(event.snapshot,detail.snapshot);a.ok(event.sourceVersion>event.revokedThroughVersion);
 const delivery=JSON.parse(materializeCollectionDelivery(s,events[0].event_id,subscriber,{baseUrl:'https://recorder.example'}).body);
 const share=readCollectionShare(s,new URL(delivery.shareUrl).hash.slice(1));a.match(share.minutesMarkdown,/a 机器纪要/);a.match(share.transcript,/a 原文/);
 for(let i=0;i<3;i++)await drainOnce(s,adapters);
 a.equal(s.collections.detail(target).job.state,'waiting');a.equal(completedEvents(s,target).length,1);
 const restarted=new MeetingStore(path);t.after(()=>restarted.close());
 restarted.tx(()=>restarted.collections.queueInTx(target));await drainOnce(restarted,adapters);
 a.equal(restarted.collections.detail(target).coveredCount,1);a.equal(restarted.collections.detail(target).job.state,'waiting');a.equal(completedEvents(restarted,target).length,1);
 a.equal(restarted.adminGet('a').retention_started_at,retention);a.equal(restarted.adminGet('b').retention_started_at,null);
 restarted.adminRetry('b');await processOne(restarted,'b','queued',{asr:async()=>{calls.asr.push('b');return 'b 恢复的原文'}});
 await processCollectionOne(restarted,target,{collectionMinutes:async data=>{calls.cumulative.push(data.next.recordingId);a.equal(data.previous.summary,'a 机器纪要');return raw('A+B 累计纪要')}});
 a.deepEqual(calls,{asr:['b','b','b','a','b'],standalone:['a'],cumulative:['b']});
 a.equal(restarted.collections.detail(target).coveredCount,2);a.equal(restarted.collections.get(target).revision_counter,2);a.equal(completedEvents(restarted,target).length,2);
 a.equal(restarted.adminGet('a').retention_started_at,retention);
});

test('partial checkpoint publication survives lease takeover and rolls back its event and outbox together',async t=>{
 const {s,path,target}=await failedLaterPair(t),first=s.collections.claim(target);
 a.ok(first.reuseRevision);a.deepEqual(first.snapshot.members.map(x=>x.recordingId),['a']);a.equal(completedEvents(s,target).length,0);
 const before=s.collections.get(target),restarted=new MeetingStore(path);t.after(()=>restarted.close());
 restarted.db.prepare('UPDATE collection_jobs SET lease_until=0 WHERE collection_id=?').run(target);
 const current=restarted.collections.claim(target);a.equal(current.reuseRevision,first.reuseRevision);a.deepEqual(current.snapshot,first.snapshot);
 a.equal(restarted.collections.publish(first,{snapshot:first.snapshot}),false);
 restarted.db.exec("CREATE TRIGGER fail_partial_publish BEFORE INSERT ON collection_events WHEN NEW.event='meeting.minutes.completed' BEGIN SELECT RAISE(ABORT,'fail publication'); END");
 a.throws(()=>restarted.collections.publish(current,{snapshot:current.snapshot}),/fail publication/);
 a.equal(completedEvents(restarted,target).length,0);a.equal(restarted.collections.get(target).source_version,before.source_version);
 a.equal(restarted.db.prepare("SELECT count(*) n FROM collection_outbox o JOIN collection_events e USING(event_id) WHERE e.collection_id=? AND e.event='meeting.minutes.completed'").get(target).n,0);
 restarted.db.exec('DROP TRIGGER fail_partial_publish');
 a.equal(restarted.collections.publish(current,{snapshot:current.snapshot}),true);a.equal(restarted.collections.publish(current,{snapshot:current.snapshot}),false);
 a.equal(restarted.collections.detail(target).job.state,'waiting');a.equal(completedEvents(restarted,target).length,1);
 a.equal(restarted.db.prepare("SELECT count(*) n FROM collection_outbox o JOIN collection_events e USING(event_id) WHERE e.collection_id=? AND e.event='meeting.minutes.completed'").get(target).n,1);
});

test('deletion and expiry fence an imported partial checkpoint before publication and stay durable after restart',async t=>{
 for(const cause of ['deleted','expired'])await t.test(cause,async t=>{
  const {s,path,target,source}=await failedLaterPair(t,{retentionSeconds:60}),lease=s.collections.claim(target);
  a.ok(lease.reuseRevision);
  if(cause==='deleted'){s.adminDelete('a');a.equal(s.collections.publish(lease,{snapshot:lease.snapshot}),false)}
  else{s.db.prepare("UPDATE meetings SET retention_started_at=unixepoch()-60 WHERE id='a'").run();a.throws(()=>s.collections.publish(lease,{snapshot:lease.snapshot}),/content_unavailable/)}
  a.ok(['deleted','deleting'].includes(s.db.prepare("SELECT state FROM meetings WHERE id='a'").get().state));
  a.equal(s.collections.get(target).latest_revision,null);a.equal(completedEvents(s,target).length,0);
  for(const id of [target,source])a.equal(s.db.prepare("SELECT count(*) n FROM collection_revisions r JOIN collection_revision_inputs i USING(collection_id,revision) WHERE r.collection_id=? AND i.recording_id='a' AND (r.state<>'revoked' OR r.minutes IS NOT NULL)").get(id).n,0);
  a.ok(s.db.prepare("SELECT 1 FROM collection_events WHERE collection_id=? AND event='meeting.collection.content_revoked'").get(target));
  const restarted=new MeetingStore(path,{retentionSeconds:60});t.after(()=>restarted.close());
  a.equal(restarted.collections.publish(lease,{snapshot:lease.snapshot}),false);
  let modelCalls=0;await processCollectionOne(restarted,target,{collectionMinutes:async()=>{modelCalls++;return raw('不可调用')}});
  a.equal(modelCalls,0);a.equal(restarted.collections.get(target).latest_revision,null);a.equal(completedEvents(restarted,target).length,0);
 });
});

test('a late cumulative result cannot resurrect a partial checkpoint revoked during B recovery',async t=>{
 for(const cause of ['deleted','expired'])await t.test(cause,async t=>{
  const {s,target,subscriber}=await failedLaterPair(t,{retentionSeconds:60});await drainOnce(s,{});
  const event=completedEvents(s,target)[0],payload=JSON.parse(materializeCollectionDelivery(s,event.event_id,subscriber,{baseUrl:'https://recorder.example'}).body),token=new URL(payload.shareUrl).hash.slice(1);
  s.adminRetry('b');await processOne(s,'b','queued',{asr:async()=> 'b 恢复的原文'});let modelCalls=0;
  await processCollectionOne(s,target,{collectionMinutes:async data=>{
   modelCalls++;a.equal(data.next.recordingId,'b');a.equal(data.previous.summary,'a 机器纪要');
   if(cause==='deleted')s.adminDelete('a');else s.db.prepare("UPDATE meetings SET retention_started_at=unixepoch()-60 WHERE id='a'").run();
   return raw('含已撤销 A 的迟到结果');
  }});
  a.equal(modelCalls,1);a.equal(s.collections.get(target).latest_revision,null);a.equal(completedEvents(s,target).length,1);
  a.equal(readCollectionShare(s,token),null);a.equal(materializeCollectionDelivery(s,event.event_id,subscriber,{baseUrl:'https://recorder.example'}),null);
  a.ok(s.collections.get(target).revoked_through_version>JSON.parse(event.details).sourceVersion);
  a.equal(s.db.prepare("SELECT count(*) n FROM collection_revisions WHERE collection_id=? AND minutes IS NOT NULL").get(target).n,0);
 });
});

test('earlier uploaded B keeps its collection ID while the merged first A machine checkpoint avoids a second model call',async t=>{
 const {s,target,source,asrCalls,legacyCalls}=await legacyPair(t);
 s.collections.saveEdit(source,{sourceRevision:1,editRevision:0,markdown:'人工稿不可进入模型'});
 const before=s.collections.detail(source).minutes,retention=s.db.prepare("SELECT retention_started_at FROM meetings WHERE id='a'").get().retention_started_at;
 merge(s);a.equal(s.collections.forRecording('a').id,target);a.equal(s.collections.get(source).lifecycle,'merged');
 const calls=[];for(let i=0;i<3;i++)await processCollectionOne(s,target,{collectionMinutes:async data=>{calls.push(data);return raw('合并累计纪要')}});
 a.deepEqual(calls.map(x=>x.next.recordingId),['b']);
 a.equal(calls[0].previous.summary,'a 机器纪要');a.equal(calls[0].previous.snapshot.collectionId,target);
 a.equal(calls[0].previous.snapshot.members[0].recordingId,'a');a.notEqual(calls[0].previous.snapshot.snapshotId,before.snapshot.snapshotId);
 a.equal(s.collections.detail(target).coveredCount,2);a.equal(asrCalls,2);a.equal(legacyCalls,2);
 a.equal(s.db.prepare('SELECT markdown FROM collection_edits WHERE collection_id=?').get(source).markdown,'人工稿不可进入模型');
 a.equal(s.db.prepare("SELECT retention_started_at FROM meetings WHERE id='a'").get().retention_started_at,retention);
 a.equal(s.db.prepare("SELECT count(*) n FROM collection_events WHERE collection_id=? AND event='meeting.minutes.completed'").get(target).n,1);
});

test('automatic regrouping also reuses the earlier recording checkpoint from the retired collection',async t=>{
 const {s,target,source}=await legacyPair(t);
 addAudioSource(s,'c',{start:1796000122});await processOne(s,'c','queued',{asr:async()=> 'c 原文'});
 a.equal(s.collections.forRecording('a').id,target);a.equal(s.collections.get(source).lifecycle,'merged');
 const calls=[];for(let i=0;i<3;i++)await processCollectionOne(s,target,{collectionMinutes:async data=>{calls.push(data.next.recordingId);return raw('自动累计')}});
 a.deepEqual(calls,['b','c']);a.equal(s.collections.detail(target).coveredCount,3);
});

test('native single-recording checkpoints preserve verified item evidence when rebound to the surviving collection',async t=>{
 const {store:s}=collectionFixture(t);activateCollections(s);const calls=[];
 const collectionMinutes=async({previous,next})=>{calls.push(next.recordingId);return {...raw('有依据的机器稿'),actions:[...(previous?.actions??[]),{itemId:'item_'+next.recordingId,text:next.recordingId+' 任务',owner:'待确认',priority:'待确认',evidence:[{recordingId:next.recordingId,versionId:next.transcript.versionId,segmentId:'s0'}]}],changes:(previous?.actions??[]).map(x=>({itemId:x.itemId,action:'keep',targetIds:[x.itemId]}))}};
 collectionMinutes.cacheScope='test-model-v1';
 for(const [id,start] of [['b',1796001000],['a',1796000000]]){addAudioSource(s,id,{start});await processOne(s,id,'queued',{asr:async()=>id+' 任务'});await processCollectionOne(s,s.collections.forRecording(id).id,{collectionMinutes})}
 const target=s.collections.forRecording('b').id,source=s.collections.forRecording('a').id,oldItem=s.collections.detail(source).minutes.actions[0];
 calls.length=0;merge(s);await processCollectionOne(s,target,{collectionMinutes});
 a.deepEqual(calls,['b']);a.deepEqual(s.collections.detail(target).minutes.actions[0],oldItem);
 a.deepEqual(s.collections.detail(target).snapshot.members.map(x=>x.recordingId),['a','b']);
});

test('a changed first transcript rebuilds A and B instead of reusing the retired A checkpoint',async t=>{
 const {s,target}=await legacyPair(t);merge(s);s.adminRetranscribe('a');
 a.equal(s.collections.claim(target),null);
 await processOne(s,'a','queued',{asr:async()=> 'a 更新的原文'});
 const calls=[];for(let i=0;i<3;i++)await processCollectionOne(s,target,{collectionMinutes:async data=>{calls.push(data);return raw('重新累计')}});
 a.deepEqual(calls.map(x=>x.next.recordingId),['a','b']);a.equal(calls[0].previous,null);
 a.equal(calls[0].next.transcript.segments[0].text,'a 更新的原文');
});

test('cross-collection checkpoints reject invalidated, mismatched and non-singleton inputs',async t=>{
 const cases={
  revoked:(s,id)=>s.db.prepare("UPDATE collection_revisions SET state='revoked',minutes=NULL WHERE collection_id=?").run(id),
  hash:(s,id)=>s.db.prepare("UPDATE collection_revisions SET input_hash='incorrect' WHERE collection_id=?").run(id),
  model:(s,id)=>s.db.prepare("UPDATE collection_revisions SET model_key='different-model' WHERE collection_id=?").run(id),
  snapshot:(s,id)=>s.db.prepare("UPDATE collection_revisions SET minutes=json_set(minutes,'$.snapshot.members[0].recordingId','b') WHERE collection_id=?").run(id),
  coverage:(s,id)=>s.db.prepare('UPDATE collection_revisions SET covered_count=2 WHERE collection_id=?').run(id),
  parent:(s,id)=>s.db.prepare('UPDATE collection_revisions SET parent_revision=1 WHERE collection_id=?').run(id),
  dependencies:(s,id)=>s.db.prepare("INSERT INTO collection_revision_inputs SELECT ?,1,1,'b',json_extract(transcript,'$.versionId') FROM meetings WHERE id='b'").run(id),
  currentTranscript:(s)=>s.db.prepare("UPDATE meetings SET transcript=json_set(transcript,'$.segments[0].text','unversioned change') WHERE id='a'").run(),
 };
 for(const [name,change] of Object.entries(cases))await t.test(name,async t=>{
  const {s,target,source}=await legacyPair(t);merge(s);change(s,source);
  const calls=[];await processCollectionOne(s,target,{collectionMinutes:async data=>{calls.push(data);return raw('重建')}});
  if(name==='currentTranscript'){a.equal(calls.length,0);a.equal(s.collections.get(target).latest_revision,null)}
  else{a.equal(calls.length,1);a.equal(calls[0].next.recordingId,'a');a.equal(calls[0].previous,null)}
 });
});

test('copied checkpoint survives restart without another copy and is revoked with the source during an active lease',async t=>{
 const {s,path,target,source}=await legacyPair(t);const oldShare=createCollectionShare(s,{collectionId:source,revision:1});merge(s);
 const first=s.collections.claim(target);a.equal(first.parentRevision,2);a.equal(s.collections.job(first).next.recordingId,'b');
 const second=new MeetingStore(path);t.after(()=>second.close());second.db.prepare('UPDATE collection_jobs SET lease_until=0 WHERE collection_id=?').run(target);
 const lease=second.collections.claim(target);a.equal(lease.parentRevision,2);a.equal(second.collections.get(target).revision_counter,2);
 a.equal(second.collections.publish(first,{snapshot:first.snapshot,minutes:raw('旧租约')}),false);
 second.adminDelete('a');a.equal(readCollectionShare(second,oldShare.token),null);
 a.equal(second.collections.publish(lease,{snapshot:lease.snapshot,minutes:raw('删除后的迟到结果')}),false);
 for(const id of [source,target])a.equal(second.db.prepare("SELECT count(*) n FROM collection_revisions r JOIN collection_revision_inputs i USING(collection_id,revision) WHERE r.collection_id=? AND i.recording_id='a' AND (r.state<>'revoked' OR r.minutes IS NOT NULL)").get(id).n,0);
 a.equal(second.collections.get(target).latest_revision,null);
});

test('expiration before checkpoint import persists the deletion barrier and never copies expired minutes',async t=>{
 const {s,target,source}=await legacyPair(t,{retentionSeconds:60});merge(s);
 s.db.prepare("UPDATE meetings SET retention_started_at=unixepoch()-61 WHERE id='a'").run();
 a.throws(()=>s.collections.claim(target),/content_unavailable/);
 a.equal(s.db.prepare("SELECT state FROM meetings WHERE id='a'").get().state,'deleting');
 a.equal(s.db.prepare('SELECT state FROM collection_revisions WHERE collection_id=?').get(source).state,'revoked');
 a.equal(s.db.prepare("SELECT count(*) n FROM collection_revision_inputs WHERE collection_id=? AND recording_id='a'").get(target).n,0);
 a.ok(s.db.prepare("SELECT 1 FROM collection_events WHERE collection_id=? AND event='meeting.collection.content_revoked'").get(target));
});

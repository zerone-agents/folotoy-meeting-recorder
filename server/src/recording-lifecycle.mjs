import {validateMinutes} from './minutes.mjs';
import {appendCollectionEventInTx,appendRecordingDeletedInTx} from './collections/events.mjs';
const contexts=new WeakMap();
const fail=code=>{const e=Error(code);e.code=code;throw e};
class ExpiredInputs extends Error {constructor(ids,now){super('content_unavailable');this.ids=ids;this.now=now}}
export const databaseNow=db=>db.prepare('SELECT unixepoch() AS t').get().t;
export const inLifecycleTransaction=db=>contexts.has(db);
/** A savepoint separates caller writes from the safety state that must survive rejection. */
export function lifecycleTransaction(db,retentionSeconds,fn,{readOnly=false}={}){
 if(contexts.has(db))throw Error('nested_lifecycle_transaction');
 db.exec(`${readOnly?'BEGIN':'BEGIN IMMEDIATE'}; SAVEPOINT lifecycle_work`);const now=databaseNow(db);contexts.set(db,{now,retentionSeconds});
 try{const result=fn(db,now);if(result&&typeof result.then==='function')throw Error('async_database_transaction');db.exec('RELEASE lifecycle_work; COMMIT');return result}
 catch(error){
  if(error instanceof ExpiredInputs){
   try{if(readOnly)db.exec('ROLLBACK; BEGIN IMMEDIATE');else db.exec('ROLLBACK TO lifecycle_work; RELEASE lifecycle_work');const now=databaseNow(db);const stillDue=error.ids.filter(id=>{const row=db.prepare('SELECT retention_started_at FROM meetings WHERE id=?').get(id);return row&&row.retention_started_at!==null&&now>=row.retention_started_at+retentionSeconds});invalidateRecordingsInTx(db,stillDue,'retention_expired',now);db.exec('COMMIT')}catch(failure){try{db.exec('ROLLBACK')}catch{}throw failure}
   fail('content_unavailable');
  }
  try{db.exec('ROLLBACK')}catch{}throw error;
 }finally{contexts.delete(db)}
}
export function checkLiveInputsInTx(db,ids){
 const context=contexts.get(db);if(!context)throw Error('lifecycle_transaction_required');
 const expired=[];let unavailable=false;
 for(const id of new Set(ids)){
  const row=db.prepare('SELECT state,retention_started_at FROM meetings WHERE id=?').get(id);
  if(!row||['deleted','deleting','cancelled'].includes(row.state)){unavailable=true;continue}
  if(context.retentionSeconds>0&&row.retention_started_at!==null&&context.now>=row.retention_started_at+context.retentionSeconds)expired.push(id);
 }
 if(expired.length)throw new ExpiredInputs(expired,context.now);if(unavailable)fail('not_found');
 return context.now;
}
export function withLiveInputs(db,ids,retentionSeconds,fn){return lifecycleTransaction(db,retentionSeconds,(db,now)=>{checkLiveInputsInTx(db,ids);return fn(db,now)})}
export function startRetentionInTx(db,ids,now,basis='coverage'){
 if(!Number.isSafeInteger(now)||now<0||!['coverage','migration_completed','migration_unknown'].includes(basis))fail('invalid_retention_start');
 for(const id of new Set(ids))db.prepare("UPDATE meetings SET retention_started_at=?,retention_basis=? WHERE id=? AND retention_started_at IS NULL AND state NOT IN ('deleted','deleting','cancelled')").run(now,basis,id);
}
export function migrateRetentionInTx(db){
 const migrated=Number(db.prepare("SELECT value FROM service_metadata WHERE key='collection_migrated_at'").get().value);
 for(const m of db.prepare("SELECT * FROM meetings WHERE retention_started_at IS NULL AND state NOT IN ('deleted','deleting','cancelled')").all()){
  const versions=db.prepare('SELECT mv.data,tv.data transcript FROM minutes_versions mv JOIN transcript_versions tv ON tv.meeting_id=mv.meeting_id AND tv.version_id=mv.transcript_version WHERE mv.meeting_id=? ORDER BY mv.generation').all(m.id);
  const valid=versions.some(v=>{try{validateMinutes(JSON.parse(v.data),JSON.parse(v.transcript),false,null);return true}catch{return false}});if(!valid)continue;
  startRetentionInTx(db,[m.id],m.completed_at??migrated,m.completed_at===null?'migration_unknown':'migration_completed');
 }
}
/** Keep only lifecycle metadata on obsolete events; never resend old content after revocation. */
function scrubContentEventsInTx(db,id){
 for(const event of db.prepare("SELECT event_id,details FROM collection_events WHERE collection_id=? AND event='meeting.minutes.completed'").all(id)){
  const body=JSON.parse(event.details);delete body.title;delete body.shareUrl;delete body.downloadUrls;
  db.prepare('UPDATE collection_events SET details=? WHERE event_id=?').run(JSON.stringify(body),event.event_id);
  db.prepare("UPDATE collection_outbox SET state='cancelled',payload=NULL,payload_hash=NULL,lease_token=NULL,lease_until=NULL WHERE event_id=?").run(event.event_id);
 }
}
export function invalidateRecordingsInTx(db,ids,reason,now=databaseNow(db)){
 const live=[...new Set(ids)].filter(id=>{const row=db.prepare('SELECT state FROM meetings WHERE id=?').get(id);return row&&!['deleting','deleted','cancelled'].includes(row.state)});
 const affected=new Set();
 for(const id of live){
  for(const row of db.prepare('SELECT collection_id FROM collection_members WHERE recording_id=? UNION SELECT collection_id FROM collection_revision_inputs WHERE recording_id=? UNION SELECT collection_id FROM collection_diagnostic_inputs WHERE recording_id=?').all(id,id,id))affected.add(row.collection_id);
  // Remember even uncertain/in-flight legacy deliveries before cleanup can remove their rows.
  db.prepare("INSERT OR IGNORE INTO delivered_sources(subscription_id,source_type,source_id) SELECT subscription_id,'recording',meeting_id FROM subscription_deliveries WHERE meeting_id=?").run(id);
  db.prepare("UPDATE meetings SET state='deleting',generation=generation+1,lease_token=NULL,lease_until=NULL,last_error=? WHERE id=?").run(reason,id);
  db.prepare('DELETE FROM collection_members WHERE recording_id=?').run(id);appendRecordingDeletedInTx(db,id);
 }
 for(const id of affected){
  const c=db.prepare('SELECT * FROM collections WHERE id=?').get(id),remaining=db.prepare('SELECT recording_id FROM collection_members WHERE collection_id=? ORDER BY ordinal').all(id).map(x=>x.recording_id);
  db.prepare('DELETE FROM collection_members WHERE collection_id=?').run(id);remaining.forEach((r,i)=>db.prepare('INSERT INTO collection_members VALUES(?,?,?)').run(r,id,i));
  const invalidRevisions=new Set();for(const source of live)for(const row of db.prepare('SELECT revision FROM collection_revision_inputs WHERE collection_id=? AND recording_id=?').all(id,source))invalidRevisions.add(row.revision);
  for(const revision of invalidRevisions){db.prepare("UPDATE collection_revisions SET state='revoked',minutes=NULL WHERE collection_id=? AND revision=?").run(id,revision);db.prepare('DELETE FROM collection_edits WHERE collection_id=? AND source_revision=?').run(id,revision)}
  for(const source of live)db.prepare('DELETE FROM collection_diagnostics WHERE collection_id=? AND generation IN (SELECT generation FROM collection_diagnostic_inputs WHERE collection_id=? AND recording_id=?)').run(id,id,source);
  // Coarse source watermark withdraws all previously issued links, even safe prefixes.
  db.prepare('DELETE FROM collection_shares WHERE collection_id=?').run(id);scrubContentEventsInTx(db,id);
  // A surviving collection keeps its manual identity while source-derived content is revoked.
  db.prepare('UPDATE collections SET latest_revision=NULL,title_override=?,grouping_basis=NULL,membership_epoch=membership_epoch+1 WHERE id=?').run(c.lifecycle==='active'&&remaining.length?c.title_override:null,id);
  db.prepare("UPDATE collection_jobs SET state='cancelled',generation=generation+1,lease_token=NULL,lease_until=NULL,input_hash=NULL,last_error=NULL WHERE collection_id=?").run(id);
  if(c.lifecycle==='active'){
   if(remaining.length){db.prepare('UPDATE collections SET anchor=? WHERE id=?').run(remaining.includes(c.anchor)?c.anchor:remaining[0],id);appendCollectionEventInTx(db,id,'meeting.collection.content_revoked');
    const epoch=db.prepare('SELECT membership_epoch FROM collections WHERE id=?').get(id).membership_epoch;db.prepare("INSERT INTO collection_jobs(collection_id,membership_epoch) VALUES(?,?) ON CONFLICT(collection_id) DO UPDATE SET state='queued',membership_epoch=excluded.membership_epoch,attempts=0,retry_at=0").run(id,epoch);
   }else{db.prepare("UPDATE collections SET lifecycle='deleted' WHERE id=?").run(id);appendCollectionEventInTx(db,id,'meeting.collection.deleted')}
  }
 }
 return live;
}
export function expireRecordings(db,retentionSeconds,{limit=20}={}){
 if(!Number.isSafeInteger(retentionSeconds)||retentionSeconds<1||!Number.isSafeInteger(limit)||limit<1)fail('invalid');
 const rows=db.prepare("SELECT id FROM meetings WHERE state NOT IN ('deleted','deleting','cancelled') AND retention_started_at IS NOT NULL AND retention_started_at+?<=unixepoch() ORDER BY retention_started_at LIMIT ?").all(retentionSeconds,limit),invalidated=[],failed=[];
 for(const {id} of rows){try{lifecycleTransaction(db,retentionSeconds,()=>{const m=db.prepare('SELECT retention_started_at FROM meetings WHERE id=?').get(id),now=databaseNow(db);if(m.retention_started_at!==null&&now>=m.retention_started_at+retentionSeconds)invalidated.push(...invalidateRecordingsInTx(db,[id],'retention_expired',now))})}catch{failed.push(id)}}
 return {invalidated,failed};
}

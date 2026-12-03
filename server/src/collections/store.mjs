import {recordingInterval} from '../recording-time.mjs';
import {collectionPage,collectionDetail,collectionVersions,collectionMinutesFailure,saveCollectionEdit,renameCollection,retryCollection,removeCollection} from './admin.mjs';
import {inLifecycleTransaction,databaseNow,startRetentionInTx} from '../recording-lifecycle.mjs';
import {validateCollectionMinutes,seedCollectionMinutes} from './minutes.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {groupRecordings,affectedAutomaticRecords} from './grouping.mjs';
import {createSingletonInTx} from './schema.mjs';
import {appendCollectionEventInTx} from './events.mjs';
const fail=code=>{const e=Error(code);e.code=code;throw e};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export class CollectionStore {
 constructor(meetingStore,{retentionSeconds=0}={}){this.store=meetingStore;this.db=meetingStore.db;this.retentionSeconds=retentionSeconds}
 page(query){return collectionPage(this,query)}
 detail(id,options){return collectionDetail(this,id,options)}
 versions(id){return collectionVersions(this,id)}
 minutesFailure(id){return collectionMinutesFailure(this,id)}
 saveEdit(id,body){return saveCollectionEdit(this,id,body)}
 rename(id,body){return renameCollection(this,id,body)}
 retryWork(id,body){return retryCollection(this,id,body)}
 remove(id,body){return removeCollection(this,id,body)}
 mode(){return this.db.prepare("SELECT value FROM service_metadata WHERE key='collections_mode'").get().value}
 get(id){const row=this.db.prepare('SELECT * FROM collections WHERE id=?').get(id);if(!row)fail('not_found');return row}
 members(id){const read=()=>{const rows=this.db.prepare('SELECT m.*,cm.ordinal FROM collection_members cm JOIN meetings m ON m.id=cm.recording_id WHERE cm.collection_id=? ORDER BY cm.ordinal').all(id);this.store.live(rows.map(r=>r.id),()=>{});return rows};return inLifecycleTransaction(this.db)?read():this.store.tx(read)}
 forRecording(id){return this.db.prepare('SELECT c.* FROM collections c JOIN collection_members m ON m.collection_id=c.id WHERE m.recording_id=?').get(id)??null}
 acceptInTx(id){const mode=this.mode()==='on'?'collections':'legacy';this.db.prepare('UPDATE meetings SET processing_mode=?,grouping_pending=? WHERE id=?').run(mode,mode==='collections'?1:0,id);return createSingletonInTx(this.db,id)}
 setDuration(id,seconds){if(!Number.isFinite(seconds)||seconds<=0||seconds>1800)fail('invalid_duration');return this.store.tx(()=>{
  const m=this.db.prepare('SELECT duration_ms,state FROM meetings WHERE id=?').get(id);if(!m||['deleted','deleting','cancelled'].includes(m.state))fail('not_found');
  const ms=Math.round(seconds*1000);if(ms<1)fail('invalid_duration');if(m.duration_ms!==null&&m.duration_ms!==ms)fail('duration_conflict');
  this.db.prepare('UPDATE meetings SET duration_ms=? WHERE id=?').run(ms,id);
 })}
 reconcileOwner(owner){return this.store.tx(()=>{
  const pending=this.db.prepare("SELECT id FROM meetings WHERE owner=? AND processing_mode='collections' AND grouping_pending=1 AND duration_ms IS NOT NULL AND state NOT IN ('uploading','deleting','deleted','cancelled')").all(owner);if(!pending.length)return {affectedCollectionIds:[],createdCollectionIds:[],retiredCollectionIds:[]};
  const records=this.db.prepare("SELECT m.*,c.manual_managed,cm.collection_id FROM meetings m JOIN collection_members cm ON cm.recording_id=m.id JOIN collections c ON c.id=cm.collection_id WHERE m.owner=? AND c.lifecycle='active' AND m.state NOT IN ('uploading','deleted','deleting','cancelled') ORDER BY m.rowid").all(owner);
  this.store.live(records.map(r=>r.id),()=>{});
  const affected=affectedAutomaticRecords(records,pending.map(r=>r.id));
  const groups=groupRecordings(records).filter(g=>g.recordingIds.some(id=>affected.has(id))).filter(g=>!records.find(r=>r.id===g.recordingIds[0]).manual_managed).map(g=>g.recordingIds);
  const result=this.replaceGroupsInTx(groups,false);
  this.db.prepare('UPDATE meetings SET grouping_pending=0 WHERE owner=? AND duration_ms IS NOT NULL').run(owner);return result;
 })}
 previewMembership(change){return this.store.tx(()=>this.previewInTx(change))}
 previewInTx(change){
  if(!change||!['merge','split','dissolve'].includes(change.type))fail('invalid_membership_change');
  let groups;
  if(change.type==='merge')groups=[change.recordingIds];
  else {const c=this.get(change.collectionId);if(c.lifecycle!=='active')fail('conflict');const ids=this.members(c.id).map(x=>x.id);groups=change.type==='dissolve'?ids.map(id=>[id]):change.groups;
   if(!Array.isArray(groups)||!equal(groups.flat().slice().sort(),ids.slice().sort()))fail('invalid_membership_change');
  }
  if(!Array.isArray(groups)||!groups.length||groups.some(g=>!Array.isArray(g)||!g.length||g.some(id=>typeof id!=='string'))||new Set(groups.flat()).size!==groups.flat().length)fail('invalid_membership_change');
  this.store.live(groups.flat(),()=>{});
  const sources=groups.flat().map(id=>{const row=this.db.prepare("SELECT * FROM meetings WHERE id=? AND state NOT IN ('uploading','deleted','deleting','cancelled')").get(id);if(!row)fail('not_found');return row});
  if(new Set(sources.map(x=>x.owner)).size!==1)fail('owner_mismatch');
  const current=[...new Set(sources.map(x=>this.forRecording(x.id)?.id))];if(current.includes(undefined))fail('conflict');
  const expectedEpochs={},supersedes=[];
  for(const id of current){const c=this.get(id);if(c.lifecycle!=='active')fail('conflict');expectedEpochs[id]=c.membership_epoch;
   if(this.members(id).some(x=>!groups.flat().includes(x.id)))fail('incomplete_membership');supersedes.push({sourceType:'collection',id});
  }
  const beforeGroups=current.map(id=>({collectionId:id,recordingIds:this.members(id).map(m=>m.id)}));
  const externalSources=[...current.map(id=>({sourceType:'collection',id})),...sources.map(m=>({sourceType:'recording',id:m.id}))].map(ref=>({...ref,recipientCount:this.db.prepare('SELECT count(*) n FROM delivered_sources WHERE source_type=? AND source_id=?').get(ref.sourceType,ref.id).n})).filter(ref=>ref.recipientCount>0);
  const members=sources.map(m=>({id:m.id,recorded_at:m.recorded_at,endedAt:m.ended_at??null,interval:recordingInterval(m),time_trust:m.time_trust,durationSeconds:m.duration_ms===null?null:m.duration_ms/1000}));
  return {change,expectedEpochs,groups,supersedes,beforeGroups,externalSources,members,manualManagedAfter:true,warnings:sources.some(x=>x.time_trust!=='trusted')?['explicit_untrusted_order']:[]};
 }
 applyMembership(change,expectedEpochs){return this.store.tx(()=>{
  // Check supplied epochs first even when the old split shape is no longer valid.
  if(!expectedEpochs||typeof expectedEpochs!=='object')fail('conflict');
  for(const [id,epoch] of Object.entries(expectedEpochs))if(this.get(id).membership_epoch!==epoch||this.get(id).lifecycle!=='active')fail('conflict');
  const preview=this.previewInTx(change);if(!equal(Object.keys(preview.expectedEpochs).sort(),Object.keys(expectedEpochs).sort()))fail('conflict');
  return this.replaceGroupsInTx(preview.groups,true);
 })}
 replaceGroupsInTx(groups,manual){
  const inputIds=groups.flat();if(!inputIds.length)return {affectedCollectionIds:[],createdCollectionIds:[],retiredCollectionIds:[]};
  const oldIds=[...new Set(inputIds.map(id=>this.forRecording(id)?.id))];if(oldIds.includes(undefined))fail('conflict');
  const old=oldIds.map(id=>({...this.get(id),memberIds:this.members(id).map(x=>x.id)})),assigned=new Set(),created=[],affected=[],retired=[];
  const assignments=groups.map(ids=>{
   const candidates=old.filter(c=>ids.includes(c.anchor)).sort((a,b)=>a.sequence-b.sequence);let c=candidates[0];
   if(!c){const source=this.db.prepare('SELECT owner FROM meetings WHERE id=?').get(ids[0]),id=randomUUID();this.db.prepare('INSERT INTO collections(id,owner,anchor,manual_managed) VALUES(?,?,?,?)').run(id,source.owner,ids[0],manual?1:0);c={...this.get(id),memberIds:[]};created.push(id)}
   if(assigned.has(c.id))fail('conflict');assigned.add(c.id);return {c,ids,changed:!equal(c.memberIds,ids)||Boolean(manual&&!c.manual_managed)};
  });
  if(!assignments.some(x=>x.changed))return {affectedCollectionIds:[],createdCollectionIds:[],retiredCollectionIds:[]};
  for(const id of oldIds)this.db.prepare('DELETE FROM collection_members WHERE collection_id=?').run(id);
  for(const {c,ids,changed} of assignments){
   ids.forEach((id,i)=>this.db.prepare('INSERT INTO collection_members VALUES(?,?,?)').run(id,c.id,i));if(!changed)continue;affected.push(c.id);
   const basis=ids.map(id=>{const r=this.db.prepare('SELECT recorded_at,ended_at,time_trust,duration_ms FROM meetings WHERE id=?').get(id);return {id,...r,interval:recordingInterval(r)}});
   this.db.prepare('UPDATE collections SET membership_epoch=membership_epoch+1,manual_managed=?,grouping_basis=? WHERE id=?').run(manual?1:c.manual_managed,JSON.stringify({rule:'trusted-gap-v2',manual,records:basis}),c.id);
   this.queueInTx(c.id);
   // A membership change invalidates the current pointer unless it is a prefix.
   if(c.latest_revision){const prior=this.db.prepare('SELECT recording_id FROM collection_revision_inputs WHERE collection_id=? AND revision=? ORDER BY ordinal').all(c.id,c.latest_revision).map(x=>x.recording_id);if(!equal(prior,ids.slice(0,prior.length)))this.db.prepare('UPDATE collections SET latest_revision=NULL WHERE id=?').run(c.id)}
   const supersedes=ids.map(id=>({sourceType:'recording',id}));appendCollectionEventInTx(this.db,c.id,'meeting.collection.changed',{supersedes});
  }
  for(const c of old)if(!assigned.has(c.id)){
   const target=assignments.find(x=>x.ids.includes(c.anchor))??assignments.find(x=>x.ids.some(id=>c.memberIds.includes(id)));if(!target)fail('conflict');
   this.db.prepare("UPDATE collections SET lifecycle='merged',merged_into=?,latest_revision=NULL,membership_epoch=membership_epoch+1 WHERE id=?").run(target.c.id,c.id);retired.push(c.id);
   this.db.prepare("UPDATE collection_jobs SET state='cancelled',generation=generation+1,lease_token=NULL,lease_until=NULL WHERE collection_id=?").run(c.id);
   appendCollectionEventInTx(this.db,c.id,'meeting.collection.merged',{mergedIntoCollectionId:target.c.id});
  }
  return {affectedCollectionIds:affected,createdCollectionIds:created,retiredCollectionIds:retired};
 }
 queueInTx(id){const c=this.get(id);if(c.lifecycle!=='active')return;this.db.prepare("INSERT INTO collection_jobs(collection_id,membership_epoch) VALUES(?,?) ON CONFLICT(collection_id) DO UPDATE SET state='queued',membership_epoch=excluded.membership_epoch,generation=collection_jobs.generation+1,lease_token=NULL,lease_until=NULL,parent_revision=NULL,input_hash=NULL,attempts=0,retry_at=0,last_error=NULL").run(id,c.membership_epoch)}
 inputsInTx(id){
  const members=this.members(id),transcripts=new Map();
  for(const row of members){if(!row.transcript)continue;let t;try{t=JSON.parse(row.transcript)}catch{continue}
   if(!this.db.prepare('SELECT 1 FROM transcript_versions WHERE meeting_id=? AND version_id=? AND data=?').get(row.id,t.versionId,row.transcript))continue;
   transcripts.set(row.id,{...t,recordedAt:row.recorded_at,endedAt:row.ended_at??null,timeTrust:row.time_trust,durationSeconds:row.duration_ms===null?t.durationSeconds:row.duration_ms/1000,captureReason:row.reason});
  }return {members,transcripts};
 }
 revisionSnapshot(row){return {snapshotId:row.snapshot_id,collectionId:row.collection_id,revision:row.revision,membershipEpoch:row.membership_epoch,members:this.db.prepare('SELECT recording_id AS recordingId,transcript_version AS transcriptVersion FROM collection_revision_inputs WHERE collection_id=? AND revision=? ORDER BY ordinal').all(row.collection_id,row.revision).map(x=>({...x})),inputHash:row.input_hash}}
 rebuildFromValidPrefix(id,{modelKey='collection-default-v1'}={}){if(!inLifecycleTransaction(this.db))return this.store.tx(()=>this.rebuildFromValidPrefix(id,{modelKey}));
  const c=this.get(id);if(c.lifecycle!=='active')return null;const {members,transcripts}=this.inputsInTx(id);if(!members.length)return null;
  const ordered=members.map(m=>({recordingId:m.id,transcriptVersion:transcripts.get(m.id)?.versionId??null}));
  let parent=null,previous=null;
  for(const r of this.db.prepare("SELECT * FROM collection_revisions WHERE collection_id=? AND state='valid' AND minutes IS NOT NULL AND model_key IN (?, 'legacy') ORDER BY covered_count DESC,revision DESC").all(id,modelKey)){
   const snap=this.revisionSnapshot(r);if(!equal(snap.members,ordered.slice(0,r.covered_count))||r.covered_count>members.length||snap.members.some(m=>m.transcriptVersion===null))continue;
   let value;try{value=JSON.parse(r.minutes);if(!value.snapshot){if(snap.members.length!==1)continue;const m=snap.members[0];value=seedCollectionMinutes(value,{recordingId:m.recordingId,transcript:transcripts.get(m.recordingId),snapshot:snap,machineVersion:r.revision})}}catch{continue}
   parent=r;previous=value;break;
  }
  // Stable collection IDs follow creation order, so the first recording's safe
  // machine checkpoint may belong to a retired collection after a merge/split.
  if(!parent&&ordered[0].transcriptVersion){
   const first=[ordered[0]],inputHash=createHash('sha256').update(JSON.stringify(first)).digest('hex');
   const candidates=this.db.prepare("SELECT r.* FROM collection_revisions r JOIN collections c ON c.id=r.collection_id JOIN collection_revision_inputs i ON i.collection_id=r.collection_id AND i.revision=r.revision WHERE r.collection_id<>? AND c.owner=? AND c.lifecycle IN ('active','merged') AND r.state='valid' AND r.minutes IS NOT NULL AND r.covered_count=1 AND r.parent_revision IS NULL AND r.model_key IN (?, 'legacy') AND r.input_hash=? AND i.ordinal=0 AND i.recording_id=? AND i.transcript_version=? ORDER BY r.created_at DESC,r.revision DESC").all(id,c.owner,modelKey,inputHash,first[0].recordingId,first[0].transcriptVersion);
   for(const r of candidates){
    const prior=this.revisionSnapshot(r);if(!equal(prior.members,first))continue;
    const snapshot={snapshotId:randomUUID(),collectionId:id,revision:c.revision_counter+1,membershipEpoch:c.membership_epoch,members:first,inputHash};let value;
    try{const raw=JSON.parse(r.minutes);if(raw.snapshot?!equal(raw.snapshot,prior):r.model_key!=='legacy')continue;
     value=raw.snapshot?validateCollectionMinutes(raw,{snapshot,transcripts}):seedCollectionMinutes(raw,{recordingId:first[0].recordingId,transcript:transcripts.get(first[0].recordingId),snapshot,machineVersion:r.revision});
    }catch{continue}
    this.db.prepare('INSERT INTO collection_revisions(collection_id,revision,snapshot_id,membership_epoch,input_hash,covered_count,model_key,minutes) VALUES(?,?,?,?,?,1,?,?)').run(id,snapshot.revision,snapshot.snapshotId,c.membership_epoch,inputHash,r.model_key,JSON.stringify(value));
    this.db.prepare('INSERT INTO collection_revision_inputs VALUES(?,?,0,?,?)').run(id,snapshot.revision,first[0].recordingId,first[0].transcriptVersion);
    this.db.prepare('UPDATE collections SET revision_counter=? WHERE id=?').run(snapshot.revision,id);c.revision_counter=snapshot.revision;
    parent=this.db.prepare('SELECT * FROM collection_revisions WHERE collection_id=? AND revision=?').get(id,snapshot.revision);previous=value;break;
   }
  }
  const covered=parent?.covered_count??0;
  // A valid prefix remains publishable while its next recording awaits ASR.
  // Reuse normal leased publication, including its event watermark and outbox.
  if(parent&&(covered===members.length||!transcripts.has(members[covered].id)))return {parentRevision:parent.revision,nextRecordingId:null,reuseRevision:parent.revision,minutes:previous,snapshot:this.revisionSnapshot(parent),transcripts,waitingForTranscript:covered<members.length};
  const nextRecordingId=members[covered].id;if(!transcripts.has(nextRecordingId))return null;
  const selected=ordered.slice(0,covered+1),inputHash=createHash('sha256').update(JSON.stringify(selected)).digest('hex');
  return {parentRevision:parent?.revision??null,nextRecordingId,previous,transcripts,snapshot:{snapshotId:randomUUID(),collectionId:id,revision:c.revision_counter+1,membershipEpoch:c.membership_epoch,members:selected,inputHash}};
 }
 ready(){return this.db.prepare("SELECT j.collection_id AS id,j.state FROM collection_jobs j JOIN collections c ON c.id=j.collection_id WHERE c.lifecycle='active' AND ((j.state='queued' AND j.retry_at<=unixepoch()) OR (j.state='running' AND j.lease_until<=unixepoch())) ORDER BY j.rowid LIMIT 20").all()}
 claim(id,{leaseSeconds=90,modelKey='collection-default-v1'}={}){
  if(!Number.isSafeInteger(leaseSeconds)||leaseSeconds<1||typeof modelKey!=='string'||!modelKey||modelKey.length>2048)fail('invalid');
  return this.store.tx(()=>{const c=this.get(id),job=this.db.prepare('SELECT * FROM collection_jobs WHERE collection_id=?').get(id),now=databaseNow(this.db);
   if(c.lifecycle!=='active'||!job||!((job.state==='queued'&&job.retry_at<=now)||(job.state==='running'&&job.lease_until<=now)))return null;
   if(job.attempts>=3){this.db.prepare("UPDATE collection_jobs SET state='failed',last_error='attempt_limit',lease_token=NULL,lease_until=NULL WHERE collection_id=?").run(id);return null}
   const plan=this.rebuildFromValidPrefix(id,{modelKey});
   if(!plan){this.db.prepare("UPDATE collection_jobs SET state='waiting',lease_token=NULL,lease_until=NULL WHERE collection_id=?").run(id);return null}
   if(plan.reuseRevision&&c.latest_revision===plan.reuseRevision&&c.source_version>c.revoked_through_version&&this.db.prepare("SELECT 1 FROM collection_events WHERE collection_id=? AND source_version=? AND event='meeting.minutes.completed' AND json_extract(details,'$.snapshot.snapshotId')=?").get(id,c.source_version,plan.snapshot.snapshotId)){this.db.prepare('UPDATE collection_jobs SET state=?,lease_token=NULL,lease_until=NULL WHERE collection_id=?').run(plan.waitingForTranscript?'waiting':'done',id);return null}
   const token=randomUUID(),generation=job.generation+1,deadline=now+leaseSeconds;
   this.db.prepare("UPDATE collection_jobs SET state='running',generation=?,membership_epoch=?,lease_token=?,lease_until=?,parent_revision=?,input_hash=?,model_key=?,attempts=attempts+1,last_error=NULL WHERE collection_id=?").run(generation,c.membership_epoch,token,deadline,plan.parentRevision,plan.snapshot.inputHash,modelKey,id);
   this.db.prepare('UPDATE collections SET latest_revision=? WHERE id=?').run(plan.parentRevision,id);
   return {id,token,generation,deadline,membershipEpoch:c.membership_epoch,parentRevision:plan.parentRevision,inputHash:plan.snapshot.inputHash,modelKey,snapshot:plan.snapshot,reuseRevision:plan.reuseRevision??null};
  });
 }
 validLeaseInTx(lease){const row=this.db.prepare("SELECT j.*,c.lifecycle,c.membership_epoch AS current_epoch,c.latest_revision FROM collection_jobs j JOIN collections c ON c.id=j.collection_id WHERE j.collection_id=? AND j.state='running' AND j.generation=? AND j.lease_token=? AND j.lease_until>unixepoch()").get(lease.id,lease.generation,lease.token);return row&&row.lifecycle==='active'&&row.current_epoch===lease.membershipEpoch&&row.membership_epoch===lease.membershipEpoch&&row.parent_revision===lease.parentRevision&&row.latest_revision===lease.parentRevision&&row.input_hash===lease.inputHash&&row.model_key===lease.modelKey?row:null}
 renew(lease,leaseSeconds=90){if(!Number.isSafeInteger(leaseSeconds)||leaseSeconds<1)fail('invalid');return this.store.tx(()=>{if(!this.validLeaseInTx(lease))return false;this.store.live(lease.snapshot.members.map(x=>x.recordingId),()=>{});this.db.prepare('UPDATE collection_jobs SET lease_until=unixepoch()+? WHERE collection_id=?').run(leaseSeconds,lease.id);return true})}
 job(lease){return this.store.tx(()=>{if(!this.validLeaseInTx(lease))fail('stale_lease');const plan=this.rebuildFromValidPrefix(lease.id,{modelKey:lease.modelKey});if(!plan||plan.snapshot.inputHash!==lease.inputHash||plan.parentRevision!==lease.parentRevision)fail('stale_lease');return {...plan,snapshot:lease.snapshot,next:plan.nextRecordingId?{recordingId:plan.nextRecordingId,transcript:plan.transcripts.get(plan.nextRecordingId)}:null}})}
 publish(lease,{snapshot,minutes}){return this.store.tx(()=>{
  if(!this.validLeaseInTx(lease))return false;if(!equal(snapshot,lease.snapshot))fail('snapshot_conflict');
  const plan=this.rebuildFromValidPrefix(lease.id,{modelKey:lease.modelKey});if(!plan||plan.snapshot.inputHash!==lease.inputHash||plan.parentRevision!==lease.parentRevision)return false;
  this.store.live(snapshot.members.map(m=>m.recordingId),()=>{});let revision;
  if(lease.reuseRevision){revision=lease.reuseRevision;minutes=plan.minutes}
  else{
   const c=this.get(lease.id);if(c.revision_counter+1!==snapshot.revision)return false;
   minutes=validateCollectionMinutes(minutes,{previous:plan.previous,snapshot,transcripts:plan.transcripts});revision=snapshot.revision;
   this.db.prepare('INSERT INTO collection_revisions(collection_id,revision,snapshot_id,membership_epoch,input_hash,parent_revision,covered_count,model_key,minutes) VALUES(?,?,?,?,?,?,?,?,?)').run(lease.id,revision,snapshot.snapshotId,snapshot.membershipEpoch,snapshot.inputHash,lease.parentRevision,snapshot.members.length,lease.modelKey,JSON.stringify(minutes));
   snapshot.members.forEach((m,i)=>this.db.prepare('INSERT INTO collection_revision_inputs VALUES(?,?,?,?,?)').run(lease.id,revision,i,m.recordingId,m.transcriptVersion));
   this.db.prepare('UPDATE collections SET revision_counter=? WHERE id=?').run(revision,lease.id);
  }
  this.db.prepare('UPDATE collections SET latest_revision=? WHERE id=?').run(revision,lease.id);
  startRetentionInTx(this.db,snapshot.members.map(m=>m.recordingId),databaseNow(this.db),'coverage');
  const event=appendCollectionEventInTx(this.db,lease.id,'meeting.minutes.completed',{snapshot,title:minutes.meeting?.topic??'待确认',completedAt:databaseNow(this.db),supersedes:snapshot.members.map(m=>({sourceType:'recording',id:m.recordingId}))});
  if(!lease.reuseRevision)this.db.prepare('UPDATE collection_revisions SET source_version=? WHERE collection_id=? AND revision=?').run(event.sourceVersion,lease.id,revision);
  const count=this.db.prepare('SELECT count(*) n FROM collection_members WHERE collection_id=?').get(lease.id).n;
  this.db.prepare('UPDATE collection_jobs SET state=?,attempts=0,retry_at=0,last_error=NULL,lease_token=NULL,lease_until=NULL,input_hash=NULL WHERE collection_id=?').run(plan.waitingForTranscript?'waiting':snapshot.members.length<count?'queued':'done',lease.id);
  this.db.prepare('DELETE FROM collection_diagnostics WHERE collection_id=?').run(lease.id);return true;
 })}
 retry(lease,code){if(!/^[a-z0-9_]{1,80}$/.test(code??''))code='processing_failed';return this.store.tx(()=>{if(!this.validLeaseInTx(lease))return false;this.db.prepare("UPDATE collection_jobs SET state=CASE WHEN attempts>=3 THEN 'failed' ELSE 'queued' END,retry_at=unixepoch()+MIN(60,5*attempts),last_error=?,lease_token=NULL,lease_until=NULL WHERE collection_id=?").run(code,lease.id);return true})}
 release(lease){return this.store.tx(()=>{if(!this.validLeaseInTx(lease))return false;this.db.prepare("UPDATE collection_jobs SET state='queued',attempts=MAX(0,attempts-1),retry_at=0,lease_token=NULL,lease_until=NULL WHERE collection_id=?").run(lease.id);return true})}
 saveFailure(lease,record){return this.store.tx(()=>{if(!this.validLeaseInTx(lease))return false;this.store.live(lease.snapshot.members.map(m=>m.recordingId),()=>{});let data=JSON.stringify(record);if(Buffer.byteLength(data)>4*1024*1024)data=JSON.stringify({event:'minutes_runtime_failure',error:'diagnostic_too_large',truncated:true});
  this.db.prepare('INSERT OR REPLACE INTO collection_diagnostics VALUES(?,?,?,?)').run(lease.id,lease.generation,lease.inputHash,data);for(const m of lease.snapshot.members)this.db.prepare('INSERT OR IGNORE INTO collection_diagnostic_inputs VALUES(?,?,?)').run(lease.id,lease.generation,m.recordingId);return true;
 })}
 onTranscriptInTx(recordingId){const c=this.forRecording(recordingId);if(!c||c.lifecycle!=='active')return;
  const row=this.db.prepare('SELECT processing_mode FROM meetings WHERE id=?').get(recordingId);
  if(row.processing_mode==='collections'||c.manual_managed||this.members(c.id).length>1)this.queueInTx(c.id);
 }
 onRetranscribeInTx(recordingId){const c=this.forRecording(recordingId);if(!c||c.lifecycle!=='active')return;const row=this.db.prepare('SELECT processing_mode FROM meetings WHERE id=?').get(recordingId);if(row.processing_mode!=='collections'&&!c.manual_managed&&this.members(c.id).length===1){this.db.prepare('UPDATE collections SET latest_revision=NULL WHERE id=?').run(c.id);return;}this.db.prepare('UPDATE collections SET latest_revision=NULL,membership_epoch=membership_epoch+1 WHERE id=?').run(c.id);this.queueInTx(c.id);appendCollectionEventInTx(this.db,c.id,'meeting.collection.changed')}
 projectLegacyInTx(recordingId){const c=this.forRecording(recordingId);if(!c||c.lifecycle!=='active')return;
  if(this.members(c.id).length!==1){this.queueInTx(c.id);return}
  const source=this.db.prepare('SELECT * FROM meetings WHERE id=?').get(recordingId);if(!source.transcript||!source.minutes)return;
  const transcript={...JSON.parse(source.transcript),recordedAt:source.recorded_at,endedAt:source.ended_at??null,timeTrust:source.time_trust,captureReason:source.reason};
  const members=[{recordingId,transcriptVersion:transcript.versionId}],inputHash=createHash('sha256').update(JSON.stringify(members)).digest('hex');
  if(this.db.prepare("SELECT 1 FROM collection_revisions WHERE collection_id=? AND input_hash=? AND model_key='legacy'").get(c.id,inputHash))return;
  const snapshot={snapshotId:randomUUID(),collectionId:c.id,revision:c.revision_counter+1,membershipEpoch:c.membership_epoch,members,inputHash};let minutes;
  try{minutes=seedCollectionMinutes(JSON.parse(source.minutes),{recordingId,transcript,snapshot,machineVersion:source.generation})}catch{return}
  this.db.prepare("INSERT INTO collection_revisions(collection_id,revision,snapshot_id,membership_epoch,input_hash,covered_count,model_key,minutes) VALUES(?,?,?,?,?,1,'legacy',?)").run(c.id,snapshot.revision,snapshot.snapshotId,c.membership_epoch,inputHash,JSON.stringify(minutes));
  this.db.prepare('INSERT INTO collection_revision_inputs VALUES(?,?,0,?,?)').run(c.id,snapshot.revision,recordingId,transcript.versionId);
  this.db.prepare('UPDATE collections SET revision_counter=?,latest_revision=? WHERE id=?').run(snapshot.revision,snapshot.revision,c.id);
 }
}

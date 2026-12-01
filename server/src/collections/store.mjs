import {inLifecycleTransaction} from '../recording-lifecycle.mjs';
import {randomUUID} from 'node:crypto';
import {groupRecordings} from './grouping.mjs';
import {createSingletonInTx} from './schema.mjs';
import {appendCollectionEventInTx} from './events.mjs';
const fail=code=>{const e=Error(code);e.code=code;throw e};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export class CollectionStore {
 constructor(meetingStore,{retentionSeconds=0}={}){this.store=meetingStore;this.db=meetingStore.db;this.retentionSeconds=retentionSeconds}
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
  const pending=this.db.prepare("SELECT 1 FROM meetings WHERE owner=? AND processing_mode='collections' AND grouping_pending=1 AND duration_ms IS NOT NULL AND state NOT IN ('uploading','deleting','deleted','cancelled')").get(owner);if(!pending)return {affectedCollectionIds:[],createdCollectionIds:[],retiredCollectionIds:[]};
  const records=this.db.prepare("SELECT m.*,c.manual_managed FROM meetings m JOIN collection_members cm ON cm.recording_id=m.id JOIN collections c ON c.id=cm.collection_id WHERE m.owner=? AND c.lifecycle='active' AND m.state NOT IN ('uploading','deleted','deleting','cancelled') ORDER BY m.rowid").all(owner);
  this.store.live(records.map(r=>r.id),()=>{});
  const groups=groupRecordings(records).filter(g=>!records.find(r=>r.id===g.recordingIds[0]).manual_managed).map(g=>g.recordingIds);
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
  return {change,expectedEpochs,groups,supersedes,warnings:sources.some(x=>x.time_trust!=='trusted')?['explicit_untrusted_order']:[]};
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
   const basis=ids.map(id=>{const r=this.db.prepare('SELECT recorded_at,time_trust,duration_ms FROM meetings WHERE id=?').get(id);return {id,...r}});
   this.db.prepare('UPDATE collections SET membership_epoch=membership_epoch+1,manual_managed=?,grouping_basis=? WHERE id=?').run(manual?1:c.manual_managed,JSON.stringify({rule:'trusted-gap-v1',manual,records:basis}),c.id);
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
}

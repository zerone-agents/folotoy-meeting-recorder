import {test} from 'node:test';
import {strict as a} from 'node:assert';
import {collectionFixture,addAudioSource} from './collection-fixtures.mjs';
import {processOne} from '../src/worker.mjs';
import {processCollectionOne} from '../src/collections/worker.mjs';
import {activateCollections} from '../src/collections/delivery.mjs';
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

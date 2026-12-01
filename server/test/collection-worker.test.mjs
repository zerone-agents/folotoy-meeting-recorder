import {test} from 'node:test';import {strict as a} from 'node:assert';import {collectionFixture,addAudioSource} from './collection-fixtures.mjs';import {processOne} from '../src/worker.mjs';import {processCollectionOne} from '../src/collections/worker.mjs';import {MeetingStore} from '../src/store.mjs';
const on=s=>s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
export const cumulative=async({previous,next})=>({meeting:{topic:'测试会议'},summary:'累计',discussion:[],decisions:[],actions:[...(previous?.actions??[]),{itemId:'item_'+next.recordingId,text:'完成任务',owner:'小王',priority:'高',evidence:[{recordingId:next.recordingId,versionId:next.transcript.versionId,segmentId:'s0'}]}],openQuestions:[],changes:(previous?.actions??[]).map(x=>({itemId:x.itemId,action:'keep',targetIds:[x.itemId]}))});
test('four segments transcribe once and only create cumulative minutes; restart resumes valid prefix',async t=>{
 const {store:s,path}=collectionFixture(t);on(s);let asrCalls=0,standaloneMinutesCalls=0,cumulativeCalls=0;
 const adapters={asr:async()=>{asrCalls++;return '完成任务'},minutes:async()=>{standaloneMinutesCalls++;throw Error('unexpected')},collectionMinutes:async data=>{cumulativeCalls++;return cumulative(data)}};
 let id;for(let i=0;i<4;i++){addAudioSource(s,'r'+i,{start:1796000000+i*61});await processOne(s,'r'+i,'queued',adapters);id=s.collections.forRecording('r'+i).id;await processCollectionOne(s,id,adapters)}
 a.equal(asrCalls,4);a.equal(standaloneMinutesCalls,0);a.equal(cumulativeCalls,4);const c=s.collections.get(id);a.equal(c.revision_counter,4);a.equal(s.db.prepare("SELECT count(*) n FROM meetings WHERE state='transcribed'").get().n,4);a.equal(s.db.prepare("SELECT count(*) n FROM collection_events WHERE event='meeting.minutes.completed'").get().n,4);
 const second=new MeetingStore(path);t.after(()=>second.close());a.equal(await processCollectionOne(second,id,adapters),false);a.equal(cumulativeCalls,4);a.equal(second.collections.get(id).latest_revision,4);
});
test('later ASR completion waits for missing first segment then advances one at a time',async t=>{
 const {store:s}=collectionFixture(t);on(s);addAudioSource(s,'a');addAudioSource(s,'b',{start:1796000061});s.collections.setDuration('a',1);s.collections.setDuration('b',1);s.collections.reconcileOwner('device');const id=s.collections.forRecording('a').id,adapters={asr:async()=> '完成',collectionMinutes:cumulative};
 await processOne(s,'b','queued',adapters);a.equal(await processCollectionOne(s,id,adapters),false);a.equal(s.collections.get(id).latest_revision,null);
 await processOne(s,'a','queued',adapters);await processCollectionOne(s,id,adapters);await processCollectionOne(s,id,adapters);a.equal(s.collections.get(id).revision_counter,2);
});
test('valid legacy first minutes project to singleton and seed cumulative work without another model call',async t=>{
 const {store:s}=collectionFixture(t);addAudioSource(s,'a');await processOne(s,'a','queued',{asr:async()=> '完成'});await processOne(s,'a','minutes_queued',{minutes:async()=>({summary:'已有纪要',discussion:[],decisions:[],actions:[],openQuestions:[]})});const id=s.collections.forRecording('a').id;
 a.equal(s.collections.get(id).latest_revision,1);a.equal(s.db.prepare("SELECT count(*) n FROM collection_events WHERE event='meeting.minutes.completed'").get().n,0);
 on(s);addAudioSource(s,'b',{start:1796000061});await processOne(s,'b','queued',{asr:async()=> '完成'});let calls=0;await processCollectionOne(s,id,{collectionMinutes:async data=>{calls++;a.equal(data.previous.summary,'已有纪要');return cumulative(data)}});a.equal(calls,1);a.equal(s.collections.get(id).latest_revision,2);
});
test('legacy retranscription while mode off does not queue or publish collection work',async t=>{
 const {store:s}=collectionFixture(t);addAudioSource(s,'a');await processOne(s,'a','queued',{asr:async()=> '完成'});await processOne(s,'a','minutes_queued',{minutes:async()=>({summary:'旧纪要',discussion:[],decisions:[],actions:[],openQuestions:[]})});
 s.adminRetranscribe('a');await processOne(s,'a','queued',{asr:async()=> '新转写'});a.equal(s.collections.claim(s.collections.forRecording('a').id),null);a.equal(s.db.prepare('SELECT count(*) n FROM collection_events').get().n,0);
});

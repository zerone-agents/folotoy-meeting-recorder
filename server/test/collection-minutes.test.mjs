import {test} from 'node:test';import {strict as a} from 'node:assert';import {createHash} from 'node:crypto';
import {validateCollectionMinutes,createCollectionMinutesAdapter,seedCollectionMinutes,buildCollectionPrompt} from '../src/collections/minutes.mjs';
const text=['小王周五交付方案。','改由小李周五交付方案。','取消原方案，改做验证。','小李下周交付验证结果。'];
const transcripts=new Map(text.map((text,i)=>['r'+i,{versionId:'v'+i,segments:[{id:'s0',text},{id:'background',text:'BACKGROUND_'+i}],durationSeconds:1800,recordedAt:1796000000+i*1860,timeTrust:'trusted'}]));
const ref=i=>({recordingId:'r'+i,versionId:'v'+i,segmentId:'s0',start:0,end:Array.from(text[i]).length,quote:text[i]});
const snapshot=n=>({snapshotId:'snapshot'+n,collectionId:'c',revision:n,membershipEpoch:1,members:[...transcripts].slice(0,n).map(([recordingId,t])=>({recordingId,transcriptVersion:t.versionId})),inputHash:createHash('sha256').update(String(n)).digest('hex')});
const first=()=>({meeting:{topic:'方案交付'},summary:'小王交付',discussion:[],decisions:[],actions:[{itemId:'action1',text:'交付方案',owner:'小王',priority:'高',evidence:[ref(0)]}],openQuestions:[],changes:[]});
const validate=(raw,n,previous=null)=>validateCollectionMinutes(raw,{previous,snapshot:snapshot(n),transcripts});
test('four segments amend owners without losing old actions and send only previous plus next',async()=>{
 const requests=[];let call=0;
 const host={app:{request:async(_path,options)=>{const request=JSON.parse(options.body);requests.push(request);const raw=first();if(call){raw.actions[0].owner='小李';raw.actions[0].text=call<2?'交付方案':'交付验证结果';raw.actions[0].evidence=Array.from({length:call+1},(_,i)=>ref(i));raw.changes=[{itemId:'action1',action:'update',targetIds:['action1'],reason:'本段修改任务'}]}call++;return Response.json({state:'completed',text:JSON.stringify(raw)})}}};
 const adapter=createCollectionMinutesAdapter(host,'key');let previous=null;
 for(let i=0;i<4;i++)previous=await adapter({previous,next:{recordingId:'r'+i,transcript:transcripts.get('r'+i)},snapshot:snapshot(i+1)},{transcripts});
 a.equal(previous.actions[0].itemId,'action1');a.equal(previous.actions[0].owner,'小李');a.equal(previous.reviewRequired,true);a.equal(previous.coverage.durationSeconds,7200);a.match(previous.meeting.duration,/120/);
 for(let i=0;i<requests.length;i++){const prompt=requests[i].message;for(let j=0;j<i;j++)a.equal(prompt.includes('BACKGROUND_'+j),false);a.ok(prompt.includes('BACKGROUND_'+i));a.deepEqual(Object.keys(requests[i]),['message'])}
});
test('missing old actions, duplicate IDs and unsupported modifications fail closed',()=>{
 const previous=validate(first(),1),raw=first();raw.actions=[];a.throws(()=>validate(raw,2,previous),/item_disposition/);
 raw.actions=[...first().actions,...first().actions];a.throws(()=>validate(raw,2,previous),/duplicate_item/);
 const edit=first();edit.actions[0].owner='小李';edit.changes=[{itemId:'action1',action:'keep',targetIds:['action1']}];a.throws(()=>validate(edit,2,previous),/kept_item_changed/);
 edit.changes[0]={itemId:'action1',action:'update',targetIds:['action1'],reason:'changed'};a.throws(()=>validate(edit,2,previous),/new_evidence/);
 edit.actions[0].evidence=[ref(1)];a.throws(()=>validate(edit,2,previous),/old_evidence/);
});
test('references bind recording, version, segment, Unicode range and quote',()=>{
 for(const patch of [{recordingId:'foreign'},{versionId:'wrong'},{segmentId:'missing'},{start:-1},{end:100},{quote:'invented'}]){const raw=first();Object.assign(raw.actions[0].evidence[0],patch);a.throws(()=>validate(raw,1),/evidence/)}
 const map=new Map([['emoji',{versionId:'v',segments:[{id:'s',text:'确认😀中文'}],durationSeconds:20,timeTrust:'trusted',recordedAt:1796000000}]]),raw=first();raw.actions[0].evidence=[{recordingId:'emoji',versionId:'v',segmentId:'s',start:2,end:5,quote:'😀中文'}];const snap={...snapshot(1),members:[{recordingId:'emoji',transcriptVersion:'v'}]};a.equal(validateCollectionMinutes(raw,{snapshot:snap,transcripts:map}).actions[0].evidence[0].quote,'😀中文');
});
test('merge and supersede require a destination and preserve prior evidence for every old item',()=>{
 const one=first();one.actions.push({...one.actions[0],itemId:'action2'});const previous=validate(one,1),next=first();next.actions[0].itemId='combined';next.actions[0].evidence=[ref(0),ref(1)];next.changes=['action1','action2'].map(itemId=>({itemId,action:'merge',targetIds:['combined'],reason:'合并任务'}));a.equal(validate(next,2,previous).changes.length,2);
 next.changes[1].targetIds=[];a.throws(()=>validate(next,2,previous),/item_disposition/);
});
test('legacy minutes seed stable IDs without changing their original version',()=>{
 const raw=first();delete raw.actions[0].itemId;delete raw.actions[0].evidence[0].recordingId;delete raw.changes;const original=JSON.stringify(raw);
 const seeded=seedCollectionMinutes(raw,{recordingId:'r0',transcript:transcripts.get('r0'),snapshot:snapshot(1),machineVersion:2});
 a.equal(seedCollectionMinutes(raw,{recordingId:'r0',transcript:transcripts.get('r0'),snapshot:snapshot(1),machineVersion:2}).actions[0].itemId,seeded.actions[0].itemId);a.equal(JSON.stringify(raw),original);a.equal(seeded.actions[0].evidence[0].recordingId,'r0');
});
test('cumulative prompt limit counts Unicode points and refuses oversized requests before sending',async()=>{
 let calls=0;const host={app:{request:async()=>{calls++;throw Error('must not send')}}};const next={recordingId:'r0',transcript:{...transcripts.get('r0'),segments:[{id:'s0',text:'😀'.repeat(200000)}]}};
 await a.rejects(()=>createCollectionMinutesAdapter(host,'key')({previous:null,next,snapshot:snapshot(1)}),/collection_input_too_large/);a.equal(calls,0);
 const short={recordingId:'r0',transcript:{...next.transcript,segments:[{id:'s0',text:''}]}};const overhead=Array.from(buildCollectionPrompt({previous:null,next:short,snapshot:snapshot(1)})).length;
 short.transcript.segments[0].text='😀'.repeat(200000-overhead);a.equal(Array.from(buildCollectionPrompt({previous:null,next:short,snapshot:snapshot(1)})).length,200000);
});
test('cumulative runtime failure and validation diagnostics remain bounded and use the common transport',async()=>{
 const failures=[];const host={app:{request:async()=>Response.json({state:'completed',text:JSON.stringify(first()),finish_reason:'length'})}};
 await a.rejects(()=>createCollectionMinutesAdapter(host,'key')({previous:null,next:{recordingId:'r0',transcript:transcripts.get('r0')},snapshot:snapshot(1)},{transcripts,onFailure:x=>failures.push(x)}),/incomplete/);a.equal(failures.length,1);a.equal(failures[0].request.body.includes('key'),false);
 host.app.request=async()=>new Response('x'.repeat(1024*1024+1));await a.rejects(()=>createCollectionMinutesAdapter(host,'key')({previous:null,next:{recordingId:'r0',transcript:transcripts.get('r0')},snapshot:snapshot(1)},{transcripts,onFailure:x=>failures.push(x)}),/response_too_large/);a.equal(failures[1].response.truncated,true);
});
test('optional unknown deadlines normalize like standalone minutes without weakening evidence or keep checks',()=>{
 const raw=first();raw.actions[0].due=null;const previous=validate(raw,1);a.equal(Object.hasOwn(previous.actions[0],'due'),false);
 const next=structuredClone(previous);next.actions[0].due='  ';next.changes=[{itemId:'action1',action:'keep',targetIds:['action1']}];a.equal(Object.hasOwn(validate(next,2,previous).actions[0],'due'),false);
 next.actions[0].due=42;a.throws(()=>validate(next,2,previous),/invalid_minutes/);
});

test('observed session span includes pauses while effective duration and historical input stay unchanged',()=>{
 const map=new Map([...transcripts].map(([id,t],i)=>[id,{...t,durationSeconds:20,recordedAt:1796000000+(i?440:0),endedAt:1796000000+(i?460:380)}]));
 const raw=first(),original=JSON.stringify(raw),snap=snapshot(2),snapBytes=JSON.stringify(snap);
 const minutes=validateCollectionMinutes(raw,{snapshot:snap,transcripts:map});
 a.equal(minutes.coverage.durationSeconds,40);a.equal(minutes.coverage.wallClockSeconds,460);a.equal(minutes.coverage.wallClockSource,'device');
 a.equal(JSON.stringify(raw),original);a.equal(JSON.stringify(snap),snapBytes);
 map.set('r1',{...map.get('r1'),endedAt:1796000480});a.equal(validateCollectionMinutes(raw,{snapshot:snap,transcripts:map}).coverage.wallClockSeconds,480);
 map.set('r0',{...map.get('r0'),endedAt:null});
 a.equal(validateCollectionMinutes(raw,{snapshot:snap,transcripts:map}).coverage.wallClockSource,'estimated');
 map.set('r1',{...map.get('r1'),timeTrust:'unverified'});
 const untrusted=validateCollectionMinutes(raw,{snapshot:snap,transcripts:map});a.equal(untrusted.coverage.wallClockSeconds,null);a.equal(untrusted.coverage.wallClockSource,null);
});

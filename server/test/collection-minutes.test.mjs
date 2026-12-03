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
 for(let i=0;i<requests.length;i++){const prompt=requests[i].message;for(let j=0;j<i;j++)a.equal(prompt.includes('BACKGROUND_'+j),false);a.ok(prompt.includes('BACKGROUND_'+i));a.deepEqual(Object.keys(requests[i]),['runId','message']);a.match(requests[i].runId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)}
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

const compactCall=async(previous,raw,n=2)=>{
 const host={app:{request:async()=>Response.json({state:'completed',text:JSON.stringify(raw)})}};
 return createCollectionMinutesAdapter(host,'key')({previous,next:{recordingId:'r'+(n-1),transcript:transcripts.get('r'+(n-1))},snapshot:snapshot(n)},{transcripts});
};
test('cumulative prompt excludes repeated historical evidence and server metadata without changing new source text',()=>{
 const previous=validate(first(),1);previous.changes=[{previousItem:{text:'HISTORICAL_DUPLICATE_SENTINEL'}}];
 const next={recordingId:'r1',transcript:{...transcripts.get('r1'),segments:[{id:'s0',text:'  原文\n\n不合并  '},{id:'s1',text:'继续。'}]}};
 const prompt=buildCollectionPrompt({previous,next,snapshot:snapshot(2)}),data=JSON.parse(prompt.split('\n数据：\n')[1]);
 a.doesNotMatch(prompt,/HISTORICAL_DUPLICATE_SENTINEL/);a.doesNotMatch(prompt,/小王周五交付方案。/);
 a.deepEqual(data.previous.actions[0].evidence,[{refId:'e0'}]);
 a.deepEqual(data.next.transcript,{versionId:'v1',segments:next.transcript.segments});
 a.equal(data.previous.snapshot,undefined);a.equal(data.previous.coverage,undefined);a.equal(data.previous.meeting.duration,undefined);a.equal(data.previous.changes,undefined);
});
test('compact keep dispositions restore exact prior items without asking the model to copy their content',async()=>{
 const initial=first();initial.actions.push({...structuredClone(initial.actions[0]),itemId:'action2',text:'保留顺序'});
 const previous=validate(initial,1),before=JSON.stringify(previous),raw={...first(),actions:[],changes:previous.actions.map(x=>({itemId:x.itemId,action:'keep',targetIds:[x.itemId]}))};
 const result=await compactCall(previous,raw);
 a.deepEqual(result.actions,previous.actions);a.equal(result.changes.length,2);a.deepEqual(result.changes[0].previousItem,previous.actions[0]);
 a.equal(JSON.stringify(previous),before);a.equal(result.coverage.coveredCount,2);
});
test('compact old references expand to exact evidence and modified/new entries still require new material',async()=>{
 const previous=validate(first(),1),raw=first();raw.actions[0].owner='小李';raw.actions[0].evidence=[{refId:'e0'},{recordingId:'r1',versionId:'v1',segmentId:'s0'}];
 raw.changes=[{itemId:'action1',action:'update',targetIds:['action1'],reason:'更换负责人'}];
 const result=await compactCall(previous,raw);a.deepEqual(result.actions[0].evidence,[ref(0),ref(1)]);a.equal(result.actions[0].owner,'小李');
 raw.actions[0].evidence=[{refId:'e0'}];await a.rejects(()=>compactCall(previous,raw),/modified_item_missing_new_evidence/);
 raw.actions[0].evidence=[{recordingId:'r1',versionId:'v1',segmentId:'s0'}];a.throws(()=>validate(raw,2,previous),/modified_item_missing_old_evidence/);
 const inherited=await compactCall(previous,raw);a.deepEqual(inherited.actions[0].evidence,[ref(1),ref(0)]);
});
test('compact hydration rejects unknown/mixed references and cannot conceal changed or misplaced kept items',async()=>{
 const previous=validate(first(),1),raw=first();raw.changes=[{itemId:'action1',action:'keep',targetIds:['action1']}];
 for(const reference of [{refId:'missing'},{refId:'e0',quote:'spoofed'},{refId:'e0',recordingId:'r1'},{refId:0}]){raw.actions[0].evidence=[reference];await a.rejects(()=>compactCall(previous,raw),/invalid_evidence_format/)}
 raw.actions[0].evidence=[{refId:'e0'}];raw.actions[0].text='偷偷修改';await a.rejects(()=>compactCall(previous,raw),/kept_item_changed/);
 raw.actions[0].text=previous.actions[0].text;raw.decisions=raw.actions;raw.actions=[];await a.rejects(()=>compactCall(previous,raw),/kept_item_changed/);
 raw.decisions=[];raw.changes=[];await a.rejects(()=>compactCall(previous,raw),/invalid_item_disposition/);
 raw.changes=[{itemId:'action1',action:'keep',targetIds:['action1']},{itemId:'action1',action:'keep',targetIds:['action1']}];await a.rejects(()=>compactCall(previous,raw),/invalid_item_disposition/);
});
test('compact output preserves kept item order around updated items and appends new items',async()=>{
 const initial=first();initial.actions=Array.from({length:3},(_,i)=>({...structuredClone(initial.actions[0]),itemId:'a'+i,text:'任务'+i}));
 const previous=validate(initial,1),raw=first();raw.actions=[{...structuredClone(initial.actions[1]),owner:'小李',evidence:[{refId:'e0'},ref(1)]},{itemId:'new',text:'新任务',evidence:[ref(1)]}];
 raw.changes=initial.actions.map((x,i)=>({itemId:x.itemId,action:i===1?'update':'keep',targetIds:[x.itemId],...(i===1?{reason:'负责人调整'}:{})}));
 const result=await compactCall(previous,raw);a.deepEqual(result.actions.map(x=>x.itemId),['a0','a1','a2','new']);
});

test('compact merge preserves each source item evidence and its audit snapshot',async()=>{
 const initial=first();const background={recordingId:'r0',versionId:'v0',segmentId:'background',start:0,end:12,quote:'BACKGROUND_0'};
 initial.actions.push({...structuredClone(initial.actions[0]),itemId:'action2',text:'另一个任务',evidence:[background]});
 const previous=validate(initial,1),raw=first();raw.actions=[{itemId:'combined',text:'合并任务',owner:'小李',priority:'高',evidence:[{refId:'e0'},{refId:'e1'},ref(1)]}];
 raw.changes=previous.actions.map(({itemId})=>({itemId,action:'merge',targetIds:['combined'],reason:'合并处理'}));
 const result=await compactCall(previous,raw);a.deepEqual(result.actions[0].evidence,[ref(0),background,ref(1)]);
 a.deepEqual(result.changes.map(x=>x.previousItem),previous.actions);
 raw.actions[0].evidence=[ref(1)];a.throws(()=>validate(raw,2,previous),/modified_item_missing_old_evidence/);
 const inherited=await compactCall(previous,raw);a.deepEqual(inherited.actions[0].evidence,[ref(1),ref(0),background]);a.deepEqual(inherited.changes.map(x=>x.previousItem),previous.actions);
});
test('expanded compact references still validate source versions and exact quoted Unicode ranges',async()=>{
 const initial=first();initial.actions[0].evidence[0]={...ref(0),start:2,end:4,quote:Array.from(text[0]).slice(2,4).join('')};
 const previous=validate(initial,1),raw=first();raw.actions[0].evidence=[{refId:'e0'},ref(1)];raw.actions[0].owner='小李';raw.changes=[{itemId:'action1',action:'update',targetIds:['action1'],reason:'本段明确'}];
 const result=await compactCall(previous,raw);a.deepEqual(result.actions[0].evidence[0],previous.actions[0].evidence[0]);
 const broken=structuredClone(previous);broken.actions[0].evidence[0].quote='篡改';await a.rejects(()=>compactCall(broken,raw),/invalid_evidence_quote/);
 broken.actions[0].evidence[0]=previous.actions[0].evidence[0];broken.snapshot.members[0].transcriptVersion='wrong';await a.rejects(()=>compactCall(broken,raw),/invalid_previous_snapshot/);
});
test('first compact round rejects history handles and later round resolves handles from only its own previous revision',async()=>{
 const raw=first();raw.actions[0].evidence=[{refId:'e0'}];await a.rejects(()=>compactCall(null,raw,1),/invalid_evidence_format/);
 const one=validate(first(),1),second=first();second.actions[0].evidence=[{refId:'e0'},ref(1)];second.changes=[{itemId:'action1',action:'update',targetIds:['action1'],reason:'增加新依据'}];
 const previous=await compactCall(one,second),third=first();third.actions[0].evidence=[{refId:'e0'},{refId:'e1'},ref(2)];third.changes=second.changes;
 const result=await compactCall(previous,third,3);a.deepEqual(result.actions[0].evidence,[ref(0),ref(1),ref(2)]);
 third.actions[0].evidence[1]={refId:'e2'};await a.rejects(()=>compactCall(previous,third,3),/invalid_evidence_format/);
});


test('automatic evidence inheritance never repairs invalid references or invents dispositions and targets',async()=>{
 const previous=validate(first(),1),base=first();base.actions[0].owner='小李';base.actions[0].evidence=[ref(1)];base.changes=[{itemId:'action1',action:'update',targetIds:['action1'],reason:'更换负责人'}];
 for(const invalidRef of [{...ref(0),quote:'伪造'},null,{refId:'unknown'},{...ref(1),versionId:'wrong'}]){
  const raw=structuredClone(base);raw.actions[0].evidence.push(invalidRef);await a.rejects(()=>compactCall(previous,raw),/invalid_evidence/);
 }
 const absentNew=structuredClone(base);absentNew.actions[0].evidence=[];await a.rejects(()=>compactCall(previous,absentNew),/modified_item_missing_new_evidence/);
 for(const changes of [[],[...base.changes,...base.changes],[{...base.changes[0],targetIds:['missing']}],[{...base.changes[0],reason:''}],[{...base.changes[0],itemId:'unknown'}]]){
  const raw=structuredClone(base);raw.changes=changes;await a.rejects(()=>compactCall(previous,raw),/invalid_item_disposition/);
 }
 const wrongSection=structuredClone(base);wrongSection.decisions=wrongSection.actions;wrongSection.actions=[];await a.rejects(()=>compactCall(previous,wrongSection),/invalid_item_disposition/);
 const wrongUpdate=structuredClone(base);wrongUpdate.actions[0].itemId='new';wrongUpdate.changes[0].targetIds=['new'];await a.rejects(()=>compactCall(previous,wrongUpdate),/invalid_item_disposition/);
 const changedKeep=structuredClone(base);changedKeep.changes[0].action='keep';await a.rejects(()=>compactCall(previous,changedKeep),/kept_item_changed/);
});
test('supersede inheritance preserves old provenance for every explicit destination without reusing the old ID',async()=>{
 const previous=validate(first(),1),raw=first();raw.actions=[{itemId:'replacement1',text:'改做验证',evidence:[ref(1)]},{itemId:'replacement2',text:'验证后汇报',evidence:[ref(1)]}];
 raw.changes=[{itemId:'action1',action:'supersede',targetIds:['replacement1','replacement2'],reason:'取消并替换工作'}];
 const result=await compactCall(previous,raw);for(const item of result.actions)a.deepEqual(item.evidence,[ref(1),ref(0)]);
 a.equal(result.actions.some(item=>item.itemId==='action1'),false);a.deepEqual(result.changes[0].previousItem,previous.actions[0]);
});

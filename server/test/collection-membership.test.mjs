import {test} from 'node:test';import {strict as a} from 'node:assert';import {collectionFixture,addAudioSource} from './collection-fixtures.mjs';import {MeetingStore} from '../src/store.mjs';
const on=s=>s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
const ids=(s,id)=>s.collections.members(id).map(x=>x.id);
test('late A after B keeps earliest-created collection identity and duplicate reconcile is inert',t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const b=addSource('b',{start:1796000100});s.collections.reconcileOwner('device');addSource('a');s.collections.reconcileOwner('device');
 a.equal(s.collections.forRecording('a').id,b.id);a.deepEqual(ids(s,b.id),['a','b']);const before=s.db.prepare('SELECT count(*) n FROM collection_events').get().n;
 a.deepEqual(s.collections.reconcileOwner('device').affectedCollectionIds,[]);a.equal(s.db.prepare('SELECT count(*) n FROM collection_events').get().n,before);
});
test('bridge retires later ID and ambiguity splits at original anchor',t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const first=addSource('a');const last=addSource('c',{start:1796000700});s.collections.reconcileOwner('device');
 addSource('b',{start:1796000350});s.collections.reconcileOwner('device');a.deepEqual(ids(s,first.id),['a','b','c']);a.equal(s.collections.get(last.id).merged_into,first.id);
 addSource('conflict',{start:1796000350});s.collections.reconcileOwner('device');a.equal(s.collections.forRecording('a').id,first.id);a.equal(ids(s,first.id).length,1);a.notEqual(s.collections.forRecording('c').id,first.id);
});
test('manual split keeps anchor and cannot be automatically undone; preview is fenced',t=>{
 const {store:s,addSource,path}=collectionFixture(t);on(s);const b=addSource('b',{start:1796000100});addSource('a');s.collections.reconcileOwner('device');
 const change={type:'split',collectionId:b.id,groups:[['a'],['b']]},preview=s.collections.previewMembership(change);
 s.collections.applyMembership(change,preview.expectedEpochs);a.equal(s.collections.forRecording('b').id,b.id);a.notEqual(s.collections.forRecording('a').id,b.id);
 a.throws(()=>s.collections.applyMembership(change,preview.expectedEpochs),/conflict/);
 addSource('c',{start:1796000200});s.collections.reconcileOwner('device');a.equal(ids(s,b.id).length,1);
 const second=new MeetingStore(path);t.after(()=>second.close());a.deepEqual(second.collections.reconcileOwner('device').affectedCollectionIds,[]);
});
test('merge requires complete same-owner groups and preserves data; dissolve protects singleton boundaries',t=>{
 const {store:s,addSource}=collectionFixture(t);const first=addSource('a');addSource('b',{trust:'unverified'});addSource('other',{owner:'other'});
 a.throws(()=>s.collections.previewMembership({type:'merge',recordingIds:['a','other']}),/owner/);
 const change={type:'merge',recordingIds:['b','a']},p=s.collections.previewMembership(change);s.collections.applyMembership(change,p.expectedEpochs);a.deepEqual(ids(s,first.id),['b','a']);
 a.equal(s.db.prepare('SELECT count(*) n FROM chunks').get().n,3);
 const dissolve={type:'dissolve',collectionId:first.id},d=s.collections.previewMembership(dissolve);s.collections.applyMembership(dissolve,d.expectedEpochs);a.equal(ids(s,first.id).length,1);
 a.equal(s.collections.forRecording('a').manual_managed,1);a.equal(s.collections.forRecording('b').manual_managed,1);
});
test('legacy acceptance does not trigger automatic grouping and conflicting writer cannot apply stale preview',t=>{
 const {store:s,addSource,path}=collectionFixture(t);addSource('a');addSource('b');a.deepEqual(s.collections.reconcileOwner('device').affectedCollectionIds,[]);
 const change={type:'merge',recordingIds:['a','b']},p=s.collections.previewMembership(change),other=new MeetingStore(path);t.after(()=>other.close());other.collections.applyMembership(change,p.expectedEpochs);
 a.throws(()=>s.collections.applyMembership(change,p.expectedEpochs),/conflict/);
});
test('new next-day source does not regroup unrelated legacy pairs',t=>{
 const {store:s,addSource}=collectionFixture(t);const a0=addSource('a'),b=addSource('b',{start:1796000060});on(s);addSource('z',{start:1796086400});s.collections.reconcileOwner('device');
 a.deepEqual(ids(s,a0.id),['a']);a.deepEqual(ids(s,b.id),['b']);a.equal(s.db.prepare('SELECT count(*) n FROM collection_events').get().n,0);
});

test('paused sources expose the same observed intervals in grouping, preview and member detail',t=>{
 const {store:s}=collectionFixture(t);on(s);const S=1796000000;
 const b=addAudioSource(s,'B',{start:S+440,duration:20,endedAt:S+460});s.collections.setDuration('B',20);s.collections.reconcileOwner('device');
 addAudioSource(s,'A',{start:S,duration:20,endedAt:S+380});s.collections.setDuration('A',20);s.collections.reconcileOwner('device');
 a.deepEqual(ids(s,b.id),['A','B']);
 const detail=s.collections.detail(b.id),preview=s.collections.previewMembership({type:'merge',recordingIds:['A','B']});
 for(const members of [detail.members,preview.members]){
  a.equal(members[0].endedAt,S+380);a.deepEqual(members[0].interval,{start:S,end:S+380,source:'device'});
  a.equal(members[1].interval.start-members[0].interval.end,60);
 }
 const basis=JSON.parse(s.collections.get(b.id).grouping_basis);a.equal(basis.rule,'trusted-gap-v2');a.equal(basis.records[0].ended_at,S+380);a.equal(basis.records[0].interval.source,'device');
});

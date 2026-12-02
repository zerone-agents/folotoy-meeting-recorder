import {test} from 'node:test';
import {strict as a} from 'node:assert';
import {collectionFixture,addAudioSource} from './collection-fixtures.mjs';
import {processOne} from '../src/worker.mjs';
import {processCollectionOne} from '../src/collections/worker.mjs';
import {createMeetingRouter} from '../src/routes.mjs';

const auth={authorization:'Bearer admin-token'};
const asr=async()=> '确认下周一交付。';
const collectionMinutes=async()=>({meeting:{topic:'项目推进'},summary:'下周一交付',discussion:[],decisions:[],actions:[],openQuestions:[],changes:[]});
const on=s=>s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
async function page(app,state){const r=await app.request('/admin/collections?state='+state,{headers:auth});a.equal(r.status,200);return r.json()}

test('completed cumulative coverage supersedes a legacy standalone minutes failure in list and filters',async t=>{
 const {store:s}=collectionFixture(t);
 addAudioSource(s,'a');await processOne(s,'a','queued',{asr});
 const failed=s.claim('a','minutes_queued');a.ok(failed);s.retry(failed,'minutes_provider_failed',1);
 a.equal(s.adminGet('a').state,'failed');
 on(s);addAudioSource(s,'b',{start:1796000061});await processOne(s,'b','queued',{asr});
 const id=s.collections.forRecording('a').id;
 await processCollectionOne(s,id,{collectionMinutes});await processCollectionOne(s,id,{collectionMinutes});
 a.equal(s.collections.detail(id).coveredCount,2);a.equal(s.collections.detail(id).members.length,2);
 const app=createMeetingRouter(s,{adminToken:'admin-token'}),all=await page(app,'all');
 a.equal(all.meetings.find(c=>c.id===id).state,'completed');
 a.equal((await page(app,'completed')).total,1);
 a.equal((await page(app,'failed')).total,0);
 a.equal(s.adminGet('a').state,'failed','keep the original standalone status truthful');
});

test('a true ASR failure remains failed even with a valid earlier cumulative prefix',async t=>{
 const {store:s}=collectionFixture(t);on(s);
 addAudioSource(s,'a');await processOne(s,'a','queued',{asr});const id=s.collections.forRecording('a').id;
 await processCollectionOne(s,id,{collectionMinutes});
 addAudioSource(s,'b',{start:1796000061});s.collections.setDuration('b',1);s.collections.reconcileOwner('device');
 const failed=s.claim('b','queued');a.ok(failed);s.retry(failed,'asr_failed',1);
 await processCollectionOne(s,id,{collectionMinutes});
 const app=createMeetingRouter(s,{adminToken:'admin-token'});
 a.equal((await page(app,'failed')).meetings[0].id,id);
 a.equal((await page(app,'completed')).total,0);
 a.equal(s.collections.detail(id).coveredCount,1);
});

test('a standalone minutes failure remains failed until cumulative processing replaces it',async t=>{
 const {store:s}=collectionFixture(t);addAudioSource(s,'a');await processOne(s,'a','queued',{asr});
 s.retry(s.claim('a','minutes_queued'),'minutes_provider_failed',1);
 on(s);const app=createMeetingRouter(s,{adminToken:'admin-token'});
 a.equal((await page(app,'failed')).total,1);
 a.equal((await page(app,'processing')).total,0);
});

test('a newer cumulative version advertises safe older manual drafts in detail and version menu metadata',async t=>{
 const {store:s}=collectionFixture(t);on(s);
 addAudioSource(s,'a');await processOne(s,'a','queued',{asr});const id=s.collections.forRecording('a').id;
 await processCollectionOne(s,id,{collectionMinutes});
 s.collections.saveEdit(id,{sourceRevision:1,editRevision:0,markdown:'人工补充，不能自动外发'});
 addAudioSource(s,'b',{start:1796000061});await processOne(s,'b','queued',{asr});await processCollectionOne(s,id,{collectionMinutes});
 const app=createMeetingRouter(s,{adminToken:'admin-token'});
 const result=await app.request('/admin/collections/'+id,{headers:auth});a.equal(result.status,200);
 const detail=await result.json();
 a.equal(detail.revision,2);a.equal(detail.edited,false);
 a.doesNotMatch(detail.minutesMarkdown,/人工补充/);
 a.deepEqual(detail.olderEditedVersions,[{revision:1,coveredCount:1,editRevision:1}]);
 a.equal(detail.versions.find(v=>v.revision===1).edited,true);
 a.equal(detail.versions.find(v=>v.revision===2).edited,false);
 a.equal(s.collections.detail(id,{revision:1}).minutesMarkdown,'人工补充，不能自动外发');
 s.adminDelete('a');await processCollectionOne(s,id,{collectionMinutes});
 const rebuilt=s.collections.detail(id);
 a.deepEqual(rebuilt.olderEditedVersions,[],'revoked drafts must never be advertised');
 a.ok(rebuilt.versions.filter(v=>v.state!=='valid').every(v=>!v.edited));
});

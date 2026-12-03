import {test} from 'node:test';
import {strict as a} from 'node:assert';
import {collectionFixture} from './collection-fixtures.mjs';
import {createMeetingRouter} from '../src/routes.mjs';
const headers={authorization:'Bearer admin-token'};
function setup(t,options={}){
 const {store:s,addSource}=collectionFixture(t,options);
 s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
 const source=id=>({state:'transcribed',start:1796000000,transcript:{versionId:'v_'+id,segments:[{id:'s0',text:'private original'}],durationSeconds:60}});
 const c=addSource('a',source('a'));s.tx(()=>s.collections.queueInTx(c.id));
 return {s,addSource,source,id:c.id,app:createMeetingRouter(s,{adminToken:'admin-token'})};
}
const path=id=>'/admin/collections/'+id+'/minutes-failure';
test('admin can read the latest bounded collection failure after a retry, without exposing it publicly',async t=>{
 const {s,id,app}=setup(t);let lease=s.collections.claim(id);
 const first={event:'minutes_runtime_failure',error:'provider_timeout',request:{body:'first private request'},response:null};
 a.equal(s.collections.saveFailure(lease,first),true);s.collections.retry(lease,'provider_timeout');
 a.equal((await app.request(path(id))).status,401);
 a.equal((await app.request(path(id),{headers:{authorization:'Bearer wrong-token'}})).status,401);
 const response=await app.request(path(id),{headers});a.equal(response.status,200);a.equal(response.headers.get('cache-control'),'no-store');
 a.deepEqual(await response.json(),{generation:lease.generation,inputHash:lease.inputHash,failure:first});
 s.db.exec('UPDATE collection_jobs SET retry_at=0');lease=s.collections.claim(id);
 const latest={event:'minutes_runtime_failure',error:'minutes_invalid_json',response:{status:200,body:'incomplete response'}};
 s.collections.saveFailure(lease,latest);s.collections.retry(lease,'minutes_invalid_json');
 const result=await (await app.request(path(id),{headers})).json();a.equal(result.generation,lease.generation);a.deepEqual(result.failure,latest);
 a.equal((await app.request(path('missing'),{headers})).status,404);
});
test('collection diagnostic read checks historical input dependencies as well as current membership',async t=>{
 const {s,id,app,addSource,source}=setup(t);addSource('b',{...source('b'),start:1796000060});s.collections.reconcileOwner('device');
 let lease=s.collections.claim(id);s.collections.publish(lease,{snapshot:lease.snapshot,minutes:{summary:'summary',discussion:[],decisions:[],actions:[],openQuestions:[],changes:[]}});
 lease=s.collections.claim(id);a.equal(lease.snapshot.members.length,2);s.collections.saveFailure(lease,{request:{body:'private A and B'}});s.collections.retry(lease,'provider_timeout');
 const change={type:'split',collectionId:id,groups:[['a'],['b']]},preview=s.collections.previewMembership(change);s.collections.applyMembership(change,preview.expectedEpochs);
 a.equal((await app.request(path(id),{headers})).status,200);
 // Simulate a deletion boundary before cleanup. The removed dependency must not leak.
 s.db.prepare("UPDATE meetings SET state='deleting' WHERE id='b'").run();
 a.equal((await app.request(path(id),{headers})).status,404);
});
test('read after retention expiry clears diagnostics and returns no content',async t=>{
 const {s,id,app}=setup(t,{retentionSeconds:60}),lease=s.collections.claim(id);
 s.collections.saveFailure(lease,{request:{body:'expired private data'}});s.collections.retry(lease,'provider_timeout');
 s.db.exec("UPDATE meetings SET retention_started_at=unixepoch()-61,retention_basis='coverage'");
 a.equal((await app.request(path(id),{headers})).status,404);
 a.equal(s.db.prepare('SELECT count(*) n FROM collection_diagnostics').get().n,0);
});
test('successful publication clears failure bodies and inactive collections are unreadable',async t=>{
 const {s,id,app}=setup(t),lease=s.collections.claim(id);s.collections.saveFailure(lease,{request:{body:'private'}});
 s.collections.publish(lease,{snapshot:lease.snapshot,minutes:{summary:'summary',discussion:[],decisions:[],actions:[],openQuestions:[],changes:[]}});
 const response=await app.request(path(id),{headers});a.equal(response.status,200);a.deepEqual(await response.json(),{failure:null});
 s.db.prepare("UPDATE collections SET lifecycle='merged' WHERE id=?").run(id);
 a.equal((await app.request(path(id),{headers})).status,404);
});

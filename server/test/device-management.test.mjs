import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {MeetingStore} from '../src/store.mjs';
import {createMeetingRouter} from '../src/routes.mjs';
import {sampleOgg} from './fixtures.mjs';

const digest=data=>createHash('sha256').update(data).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const issue='/admin/device-issuances/op';
function setup(t){
 const store=new MeetingStore(':memory:');
 t.after(()=>store.close());
 const adminToken=secret(),token=secret(),credentialId=digest(token);
 const app=createMeetingRouter(store,{adminToken});
 const other=createMeetingRouter(store,{adminToken,adminId:'second'});
 const request=(path,body,bearer=adminToken,router=app)=>router.request(path,{
  headers:{authorization:'Bearer '+bearer},method:body?'PUT':'GET',body:body?JSON.stringify(body):undefined
 });
 return {store,request,other,token,credentialId,app,adminToken};
}

test('issuanceReplay',async t=>{
 const {store,request,other,token,credentialId}=setup(t);
 const body={id:'d',token},expected={id:'d',credentialId,revoked:false};
 assert.equal((await request('/admin/device-capabilities')).status,200);
 assert.equal((await request(issue,body)).status,200);
 for(const res of [await request(issue,body),await request(issue)]){
  assert.equal(res.headers.get('cache-control'),'no-store');
  assert.deepEqual(await res.json(),expected);
 }
 assert.deepEqual(await (await request('/device/identity',null,token)).json(),
  {deviceId:'d',credentialId,capabilities:{upload:true}});
 assert.equal((await request(issue,body,token)).status,404);
 assert.equal((await request('/device/identity')).status,404);
 assert.equal((await request(issue,body,undefined,other)).status,409);
 assert.equal((await request(issue,null,undefined,other)).status,409);
 for(const b of [{id:'e',token},{id:'d',token:secret()}]) {
  assert.equal((await request(issue,b)).status,409);
  assert.equal((await request(issue+'2',b)).status,409);
 }
 store.revokeDevice('d',credentialId,'r');
 store.registerDevice('d',secret());
 for(const res of [await request(issue,body),await request('/admin/device-credentials/'+credentialId)])
  assert.deepEqual(await res.json(),{...expected,revoked:true});
 assert.equal(store.authenticate(token),null);
});

test('cancelAfterRevoke',async t=>{
 const {store,request,token,credentialId,other}=setup(t);
 store.registerDevice('d',token);
 const b=sampleOgg(),manifest={count:1,bytes:b.length,digest:digest(b),reason:'user'};
 for(const id of ['open','done','gone','foreign']){
  const owner=id==='foreign'?'e':'d';
  store.create(owner,id);
  store.put(owner,id,0,b,digest(b));
 }
 store.finalize('d','done',manifest);
 store.adminBeginDelete('gone');
 const cancel=(uploadId,op=uploadId,deviceId='d',bearer,router)=>request('/admin/upload-cancellations/'+op,
  {deviceId,credentialId,uploadId},bearer,router);
 assert.equal((await cancel('open','open','d',token)).status,404);
 store.revokeDevice('d',credentialId,'r');
 assert.equal((await cancel('open','open','d',token)).status,401);
 assert.equal((await cancel('foreign')).status,409);
 assert.equal((await cancel('foreign','foreign','e')).status,409);
 assert.equal(store.list('e','foreign').chunks.length,1);
 for(const id of ['open','future','open']){
  const result=await (await cancel(id)).json();
  assert.equal(result.state,'cancelled');
  assert.throws(()=>store.create('d',id),/conflict/);
 }
 assert.equal(store.db.prepare("SELECT COUNT(*) n FROM chunks WHERE meeting_id='open'").get().n,0);
 assert.throws(()=>store.finalize('d','open',manifest));
 assert.equal((await cancel('done','open')).status,409);
 assert.equal((await cancel('open','open','d',undefined,other)).status,409);
 const result=await (await cancel('done')).json();
 assert.equal(result.state,'committed');
 assert.equal(result.manifest.digest,manifest.digest);
 assert.equal(store.list('d','done').committed,true);
 assert.equal((await cancel('gone')).status,409);
 assert.equal(store.db.prepare("SELECT COUNT(*) n FROM device_operations WHERE kind='cancel' AND operation_id='gone'").get().n,0);
 assert.equal(store.db.prepare("SELECT COUNT(*) n FROM chunks WHERE meeting_id='gone'").get().n,1);
 store.finishDelete('gone');
 assert.equal((await (await cancel('gone')).json()).state,'deleted');
});

test('operation write failure rolls back registration and cancellation',async t=>{
 const {store,request,token,credentialId}=setup(t);
 store.db.exec("CREATE TRIGGER fail_operation BEFORE INSERT ON device_operations BEGIN SELECT RAISE(ABORT,'test'); END");
 assert.equal((await request(issue,{id:'d',token})).status,500);
 assert.equal(store.authenticate(token),null);
 store.registerDevice('d',token);
 const b=sampleOgg();
 store.create('d','open');
 store.put('d','open',0,b,digest(b));
 const res=await request('/admin/upload-cancellations/op',{deviceId:'d',credentialId,uploadId:'open'});
 assert.equal(res.status,500);
 assert.equal(store.list('d','open').chunks.length,1);
});

test('concurrent finalization and admin cancellation agree on one outcome',async t=>{
 const {store,request,token,credentialId,app}=setup(t);
 store.registerDevice('d',token);
 const b=sampleOgg();
 const body=JSON.stringify({count:1,bytes:b.length,digest:digest(b),reason:'user'});
 for(const id of ['one','two']){
  store.create('d',id);
  store.put('d',id,0,b,digest(b));
  const finish=()=>app.request('/meetings/'+id+'/finalize',{method:'POST',headers:{authorization:'Bearer '+token},body});
  const cancel=()=>request('/admin/upload-cancellations/'+id,{deviceId:'d',credentialId,uploadId:id});
  const [confirm,cleanup]=id==='one'?await Promise.all([finish(),cancel()]):(await Promise.all([cancel(),finish()])).reverse();
  const result=await cleanup.json();
  assert.deepEqual(await (await cancel()).json(),result);
  if(result.state==='committed'){
   assert.equal(confirm.status,200);
   assert.deepEqual((await confirm.json()).manifest,result.manifest);
  }else{
   assert.equal(result.state,'cancelled');
   assert.equal(confirm.status,409);
   assert.throws(()=>store.create('d',id),/conflict/);
  }
 }
});

test('legacy registration and credentials remain compatible',async t=>{
 const {app,adminToken,request}=setup(t);
 const res=await app.request('/devices',{method:'POST',headers:{authorization:'Bearer '+adminToken},body:JSON.stringify({id:'old'})});
 assert.equal(res.status,201);
 const {token,credentialId}=await res.json();
 assert.equal((await (await request('/device/identity',null,token)).json()).credentialId,credentialId);
 assert.deepEqual(await (await request('/admin/device-credentials/'+credentialId)).json(),{id:'old',credentialId,revoked:false});
});

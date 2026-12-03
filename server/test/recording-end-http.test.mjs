import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {serve} from '@hono/node-server';
import {Hono} from 'hono';
import {MeetingStore} from '../src/store.mjs';
import {createMeetingRouter} from '../src/routes.mjs';

const START=1796000000,END=START+380;
const DEVICE_TOKEN='end-time-http-test-device-credential',ADMIN_TOKEN='end-time-http-test-admin-credential';
const hash=data=>createHash('sha256').update(data).digest('hex');
function sampleAudio(){
 // Twenty seconds of valid SCR1 silence; session lasts 380 seconds with pause.
 const frames=1000,audio=Buffer.alloc(96+frames*4);audio.write('SCR1');audio.writeUInt32LE(frames,20);
 for(let i=0;i<frames;i++)audio.set([3,0xf8,0xff,0xfe],96+i*4);
 return audio;
}
function manifest(audio){return {count:Math.ceil(audio.length/4096),bytes:audio.length,digest:hash(audio),reason:'user',recordedAt:START,timeTrust:'trusted',endedAt:END}}
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'meeting-end-http-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return {dir,path:join(dir,'meetings.sqlite')}}
async function listener(store,{router=createMeetingRouter,dropCommit=null,legacyFixture=false}={}){
 const app=new Hono();
 if(legacyFixture)app.use('/meeting-service/*',async(c,next)=>/\/(audio|finalize)\/v2$/.test(c.req.path)?c.json({error:'not_found'},404):next());
 app.route('/meeting-service',router(store,{adminToken:ADMIN_TOKEN}));
 let dropped=false;
 const server=serve({hostname:'127.0.0.1',port:0,fetch:async(request,env)=>{
  const response=await app.fetch(request,env);
  if(!dropped&&dropCommit&&new URL(request.url).pathname===dropCommit&&response.status===200){
   dropped=true;env.outgoing.destroy(); // Durable commit succeeded; device never gets its acknowledgment.
  }
  return response;
 }});
 if(!server.listening)await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject)});
 const url=`http://127.0.0.1:${server.address().port}/meeting-service`;
 return {url,dropped:()=>dropped,close:async()=>{server.closeAllConnections();await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}};
}
function send(url,path,options={}){return fetch(url+path,{...options,headers:{authorization:`Bearer ${DEVICE_TOKEN}`,'x-meeting-protocol-version':'1',...options.headers}})}
function whole(url,id,audio,extra={}){const m=manifest(audio);return send(url,`/meetings/${id}/audio/v2`,{method:'PUT',headers:{'content-type':'application/octet-stream','content-length':String(audio.length),'x-content-sha256':m.digest,'x-meeting-end-reason':m.reason,'x-meeting-recorded-at':String(m.recordedAt),'x-meeting-time-trust':m.timeTrust,'x-meeting-ended-at':String(m.endedAt),...extra},body:audio})}
async function stageChunks(url,id,audio){
 assert.equal((await send(url,`/meetings/${id}`,{method:'POST'})).status,201);
 for(let offset=0,seq=0;offset<audio.length;offset+=4096,seq++){
  const data=audio.subarray(offset,offset+4096);
  assert.equal((await send(url,`/meetings/${id}/chunks/${seq}`,{method:'PUT',headers:{'x-content-sha256':hash(data)},body:data})).status,201);
 }
}
function finish(url,id,audio){return send(url,`/meetings/${id}/finalize/v2`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(manifest(audio))})}
function verifyBridge(t,dir,id,audio,receipt){
 const bridge=process.env.MEETING_TEST_RECEIPT_BRIDGE;
 if(!bridge){t.diagnostic('C codec gate not requested in npm test; run firmware/tests/meeting/test_end_time_http.sh for mandatory cross-language acceptance.');return}
 const expected=join(dir,`${id}-expected.json`),received=join(dir,`${id}-receipt.json`),saved=join(dir,`${id}-confirmation.bin`);
 writeFileSync(expected,JSON.stringify({id,...manifest(audio)}));writeFileSync(received,JSON.stringify(receipt));
 let result=spawnSync(bridge,[expected,received,saved],{encoding:'utf8'});assert.equal(result.status,0,result.stderr||result.stdout);
 const bytes=readFileSync(saved);assert.equal(bytes.length,148);assert.equal(bytes.toString('ascii',0,4),'MCF2');assert.equal(bytes.readBigUInt64LE(136),BigInt(END));
 // A fresh process must read and reconcile the already persisted confirmation.
 result=spawnSync(bridge,[expected,received,saved],{encoding:'utf8'});assert.equal(result.status,0,result.stderr||result.stdout);
 for(const bad of [{...receipt,manifest:{...receipt.manifest,endedAt:END+1}},{...receipt,manifest:{...receipt.manifest,endedAt:null}}]){
  writeFileSync(received,JSON.stringify(bad));result=spawnSync(bridge,[expected,received,saved],{encoding:'utf8'});assert.notEqual(result.status,0);assert.deepEqual(readFileSync(saved),bytes);
 }
 writeFileSync(received,JSON.stringify(receipt));
}

for(const mode of ['whole','chunks'])test(`real HTTP ${mode} receipt remains identical after lost ACK and service restart`,async t=>{
 const {dir,path}=fixture(t),id=mode==='whole'?'11111111-1111-4111-8111-111111111111':'22222222-2222-4222-8222-222222222222',audio=sampleAudio();
 let store=new MeetingStore(path),running;
 try{
  store.registerDevice('test-device',DEVICE_TOKEN);
  running=await listener(store,{dropCommit:`/meeting-service/meetings/${id}/${mode==='whole'?'audio':'finalize'}/v2`});
  if(mode==='chunks')await stageChunks(running.url,id,audio);
  await assert.rejects(mode==='whole'?whole(running.url,id,audio):finish(running.url,id,audio));
  assert.equal(running.dropped(),true);assert.equal(store.db.prepare('SELECT ended_at FROM meetings WHERE id=?').get(id).ended_at,END);
  await running.close();running=null;store.close();store=new MeetingStore(path);running=await listener(store);
  const response=await (mode==='whole'?whole(running.url,id,audio):finish(running.url,id,audio));assert.equal(response.status,200);
  assert.equal(response.headers.get('x-meeting-protocol-version'),'1');if(mode==='whole')assert.equal(response.headers.get('x-meeting-upload-mode'),'whole-v2');
  const receipt=await response.json();assert.equal(receipt.committed,true);assert.deepEqual(receipt.manifest,manifest(audio));
  const query=await send(running.url,`/meetings/${id}`);assert.equal(query.status,200);assert.deepEqual((await query.json()).manifest,receipt.manifest);
  const retried=await (mode==='whole'?whole(running.url,id,audio):finish(running.url,id,audio));assert.deepEqual((await retried.json()).manifest,receipt.manifest);
  const cross=await (mode==='whole'?finish(running.url,id,audio):whole(running.url,id,audio));assert.equal(cross.status,200);assert.deepEqual((await cross.json()).manifest,receipt.manifest);
  verifyBridge(t,dir,id,audio,receipt);
  const conflict=await whole(running.url,id,audio,{'x-meeting-ended-at':String(END+1)});assert.equal(conflict.status,409);assert.equal(store.db.prepare('SELECT ended_at FROM meetings WHERE id=?').get(id).ended_at,END);
  const cancelled=await send(running.url,`/meetings/${id}/cancel`,{method:'POST'});assert.equal(cancelled.status,200);assert.deepEqual((await cancelled.json()).manifest,receipt.manifest);
 }finally{if(running)await running.close();store.close()}
});

async function upgradeCase(t,{Store=MeetingStore,router=createMeetingRouter,legacyFixture=false,label}){
 const {dir,path}=fixture(t),audio=sampleAudio(),wholeId='33333333-3333-4333-8333-333333333333',chunkId='44444444-4444-4444-8444-444444444444';
 let store=new Store(path),running;
 try{
  store.registerDevice('test-device',DEVICE_TOKEN);running=await listener(store,{router,legacyFixture});
  assert.equal((await whole(running.url,wholeId,audio)).status,404);
  await stageChunks(running.url,chunkId,audio);assert.equal((await finish(running.url,chunkId,audio)).status,404);
  assert.equal(store.db.prepare('SELECT count(*) n FROM meetings WHERE digest IS NOT NULL').get().n,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM meetings WHERE id=?').get(wholeId).n,0);
  await running.close();running=null;store.close();store=new MeetingStore(path);running=await listener(store);
  for(const [id,response] of [[wholeId,await whole(running.url,wholeId,audio)],[chunkId,await finish(running.url,chunkId,audio)]]){
   assert.equal(response.status,200);const receipt=await response.json();assert.equal(receipt.manifest.endedAt,END);assert.deepEqual(receipt.manifest,manifest(audio));verifyBridge(t,dir,id,audio,receipt);
  }
  assert.equal(store.db.prepare('SELECT count(*) n FROM meetings WHERE digest IS NOT NULL').get().n,2);t.diagnostic(label);
 }finally{if(running)await running.close();store.close()}
}
test('legacy route fixture cannot commit v2; same IDs succeed after upgrade',t=>upgradeCase(t,{legacyFixture:true,label:'Frozen legacy route fixture only; actual baseline is additionally required by the shell gate.'}));
if(process.env.MEETING_TEST_LEGACY_SERVER){
 test('actual c6a0945 service rejects v2 before new service migrates and commits the same database',async t=>{
  const base=resolve(process.env.MEETING_TEST_LEGACY_SERVER),source=pathToFileURL(join(base,'src/store.mjs')).href,routes=pathToFileURL(join(base,'src/routes.mjs')).href;
  const {MeetingStore:Store}=await import(source),{createMeetingRouter:router}=await import(routes);
  await upgradeCase(t,{Store,router,label:'Actual baseline c6a0945ad10d0cb96247d4e6242b32518a03fe2e modules and old SQLite schema verified; no legacy commit.'});
 });
}

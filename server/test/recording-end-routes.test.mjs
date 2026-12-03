import {test} from 'node:test';import {strict as a} from 'node:assert';import {createHash} from 'node:crypto';
import {MeetingStore} from '../src/store.mjs';import {createMeetingRouter} from '../src/routes.mjs';
const S=1796000000,token='d'.repeat(40),other='e'.repeat(40),admin='a'.repeat(40),hash=b=>createHash('sha256').update(b).digest('hex');
function fixture(t){
 const store=new MeetingStore(':memory:');t.after(()=>store.close());store.registerDevice('d',token);store.registerDevice('e',other);const app=createMeetingRouter(store,{adminToken:admin});
 const audio=Buffer.alloc(96+1100*4);audio.write('SCR1');audio.writeUInt32LE(1100,20);for(let p=96;p<audio.length;p+=4)audio.set([3,0xf8,0xff,0xfe],p);
 const manifest={count:2,bytes:audio.length,digest:hash(audio),reason:'user',recordedAt:S,timeTrust:'trusted',endedAt:S+380};
 const headers={authorization:`Bearer ${token}`,'content-type':'application/octet-stream','content-length':String(audio.length),'x-content-sha256':manifest.digest,'x-meeting-end-reason':'user','x-meeting-recorded-at':String(S),'x-meeting-time-trust':'trusted','x-meeting-ended-at':String(S+380),'x-meeting-protocol-version':'1'};
 const call=(path,options={})=>app.request(path,{...options,headers:{authorization:`Bearer ${token}`,...options.headers}});
 const chunks=async id=>{await call('/meetings/'+id,{method:'POST'});for(let seq=0;seq<2;seq++){const data=audio.subarray(seq*4096,(seq+1)*4096);a.equal((await call(`/meetings/${id}/chunks/${seq}`,{method:'PUT',headers:{'x-content-sha256':hash(data)},body:data})).status,201)}};
 return {store,app,audio,manifest,headers,call,chunks};
}
test('v2 commits identical timing through whole and chunk uploads and receipt query/cancel',async t=>{
 const {call,audio,manifest,headers,chunks,store}=fixture(t);
 let r=await call('/meetings/whole/audio/v2',{method:'PUT',headers,body:audio});a.equal(r.status,200);a.equal(r.headers.get('x-meeting-upload-mode'),'whole-v2');a.equal(r.headers.get('x-meeting-protocol-version'),'1');a.deepEqual((await r.json()).manifest,manifest);
 await chunks('parts');r=await call('/meetings/parts/finalize/v2',{method:'POST',body:JSON.stringify(manifest)});a.equal(r.status,200);a.deepEqual((await r.json()).manifest,manifest);
 for(const id of ['whole','parts']){for(const suffix of ['', '/cancel']){r=await call('/meetings/'+id+suffix,{method:suffix?'POST':'GET'});a.deepEqual((await r.json()).manifest,manifest)}
  r=await call('/meetings/'+id+'/finalize/v2',{method:'POST',body:JSON.stringify(manifest)});a.equal(r.status,200);
  r=await call('/meetings/'+id+'/audio/v2',{method:'PUT',headers,body:audio});a.equal(r.status,200);
  r=await call('/meetings/'+id+'/finalize/v2',{method:'POST',body:JSON.stringify({...manifest,endedAt:S+381})});a.equal(r.status,409);
  a.equal(store.adminGet(id).ended_at,S+380);
 }
 const result=await (await call('/admin/meetings/whole/result',{headers:{authorization:`Bearer ${admin}`}})).json();a.equal(result.recordingTime.endedAt,S+380);
});
test('v2 rejects duplicate or malformed time metadata without durable confirmation',async t=>{
 const {call,audio,manifest,headers,chunks,store}=fixture(t);await chunks('parts');
 for(const endedAt of ['',String(S+380),false,-1,S-1,4102444801,[],{},S+17]){
  const r=await call('/meetings/parts/finalize/v2',{method:'POST',body:JSON.stringify({...manifest,endedAt})});a.equal(r.status,400);a.equal(store.list('d','parts').committed,false);
 }
 const duplicate=JSON.stringify(manifest).replace(/}$/,String.raw`,"end\u0065dAt":1796000380}`);
 a.equal((await call('/meetings/parts/finalize/v2',{method:'POST',body:duplicate})).status,400);
 for(const ended of ['',String(S+17),`${S+380}, ${S+380}`,'1e9','+1796000380','01796000380','NaN','-1','4102444801']){
  const r=await call('/meetings/whole/audio/v2',{method:'PUT',headers:{...headers,'x-meeting-ended-at':ended},body:audio});a.equal(r.status,400);a.equal(store.db.prepare("SELECT count(*) n FROM meetings WHERE id='whole'").get().n,0);
 }
 a.equal((await call('/meetings/parts/finalize/v2',{method:'POST',body:' '.repeat(8193)})).status,413);
});
test('v2 preserves device authorization, aborts, and old null-end compatibility',async t=>{
 const {call,audio,manifest,headers,chunks,store,app}=fixture(t);await chunks('parts');
 for(const suffix of ['/finalize/v2','/audio/v2']){const r=await call('/meetings/parts'+suffix,{method:suffix.includes('audio')?'PUT':'POST',headers:{...headers,authorization:`Bearer ${other}`},body:suffix.includes('audio')?audio:JSON.stringify(manifest)});a.equal(r.status,404)}
 const ctl=new AbortController(),body=new ReadableStream({start(c){c.enqueue(audio.subarray(0,1));ctl.abort()}});
 a.equal((await app.fetch(new Request('http://local/meetings/aborted/audio/v2',{method:'PUT',headers,body,signal:ctl.signal,duplex:'half'}))).status,408);a.equal(store.db.prepare("SELECT count(*) n FROM meetings WHERE id='aborted'").get().n,0);
 const legacy={...headers};delete legacy['x-meeting-ended-at'];
 for(const path of ['/meetings/old/audio','/meetings/new-null/audio/v2']){const r=await call(path,{method:'PUT',headers:legacy,body:audio});a.equal(r.status,200);a.equal((await r.json()).manifest.endedAt,null)}
 const noEnd={...manifest};delete noEnd.endedAt;a.equal((await call('/meetings/parts/finalize/v2',{method:'POST',body:JSON.stringify(noEnd)})).status,200);a.equal(store.list('d','parts').manifest.endedAt,null);
 a.equal((await call('/meetings/wrong-version/audio/v2',{method:'PUT',headers:{...headers,'x-meeting-protocol-version':'2'},body:audio})).status,400);
});
test('v1 transports reject known end and duplicate time keys without committing',async t=>{
 const {call,audio,manifest,headers,chunks,store}=fixture(t);await chunks('legacy-parts');
 for(const body of [JSON.stringify(manifest),JSON.stringify({...manifest,endedAt:null}).replace(/}$/,String.raw`,"end\u0065dAt":null}`),JSON.stringify({...manifest,endedAt:null}).replace(/}$/,String.raw`,"recorded\u0041t":1796000000}`)]){
  a.equal((await call('/meetings/legacy-parts/finalize',{method:'POST',body})).status,400);a.equal(store.list('d','legacy-parts').committed,false);
 }
 a.equal((await call('/meetings/legacy-whole/audio',{method:'PUT',headers,body:audio})).status,400);
 a.equal(store.db.prepare("SELECT count(*) n FROM meetings WHERE id='legacy-whole'").get().n,0);
 const r=await call('/meetings/legacy-parts/finalize',{method:'POST',body:JSON.stringify({...manifest,endedAt:null})});a.equal(r.status,200);a.equal((await r.json()).manifest.endedAt,null);
});
test('first upload confirmation persists validated duration before any worker runs',async t=>{
 const {call,audio,manifest,headers,chunks,store}=fixture(t);
 await call('/meetings/whole/audio/v2',{method:'PUT',headers,body:audio});await chunks('parts');await call('/meetings/parts/finalize/v2',{method:'POST',body:JSON.stringify(manifest)});
 for(const id of ['whole','parts']){
  a.equal(store.adminGet(id).state,'queued');a.equal(store.adminGet(id).duration_ms,22000);
  const member=store.collections.detail(store.collections.forRecording(id).id).members[0];a.equal(member.durationSeconds,22);a.deepEqual(member.interval,{start:S,end:S+380,source:'device'});
  const result=await (await call('/admin/meetings/'+id+'/result',{headers:{authorization:`Bearer ${admin}`}})).json();a.deepEqual(result.recordingTime.interval,member.interval);a.equal(result.recordingTime.durationSeconds,22);
 }
});
test('v2 rejects fractional seconds before binary64 rounding',async t=>{
 const {call,manifest,chunks,store}=fixture(t);await chunks('parts');
 for(const key of ['recordedAt','endedAt']){
  const body=JSON.stringify(manifest).replace('"'+key+'":'+manifest[key],'"'+key+'":'+manifest[key]+'.00000001');
  a.equal((await call('/meetings/parts/finalize/v2',{method:'POST',body})).status,400);a.equal(store.list('d','parts').committed,false);
 }
});

import {test} from 'node:test';
import {strict as a} from 'node:assert';
import {collectionFixture} from './collection-fixtures.mjs';
import {processCollectionOne} from '../src/collections/worker.mjs';
import {processOne} from '../src/worker.mjs';
import {createCollectionMinutesAdapter} from '../src/collections/minutes.mjs';
import {createRuntimeMinutes} from '../src/runtime-minutes.mjs';
import {requestRuntimeMinutes} from '../src/runtime-request.mjs';

const transcript={versionId:'v-timeout',segments:[{id:'s0',text:'测试任务。'}]};
const key='runtime-credential-must-not-be-captured';
const pendingHost=()=>({app:{request:async()=>new Promise(()=>{})}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('collection timeout captures once per attempt before worker retry invalidates its lease',{timeout:1000},async t=>{
 const {store:s,addSource}=collectionFixture(t);
 s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
 const c=addSource('r-timeout',{state:'transcribed',transcript});s.collections.queueInTx(c.id);
 const adapter=createCollectionMinutesAdapter(pendingHost(),key);
 const originalRetry=s.collections.retry.bind(s.collections);let retryCalls=0;
 s.collections.retry=(lease,code)=>{
  const rows=s.db.prepare('SELECT data FROM collection_diagnostics WHERE collection_id=? AND generation=?').all(c.id,lease.generation);
  a.equal(rows.length,1,'timeout evidence must exist while the lease is still current');
  const record=JSON.parse(rows[0].data);a.equal(record.error,'provider_timeout');a.equal(record.response,null);a.equal(JSON.stringify(record).includes(key),false);
  retryCalls++;return originalRetry(lease,code);
 };
 for(let n=1;n<=3;n++){
  await processCollectionOne(s,c.id,{collectionMinutes:adapter,requestTimeoutMs:20});
  const job=s.db.prepare('SELECT state,attempts,last_error FROM collection_jobs WHERE collection_id=?').get(c.id);
  a.equal(job.attempts,n);a.equal(job.last_error,'provider_timeout');a.equal(job.state,n===3?'failed':'queued');
  a.equal(s.db.prepare('SELECT count(*) n FROM collection_diagnostics WHERE collection_id=?').get(c.id).n,n);
  s.db.prepare('UPDATE collection_jobs SET retry_at=0 WHERE collection_id=?').run(c.id);
 }
 a.equal(retryCalls,3);
});

test('standalone minutes timeout retains the exchange before the recording lease is released',{timeout:1000},async t=>{
 const {store:s,addSource}=collectionFixture(t);addSource('standalone-timeout',{state:'minutes_queued',transcript});
 const originalRetry=s.retry.bind(s);let savedBeforeRetry=false;
 s.retry=(lease,code)=>{savedBeforeRetry=Boolean(s.adminMinutesFailure(lease.id));return originalRetry(lease,code)};
 await processOne(s,'standalone-timeout','minutes_queued',{minutes:createRuntimeMinutes(pendingHost(),key),requestTimeoutMs:20});
 a.equal(savedBeforeRetry,true);const failure=s.adminMinutesFailure('standalone-timeout');a.equal(failure.error,'provider_timeout');a.equal(failure.response,null);a.equal(JSON.stringify(failure).includes(key),false);
});

test('timeout saves received response prefix, cancels its body and never captures credentials',{timeout:1000},async()=>{
 const abort=new AbortController(),failures=[];let cancelled=false;
 const prefix='{"state":"running","private":"partial response';
 const stream=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(prefix))},cancel(){cancelled=true}});
 const host={app:{request:async()=>new Response(stream,{status:200})}};
 const work=requestRuntimeMinutes(host,{runtimeKey:key,prompt:'private request',signal:abort.signal,onFailure:r=>failures.push(r)});
 await tick();abort.abort(Error('provider_timeout'));await a.rejects(work,/provider_timeout/);
 a.equal(failures.length,1);a.deepEqual(failures[0].response,{status:200,body:prefix,incomplete:true});a.equal(cancelled,true);a.equal(JSON.stringify(failures).includes(key),false);
});

test('ignored abort rejects promptly and late successful response cannot validate or capture twice',{timeout:1000},async()=>{
 const abort=new AbortController(),failures=[];let respond,validations=0,cancelled=false;
 const host={app:{request:()=>new Promise(resolve=>{respond=resolve})}};
 const work=requestRuntimeMinutes(host,{runtimeKey:key,prompt:'request',signal:abort.signal,onFailure:r=>failures.push(r),validate:v=>{validations++;return v}});
 abort.abort(Error('provider_timeout'));
 const deadline=setTimeout(()=>respond(Response.json({state:'completed',text:'{}'})),500);
 try{await a.rejects(work,/provider_timeout/)}finally{clearTimeout(deadline)}
 a.equal(failures.length,1);a.equal(failures[0].response,null);
 respond(new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"state":"completed","text":"{}"}'))},cancel(){cancelled=true}})));
 await tick();a.equal(validations,0);a.equal(failures.length,1);a.equal(cancelled,true);
});

for(const reason of ['meeting_deleted','stale_lease','shutdown'])test(`pre-aborted ${reason} neither sends nor captures content`,{timeout:1000},async()=>{
 const abort=new AbortController();abort.abort(Error(reason));let sends=0;
 await a.rejects(requestRuntimeMinutes({app:{request:async()=>{sends++;return Response.json({})}}},{runtimeKey:key,prompt:'private',signal:abort.signal,onFailure:()=>a.fail('non-timeout cancellation must not capture')}),new RegExp(reason));
 a.equal(sends,0);
});

test('pre-aborted timeout is captured once without a request and bounds diagnostic request size',{timeout:1000},async()=>{
 const abort=new AbortController();abort.abort(Error('provider_timeout'));const failures=[];let sends=0;
 await a.rejects(requestRuntimeMinutes({app:{request:async()=>{sends++;return Response.json({})}}},{runtimeKey:key,prompt:'字'.repeat(500000),signal:abort.signal,onFailure:r=>failures.push(r)}),/provider_timeout/);
 a.equal(sends,0);a.equal(failures.length,1);a.equal(failures[0].request.truncated,true);a.ok(Buffer.byteLength(failures[0].request.body)<=1024*1024);a.equal(failures[0].response,null);
});

for(const action of ['delete','lease-loss','shutdown'])test(`in-flight collection ${action} does not retain cancellation content`,{timeout:1000},async t=>{
 const {store:s,addSource}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
 const c=addSource('cancel-source',{state:'transcribed',transcript});s.collections.queueInTx(c.id);
 const activeWork=new Map(),shutdown=new AbortController();let started;const ready=new Promise(resolve=>{started=resolve});
 const adapter=createCollectionMinutesAdapter({app:{request:async()=>{started();return new Promise(()=>{})}}},key);
 const work=processCollectionOne(s,c.id,{collectionMinutes:adapter,activeWork,shutdownSignal:shutdown.signal,requestTimeoutMs:1000});await ready;
 if(action==='delete'){s.adminDelete('cancel-source');activeWork.get('collection:'+c.id).abort(Error('meeting_deleted'))}
 else if(action==='lease-loss'){s.db.prepare('UPDATE collection_jobs SET lease_until=0 WHERE collection_id=?').run(c.id);activeWork.get('collection:'+c.id).abort()}
 else shutdown.abort(Error('shutdown'));
 await work;await tick();a.equal(s.db.prepare('SELECT count(*) n FROM collection_diagnostics').get().n,0);
});


test('late success after a timed-out collection attempt cannot replace a newer published revision',{timeout:1000},async t=>{
 const {store:s,addSource}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
 const c=addSource('late-source',{state:'transcribed',transcript});s.collections.queueInTx(c.id);
 const raw=summary=>({meeting:{topic:'测试'},summary,discussion:[],decisions:[],actions:[],openQuestions:[],changes:[]});
 let respond,calls=0,cancelled=false;
 const host={app:{request:async()=>++calls===1?new Promise(resolve=>{respond=resolve}):Response.json({state:'completed',text:JSON.stringify(raw('new result'))})}};
 const adapter=createCollectionMinutesAdapter(host,key);
 await processCollectionOne(s,c.id,{collectionMinutes:adapter,requestTimeoutMs:20});
 a.equal(s.db.prepare('SELECT count(*) n FROM collection_diagnostics').get().n,1);
 s.db.prepare('UPDATE collection_jobs SET retry_at=0 WHERE collection_id=?').run(c.id);
 await processCollectionOne(s,c.id,{collectionMinutes:adapter,requestTimeoutMs:100});
 a.equal(s.collections.detail(c.id).minutes.summary,'new result');a.equal(s.collections.get(c.id).latest_revision,1);
 respond(new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(JSON.stringify({state:'completed',text:JSON.stringify(raw('obsolete result'))})))},cancel(){cancelled=true}})));
 await tick();await tick();a.equal(cancelled,true);a.equal(s.collections.detail(c.id).minutes.summary,'new result');a.equal(s.collections.get(c.id).latest_revision,1);a.equal(s.db.prepare('SELECT count(*) n FROM collection_diagnostics').get().n,0);
});

test('response stream failure marks an already received prefix incomplete without an abort',{timeout:1000},async()=>{
 const failures=[];let body;
 const prefix='{"state":"running","partial":';
 const stream=new ReadableStream({start(controller){body=controller;controller.enqueue(new TextEncoder().encode(prefix))}});
 const work=requestRuntimeMinutes({app:{request:async()=>new Response(stream,{status:200})}},{runtimeKey:key,prompt:'request',onFailure:record=>failures.push(record)});
 await tick();body.error(Error('synthetic_read_failure'));await a.rejects(work,/synthetic_read_failure/);
 a.equal(failures.length,1);a.deepEqual(failures[0].response,{status:200,body:prefix,incomplete:true});
});

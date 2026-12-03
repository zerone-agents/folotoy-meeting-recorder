import {test} from 'node:test';
import {strict as a} from 'node:assert';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRuntime} from '@zerone-agent/agent-runtime';
import {registerMinutesAgent} from '../src/register-agent.mjs';
import {requestRuntimeMinutes} from '../src/runtime-request.mjs';
import {sampleChatCompletionStream} from './fixtures.mjs';

const key='k'.repeat(40),tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(predicate){for(let n=0;n<150;n++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,5))}a.fail('condition not reached')}
async function fixture(t,{ignoreAbort=false}={}){
 const originalFetch=globalThis.fetch,originalKey=process.env.ZERONE_AGENT_HTTP_API_KEY,dir=mkdtempSync(join(tmpdir(),'meeting-runtime-cancel-'));
 process.env.ZERONE_AGENT_HTTP_API_KEY=key;const calls=[];
 globalThis.fetch=(_url,options)=>new Promise((resolve,reject)=>{
  const call={body:JSON.parse(options.body),signal:options.signal,resolve:text=>resolve(sampleChatCompletionStream(JSON.stringify({summary:text}))),reject};calls.push(call);
  if(!ignoreAbort)options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});
 });
 const host=await createRuntime({server:{host:'127.0.0.1',port:0},agents:[]},{configDir:dir});
 registerMinutesAgent(host,{apiKey:'fixture',baseURL:'https://invalid.test/v1'});await host.start();
 t.after(async()=>{for(const call of calls)call.reject(Error('test_cleanup'));await host.stop();globalThis.fetch=originalFetch;if(originalKey===undefined)delete process.env.ZERONE_AGENT_HTTP_API_KEY;else process.env.ZERONE_AGENT_HTTP_API_KEY=originalKey;rmSync(dir,{recursive:true,force:true})});
 return {host,calls};
}
for(const reason of ['provider_timeout','meeting_deleted','stale_lease','shutdown'])test(`real Runtime cancels only the aborted ${reason} provider run`,{timeout:2000},async t=>{
 const {host,calls}=await fixture(t),controller=new AbortController(),failures=[],runIds=[];
 const request=host.app.request.bind(host.app);host.app.request=(path,options)=>{runIds.push(JSON.parse(options.body).runId);return request(path,options)};
 const first=requestRuntimeMinutes(host,{runtimeKey:key,prompt:'first synthetic',signal:controller.signal,onFailure:record=>failures.push(record)});
 const second=requestRuntimeMinutes(host,{runtimeKey:key,prompt:'second synthetic'});void second.catch(()=>{});
 await until(()=>calls.length===2);const firstCall=calls.find(call=>JSON.stringify(call.body.messages).includes('first synthetic')),secondCall=calls.find(call=>JSON.stringify(call.body.messages).includes('second synthetic'));controller.abort(Error(reason));await a.rejects(first,new RegExp(reason));
 await until(()=>firstCall.signal.aborted);a.equal(secondCall.signal.aborted,false);
 a.equal(failures.length,reason==='provider_timeout'?1:0);
 if(failures.length){a.equal(failures[0].runId,runIds[0]);a.equal(JSON.parse(failures[0].request.body).runId,runIds[0]);a.equal(failures[0].response,null);a.equal(JSON.stringify(failures).includes(key),false)}
 a.match(runIds[0],/^[0-9a-f-]{36}$/);a.notEqual(runIds[0],runIds[1]);
 secondCall.resolve('second result');a.equal((await second).summary,'second result');
 await until(()=>host.runs.get(runIds[0])?.state==='cancelled');
});
test('real Runtime pre-abort sends no request and starts no provider',{timeout:2000},async t=>{
 const {host,calls}=await fixture(t),controller=new AbortController();controller.abort(Error('shutdown'));
 let requests=0;host.app.request=()=>{requests++;a.fail('pre-aborted exchange must not run')};
 await a.rejects(requestRuntimeMinutes(host,{runtimeKey:key,prompt:'synthetic',signal:controller.signal,onFailure:()=>a.fail('no cancellation body')}),/shutdown/);
 a.equal(requests,0);a.equal(calls.length,0);
});
test('abort before Runtime registration cancels the delayed run after registration',{timeout:2000},async t=>{
 const {host,calls}=await fixture(t),controller=new AbortController(),request=host.app.request.bind(host.app);let enter,runId;
 const wait=new Promise(resolve=>{enter=resolve});host.app.request=async(path,options)=>{runId=JSON.parse(options.body).runId;await wait;return request(path,options)};
 const first=requestRuntimeMinutes(host,{runtimeKey:key,prompt:'delayed synthetic',signal:controller.signal});
 controller.abort(Error('provider_timeout'));await a.rejects(first,/provider_timeout/);await new Promise(resolve=>setTimeout(resolve,30));
 a.equal(calls.length,0);a.equal(host.runs.get(runId),undefined);enter();
 await until(()=>host.runs.get(runId)?.state==='cancelled');a.ok(calls.length<=1);a.ok(calls.every(call=>call.signal.aborted));
});
test('Runtime registration failure stops deferred cancellation checks',{timeout:2000},async()=>{
 const controller=new AbortController();let rejectRequest,lookups=0;
 const host={runs:{get(){lookups++;return undefined},cancel(){a.fail('unknown run must not cancel')}},app:{request:()=>new Promise((_,reject)=>{rejectRequest=reject})}};
 const work=requestRuntimeMinutes(host,{runtimeKey:key,prompt:'synthetic',signal:controller.signal});controller.abort(Error('shutdown'));await a.rejects(work,/shutdown/);
 await until(()=>lookups>0);rejectRequest(Error('registration_failed'));await tick();const after=lookups;await new Promise(resolve=>setTimeout(resolve,50));a.equal(lookups,after);
});

test('late success from an abort-ignoring provider is fenced by real Runtime and adapter',{timeout:2000},async t=>{
 const {host,calls}=await fixture(t,{ignoreAbort:true}),controller=new AbortController(),failures=[];let validations=0,runId;
 const request=host.app.request.bind(host.app);host.app.request=(path,options)=>{runId=JSON.parse(options.body).runId;return request(path,options)};
 const work=requestRuntimeMinutes(host,{runtimeKey:key,prompt:'late synthetic',signal:controller.signal,onFailure:record=>failures.push(record),validate:value=>{validations++;return value}});
 await until(()=>calls.length===1);controller.abort(Error('provider_timeout'));await a.rejects(work,/provider_timeout/);await until(()=>calls[0].signal.aborted);
 a.equal(host.runs.get(runId).state,'cancelling');calls[0].resolve('obsolete success');await until(()=>host.runs.get(runId)?.state==='cancelled');
 a.equal(validations,0);a.equal(failures.length,1);a.equal(failures[0].response,null);
});
test('registered run cancellation is scoped and clears its deferred checks',{timeout:2000},async()=>{
 const controller=new AbortController();let resolveRequest,lookups=0,cancels=0,expectedId;
 const host={runs:{get(id){a.equal(id,expectedId);lookups++;return {state:'running'}},cancel(id){a.equal(id,expectedId);cancels++;return {state:'cancelling'}}},app:{request:(_path,options)=>{expectedId=JSON.parse(options.body).runId;return new Promise(resolve=>{resolveRequest=resolve})}}};
 const work=requestRuntimeMinutes(host,{runtimeKey:key,prompt:'synthetic',signal:controller.signal});controller.abort(Error('meeting_deleted'));await a.rejects(work,/meeting_deleted/);
 await until(()=>cancels===1);const after=lookups;await new Promise(resolve=>setTimeout(resolve,50));a.equal(lookups,after);a.equal(cancels,1);
 resolveRequest(Response.json({state:'completed',text:'{}'}));await tick();
});

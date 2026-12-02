/** Opt-in provider acceptance: synthetic transcripts only; no production DB or delivery. */
import {readFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {strict as assert} from 'node:assert';
import {MeetingStore} from '../server/src/store.mjs';
import {registerMinutesAgent} from '../server/src/register-agent.mjs';
import {createCollectionMinutesAdapter} from '../server/src/collections/minutes.mjs';
import {processCollectionOne} from '../server/src/collections/worker.mjs';
import {fixture,addFixturePart} from '../server/test/collection-scenario.mjs';
const {createRuntime}=await import('../server/node_modules/@zerone-agent/agent-runtime/dist/index.js');
const argument=name=>{const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1]};
const keyFile=argument('--key-file');
if(!keyFile)throw Error('usage: node scripts/test-collection-model.mjs --key-file /outside/repo/key [--output /outside/repo/report.json]');
const apiKey=readFileSync(keyFile,'utf8').trim();if(!apiKey)throw Error('empty key');
const baseURL=argument('--base-url')??'https://api.stepfun.com/step_plan/v1',model=argument('--model')??'step-3.7-flash';
const directory=mkdtempSync(join(tmpdir(),'collection-model-')),store=new MeetingStore(join(directory,'db'));
const runtimeKey=randomBytes(32).toString('hex'),oldKey=process.env.ZERONE_AGENT_HTTP_API_KEY;
process.env.ZERONE_AGENT_HTTP_API_KEY=runtimeKey;let host;
const report={fixture:'collection-four-parts',baseURL,model,asrCalls:0,providerAttempts:0,revisions:[]};
try{
 store.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
 host=await createRuntime({server:{host:'127.0.0.1',port:0},agents:[{id:'minutes',description:'Controlled collection acceptance',apiKey,baseURL,model,apiType:'openai-completions',allowedTools:[],maxTurns:2}]},{configDir:directory});
 registerMinutesAgent(host,{apiKey,baseURL,model});await host.start();
 const adapter=createCollectionMinutesAdapter(host,runtimeKey);let id;
 const collectionMinutes=async(data,opts)=>{report.providerAttempts++;return adapter(data,{...opts,onFailure:record=>{opts.onFailure?.(record);report.failures??=[];report.failures.push(record);if(argument('--output'))writeFileSync(argument('--output'),JSON.stringify(report,null,2),{mode:0o600})}})};
 for(const part of fixture.parts){
  const started=Date.now();id=await addFixturePart(store,part,{collectionMinutes});
  let detail=store.collections.detail(id);for(let retry=0;retry<2&&detail.coveredCount!==report.revisions.length+1;retry++){store.db.prepare('UPDATE collection_jobs SET retry_at=0 WHERE collection_id=?').run(id);await processCollectionOne(store,id,{collectionMinutes});detail=store.collections.detail(id)}
  if(detail.coveredCount!==report.revisions.length+1){const job=store.db.prepare('SELECT last_error FROM collection_jobs WHERE collection_id=?').get(id);throw Error('model_did_not_publish:'+JSON.stringify(job))}
  report.revisions.push({revision:detail.revision,coveredCount:detail.coveredCount,elapsedMs:Date.now()-started,minutes:detail.minutes});
 }
 const final=report.revisions.at(-1).minutes,body=JSON.stringify(final);
 for(const text of ['客服组','李明','下周一','王芳','陈晨','线上'])assert.ok(body.includes(text),'missing semantic marker '+text);
 assert.ok(/取消|不安排/.test(body),'missing cancellation');
 report.ok=true;report.semanticChecks='markers only; manual semantic review still required';
 if(argument('--output'))writeFileSync(argument('--output'),JSON.stringify(report,null,2),{mode:0o600});
 console.log(JSON.stringify({...report,failures:report.failures?.map(x=>x.error),revisions:report.revisions.map(({minutes,...rest})=>rest)}));
}finally{if(host)await host.stop();store.close();rmSync(directory,{recursive:true,force:true});if(oldKey===undefined)delete process.env.ZERONE_AGENT_HTTP_API_KEY;else process.env.ZERONE_AGENT_HTTP_API_KEY=oldKey}

import {test} from 'node:test';
import {strict as a} from 'node:assert';
import {collectionFixture} from './collection-fixtures.mjs';
import {processCollectionOne} from '../src/collections/worker.mjs';
const minutes={summary:'test',discussion:[],decisions:[],actions:[],openQuestions:[],changes:[]};
function setup(t){
 const {store:s,addSource}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
 const {id}=addSource('a',{state:'transcribed',transcript:{versionId:'v',segments:[{id:'s0',text:'test'}],durationSeconds:60}});
 s.tx(()=>s.collections.queueInTx(id));return {s,id};
}
test('default cumulative budget lets a valid result past ten minutes publish before twenty',async t=>{
 const {s,id}=setup(t);t.mock.timers.enable({apis:['setTimeout']});
 let resolve,started;const ready=new Promise(r=>started=r);
 const work=processCollectionOne(s,id,{collectionMinutes:()=>{started();return new Promise(r=>resolve=r)}});await ready;
 t.mock.timers.tick(11*60*1000);await new Promise(r=>setImmediate(r));
 a.equal(s.db.prepare('SELECT state FROM collection_jobs WHERE collection_id=?').get(id).state,'running');
 resolve(minutes);await work;a.equal(s.collections.get(id).latest_revision,1);
});
test('default cumulative budget still aborts at twenty minutes and fences a late result',async t=>{
 const {s,id}=setup(t);t.mock.timers.enable({apis:['setTimeout']});
 let resolve,started,signal;const ready=new Promise(r=>started=r);
 const work=processCollectionOne(s,id,{collectionMinutes:(_input,opts)=>{signal=opts.signal;started();return new Promise(r=>resolve=r)}});await ready;
 t.mock.timers.tick(20*60*1000);await work;a.equal(signal.aborted,true);
 a.equal(s.db.prepare('SELECT last_error FROM collection_jobs WHERE collection_id=?').get(id).last_error,'provider_timeout');
 resolve(minutes);await new Promise(r=>setImmediate(r));a.equal(s.collections.get(id).latest_revision,null);
});

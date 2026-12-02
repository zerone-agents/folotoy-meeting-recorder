import {test} from 'node:test';import {strict as a} from 'node:assert';import {collectionFixture} from './collection-fixtures.mjs';import {processCollectionOne} from '../src/collections/worker.mjs';
const on=s=>s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
const transcript=id=>({versionId:'v_'+id,segments:[{id:'s0',text:'任务'}],durationSeconds:60});
const raw=()=>({summary:'会议',discussion:[],decisions:[],actions:[],openQuestions:[],changes:[]});
const add=(addSource,id,start)=>addSource(id,{start,transcript:transcript(id),state:'transcribed'});
test('append while old worker returns cannot publish stale result',t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const c=add(addSource,'a',1796000000);s.collections.reconcileOwner('device');s.tx(()=>s.collections.queueInTx(c.id));const first=s.collections.claim(c.id);
 add(addSource,'b',1796000060);s.collections.reconcileOwner('device');a.equal(s.collections.publish(first,{snapshot:first.snapshot,minutes:raw()}),false);
 const next=s.collections.claim(c.id);a.equal(s.collections.publish(next,{snapshot:next.snapshot,minutes:raw()}),true);a.equal(s.collections.publish(next,{snapshot:next.snapshot,minutes:raw()}),false);
 a.equal(s.collections.get(c.id).revision_counter,1);a.equal(s.db.prepare("SELECT count(*) n FROM collection_events WHERE event='meeting.minutes.completed'").get().n,1);
});
test('lease takeover, renewal failure, duplicate input and publication transaction rollback',t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const c=add(addSource,'a',1796000000);s.tx(()=>s.collections.queueInTx(c.id));const old=s.collections.claim(c.id);s.db.prepare('UPDATE collection_jobs SET lease_until=0 WHERE collection_id=?').run(c.id);const lease=s.collections.claim(c.id);a.equal(s.collections.renew(old),false);a.equal(s.collections.publish(old,{snapshot:old.snapshot,minutes:raw()}),false);
 s.db.exec("CREATE TRIGGER fail_publish BEFORE INSERT ON collection_events WHEN NEW.event='meeting.minutes.completed' BEGIN SELECT RAISE(ABORT,'fail publication'); END");a.throws(()=>s.collections.publish(lease,{snapshot:lease.snapshot,minutes:raw()}),/fail publication/);a.equal(s.collections.get(c.id).revision_counter,0);a.equal(s.db.prepare('SELECT count(*) n FROM collection_revisions').get().n,0);a.equal(s.db.prepare("SELECT retention_started_at FROM meetings WHERE id='a'").get().retention_started_at,null);
 s.db.exec('DROP TRIGGER fail_publish');a.equal(s.collections.publish(lease,{snapshot:lease.snapshot,minutes:raw()}),true);s.tx(()=>s.collections.queueInTx(c.id));a.equal(s.collections.claim(c.id),null);a.equal(s.collections.get(c.id).revision_counter,1);
});
test('delete and failed rebuild cannot retain old body; a safe checkpoint can republish without a model',async t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const c=add(addSource,'a',1796000000);s.tx(()=>s.collections.queueInTx(c.id));await processCollectionOne(s,c.id,{collectionMinutes:async()=>raw()});
 add(addSource,'b',1796000060);s.collections.reconcileOwner('device');await processCollectionOne(s,c.id,{collectionMinutes:async()=>raw()});a.equal(s.collections.get(c.id).latest_revision,2);
 s.adminDelete('b');a.equal(s.collections.get(c.id).latest_revision,null);const floor=s.collections.get(c.id).revoked_through_version;
 let calls=0;await processCollectionOne(s,c.id,{collectionMinutes:async()=>{calls++;throw Error('must reuse')}});a.equal(calls,0);a.equal(s.collections.get(c.id).latest_revision,1);a.ok(s.collections.get(c.id).source_version>floor);
});
test('insert and retranscribe rebuild only the affected suffix, preserving original transcript history and edits',async t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const c=add(addSource,'a',1796000000);add(addSource,'c',1796000120);s.collections.reconcileOwner('device');
 await processCollectionOne(s,c.id,{collectionMinutes:async()=>raw()});await processCollectionOne(s,c.id,{collectionMinutes:async()=>raw()});const first=s.collections.get(c.id).latest_revision;
 s.db.prepare('INSERT INTO collection_edits VALUES(?,?,1,?)').run(c.id,first,'人工稿原文');
 add(addSource,'b',1796000060);s.collections.reconcileOwner('device');a.equal(s.collections.rebuildFromValidPrefix(c.id).parentRevision,1);
 let inputs=[];for(let i=0;i<2;i++)await processCollectionOne(s,c.id,{collectionMinutes:async data=>{inputs.push(data.next.recordingId);return raw()}});a.deepEqual(inputs,['b','c']);a.equal(s.db.prepare('SELECT markdown FROM collection_edits WHERE source_revision=?').get(first).markdown,'人工稿原文');
 s.adminRetranscribe('b');const waiting=s.collections.rebuildFromValidPrefix(c.id);a.equal(waiting.reuseRevision,1);a.equal(waiting.waitingForTranscript,true);a.deepEqual(waiting.snapshot.members.map(x=>x.recordingId),['a']);s.publish(s.claim('b','queued'),JSON.stringify({versionId:'v_b2',segments:[{id:'s0',text:'修改'}],durationSeconds:60}));
 a.equal(s.collections.rebuildFromValidPrefix(c.id).parentRevision,1);inputs=[];for(let i=0;i<2;i++)await processCollectionOne(s,c.id,{collectionMinutes:async data=>{inputs.push(data.next.recordingId);return raw()}});a.deepEqual(inputs,['b','c']);a.equal(s.db.prepare("SELECT count(*) n FROM transcript_versions WHERE meeting_id='b'").get().n,2);
});
test('saved runtime diagnostics are fenced and deleted with any previous-input dependency',t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const c=add(addSource,'a',1796000000);s.tx(()=>s.collections.queueInTx(c.id));let lease=s.collections.claim(c.id);s.collections.publish(lease,{snapshot:lease.snapshot,minutes:raw()});
 add(addSource,'b',1796000060);s.collections.reconcileOwner('device');lease=s.collections.claim(c.id);a.equal(s.collections.saveFailure(lease,{request:{body:'prior A and new B'}}),true);
 a.equal(s.db.prepare('SELECT count(*) n FROM collection_diagnostic_inputs').get().n,2);s.adminDelete('a');a.equal(s.collections.saveFailure(lease,{request:{body:'late'}}),false);a.equal(s.db.prepare('SELECT count(*) n FROM collection_diagnostics').get().n,0);
});
test('bounded timeout retries only collection work, then shutdown releases its claim',async t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const c=add(addSource,'a',1796000000);s.tx(()=>s.collections.queueInTx(c.id));let late;
 await processCollectionOne(s,c.id,{requestTimeoutMs:10,collectionMinutes:()=>new Promise(resolve=>late=resolve)});a.equal(s.db.prepare('SELECT last_error FROM collection_jobs').get().last_error,'provider_timeout');late(raw());await new Promise(r=>setImmediate(r));a.equal(s.collections.get(c.id).latest_revision,null);
 s.db.exec('UPDATE collection_jobs SET retry_at=0');const shutdown=new AbortController();await processCollectionOne(s,c.id,{shutdownSignal:shutdown.signal,collectionMinutes:()=>{shutdown.abort();return new Promise(()=>{})}});a.equal(s.db.prepare('SELECT state FROM collection_jobs').get().state,'queued');a.equal(s.collections.get(c.id).revision_counter,0);
});
test('reclaimed safe checkpoint publishes after crash and never acknowledges claim as publication',async t=>{
 const {store:s,addSource}=collectionFixture(t);on(s);const c=add(addSource,'a',1796000000);s.tx(()=>s.collections.queueInTx(c.id));await processCollectionOne(s,c.id,{collectionMinutes:async()=>raw()});
 add(addSource,'b',1796000060);s.collections.reconcileOwner('device');await processCollectionOne(s,c.id,{collectionMinutes:async()=>raw()});s.adminDelete('b');const floor=s.collections.get(c.id).revoked_through_version;
 const first=s.collections.claim(c.id);a.ok(first.reuseRevision);s.db.exec('UPDATE collection_jobs SET lease_until=0');const retry=s.collections.claim(c.id);a.ok(retry);a.equal(s.collections.publish(first,{snapshot:first.snapshot,minutes:raw()}),false);a.equal(s.collections.publish(retry,{snapshot:retry.snapshot,minutes:raw()}),true);a.ok(s.collections.get(c.id).source_version>floor);
 const count=s.db.prepare("SELECT count(*) n FROM collection_events WHERE event='meeting.minutes.completed'").get().n;s.tx(()=>s.collections.queueInTx(c.id));a.equal(s.collections.claim(c.id),null);a.equal(s.db.prepare("SELECT count(*) n FROM collection_events WHERE event='meeting.minutes.completed'").get().n,count);
});

import {test} from 'node:test';import {strict as a} from 'node:assert';import {collectionFixture} from './collection-fixtures.mjs';import {MeetingStore} from '../src/store.mjs';
import {startRetentionInTx,withLiveInputs,expireRecordings} from '../src/recording-lifecycle.mjs';
const now=s=>s.db.prepare('SELECT unixepoch() t').get().t;
test('partial expiry preserves the manual collection title without extending surviving source retention',t=>{
 const {store:s,addSource}=collectionFixture(t,{retentionSeconds:60}),id=addSource('a').id;addSource('b');
 const change={type:'merge',recordingIds:['a','b']};s.collections.applyMembership(change,s.collections.previewMembership(change).expectedEpochs);
 s.collections.rename(id,{membershipEpoch:s.collections.get(id).membership_epoch,title:'人工合集名称'});
 const at=now(s);s.tx(()=>{startRetentionInTx(s.db,['a'],at-30,'coverage');startRetentionInTx(s.db,['b'],at-60,'coverage')});
 const page=s.collections.page();a.equal(page.total,1);a.equal(page.meetings[0].id,id);a.equal(page.meetings[0].title,'人工合集名称');a.equal(page.meetings[0].memberCount,1);
 const detail=s.collections.detail(id);a.equal(detail.title,'人工合集名称');a.deepEqual(detail.members.map(m=>m.id),['a']);a.equal(detail.members[0].retentionStartedAt,at-30);a.equal(detail.members[0].expiresAt,at+30);
 s.retentionSeconds=30;a.equal(s.collections.page().total,0);a.equal(s.collections.get(id).title_override,null);a.throws(()=>s.collections.detail(id),/not_found/);
});
test('transcribed source expires exactly at first coverage deadline, regardless of retry state',t=>{
 const {store:s,addSource}=collectionFixture(t,{retentionSeconds:60});for(const id of ['transcribed','failed','queued','fresh'])addSource(id,{state:id==='fresh'?'queued':id});
 for(const id of ['transcribed','failed','queued'])s.tx(()=>startRetentionInTx(s.db,[id],now(s)-60,'coverage'));
 s.tx(()=>startRetentionInTx(s.db,['transcribed'],now(s),'coverage'));
 const result=expireRecordings(s.db,60);a.deepEqual(result.invalidated.sort(),['failed','queued','transcribed']);a.equal(s.db.prepare("SELECT retention_started_at FROM meetings WHERE id='fresh'").get().retention_started_at,null);
 a.equal(s.db.prepare("SELECT state FROM meetings WHERE id='transcribed'").get().state,'deleting');
 s.retentionSeconds=null;a.throws(()=>withLiveInputs(s.db,['transcribed'],null,()=>42),/not_found|content_unavailable/);
});
test('expired read rejection commits invalidation and rolls back unrelated work before raising',t=>{
 const {store:s,addSource,path}=collectionFixture(t,{retentionSeconds:10});const c=addSource('a');s.tx(()=>startRetentionInTx(s.db,['a'],now(s)-10,'coverage'));
 a.throws(()=>s.tx(()=>{s.db.prepare("UPDATE collections SET title_override='must rollback' WHERE id=?").run(c.id);s.adminGet('a')}),/content_unavailable/);
 a.equal(s.collections.get(c.id).title_override,null);a.equal(s.db.prepare("SELECT state FROM meetings WHERE id='a'").get().state,'deleting');a.ok(s.collections.get(c.id).revoked_through_version>0);
 const second=new MeetingStore(path,{retentionSeconds:null});t.after(()=>second.close());a.equal(second.db.prepare("SELECT state FROM meetings WHERE id='a'").get().state,'deleted');a.equal(second.collections.get(c.id).lifecycle,'deleted');
});
test('all legacy content and write entrypoints enforce deadline before maintenance',t=>{
 for(const operation of ['adminGet','adminResult','adminAudio','adminVersions','adminMinutesFailure','adminAttempts','adminRetry','adminRetranscribe']){
  const {store:s,addSource}=collectionFixture(t,{retentionSeconds:10});addSource('a');s.tx(()=>startRetentionInTx(s.db,['a'],now(s)-10,'coverage'));
  a.throws(()=>s[operation]('a'),/content_unavailable/,operation);a.equal(s.db.prepare("SELECT state FROM meetings WHERE id='a'").get().state,'deleting');
 }
});
test('expiry prevents publishing a live leased result and starts retention only on first minutes coverage',t=>{
 const {store:s,addSource}=collectionFixture(t,{retentionSeconds:60});addSource('a');let lease=s.claim('a','queued');s.publish(lease,JSON.stringify({versionId:'v1',segments:[{id:'s0',text:'hello'}]}));a.equal(s.db.prepare("SELECT retention_started_at FROM meetings WHERE id='a'").get().retention_started_at,null);
 lease=s.claim('a','minutes_queued');s.publish(lease,JSON.stringify({summary:'ok'}));const start=s.db.prepare("SELECT retention_started_at FROM meetings WHERE id='a'").get().retention_started_at;a.equal(start,now(s));
 s.adminRetranscribe('a');a.equal(s.db.prepare("SELECT retention_started_at FROM meetings WHERE id='a'").get().retention_started_at,start);lease=s.claim('a','queued');s.db.prepare("UPDATE meetings SET retention_started_at=? WHERE id='a'").run(now(s)-60);
 a.throws(()=>s.publish(lease,JSON.stringify({versionId:'v2',segments:[{id:'s0',text:'late'}]})),/content_unavailable/);a.equal(s.db.prepare("SELECT count(*) n FROM transcript_versions WHERE version_id='v2'").get().n,0);
});
test('migration uses verified history completion or durable migration time without resetting it',t=>{
 const {store:s,addSource,path}=collectionFixture(t);const tx={versionId:'v1',segments:[{id:'s0',text:'yes'}]},minutes={summary:'yes',discussion:[],decisions:[],actions:[],openQuestions:[]};
 for(const id of ['known','unknown','none']){addSource(id);if(id!=='none'){s.db.prepare("UPDATE meetings SET transcript=?,minutes=?,completed_at=? WHERE id=?").run(JSON.stringify(tx),JSON.stringify(minutes),id==='known'?1000:null,id)}}
 const second=new MeetingStore(path);const times=second.db.prepare('SELECT id,retention_started_at,retention_basis FROM meetings ORDER BY id').all();second.close();
 a.equal(times.find(x=>x.id==='known').retention_started_at,1000);a.equal(times.find(x=>x.id==='unknown').retention_basis,'migration_unknown');a.equal(times.find(x=>x.id==='none').retention_started_at,null);
 const third=new MeetingStore(path);t.after(()=>third.close());a.deepEqual(third.db.prepare('SELECT id,retention_started_at,retention_basis FROM meetings ORDER BY id').all(),times);
});
test('creation of a share and listing never exposes a due source, and configured lifetime is consistent',t=>{
 const {store:s,addSource}=collectionFixture(t,{retentionSeconds:10});addSource('due');const now=s.db.prepare('SELECT unixepoch() t').get().t;s.tx(()=>startRetentionInTx(s.db,['due'],now-10,'coverage'));
 a.throws(()=>s.createShare('due',true,1),/content_unavailable/);a.equal(s.adminPage().total,0);a.equal(s.adminList().meetings.length,0);
});
test('anonymous snapshot read commits expiry independently before returning unavailable',t=>{
 const {store:s,addSource}=collectionFixture(t,{retentionSeconds:10});addSource('a');s.publish(s.claim('a','queued'),JSON.stringify({versionId:'v1',segments:[{id:'s0',text:'private'}]}));s.publish(s.claim('a','minutes_queued'),JSON.stringify({summary:'private'}));const link=s.createShare('a',true,1);
 s.db.exec("UPDATE meetings SET retention_started_at=unixepoch()-10 WHERE id='a'");a.equal(s.readShare(link.token),null);a.equal(s.db.prepare("SELECT state FROM meetings WHERE id='a'").get().state,'deleting');
});

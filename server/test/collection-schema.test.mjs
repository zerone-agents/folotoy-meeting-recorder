import {test} from 'node:test';import {strict as a} from 'node:assert';
import {MeetingStore} from '../src/store.mjs';import {migrateCollections} from '../src/collections/schema.mjs';import {collectionFixture} from './collection-fixtures.mjs';
test('migration is repeatable, mode is off, sources freeze mode at first confirmation',t=>{
 const {store:s,addSource,path}=collectionFixture(t);a.equal(s.collections.mode(),'off');
 const first=addSource('a');a.ok(first.id);a.equal(s.db.prepare("SELECT processing_mode FROM meetings WHERE id='a'").get().processing_mode,'legacy');
 s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const second=addSource('b');a.notEqual(first.id,second.id);
 a.equal(s.db.prepare("SELECT processing_mode FROM meetings WHERE id='b'").get().processing_mode,'collections');
 migrateCollections(s.db);migrateCollections(s.db);const another=new MeetingStore(path);t.after(()=>another.close());
 a.equal(another.collections.forRecording('a').id,first.id);a.equal(another.db.prepare('SELECT count(*) n FROM collection_members').get().n,2);
 a.equal(s.db.prepare('SELECT count(*) n FROM collection_events').get().n,0);
 a.equal(s.db.prepare('SELECT count(*) n FROM collection_jobs').get().n,0);
});
test('unconfirmed uploads and cancelled tombstones are not collection members',t=>{
 const {store:s}=collectionFixture(t);s.create('d','pending');s.cancel('d','cancelled');a.equal(s.collections.forRecording('pending'),null);a.equal(s.collections.forRecording('cancelled'),null);
 migrateCollections(s.db);a.equal(s.db.prepare('SELECT count(*) n FROM collection_members').get().n,0);
});
test('historical singleton reuses only matching valid machine minutes without jobs or notifications',t=>{
 const {store:s,addSource,path}=collectionFixture(t);addSource('history');addSource('invalid');
 const transcript={versionId:'v1',segments:[{id:'s0',text:'确认方案'}]},minutes={summary:'确认方案',discussion:[],decisions:[{text:'确认方案',evidence:[{versionId:'v1',segmentId:'s0',start:0,end:4,quote:'确认方案'}]}],actions:[],openQuestions:[]};
 for(const id of ['history','invalid']){s.db.prepare("UPDATE meetings SET state='completed',transcript=?,minutes=? WHERE id=?").run(JSON.stringify(transcript),JSON.stringify(id==='history'?minutes:{summary:'broken'}),id)}
 // Represents records from the baseline prior to collection membership backfill.
 s.db.exec('DELETE FROM collection_members; DELETE FROM collections');
 const upgraded=new MeetingStore(path);t.after(()=>upgraded.close());
 const c=upgraded.collections.forRecording('history');a.equal(c.latest_revision,1);a.equal(upgraded.collections.forRecording('invalid').latest_revision,null);
 a.equal(upgraded.db.prepare('SELECT count(*) n FROM collection_revision_inputs').get().n,1);
 a.equal(upgraded.db.prepare('SELECT count(*) n FROM collection_events').get().n,0);a.equal(upgraded.db.prepare('SELECT count(*) n FROM collection_jobs').get().n,0);
});

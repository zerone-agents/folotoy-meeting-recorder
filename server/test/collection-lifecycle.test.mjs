import {test} from 'node:test';import {strict as a} from 'node:assert';import {randomUUID} from 'node:crypto';import {collectionFixture} from './collection-fixtures.mjs';
import {startRetentionInTx} from '../src/recording-lifecycle.mjs';import {SubscriptionStore,drainSubscriptions} from '../src/subscriptions.mjs';
import {createCollectionShare,readCollectionShare} from '../src/collections/shares.mjs';
function seedVersion(s,c,ids,revision=1){
 s.db.prepare('INSERT INTO collection_revisions(collection_id,revision,snapshot_id,membership_epoch,input_hash,covered_count,model_key,minutes) VALUES(?,?,?,1,?,?,?,?)').run(c,revision,randomUUID(),revision.toString().padStart(64,'0'),ids.length,'test',JSON.stringify({summary:'sensitive '+ids.join(',')}));
 ids.forEach((id,i)=>s.db.prepare('INSERT INTO collection_revision_inputs VALUES(?,?,?,?,?)').run(c,revision,i,id,'v1'));
 s.db.prepare('UPDATE collections SET revision_counter=?,latest_revision=? WHERE id=?').run(revision,revision,c);
}
function subscribe(s){const subs=new SubscriptionStore(s.db),application=subs.apply('cockpit','https://example.test/webhook','s'.repeat(32)),id=application.id;subs.review(id,true,undefined,{includeTranscript:true,allowDownload:true});return id}
test('deleting one source preserves the surviving collection manual title while revoking its content',t=>{
 const {store:s,addSource}=collectionFixture(t),transcript={versionId:'v1',segments:[{id:'s0',text:'private transcript'}]};
 const id=addSource('a',{transcript}).id;addSource('b',{transcript});
 const change={type:'merge',recordingIds:['a','b']};s.collections.applyMembership(change,s.collections.previewMembership(change).expectedEpochs);
 seedVersion(s,id,['a','b']);
 s.collections.rename(id,{membershipEpoch:s.collections.get(id).membership_epoch,title:'人工合集名称'});
 s.collections.saveEdit(id,{sourceRevision:1,editRevision:0,markdown:'private edited minutes'});
 const share=createCollectionShare(s,{collectionId:id,revision:1,includeTranscript:true,allowDownload:true});
 a.equal(s.collections.detail(id).minutesMarkdown,'private edited minutes');a.ok(readCollectionShare(s,share.token));
 s.adminBeginDelete('b');
 const detail=s.collections.detail(id);a.equal(detail.title,'人工合集名称');a.deepEqual(detail.members.map(m=>m.id),['a']);
 a.equal(s.collections.page({search:'人工合集名称'}).meetings[0]?.id,id);
 a.equal(detail.minutesMarkdown,null);a.ok(detail.revokedThroughVersion>0);
 a.throws(()=>s.collections.detail(id,{revision:1}),/not_found/);
 a.throws(()=>s.collections.saveEdit(id,{sourceRevision:1,editRevision:1,markdown:'revive private content'}),/not_found/);
 a.equal(readCollectionShare(s,share.token),null);
 s.finishDelete('b');a.equal(s.collections.detail(id).title,'人工合集名称');
 s.adminDelete('a');a.equal(s.collections.get(id).title_override,null);a.equal(s.collections.page().total,0);a.throws(()=>s.collections.detail(id),/not_found/);
});
test('deletion follows all historical dependencies, clears derived content and preserves external cleanup outbox',t=>{
 const {store:s,addSource}=collectionFixture(t);const c1=addSource('a').id,c2=addSource('b').id;const sub=subscribe(s);
 seedVersion(s,c1,['a','b']);seedVersion(s,c2,['b']);for(const id of [c1,c2])s.db.prepare("INSERT INTO delivered_sources VALUES(?,'collection',?,1)").run(sub,id);s.db.prepare("INSERT INTO delivered_sources VALUES(?,'recording','b',0)").run(sub);
 s.db.prepare('INSERT INTO collection_edits VALUES(?,1,1,?)').run(c1,'private edit');s.db.prepare('INSERT INTO collection_shares(token_hash,collection_id,revision,include_transcript,allow_download,expires_at) VALUES(?,?,1,1,1,9999999999)').run('tokenhash',c1);
 s.db.prepare('INSERT INTO collection_diagnostics VALUES(?,1,?,?)').run(c1,'hash','private diagnostic');s.db.prepare('INSERT INTO collection_diagnostic_inputs VALUES(?,1,?)').run(c1,'b');
 s.adminBeginDelete('b');a.equal(s.collections.get(c1).lifecycle,'active');a.equal(s.collections.get(c2).lifecycle,'deleted');
 a.equal(s.db.prepare('SELECT count(*) n FROM collection_revisions WHERE minutes IS NOT NULL').get().n,0);a.equal(s.db.prepare('SELECT count(*) n FROM collection_edits').get().n,0);a.equal(s.db.prepare('SELECT count(*) n FROM collection_diagnostics').get().n,0);a.equal(s.db.prepare('SELECT count(*) n FROM collection_shares').get().n,0);
 a.equal(s.db.prepare('SELECT count(*) n FROM collection_outbox').get().n,3);a.equal(s.db.prepare('SELECT count(*) n FROM collection_revision_inputs').get().n,3);
 const floor=s.collections.get(c1).revoked_through_version;s.adminBeginDelete('b');a.equal(s.collections.get(c1).revoked_through_version,floor);s.finishDelete('b');a.equal(s.db.prepare('SELECT count(*) n FROM collection_outbox').get().n,3);
});
test('remaining source expires while rebuilding without extending its retention or reviving a deleted collection',t=>{
 const {store:s,addSource}=collectionFixture(t,{retentionSeconds:10});const c=addSource('a').id;addSource('b');const change={type:'merge',recordingIds:['a','b']};s.collections.applyMembership(change,s.collections.previewMembership(change).expectedEpochs);
 seedVersion(s,c,['a','b']);s.tx(()=>startRetentionInTx(s.db,['a','b'],s.db.prepare('SELECT unixepoch() t').get().t-10,'coverage'));s.adminDelete('b');
 a.throws(()=>s.collections.previewMembership({type:'dissolve',collectionId:c}),/content_unavailable/);a.equal(s.collections.get(c).lifecycle,'deleted');
});
test('expired anonymous share cannot read content, and already materialized deliveries cannot be sent',async t=>{
 const {store:s,addSource}=collectionFixture(t,{retentionSeconds:10});const sub=subscribe(s);addSource('a');s.publish(s.claim('a','queued'),JSON.stringify({versionId:'v1',segments:[{id:'s0',text:'private'}]}));s.publish(s.claim('a','minutes_queued'),JSON.stringify({summary:'hello',discussion:[],actions:[],decisions:[],openQuestions:[]}));
 const share=s.createShare('a',true,1);const now=s.db.prepare('SELECT unixepoch() t').get().t;
 s.db.prepare('UPDATE subscription_deliveries SET payload_json=?,share_expires_at=?').run(JSON.stringify({headers:{},body:'private frozen'}),now+1000);
 s.db.prepare("UPDATE meetings SET retention_started_at=? WHERE id='a'").run(now-10);
 const sent=[];await drainSubscriptions(s,{baseUrl:'https://source.test',fetchImpl:async(_u,r)=>{sent.push(JSON.parse(r.body));return new Response('{}')}});a.ok(sent.every(e=>e.event==='meeting.recording.deleted'));a.equal(s.readShare(share.token),null);
 a.ok(s.db.prepare("SELECT 1 FROM collection_outbox o JOIN collection_events e ON e.event_id=o.event_id WHERE e.event='meeting.recording.deleted' AND o.subscription_id=?").get(sub));
});

import {test} from 'node:test';import {DatabaseSync} from 'node:sqlite';import {strict as a} from 'node:assert';import {mkdtempSync,rmSync,existsSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {createHash} from 'node:crypto';import {MeetingStore} from '../src/store.mjs';import {restoreDatabase} from '../src/restore.mjs';import {backupDatabase} from '../src/backup.mjs';import {SubscriptionStore,reserveWecomSlot} from '../src/subscriptions.mjs';import {readSubscriptionSnapshot} from '../src/subscription-restore.mjs';
const digest=x=>createHash('sha256').update(x).digest('hex');
test('offline restore applies newer tombstones and revocations before opening to clients',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-restore-')),live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');
 try {let s=new MeetingStore(live);const token='x'.repeat(40),b=Buffer.from('audio');s.registerDevice('d',token);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.db.prepare('VACUUM INTO ?').run(backup);s.adminDelete('m');s.revokeDevice('d',digest(token),'event-old');s.create('d','newer');s.cancel('d','newer');s.close();
  const result=restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});a.equal(result.tombstones,2);a.equal(result.revocations,1);s=new MeetingStore(out);a.throws(()=>s.adminGet('m'),/not_found/);a.throws(()=>s.create('d','m'),/not_found/);a.throws(()=>s.create('d','newer'),/conflict/);a.equal(s.authenticate(token),null);a.equal(s.db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n,0);s.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/EEXIST/);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test('restore fails closed for incompatible safety database and removes incomplete output',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const path=join(dir,'db'),out=join(dir,'out');const s=new MeetingStore(path);s.close();a.throws(()=>restoreDatabase({backupPath:path,safetyPath:join(dir,'missing'),outputPath:out}));a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore rejects safety state from a different service instance',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const one=join(dir,'one'),two=join(dir,'two'),out=join(dir,'out');new MeetingStore(one).close();new MeetingStore(two).close();a.throws(()=>restoreDatabase({backupPath:one,safetyPath:two,outputPath:out}),/database_identity_mismatch/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore invalidates a backed-up running lease and requeues the task',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);const b=Buffer.from('audio');s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});const old=s.claim('m','queued');s.db.prepare('VACUUM INTO ?').run(backup);s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.list('d','m').state,'queued');a.equal(s.renew(old),false);a.equal(s.publish(old,'late'),false);a.ok(s.claim('m','queued'));s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore refuses a backup that would lose a later acknowledged recording',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);s.db.prepare('VACUUM INTO ?').run(backup);const b=Buffer.from('new audio');s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/acknowledged_audio_missing/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore refuses corruption of acknowledged audio even when manifest matches',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);const b=Buffer.from('audio');s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.db.prepare('VACUUM INTO ?').run(backup);s.close();s=new MeetingStore(backup);s.db.prepare('UPDATE chunks SET data=? WHERE meeting_id=?').run(Buffer.from('other'),'m');s.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/acknowledged_audio_corrupt/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore refuses to discard completed transcript versions added after backup',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');const s=new MeetingStore(live),b=Buffer.from('audio');s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.db.prepare('VACUUM INTO ?').run(backup);s.publish(s.claim('m','queued'),JSON.stringify({versionId:'v1',segments:[{id:'s0',text:'hello'}]}));s.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/transcript_history_missing/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore applies a retention deletion to a backup taken before expiry',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live),b=Buffer.from('audio');s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.publish(s.claim('m','queued'),JSON.stringify({versionId:'v1',segments:[{id:'s0',text:'hello'}]}));s.publish(s.claim('m','minutes_queued'),JSON.stringify({summary:'hello'}));s.db.prepare('VACUUM INTO ?').run(backup);s.db.exec("UPDATE meetings SET retention_started_at=0 WHERE id='m'");s.expireCompleted(10);s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.throws(()=>s.adminGet('m'),/not_found/);a.equal(s.db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n,0);s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restoring an older backup preserves revocation event replay',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),token='x'.repeat(40),credentialId=digest(token);let s=new MeetingStore(live);s.registerDevice('d',token);s.db.prepare('VACUUM INTO ?').run(backup);s.revokeDevice('d',credentialId,'reset-1');s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.deepEqual(s.revokeDevice('d',credentialId,'reset-1'),{eventId:'reset-1',revoked:true});a.equal(s.authenticate(token),null);s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore preserves current pairing, later-created devices and old credential ownership',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),old='o'.repeat(40),next='n'.repeat(40),other='q'.repeat(40);let s=new MeetingStore(live);s.registerDevice('d',old);s.db.prepare('VACUUM INTO ?').run(backup);s.revokeDevice('d',digest(old),'reset-1');s.registerDevice('d',next);s.registerDevice('later',other);s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.authenticate(old),null);a.equal(s.authenticate(next),'d');a.equal(s.authenticate(other),'later');a.deepEqual(s.revokeDevice('d',digest(old),'reset-1'),{eventId:'reset-1',revoked:true});a.equal(s.authenticate(next),'d');s.revokeDevice('d',digest(next),'reset-2');a.equal(s.authenticate(next),null);s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore upgrades an older backup schema before applying newer revocations',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),token='x'.repeat(40);let s=new MeetingStore(live);s.registerDevice('d',token);s.db.prepare('VACUUM INTO ?').run(backup);s.revokeDevice('d',digest(token),'reset-1');s.close();const b=new DatabaseSync(backup);b.exec('DROP TABLE revocation_events');b.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.authenticate(token),null);a.equal(s.revocationEvents('d')[0].eventId,'reset-1');s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore retains a later retranscription request rather than resurrecting obsolete current results',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('audio');let s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.publish(s.claim('m','queued'),JSON.stringify({versionId:'old',segments:[{id:'s0',text:'old'}]}));s.publish(s.claim('m','minutes_queued'),JSON.stringify({summary:'old'}));s.db.prepare('VACUUM INTO ?').run(backup);s.adminRetranscribe('m');s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);const m=s.adminGet('m');a.equal(m.state,'queued');a.equal(m.transcript,null);a.equal(m.minutes,null);a.equal(s.adminVersions('m').transcripts.length,1);a.ok(s.claim('m','queued'));s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore preserves the newest incomplete minutes batch checkpoint and fences old lease',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('audio'),key='a'.repeat(64);let s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.publish(s.claim('m','queued'),JSON.stringify({versionId:'v',segments:[{id:'s0',text:'text'}]}));s.db.prepare('VACUUM INTO ?').run(backup);const old=s.claim('m','minutes_queued');s.batchPut(old,'v',key,'{"summary":"done"}');s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.adminGet('m').state,'minutes_queued');a.equal(s.renew(old),false);const lease=s.claim('m','minutes_queued');a.equal(JSON.parse(s.batchGet(lease,'v',key)).summary,'done');s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore carries later attempt history and closes abandoned attempts',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('audio');let s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.db.prepare('VACUUM INTO ?').run(backup);const lease=s.claim('m','queued');s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);const attempts=s.adminAttempts('m');a.equal(attempts.length,1);a.equal(attempts[0].generation,lease.generation);a.equal(attempts[0].outcome,'recovered');a.ok(attempts[0].ended_at);a.equal(s.adminGet('m').state,'queued');s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore preserves recording time and rejects mismatched time metadata',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),bad=join(dir,'bad'),b=Buffer.from('audio');let s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user',recordedAt:1793366400,timeTrust:'unverified'});s.db.prepare('VACUUM INTO ?').run(backup);s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.adminGet('m').recorded_at,1793366400);a.equal(s.adminGet('m').time_trust,'unverified');s.close();const db=new DatabaseSync(backup);db.exec("UPDATE meetings SET time_trust='trusted' WHERE id='m'");db.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:bad}),/acknowledged_audio_missing/);a.equal(existsSync(bad),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore preserves later unconfirmed upload and its legacy high-block limit',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('x');let s=new MeetingStore(live);s.registerDevice('d','d'.repeat(40));s.db.prepare('VACUUM INTO ?').run(backup);s.create('d','legacy');s.db.prepare("UPDATE meetings SET chunk_limit=100000 WHERE id='legacy'").run();s.put('d','legacy',9000,b,digest(b));s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);s.create('d','legacy');a.equal(s.list('d','legacy').chunks[0].seq,9000);a.equal(s.put('d','legacy',9001,b,digest(b)),true);a.equal(s.list('d','legacy').committed,false);s.create('d','new');a.throws(()=>s.put('d','new',9000,b,digest(b)),/limit/);s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore rejects a pending-upload ownership conflict',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);s.create('d','m');s.db.prepare('VACUUM INTO ?').run(backup);s.db.prepare("UPDATE meetings SET owner='e' WHERE id='m'").run();s.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/pending_upload_conflict/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restored pending upload reports damaged chunks and can be repaired and finalized',async()=>{const {sampleOgg}=await import('./fixtures.mjs');const {createMeetingRouter}=await import('../src/routes.mjs');const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),token='d'.repeat(40),admin='a'.repeat(40),audio=sampleOgg(),a0=audio.subarray(0,50),a1=audio.subarray(50);let s=new MeetingStore(live);s.registerDevice('d',token);s.db.prepare('VACUUM INTO ?').run(backup);s.create('d','m');s.put('d','m',0,a0,digest(a0));s.put('d','m',1,a1,digest(a1));s.db.prepare("UPDATE chunks SET data=? WHERE meeting_id='m' AND seq=1").run(Buffer.alloc(a1.length,7));s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);const app=createMeetingRouter(s,{adminToken:admin}),headers={authorization:`Bearer ${token}`};let r=await app.request('/meetings/m',{headers}),status=await r.json();a.equal(status.committed,false);a.equal(status.chunks[0].valid,true);a.equal(status.chunks[1].valid,false);r=await app.request('/meetings/m/chunks/1',{method:'PUT',headers:{...headers,'x-content-sha256':digest(a1)},body:a1});a.equal((await r.json()).repaired,true);r=await app.request('/meetings/m/finalize',{method:'POST',headers,body:JSON.stringify({count:2,bytes:audio.length,digest:digest(audio),reason:'user'})});a.equal(r.status,200);a.equal((await r.json()).committed,true);s.close()}finally{rmSync(dir,{recursive:true,force:true})}});

test('restore preserves a cancellation received before any upload creation',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);s.db.prepare('VACUUM INTO ?').run(backup);s.cancel('d','never-created');s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.list('d','never-created').state,'cancelled');a.throws(()=>s.create('d','never-created'),/conflict/);s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore refuses to resurrect an acknowledged meeting absent from latest safety state',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('audio');const s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.db.prepare('VACUUM INTO ?').run(backup);s.db.exec("DELETE FROM chunks WHERE meeting_id='m'; DELETE FROM collection_members WHERE recording_id='m'; DELETE FROM collections WHERE anchor='m'; DELETE FROM meetings WHERE id='m'");s.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/meeting_not_in_safety/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore rejects foreign-key corruption in backup or safety state',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out1=join(dir,'out1'),out2=join(dir,'out2');let s=new MeetingStore(live);s.db.prepare('VACUUM INTO ?').run(backup);s.close();let db=new DatabaseSync(backup);db.exec('PRAGMA foreign_keys=OFF');db.prepare('INSERT INTO chunks(meeting_id,seq,digest,data) VALUES(?,?,?,?)').run('orphan',0,digest(Buffer.from('x')),Buffer.from('x'));db.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out1}),/restore_foreign_key_failed/);a.equal(existsSync(out1),false);db=new DatabaseSync(backup);db.exec('DELETE FROM chunks');db.close();db=new DatabaseSync(live);db.exec('PRAGMA foreign_keys=OFF');db.prepare('INSERT INTO chunks(meeting_id,seq,digest,data) VALUES(?,?,?,?)').run('orphan',0,digest(Buffer.from('x')),Buffer.from('x'));db.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out2}),/safety_foreign_key_failed/);a.equal(existsSync(out2),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore rejects and preserves a pre-existing output journal',async()=>{const {writeFileSync,readFileSync}=await import('node:fs');const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),side=out+'-journal';const s=new MeetingStore(live);s.db.prepare('VACUUM INTO ?').run(backup);s.close();writeFileSync(side,'preserve');a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/output_sidecar_exists/);a.equal(existsSync(out),false);a.equal(readFileSync(side,'utf8'),'preserve')}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore rejects silently incomplete tombstone cleanup',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('audio');let s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.db.prepare('VACUUM INTO ?').run(backup);s.adminDelete('m');s.close();const db=new DatabaseSync(backup);db.exec("CREATE TRIGGER keep_chunk BEFORE DELETE ON chunks BEGIN SELECT RAISE(IGNORE); END");db.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/deletion_incomplete/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restoring a pre-deletion backup does not restore deleted metadata',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('audio');let s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user',recordedAt:1793366400,timeTrust:'trusted'});s.db.prepare('VACUUM INTO ?').run(backup);s.adminDelete('m');s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);const row=s.db.prepare("SELECT owner,state,reason,chunks,bytes,digest,recorded_at,time_trust FROM meetings WHERE id='m'").get();a.deepEqual({...row},{owner:'d',state:'deleted',reason:null,chunks:null,bytes:null,digest:null,recorded_at:null,time_trust:'uncalibrated'});s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore rejects a tombstone that silently retains recording metadata',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('audio');let s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.db.prepare('VACUUM INTO ?').run(backup);s.adminDelete('m');s.close();const db=new DatabaseSync(backup);db.exec("CREATE TRIGGER retain_digest AFTER UPDATE OF state ON meetings WHEN NEW.state='deleted' BEGIN UPDATE meetings SET digest='sensitive' WHERE id=NEW.id; END");db.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/deletion_incomplete/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});

test('restore uses latest share state instead of resurrecting a deleted link',()=>{const dir=mkdtempSync(join(tmpdir(),'meeting-share-restore-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),b=Buffer.from('audio');let s=new MeetingStore(live);s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.publish(s.claim('m','queued'),JSON.stringify({versionId:'v',segments:[{id:'s0',text:'text'}]}));s.publish(s.claim('m','minutes_queued'),JSON.stringify({summary:'summary'}));const old=s.createShare('m',false,7);s.db.prepare('VACUUM INTO ?').run(backup);s.db.prepare('DELETE FROM meeting_shares').run();const fresh=s.createShare('m',true,7);s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.readShare(old.token),null);a.equal(s.readShare(fresh.token).transcript,'text');s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore invalidates all shares when safety schema and marker are both absent',()=>{const dir=mkdtempSync(join(tmpdir(),'share-old-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);s.db.prepare('VACUUM INTO ?').run(backup);s.db.exec("DROP TABLE meeting_shares; DELETE FROM service_metadata WHERE key='share_schema'");s.close();const result=restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});a.equal(result.shareStatus,'unverified_invalidated');s=new MeetingStore(out);a.equal(s.db.prepare('SELECT count(*) n FROM meeting_shares').get().n,0);s.close()}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore refuses a safety database whose share marker and table disagree',()=>{const dir=mkdtempSync(join(tmpdir(),'share-bad-'));try{const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');const s=new MeetingStore(live);s.db.prepare('VACUUM INTO ?').run(backup);s.db.exec('DROP TABLE meeting_shares');s.close();a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),/invalid_share_schema/);a.equal(existsSync(out),false)}finally{rmSync(dir,{recursive:true,force:true})}});
test('restore replays later manual minutes and removes them when deleted',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-edits-'));try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),deleted=join(dir,'deleted');let s=new MeetingStore(live);const b=Buffer.from('audio');s.create('d','m');s.put('d','m',0,b,digest(b));s.finalize('d','m',{count:1,bytes:b.length,digest:digest(b),reason:'user'});const mins=JSON.stringify({summary:'original'});s.db.prepare("UPDATE meetings SET state='completed',minutes=? WHERE id='m'").run(mins);s.db.prepare('VACUUM INTO ?').run(backup);s.adminSaveMinutes('m','# edited',0,digest(mins));s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.adminGet('m').edited_minutes,'# edited');s.close();s=new MeetingStore(live);s.adminDelete('m');s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:deleted});s=new MeetingStore(deleted);a.equal(s.db.prepare('SELECT COUNT(*) AS n FROM minutes_edits').get().n,0);s.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('restore preserves the transcript version associated with a shared manual edit',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-share-edit-'));try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),audio=Buffer.from('audio');let s=new MeetingStore(live);
  s.create('d','m');s.put('d','m',0,audio,digest(audio));s.finalize('d','m',{count:1,bytes:audio.length,digest:digest(audio),reason:'user'});
  s.publish(s.claim('m','queued'),JSON.stringify({versionId:'v',segments:[{id:'s0',text:'transcript'}]}));const minutes=JSON.stringify({summary:'generated'});s.publish(s.claim('m','minutes_queued'),minutes);s.db.prepare('VACUUM INTO ?').run(backup);
  s.adminSaveMinutes('m','# saved edit',0,digest(minutes));const link=s.createShare('m',true,7);s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);
  const shared=s.readShare(link.token);a.equal(shared.minutesMarkdown,'# saved edit');a.equal(shared.transcript,'transcript');s.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('restore preserves the explicit share download permission',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-share-download-'));try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),audio=Buffer.from('audio');let s=new MeetingStore(live);
  s.create('d','m');s.put('d','m',0,audio,digest(audio));s.finalize('d','m',{count:1,bytes:audio.length,digest:digest(audio),reason:'user'});s.publish(s.claim('m','queued'),JSON.stringify({versionId:'v',segments:[{id:'s0',text:'transcript'}]}));s.publish(s.claim('m','minutes_queued'),JSON.stringify({summary:'minutes'}));
  s.db.prepare('VACUUM INTO ?').run(backup);const now=Math.floor(Date.now()/1000),link=s.createShare('m',true,7,now,true);s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.readShare(link.token).allowDownload,true);s.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('restore migrates version 1 safety shares with downloading disabled',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-share-v1-'));try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),audio=Buffer.from('audio');let s=new MeetingStore(live);
  s.create('d','m');s.put('d','m',0,audio,digest(audio));s.finalize('d','m',{count:1,bytes:audio.length,digest:digest(audio),reason:'user'});s.publish(s.claim('m','queued'),JSON.stringify({versionId:'v',segments:[{id:'s0',text:'transcript'}]}));s.publish(s.claim('m','minutes_queued'),JSON.stringify({summary:'minutes'}));const link=s.createShare('m',true,7);
  s.db.prepare('VACUUM INTO ?').run(backup);s.db.exec("ALTER TABLE meeting_shares DROP COLUMN allow_download; UPDATE service_metadata SET value='1' WHERE key='share_schema'");s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.readShare(link.token).allowDownload,false);s.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('restore uses latest review state rather than resurrecting an older review',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-review-restore-'));try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),audio=Buffer.from('audio');let s=new MeetingStore(live);
  s.create('d','m');s.put('d','m',0,audio,digest(audio));s.finalize('d','m',{count:1,bytes:audio.length,digest:digest(audio),reason:'user'});s.publish(s.claim('m','queued'),JSON.stringify({versionId:'v',segments:[{id:'s0',text:'transcript'}]}));const minutes=JSON.stringify({summary:'minutes'});s.publish(s.claim('m','minutes_queued'),minutes);s.markReviewed('m',s.adminGet('m').reviewKey);s.db.prepare('VACUUM INTO ?').run(backup);
  s.db.prepare('DELETE FROM meeting_reviews WHERE meeting_id=?').run('m');s.close();restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.adminGet('m').reviewed,false);s.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('restore reconciles subscriptions, frozen retries, terminal events and rate slots from latest safety',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-subscription-restore-'));
 try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);const subscriptions=new SubscriptionStore(s.db),url='https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=dddddddddddddddd';
  for(const id of ['m','deleted','cancelled'])s.create('d',id);
  const revoked=subscriptions.createWecom({name:'旧群',callbackUrl:url,now:1});
  s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at) VALUES('old-deleted',?,'deleted',0,1),('old-cancelled',?,'cancelled',0,1)").run(revoked.id,revoked.id);
  backupDatabase({sourcePath:live,outputPath:backup});
  subscriptions.revoke(revoked.id,2);
  const addedUrl='https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=eeeeeeeeeeeeeeee',added=subscriptions.createWecom({name:'新群',callbackUrl:addedUrl,days:14,includeTranscript:true,now:3});
  const frozen=JSON.stringify({headers:{'content-type':'application/json'},body:'{"shareUrl":"https://example.test/share#frozen-secret"}'});
  const insert=s.db.prepare('INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,next_attempt_at,created_at,delivered_at,last_error,payload_json,share_expires_at,failed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  insert.run('retry',added.id,'m',0,2,88,4,null,'timeout',frozen,999,null);
  insert.run('delivered',added.id,'m',1,1,0,5,6,null,null,999,null);
  insert.run('terminal',added.id,'m',2,3,0,7,null,'http_400',null,999,8);
  s.db.prepare("DELETE FROM subscription_deliveries WHERE event_id IN ('old-deleted','old-cancelled')").run();
  s.adminDelete('deleted');s.cancel('d','cancelled');reserveWecomSlot(s.db,url,20);reserveWecomSlot(s.db,addedUrl,40);
  const expected=readSubscriptionSnapshot(s.db);s.close();
  restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);
  a.equal(s.db.prepare('SELECT status FROM meeting_subscriptions WHERE id=?').get(revoked.id).status,'revoked');
  a.equal(s.db.prepare('SELECT name FROM meeting_subscriptions WHERE id=?').get(added.id).name,'新群');
  a.deepEqual(readSubscriptionSnapshot(s.db),expected);
  a.equal(s.db.prepare("SELECT payload_json FROM subscription_deliveries WHERE event_id='retry'").get().payload_json,frozen);
  a.equal(s.db.prepare("SELECT attempts FROM subscription_deliveries WHERE event_id='retry'").get().attempts,2);
  a.equal(s.db.prepare("SELECT next_attempt_at FROM subscription_deliveries WHERE event_id='retry'").get().next_attempt_at,88);
  a.equal(s.db.prepare("SELECT payload_json FROM subscription_deliveries WHERE event_id='delivered'").get().payload_json,null);
  a.equal(s.db.prepare("SELECT payload_json FROM subscription_deliveries WHERE event_id='terminal'").get().payload_json,null);
  a.equal(s.db.prepare("SELECT COUNT(*) AS n FROM subscription_deliveries WHERE event_id IN ('old-deleted','old-cancelled')").get().n,0);
  a.equal(s.db.prepare("SELECT COUNT(*) AS n FROM subscription_deliveries WHERE meeting_id IN ('deleted','cancelled') AND delivered_at IS NULL AND failed_at IS NULL").get().n,0);
  a.deepEqual(s.db.prepare('SELECT webhook_hash,next_allowed_at FROM wecom_rate_limits ORDER BY webhook_hash').all(),expected.rateLimits);
  s.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('restore clears subscriptions from an unsanitized legacy backup when safety lacks schema',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-subscription-legacy-null-'));
 try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),s=new MeetingStore(live),subscriptions=new SubscriptionStore(s.db);
  s.create('d','m');const bot=subscriptions.createWecom({name:'legacy',callbackUrl:'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=gggggggggggggggg',now:1});
  s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at) VALUES('legacy-event',?,'m',0,1)").run(bot.id);
  s.db.prepare('INSERT INTO wecom_rate_limits(webhook_hash,next_allowed_at) VALUES(?,?)').run('b'.repeat(64),2);
  s.db.prepare('VACUUM INTO ?').run(backup);
  s.db.exec("DELETE FROM subscription_deliveries; DELETE FROM wecom_rate_limits; DELETE FROM meeting_subscriptions; DELETE FROM service_metadata WHERE key='subscription_schema'");s.close();
  restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});const restored=new MeetingStore(out);
  for(const table of ['meeting_subscriptions','subscription_deliveries','wecom_rate_limits'])a.equal(restored.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,0);
  restored.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

const corruptSubscriptionCases=[
 ['bad channel',(s,bot)=>{s.db.exec('PRAGMA ignore_check_constraints=ON');s.db.prepare("UPDATE meeting_subscriptions SET channel='broken' WHERE id=?").run(bot.id)}],
 ['invalid status',(s,bot)=>{s.db.exec('PRAGMA ignore_check_constraints=ON');s.db.prepare("UPDATE meeting_subscriptions SET status='unknown' WHERE id=?").run(bot.id)}],
 ['invalid timestamps',(s,bot)=>{s.db.prepare('UPDATE meeting_subscriptions SET created_at=-1 WHERE id=?').run(bot.id)}],
 ['invalid reviewed_at',(s,bot)=>{s.db.prepare('UPDATE meeting_subscriptions SET reviewed_at=-1 WHERE id=?').run(bot.id)}],
 ['invalid share_expires_at without payload',(s,bot)=>{s.create('d','m');s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at,share_expires_at) VALUES('event',?,'m',0,1,-1)").run(bot.id)}],
 ['array payload headers',(s,bot)=>{s.create('d','m');s.db.prepare('INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at,payload_json,share_expires_at) VALUES(?,?,?,?,?,?,?)').run('event',bot.id,'m',0,1,'{"headers":[],"body":"{}"}',9)}],
 ['malformed payload JSON',(s,bot)=>{s.create('d','m');s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at,payload_json,share_expires_at) VALUES('event',?,'m',0,1,'not-json',9)").run(bot.id)}],
 ['terminal row with payload',(s,bot)=>{s.create('d','m');s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at,payload_json,share_expires_at,failed_at) VALUES('event',?,'m',0,1,'{}',9,2)").run(bot.id)}],
 ['delivered row with payload',(s,bot)=>{s.create('d','m');s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at,payload_json,share_expires_at,delivered_at) VALUES('event',?,'m',0,1,'{}',9,2)").run(bot.id)}],
 ['foreign-key violation',(s,bot)=>{s.db.exec('PRAGMA foreign_keys=OFF');s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,created_at) VALUES('event',?,'missing',0,1)").run(bot.id)}]
];
for(const [name,corrupt] of corruptSubscriptionCases)test(`restore rejects ${name} without leaking secrets or leaving output`,()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-subscription-corrupt-'));
 try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),secret='https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=ffffffffffffffff';let s=new MeetingStore(live);s.db.prepare('VACUUM INTO ?').run(backup);const bot=new SubscriptionStore(s.db).createWecom({name:'secret subscription',callbackUrl:secret,now:1});corrupt(s,bot);s.close();
  a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),error=>{a.equal(error.message,'invalid_subscription_state');a.equal(error.message.includes(secret),false);a.equal(error.message.includes(bot.id),false);return true});
  a.equal(existsSync(out),false);
 }finally{rmSync(dir,{recursive:true,force:true})}
});


const contradictoryDeliveryCases=[
 ['attempted pending timeout without payload',"INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,created_at,last_error) VALUES('event',?,'m',0,1,1,'timeout')"],
 ['terminal without error',"INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,created_at,failed_at) VALUES('event',?,'m',0,1,1,2)"],
 ['retryable error on terminal row',"INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,created_at,failed_at,last_error) VALUES('event',?,'m',0,1,1,2,'http_503')"],
 ['terminal error on pending row',"INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,created_at,last_error,payload_json,share_expires_at) VALUES('event',?,'m',0,1,1,'http_400','{\"headers\":{},\"body\":\"{}\"}',9)"],
 ['contradictory delivered and failed timestamps',"INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,created_at,delivered_at,failed_at,last_error) VALUES('event',?,'m',0,1,1,2,3,'http_400')"],
 ['delivered row retaining an error',"INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,created_at,delivered_at,last_error) VALUES('event',?,'m',0,1,1,2,'http_503')"],
 ['attempted pending row without retryable error',"INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,created_at,payload_json,share_expires_at) VALUES('event',?,'m',0,1,1,'{\"headers\":{},\"body\":\"{}\"}',9)"]
];
for(const [name,sql] of contradictoryDeliveryCases)test(`restore rejects ${name} with exact error and no output`,()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-subscription-state-'));
 try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out'),s=new MeetingStore(live);
  s.db.prepare('VACUUM INTO ?').run(backup);const bot=new SubscriptionStore(s.db).createWecom({name:'群',callbackUrl:'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=hhhhhhhhhhhhhhhh',now:1});s.create('d','m');
  s.db.prepare(sql).run(bot.id);s.close();
  a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out}),error=>error.message==='invalid_subscription_state');
  a.equal(existsSync(out),false);
 }finally{rmSync(dir,{recursive:true,force:true})}
});


test('pre-freeze ordinary retry migrates to first attempt then restores and delivers one frozen share',async()=>{
 const {drainSubscriptions}=await import('../src/subscriptions.mjs');
 const dir=mkdtempSync(join(tmpdir(),'meeting-prefreeze-retry-'));
 try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);const subscriptions=new SubscriptionStore(s.db);
  const applied=subscriptions.apply('ordinary','https://subscriber.example/hooks','callback-secret-123',1);subscriptions.review(applied.id,true,1);
  const audio=Buffer.from('audio');s.create('d','m');s.put('d','m',0,audio,digest(audio));s.finalize('d','m',{count:1,bytes:audio.length,digest:digest(audio),reason:'user'});
  s.db.prepare("UPDATE meetings SET state='completed',minutes=?,completed_at=2 WHERE id='m'").run(JSON.stringify({summary:'minutes'}));
  s.db.prepare('VACUUM INTO ?').run(backup);
  s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,next_attempt_at,created_at,last_error) VALUES('legacy-retry',?,'m',0,2,88,4,'timeout')").run(applied.id);s.close();
  const legacy=new DatabaseSync(live);
  legacy.exec(`ALTER TABLE meeting_subscriptions DROP COLUMN channel;
   ALTER TABLE subscription_deliveries DROP COLUMN payload_json;
   ALTER TABLE subscription_deliveries DROP COLUMN share_expires_at;
   ALTER TABLE subscription_deliveries DROP COLUMN failed_at;
   DELETE FROM service_metadata WHERE key='subscription_schema';`);legacy.close();
  s=new MeetingStore(live);
  a.deepEqual({...s.db.prepare("SELECT attempts,next_attempt_at,last_error,payload_json,share_expires_at FROM subscription_deliveries WHERE event_id='legacy-retry'").get()},{attempts:0,next_attempt_at:0,last_error:null,payload_json:null,share_expires_at:null});s.close();
  restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);
  a.deepEqual({...s.db.prepare("SELECT attempts,next_attempt_at,last_error,payload_json,share_expires_at FROM subscription_deliveries WHERE event_id='legacy-retry'").get()},{attempts:0,next_attempt_at:0,last_error:null,payload_json:null,share_expires_at:null});
  let request;
  await drainSubscriptions(s,{baseUrl:'https://example.com',now:()=>10,fetchImpl:async(_url,options)=>{request=options;return new Response(null,{status:204})}});
  const event=JSON.parse(request.body),row=s.db.prepare("SELECT attempts,delivered_at,failed_at,last_error,payload_json FROM subscription_deliveries WHERE event_id='legacy-retry'").get();
  a.equal(event.eventId,'legacy-retry');a.match(event.shareUrl,/^https:\/\/example\.com\/share#/);a.equal(request.headers.authorization,'Bearer callback-secret-123');
  a.equal(s.db.prepare('SELECT COUNT(*) AS n FROM meeting_shares').get().n,1);
  a.deepEqual({...row},{attempts:0,delivered_at:10,failed_at:null,last_error:null,payload_json:null});s.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('current marked schema never rewrites an invalid attempted pending row',async()=>{
 const {initializeSubscriptions}=await import('../src/subscriptions.mjs');
 const s=new MeetingStore(':memory:'),subscriptions=new SubscriptionStore(s.db);
 try{
  const applied=subscriptions.apply('ordinary','https://subscriber.example/hooks',null,1);subscriptions.review(applied.id,true,1);s.create('d','m');
  s.db.prepare("INSERT INTO subscription_deliveries(event_id,subscription_id,meeting_id,meeting_generation,attempts,next_attempt_at,created_at,last_error) VALUES('current-bad',?,'m',0,1,5,1,'timeout')").run(applied.id);
  initializeSubscriptions(s.db);
  a.equal(s.db.prepare("SELECT attempts FROM subscription_deliveries WHERE event_id='current-bad'").get().attempts,1);
  a.throws(()=>readSubscriptionSnapshot(s.db),error=>error.message==='invalid_subscription_state');
 }finally{s.close()}
});

test('restore preserves confirmed end and refuses old backup losing that end',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-end-restore-'));
 try{
  const live=join(dir,'live'),backup=join(dir,'backup'),older=join(dir,'older'),out=join(dir,'out');
  let s=new MeetingStore(live);const b=Buffer.alloc(100);b.write('SCR1');b.writeUInt32LE(1,20);b.set([3,0xf8,0xff,0xfe],96);
  const manifest={digest:digest(b),reason:'user',recordedAt:1796000000,timeTrust:'trusted',endedAt:1796000380};
  s.putAudio('d','end',b,manifest);s.db.prepare('VACUUM INTO ?').run(backup);s.db.prepare('VACUUM INTO ?').run(older);s.close();
  const old=new DatabaseSync(older);old.exec('ALTER TABLE meetings DROP COLUMN ended_at');old.close();
  a.throws(()=>restoreDatabase({backupPath:older,safetyPath:live,outputPath:join(dir,'refused')}),/acknowledged_audio_missing/);
  restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});s=new MeetingStore(out);a.equal(s.list('d','end').manifest.endedAt,manifest.endedAt);s.close();
  const changed=new DatabaseSync(backup);changed.exec('UPDATE meetings SET ended_at=ended_at+1');changed.close();
  a.throws(()=>restoreDatabase({backupPath:backup,safetyPath:live,outputPath:join(dir,'conflict')}),/acknowledged_audio_missing/);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test('restore reads an old safety schema without modifying it and migration is repeatable',()=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-old-end-'));
 try{
  const live=join(dir,'live'),backup=join(dir,'backup'),out=join(dir,'out');let s=new MeetingStore(live);const b=Buffer.from('audio');
  s.create('d','old');s.put('d','old',0,b,digest(b));s.finalize('d','old',{count:1,bytes:b.length,digest:digest(b),reason:'user'});s.db.prepare('VACUUM INTO ?').run(backup);s.close();
  for(const path of [live,backup]){const db=new DatabaseSync(path);db.exec('ALTER TABLE meetings DROP COLUMN ended_at');db.close()}
  restoreDatabase({backupPath:backup,safetyPath:live,outputPath:out});
  const safety=new DatabaseSync(live,{readOnly:true});a.equal(safety.prepare('PRAGMA table_info(meetings)').all().some(c=>c.name==='ended_at'),false);safety.close();
  for(let i=0;i<2;i++){s=new MeetingStore(out);a.equal(s.list('d','old').manifest.endedAt,null);s.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('device operations survive restore and require intact safety history',async t=>{
 const {issueDevice,cancelUpload}=await import('../src/device-management.mjs');
 const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const safetyPath=join(dir,'live'),backupPath=join(dir,'backup'),outputPath=join(dir,'out');
 const live=new MeetingStore(safetyPath),token=Buffer.alloc(32,1).toString('base64url');
 backupDatabase({sourcePath:safetyPath,outputPath:backupPath});
 const args=['admin','op','d',token];
 issueDevice(live,...args);
 live.revokeDevice('d',digest(token),'rev');
 const cancelArgs=['admin','cleanup',{deviceId:'d',credentialId:digest(token),uploadId:'later'}];
 const cancelled=cancelUpload(live,...cancelArgs);
 live.close();
 restoreDatabase({safetyPath,backupPath,outputPath});
 const restored=new MeetingStore(outputPath);
 a.equal(issueDevice(restored,...args).revoked,true);
 a.deepEqual(cancelUpload(restored,...cancelArgs),cancelled);
 a.throws(()=>restored.create('d','later'),/conflict/);
 restored.close();
 const latest=join(dir,'latest');
 backupDatabase({sourcePath:safetyPath,outputPath:latest});
 a.throws(()=>restoreDatabase({safetyPath:backupPath,backupPath:latest,outputPath:join(dir,'bad')}),/stale_device_ledger/);
 for(const table of ['revocation_events','device_operations']){
  const damaged=join(dir,table);
  const db=new DatabaseSync(safetyPath);
  db.prepare('VACUUM INTO ?').run(damaged);
  db.close();
  const broken=new DatabaseSync(damaged);
  broken.exec('DELETE FROM '+table);
  broken.close();
  a.throws(()=>restoreDatabase({safetyPath:damaged,backupPath,outputPath:damaged+'-restore'}),/device_ledger/);
  a.throws(()=>backupDatabase({sourcePath:damaged,outputPath:damaged+'-backup'}),/device_ledger/);
 }
});

test('pre-ledger backup and safety restore together without silently downgrading new backups',t=>{
 const dir=mkdtempSync(join(tmpdir(),'meeting-restore-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const safetyPath=join(dir,'live'),backupPath=join(dir,'backup'),outputPath=join(dir,'out');
 const live=new MeetingStore(safetyPath);
 live.registerDevice('d','a'.repeat(48));
 for(const table of ['device_operations','revocation_events','device_credentials','revoked_tokens']){
  live.db.exec('DROP TRIGGER count_'+table);
  live.db.prepare('DELETE FROM service_metadata WHERE key=?').run(table+'_count');
 }
 live.db.exec('DROP TABLE device_operations');
 live.db.prepare('VACUUM INTO ?').run(backupPath);
 live.revokeDevice('d',digest('a'.repeat(48)),'r');
 live.close();
 restoreDatabase({backupPath,safetyPath,outputPath});
 const restored=new MeetingStore(outputPath);
 a.equal(restored.db.prepare("SELECT revoked FROM devices WHERE id='d'").get().revoked,1);
 restored.close();
 a.throws(()=>restoreDatabase({backupPath:outputPath,safetyPath,outputPath:join(dir,'mixed')}),/device_ledger/);
 const db=new DatabaseSync(safetyPath);
 a.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='device_operations'").get(),undefined);
 db.exec("INSERT INTO service_metadata VALUES('revoked_tokens_count','1')");
 db.close();
 a.throws(()=>restoreDatabase({backupPath,safetyPath,outputPath:join(dir,'partial')}),/device_ledger/);
});

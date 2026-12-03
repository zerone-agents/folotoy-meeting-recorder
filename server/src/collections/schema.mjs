import {randomUUID,createHash} from 'node:crypto';
import {validateMinutes} from '../minutes.mjs';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
/** Called once during startup, before any deletion recovery; never nests a transaction. */
export function migrateCollections(db,{restoreMode=false}={}) {
 db.exec('BEGIN IMMEDIATE');try{
  const marker=db.prepare("SELECT value FROM service_metadata WHERE key='collection_schema'").get();
  if(marker&&marker.value!=='1')throw Error('incompatible_collection_schema');
  const columns=new Set(db.prepare('PRAGMA table_info(meetings)').all().map(x=>x.name));
  for(const [name,sql] of Object.entries({processing_mode:"TEXT NOT NULL DEFAULT 'legacy' CHECK(processing_mode IN ('legacy','collections'))",duration_ms:'INTEGER CHECK(duration_ms>0 AND duration_ms<=1800000)',grouping_pending:'INTEGER NOT NULL DEFAULT 0',retention_started_at:'INTEGER',retention_basis:'TEXT'}))if(!columns.has(name))db.exec(`ALTER TABLE meetings ADD COLUMN ${name} ${sql}`);
  db.exec(`
   CREATE TABLE IF NOT EXISTS collections (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
    anchor TEXT NOT NULL REFERENCES meetings(id), lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','deleted','merged')),
    merged_into TEXT, manual_managed INTEGER NOT NULL DEFAULT 0 CHECK(manual_managed IN (0,1)),
    membership_epoch INTEGER NOT NULL DEFAULT 1 CHECK(membership_epoch>0), source_version INTEGER NOT NULL DEFAULT 0 CHECK(source_version>=0),
    revoked_through_version INTEGER NOT NULL DEFAULT 0 CHECK(revoked_through_version>=0 AND revoked_through_version<=source_version),
    revision_counter INTEGER NOT NULL DEFAULT 0, latest_revision INTEGER, title_override TEXT,
    created_at INTEGER NOT NULL DEFAULT(unixepoch()), grouping_basis TEXT);
   CREATE INDEX IF NOT EXISTS collections_owner ON collections(owner,lifecycle);
   CREATE TABLE IF NOT EXISTS collection_members (
    recording_id TEXT PRIMARY KEY REFERENCES meetings(id), collection_id TEXT NOT NULL REFERENCES collections(id),
    ordinal INTEGER NOT NULL CHECK(ordinal>=0), UNIQUE(collection_id,ordinal));
   CREATE TABLE IF NOT EXISTS collection_revisions (
    collection_id TEXT NOT NULL REFERENCES collections(id), revision INTEGER NOT NULL CHECK(revision>0),
    snapshot_id TEXT NOT NULL UNIQUE, membership_epoch INTEGER NOT NULL, input_hash TEXT NOT NULL,
    parent_revision INTEGER, covered_count INTEGER NOT NULL CHECK(covered_count>0), model_key TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'valid' CHECK(state IN ('valid','revoked')), minutes TEXT, created_at INTEGER NOT NULL DEFAULT(unixepoch()),
    source_version INTEGER, PRIMARY KEY(collection_id,revision), UNIQUE(collection_id,input_hash,model_key));
   CREATE TABLE IF NOT EXISTS collection_revision_inputs (
    collection_id TEXT NOT NULL, revision INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    recording_id TEXT NOT NULL REFERENCES meetings(id), transcript_version TEXT NOT NULL,
    PRIMARY KEY(collection_id,revision,ordinal), UNIQUE(collection_id,revision,recording_id),
    FOREIGN KEY(collection_id,revision) REFERENCES collection_revisions(collection_id,revision));
   CREATE INDEX IF NOT EXISTS collection_input_recording ON collection_revision_inputs(recording_id);
   CREATE TABLE IF NOT EXISTS collection_edits (
    collection_id TEXT NOT NULL, source_revision INTEGER NOT NULL, edit_revision INTEGER NOT NULL, markdown TEXT NOT NULL,
    PRIMARY KEY(collection_id,source_revision), FOREIGN KEY(collection_id,source_revision) REFERENCES collection_revisions(collection_id,revision));
   CREATE TABLE IF NOT EXISTS collection_jobs (
    collection_id TEXT PRIMARY KEY REFERENCES collections(id), state TEXT NOT NULL DEFAULT 'queued', generation INTEGER NOT NULL DEFAULT 0,
    membership_epoch INTEGER NOT NULL, lease_token TEXT, lease_until INTEGER, parent_revision INTEGER,
    input_hash TEXT, model_key TEXT, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, last_error TEXT);
   CREATE TABLE IF NOT EXISTS collection_diagnostics (
    collection_id TEXT NOT NULL REFERENCES collections(id), generation INTEGER NOT NULL, input_hash TEXT NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY(collection_id,generation));
   CREATE TABLE IF NOT EXISTS collection_diagnostic_inputs (
    collection_id TEXT NOT NULL, generation INTEGER NOT NULL, recording_id TEXT NOT NULL REFERENCES meetings(id),
    PRIMARY KEY(collection_id,generation,recording_id), FOREIGN KEY(collection_id,generation) REFERENCES collection_diagnostics(collection_id,generation) ON DELETE CASCADE);
   CREATE TABLE IF NOT EXISTS collection_shares (
    token_hash TEXT PRIMARY KEY, collection_id TEXT NOT NULL, revision INTEGER NOT NULL,
    include_transcript INTEGER NOT NULL CHECK(include_transcript IN (0,1)), allow_download INTEGER NOT NULL CHECK(allow_download IN (0,1)),
    expires_at INTEGER NOT NULL, FOREIGN KEY(collection_id,revision) REFERENCES collection_revisions(collection_id,revision));
   CREATE TABLE IF NOT EXISTS collection_events (
    event_id TEXT PRIMARY KEY, collection_id TEXT REFERENCES collections(id), recording_id TEXT REFERENCES meetings(id),
    source_version INTEGER, event TEXT NOT NULL, details TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT(unixepoch()),
    UNIQUE(collection_id,source_version));
   CREATE TABLE IF NOT EXISTS collection_outbox (
    event_id TEXT NOT NULL REFERENCES collection_events(event_id), subscription_id TEXT NOT NULL REFERENCES meeting_subscriptions(id),
    state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT, lease_until INTEGER, payload TEXT, payload_hash TEXT, last_error TEXT,
    PRIMARY KEY(event_id,subscription_id));
   CREATE TABLE IF NOT EXISTS delivered_sources (
    subscription_id TEXT NOT NULL REFERENCES meeting_subscriptions(id), source_type TEXT NOT NULL CHECK(source_type IN ('recording','collection')),
    source_id TEXT NOT NULL, highest_version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(subscription_id,source_type,source_id));
  `);
  const shareColumns=new Set(db.prepare('PRAGMA table_info(collection_shares)').all().map(x=>x.name));
  if(!shareColumns.has('markdown'))db.exec('ALTER TABLE collection_shares ADD COLUMN markdown TEXT');
  if(!shareColumns.has('total_segments'))db.exec('ALTER TABLE collection_shares ADD COLUMN total_segments INTEGER');
  const subColumns=new Set(db.prepare('PRAGMA table_info(meeting_subscriptions)').all().map(x=>x.name));
  if(!subColumns.has('collection_mode'))db.exec("ALTER TABLE meeting_subscriptions ADD COLUMN collection_mode TEXT NOT NULL DEFAULT 'legacy' CHECK(collection_mode IN ('legacy','collections'))");
  if(!subColumns.has('collection_capability'))db.exec("ALTER TABLE meeting_subscriptions ADD COLUMN collection_capability INTEGER NOT NULL DEFAULT 0 CHECK(collection_capability IN (0,1))");
  db.exec("CREATE TABLE IF NOT EXISTS superseded_recordings(recording_id TEXT PRIMARY KEY REFERENCES meetings(id),collection_id TEXT NOT NULL REFERENCES collections(id))");
  db.prepare("INSERT OR IGNORE INTO service_metadata VALUES('collections_mode','off')").run();
  db.prepare("INSERT OR IGNORE INTO service_metadata VALUES('collection_schema','1')").run();
  db.prepare("INSERT OR IGNORE INTO service_metadata VALUES('collection_migrated_at',CAST(unixepoch() AS TEXT))").run();
  // Existing writers know this compatibility marker and reject newer versions.
  db.prepare("UPDATE service_metadata SET value='3' WHERE key='share_schema'").run();
  // restoreMode intentionally does not synthesize task or notification work.
  db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error}
}
export function createSingletonInTx(db,recordingId) {
 const prior=db.prepare('SELECT collection_id FROM collection_members WHERE recording_id=?').get(recordingId);if(prior)return prior.collection_id;
 const source=db.prepare("SELECT owner FROM meetings WHERE id=? AND state NOT IN ('uploading','cancelled','deleting','deleted')").get(recordingId);if(!source)return null;
 const id=randomUUID();db.prepare('INSERT INTO collections(id,owner,anchor) VALUES(?,?,?)').run(id,source.owner,recordingId);
 db.prepare('INSERT INTO collection_members VALUES(?,?,0)').run(recordingId,id);return id;
}
/** Backfill after the existing immutable transcript/minutes history migration. */
export function backfillCollectionsInTx(db) {
 for(const source of db.prepare("SELECT * FROM meetings WHERE state NOT IN ('uploading','cancelled','deleting','deleted')").all()){
  const existed=db.prepare('SELECT 1 FROM collection_members WHERE recording_id=?').get(source.id);if(existed)continue;
  const id=createSingletonInTx(db,source.id);if(!source.transcript||!source.minutes)continue;
  let transcript,minutes;try{transcript=JSON.parse(source.transcript);minutes=validateMinutes(JSON.parse(source.minutes),transcript,['limit','storage','interrupted'].includes(source.reason),source.reason)}catch{continue}
  if(!db.prepare('SELECT 1 FROM minutes_versions WHERE meeting_id=? AND transcript_version=? AND data=?').get(source.id,transcript.versionId,source.minutes))continue;
  const members=[{recordingId:source.id,transcriptVersion:transcript.versionId}],inputHash=digest(members);
  db.prepare("INSERT INTO collection_revisions(collection_id,revision,snapshot_id,membership_epoch,input_hash,covered_count,model_key,minutes) VALUES(?,1,?,1,?,1,'legacy',?)").run(id,randomUUID(),inputHash,JSON.stringify(minutes));
  db.prepare('INSERT INTO collection_revision_inputs VALUES(?,1,0,?,?)').run(id,source.id,transcript.versionId);
  db.prepare('UPDATE collections SET revision_counter=1,latest_revision=1 WHERE id=?').run(id);
 }
}

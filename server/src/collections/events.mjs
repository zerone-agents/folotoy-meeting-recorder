import {randomUUID} from 'node:crypto';
const allowed=new Set(['meeting.minutes.completed','meeting.collection.changed','meeting.collection.content_revoked','meeting.collection.deleted','meeting.collection.merged']);
export function appendCollectionEventInTx(db,collectionId,event,details={}) {
 if(!allowed.has(event))throw Error('invalid_collection_event');
 const row=db.prepare('SELECT * FROM collections WHERE id=?').get(collectionId);if(!row)throw Error('not_found');
 const version=row.source_version+1;if(!Number.isSafeInteger(version))throw Error('version_exhausted');
 const floor=['meeting.collection.content_revoked','meeting.collection.deleted','meeting.collection.merged'].includes(event)?version:row.revoked_through_version;
 db.prepare('UPDATE collections SET source_version=?,revoked_through_version=? WHERE id=?').run(version,floor,collectionId);
 const eventId=randomUUID(),body={...details,protocolVersion:1,event,eventId,sourceType:'collection',collectionId,sourceVersion:version,revokedThroughVersion:floor};
 db.prepare('INSERT INTO collection_events(event_id,collection_id,source_version,event,details) VALUES(?,?,?,?,?)').run(eventId,collectionId,version,event,JSON.stringify(body));
 // Lifecycle notifications must reach every receiver that could have stored this source.
 db.prepare("INSERT OR IGNORE INTO collection_outbox(event_id,subscription_id) SELECT ?,subscription_id FROM delivered_sources WHERE source_type='collection' AND source_id=?").run(eventId,collectionId);
 if(event==='meeting.minutes.completed'||event==='meeting.collection.changed'){
  db.prepare("INSERT OR IGNORE INTO collection_outbox(event_id,subscription_id) SELECT ?,id FROM meeting_subscriptions WHERE status='approved' AND collection_mode='collections' AND collection_capability=1").run(eventId);
  for(const ref of details.supersedes??[])if(ref.sourceType==='recording')db.prepare('INSERT OR IGNORE INTO superseded_recordings VALUES(?,?)').run(ref.id,collectionId);
 }
 return {eventId,sourceVersion:version,revokedThroughVersion:floor};
}
export function appendRecordingDeletedInTx(db,recordingId) {
 let row=db.prepare("SELECT event_id FROM collection_events WHERE recording_id=? AND event='meeting.recording.deleted'").get(recordingId);
 if(!row){const eventId=randomUUID(),event='meeting.recording.deleted',body={protocolVersion:1,event,eventId,sourceType:'recording',meetingId:recordingId};db.prepare('INSERT INTO collection_events(event_id,recording_id,event,details) VALUES(?,?,?,?)').run(eventId,recordingId,event,JSON.stringify(body));row={event_id:eventId}}
 db.prepare("INSERT OR IGNORE INTO collection_outbox(event_id,subscription_id) SELECT ?,subscription_id FROM delivered_sources WHERE source_type='recording' AND source_id=?").run(row.event_id,recordingId);
 return [{eventId:row.event_id}];
}

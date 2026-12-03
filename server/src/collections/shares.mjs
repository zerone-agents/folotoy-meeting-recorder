import {recordingInterval} from '../recording-time.mjs';
import {randomBytes,createHash} from 'node:crypto';
import {renderMinutesMarkdown,minutesForDownload} from '../markdown-minutes.mjs';
import {formatCollectionTranscript} from '../collection-transcript-format.mjs';
import {inLifecycleTransaction,databaseNow} from '../recording-lifecycle.mjs';
const fail=code=>{const e=Error(code);e.code=code;throw e};
const hash=token=>createHash('sha256').update(token).digest('hex');
export function collectionSnapshotInTx(store,collectionId,revision){
 const db=store.db,c=store.collections.get(collectionId);if(c.lifecycle!=='active')fail('not_found');
 const row=db.prepare("SELECT * FROM collection_revisions WHERE collection_id=? AND revision=? AND state='valid' AND minutes IS NOT NULL").get(collectionId,revision);if(!row)fail('not_found');
 const snapshot=store.collections.revisionSnapshot(row);store.live(snapshot.members.map(m=>m.recordingId),()=>{});
 const members=snapshot.members.map(m=>{const r=db.prepare('SELECT recorded_at,ended_at,time_trust,duration_ms FROM meetings WHERE id=?').get(m.recordingId),t=db.prepare('SELECT data FROM transcript_versions WHERE meeting_id=? AND version_id=?').get(m.recordingId,m.transcriptVersion);if(!r||!t)fail('not_found');return {...m,recordedAt:r.recorded_at,endedAt:r.ended_at??null,interval:recordingInterval(r),timeTrust:r.time_trust,durationSeconds:r.duration_ms===null?null:r.duration_ms/1000,transcript:JSON.parse(t.data)}});
 return {row,snapshot,members,minutes:JSON.parse(row.minutes)};
}
export function createCollectionShare(store,{collectionId,revision,includeTranscript=false,allowDownload=false,days=7,contentSource='edited'}){
 if(!Number.isSafeInteger(revision)||revision<1||!Number.isSafeInteger(days)||days<1||days>365||typeof includeTranscript!=='boolean'||typeof allowDownload!=='boolean')fail('invalid');
 if(!['machine','edited'].includes(contentSource))fail('invalid');
 const write=()=>{const snapshot=collectionSnapshotInTx(store,collectionId,revision),{minutes}=snapshot,totalSegments=store.collections.members(collectionId).length,edit=contentSource==='edited'&&store.db.prepare('SELECT markdown FROM collection_edits WHERE collection_id=? AND source_revision=?').get(collectionId,revision),markdown=edit?.markdown??renderMinutesMarkdown(minutes,{includeReviewNotice:false,totalSegments}),token=randomBytes(32).toString('base64url'),expiresAt=databaseNow(store.db)+days*86400;
 if(Buffer.byteLength(minutesForDownload(markdown,false))>1024*1024||(includeTranscript&&Buffer.byteLength(formatCollectionTranscript({...snapshot,totalSegments}))>16*1024*1024))fail('snapshot_too_large_split_required');
 store.db.prepare('INSERT INTO collection_shares(token_hash,collection_id,revision,include_transcript,allow_download,expires_at,markdown,total_segments) VALUES(?,?,?,?,?,?,?,?)').run(hash(token),collectionId,revision,+includeTranscript,+allowDownload,expiresAt,markdown,totalSegments);return {token,expiresAt,collectionId,revision,includeTranscript,allowDownload}};
 return inLifecycleTransaction(store.db)?write():store.tx(write);
}
export function readCollectionShare(store,token,{kind='data'}={}){
 if(typeof token!=='string'||!/^[-_A-Za-z0-9]{43}$/.test(token)||!['data','minutes','transcript'].includes(kind))return null;
 try{return store.read(()=>{const share=store.db.prepare('SELECT * FROM collection_shares WHERE token_hash=? AND expires_at>unixepoch()').get(hash(token));if(!share||(kind!=='data'&&!share.allow_download)||(kind==='transcript'&&!share.include_transcript))return null;
 const content=collectionSnapshotInTx(store,share.collection_id,share.revision),totalSegments=share.total_segments??content.members.length,markdown=share.markdown??renderMinutesMarkdown(content.minutes,{includeReviewNotice:false,totalSegments});
 const data={snapshot:content.snapshot,minutesMarkdown:markdown,reviewed:false,allowDownload:Boolean(share.allow_download),expiresAt:share.expires_at};
 if(share.include_transcript)data.transcript=formatCollectionTranscript({members:content.members,totalSegments});
 if(kind==='minutes')data.body=minutesForDownload(markdown,false);if(kind==='transcript')data.body=data.transcript;return data;
 })}catch(e){if(['content_unavailable','not_found'].includes(e.code))return null;throw e}
}

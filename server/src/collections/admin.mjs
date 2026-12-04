import {recordingInterval} from '../recording-time.mjs';
import {collectionSnapshotInTx} from './shares.mjs';import {renderMinutesMarkdown} from '../markdown-minutes.mjs';import {formatCollectionTranscript} from '../collection-transcript-format.mjs';import {formatTranscript} from '../transcript-format.mjs';import {expireRecordings,databaseNow,invalidateRecordingsInTx} from '../recording-lifecycle.mjs';
const fail=code=>{const e=Error(code);e.code=code;throw e};
const title=c=>c.title_override??c.machine_title??null;
function label(row,offset){if(!row.recorded_at||row.time_trust==='uncalibrated')return '录音时间未校准';const d=new Date((row.recorded_at+offset*60)*1000),p=x=>String(x).padStart(2,'0');return (row.time_trust==='trusted'?'':'未验证 · ')+p(d.getUTCMonth()+1)+'/'+p(d.getUTCDate())+' '+p(d.getUTCHours())+':'+p(d.getUTCMinutes())}
function hasBlockingSourceFailure(cs,jobState,coveredCount,members){
 return members.some((m,index)=>{
  if(m.state!=='failed')return false;
  const replaced=(coveredCount??0)>index||['queued','running','waiting','done'].includes(jobState);
  if(m.failed_stage!=='minutes_queued'||!replaced)return true;
  // A failed standalone summary does not invalidate a verified transcript now
  // covered by, or awaiting, cumulative processing. ASR failures still block.
  return !cs.db.prepare(`SELECT 1 FROM meetings source JOIN transcript_versions t ON t.meeting_id=source.id WHERE source.id=? AND json_valid(source.transcript) AND t.version_id=json_extract(source.transcript,'$.versionId') AND t.data=source.transcript`).get(m.id);
 });
}
function collectionState(cs,jobState,members,coveredCount){
 return jobState==='failed'||hasBlockingSourceFailure(cs,jobState,coveredCount,members)?'failed':coveredCount===members.length?'completed':jobState==='running'?'minutes_running':members.some(m=>m.state==='asr_running')?'asr_running':members.some(m=>m.state==='queued')?'queued':'minutes_queued';
}
export function collectionPage(cs,{page=1,pageSize=20,search='',state='all',utcOffset=0}={}){
 if(!Number.isSafeInteger(page)||page<1||![10,20,50,100].includes(pageSize)||typeof search!=='string'||search.length>200||!['all','processing','completed','failed'].includes(state)||!Number.isInteger(utcOffset)||Math.abs(utcOffset)>840)fail('invalid');search=search.trim().toLowerCase();
 if(cs.store.retentionSeconds)expireRecordings(cs.db,cs.store.retentionSeconds,{limit:100});
 return cs.store.tx(()=>{const records=cs.db.prepare(`SELECT c.*,r.covered_count,r.created_at AS completed_at,CASE WHEN json_valid(r.minutes) THEN json_extract(r.minutes,'$.meeting.topic') END AS machine_title,j.state AS job_state FROM collections c LEFT JOIN collection_revisions r ON r.collection_id=c.id AND r.revision=c.latest_revision AND r.state='valid' LEFT JOIN collection_jobs j ON j.collection_id=c.id WHERE c.lifecycle='active' ORDER BY c.sequence DESC`).all(),results=[];
 for(const c of records){const members=cs.db.prepare('SELECT m.id,m.recorded_at,m.time_trust,m.duration_ms,m.state,m.failed_stage,m.retention_started_at FROM collection_members cm JOIN meetings m ON m.id=cm.recording_id WHERE cm.collection_id=? ORDER BY cm.ordinal').all(c.id);if(!members.length||members.some(m=>['deleting','deleted','cancelled'].includes(m.state)||(cs.store.retentionSeconds&&m.retention_started_at!==null&&m.retention_started_at+cs.store.retentionSeconds<=databaseNow(cs.db))))continue;
 const first=members[0],status=collectionState(cs,c.job_state,members,c.covered_count??0),name=title(c),item={id:c.id,owner:c.owner,title:name&&name!=='待确认'?String(name).slice(0,120):null,state:status,recorded_at:first.recorded_at,time_trust:first.time_trust,memberCount:members.length,durationSeconds:members.reduce((n,m)=>n+(m.duration_ms??0)/1000,0),coveredCount:c.covered_count??0,revision:c.latest_revision,membershipEpoch:c.membership_epoch};
 const hay=[name??'',c.id,c.owner,...members.flatMap(m=>[m.id,label(m,utcOffset),m.recorded_at?new Date((m.recorded_at+utcOffset*60)*1000).toISOString().replace('T',' ').slice(0,16):''])].join('\n').toLowerCase();if(search&&!hay.includes(search))continue;if(state==='completed'&&status!=='completed'||state==='failed'&&status!=='failed'||state==='processing'&&['completed','failed'].includes(status))continue;results.push(item)}
 const total=results.length,totalPages=Math.ceil(total/pageSize),actualPage=Math.min(page,Math.max(1,totalPages));return {meetings:results.slice((actualPage-1)*pageSize,actualPage*pageSize),total,totalPages,page:actualPage,pageSize};
 });
}
export function collectionDetail(cs,id,{revision=null}={}){return cs.store.tx(()=>{const c=cs.get(id);if(c.lifecycle!=='active')fail('not_found');const sources=cs.members(id),members=sources.map(m=>({id:m.id,ordinal:m.ordinal,recorded_at:m.recorded_at,endedAt:m.ended_at??null,interval:recordingInterval(m),time_trust:m.time_trust,durationSeconds:m.duration_ms===null?null:m.duration_ms/1000,state:m.state,reason:m.reason,retentionStartedAt:m.retention_started_at,retentionBasis:m.retention_basis,expiresAt:cs.store.retentionSeconds&&m.retention_started_at!==null?m.retention_started_at+cs.store.retentionSeconds:null}));
 const versions=collectionVersionsInTx(cs,id),olderEditedVersions=versions.filter(v=>v.state==='valid'&&v.edited&&v.revision<c.latest_revision).map(({revision,coveredCount,editRevision})=>({revision,coveredCount,editRevision}));
 const job=cs.db.prepare('SELECT state,attempts,last_error AS lastError FROM collection_jobs WHERE collection_id=?').get(id)??null;
 const latestCovered=c.latest_revision===null?0:(cs.db.prepare("SELECT covered_count FROM collection_revisions WHERE collection_id=? AND revision=? AND state='valid'").get(id,c.latest_revision)?.covered_count??0);
 const state=collectionState(cs,job?.state??null,sources,latestCovered);
 const selected=revision??c.latest_revision;
 const verifiedTranscript=m=>{if(!m.transcript)return null;let parsed;try{parsed=JSON.parse(m.transcript)}catch{return null}if(!parsed||!Array.isArray(parsed.segments)||!cs.db.prepare('SELECT 1 FROM transcript_versions WHERE meeting_id=? AND version_id=? AND data=?').get(m.id,parsed.versionId,m.transcript))return null;return formatTranscript(parsed)};
 const liveParts=sources.map(m=>({recordingId:m.id,text:verifiedTranscript(m)}));
 const singleTranscript=selected===null&&sources.length===1?liveParts[0].text:null;
 const base={id,owner:c.owner,state,membershipEpoch:c.membership_epoch,sourceVersion:c.source_version,revokedThroughVersion:c.revoked_through_version,latestRevision:c.latest_revision,revision:selected,members,retentionSeconds:cs.store.retentionSeconds,job,versions,olderEditedVersions,title:c.title_override,minutesMarkdown:null,transcriptParts:liveParts,...(singleTranscript!==null?{transcriptText:singleTranscript}:{})};
 if(selected===null)return base;if(!Number.isSafeInteger(selected)||selected<1)fail('invalid');const snapshot=collectionSnapshotInTx(cs.store,id,selected),edit=cs.db.prepare('SELECT markdown,edit_revision FROM collection_edits WHERE collection_id=? AND source_revision=?').get(id,selected),historical=selected!==c.latest_revision,byRecording=new Map(snapshot.members.map(m=>[m.recordingId,formatTranscript(m.transcript)]));
 const transcriptParts=sources.map((m,i)=>({recordingId:m.id,text:byRecording.get(m.id)??(historical?null:liveParts[i].text)}));
 return {...base,title:c.title_override??snapshot.minutes.meeting?.topic??null,snapshot:snapshot.snapshot,minutes:snapshot.minutes,minutesMarkdown:edit?.markdown??renderMinutesMarkdown(snapshot.minutes,{includeReviewNotice:false,totalSegments:members.length}),editRevision:edit?.edit_revision??0,edited:Boolean(edit),historical,coveredCount:snapshot.members.length,transcriptText:formatCollectionTranscript({...snapshot,totalSegments:members.length}),transcriptParts};
 })}
function collectionVersionsInTx(cs,id){return cs.db.prepare(`SELECT r.revision,r.covered_count AS coveredCount,r.state,r.created_at AS createdAt,CASE WHEN r.state='valid' THEN COALESCE(e.edit_revision,0) ELSE 0 END AS editRevision FROM collection_revisions r LEFT JOIN collection_edits e ON e.collection_id=r.collection_id AND e.source_revision=r.revision WHERE r.collection_id=? ORDER BY r.revision DESC`).all(id).map(v=>({...v,edited:v.editRevision>0}))}
export function collectionVersions(cs,id){return cs.store.tx(()=>{if(cs.get(id).lifecycle!=='active')fail('not_found');cs.members(id);return collectionVersionsInTx(cs,id)})}
/** Diagnostics contain source text: check every captured input, including former members. */
export function collectionMinutesFailure(cs,id){return cs.store.tx(()=>{
 if(cs.get(id).lifecycle!=='active')fail('not_found');cs.members(id);
 const row=cs.db.prepare('SELECT generation,input_hash,data FROM collection_diagnostics WHERE collection_id=? ORDER BY generation DESC LIMIT 1').get(id);
 if(!row)return {failure:null};
 const dependencies=cs.db.prepare('SELECT recording_id FROM collection_diagnostic_inputs WHERE collection_id=? AND generation=?').all(id,row.generation);
 if(!dependencies.length)fail('content_unavailable');
 cs.store.live(dependencies.map(r=>r.recording_id),()=>{});
 return {generation:row.generation,inputHash:row.input_hash,failure:JSON.parse(row.data)};
})}
export function saveCollectionEdit(cs,id,{sourceRevision,editRevision,markdown}){if(!Number.isSafeInteger(sourceRevision)||sourceRevision<1||typeof markdown!=='string'||Buffer.byteLength(markdown)>1048576||!Number.isSafeInteger(editRevision)||editRevision<0)fail('invalid');return cs.store.tx(()=>{collectionSnapshotInTx(cs.store,id,sourceRevision);const prior=cs.db.prepare('SELECT edit_revision FROM collection_edits WHERE collection_id=? AND source_revision=?').get(id,sourceRevision);if((prior?.edit_revision??0)!==editRevision)fail('conflict');const next=editRevision+1;cs.db.prepare('INSERT INTO collection_edits VALUES(?,?,?,?) ON CONFLICT(collection_id,source_revision) DO UPDATE SET edit_revision=excluded.edit_revision,markdown=excluded.markdown').run(id,sourceRevision,next,markdown);return {sourceRevision,editRevision:next}})}
function activeEpoch(cs,id,epoch){const c=cs.get(id);if(c.lifecycle!=='active'||!Number.isSafeInteger(epoch)||epoch!==c.membership_epoch)fail('conflict');cs.members(id);return c}
export function renameCollection(cs,id,{membershipEpoch,title}){if(typeof title!=='string'||!title.trim()||title.length>120||/[\r\n]/.test(title))fail('invalid');return cs.store.tx(()=>{activeEpoch(cs,id,membershipEpoch);cs.db.prepare('UPDATE collections SET title_override=? WHERE id=?').run(title.trim(),id);return {title:title.trim()}})}
export function retryCollection(cs,id,{membershipEpoch}){if(cs.mode()!=='on')fail('collections_disabled');return cs.store.tx(()=>{activeEpoch(cs,id,membershipEpoch);for(const m of cs.members(id))if(m.state==='failed')cs.store.adminRetry(m.id);cs.queueInTx(id);return {queued:true}})}
export function removeCollection(cs,id,{mode,membershipEpoch}){if(!['dissolve','delete_sources'].includes(mode))fail('invalid');if(cs.mode()!=='on')fail('collections_disabled');return cs.store.tx(()=>{activeEpoch(cs,id,membershipEpoch);if(mode==='dissolve'){const change={type:'dissolve',collectionId:id},preview=cs.previewInTx(change);return cs.replaceGroupsInTx(preview.groups,true)}const ids=cs.members(id).map(m=>m.id);invalidateRecordingsInTx(cs.db,ids,'user_deleted',databaseNow(cs.db));return {deleted:ids.length}})}

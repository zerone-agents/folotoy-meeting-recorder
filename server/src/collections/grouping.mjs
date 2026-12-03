import {recordingInterval} from '../recording-time.mjs';
/** No upload-time guesses: ambiguity or a manual boundary prevents both adjacent edges. */
export function groupRecordings(records,{gapSeconds=300}={}) {
 if(!Number.isFinite(gapSeconds)||gapSeconds<0)throw Error('invalid_gap');
 const owners=new Map();for(const r of records){if(!owners.has(r.owner))owners.set(r.owner,[]);owners.get(r.owner).push(r)}
 const groups=[];
 for(const rows of owners.values()){
  rows.sort((a,b)=>(a.recorded_at??Infinity)-(b.recorded_at??Infinity)||a.id.localeCompare(b.id));
  const intervals=new Map(rows.map(r=>[r.id,recordingInterval(r)]));
  const blocked=new Set(),valid=r=>intervals.get(r.id)!==null&&!r.manual_managed&&!['deleted','deleting','cancelled','uploading'].includes(r.state)&&r.last_error!=='integrity';
  const starts=new Map();for(const r of rows)if(r.time_trust==='trusted'&&Number.isSafeInteger(r.recorded_at)){const prior=starts.get(r.recorded_at);if(prior){blocked.add(prior);blocked.add(r.id)}else starts.set(r.recorded_at,r.id)}
  // Mark every participant in an overlap, not only the immediate predecessor.
  let active=[];
  for(const r of rows){if(!valid(r)){blocked.add(r.id);continue}active=active.filter(p=>intervals.get(p.id).end>r.recorded_at);
   for(const p of active){blocked.add(p.id);blocked.add(r.id)}active.push(r);
  }
  let previous=null,group=null;
  for(const r of rows){const gap=previous&&intervals.get(r.id)&&intervals.get(previous.id)?intervals.get(r.id).start-intervals.get(previous.id).end:Infinity;
   if(!previous||!valid(r)||!valid(previous)||blocked.has(r.id)||blocked.has(previous.id)||gap<0||gap>gapSeconds){group={recordingIds:[]};groups.push(group)}
   group.recordingIds.push(r.id);previous=r;
  }
 }
 return groups;
}

/** Limit automatic rewrites to the time-connected component of newly accepted sources.
 * Existing membership is indivisible here: ambiguity may split it, but never drop members. */
export function affectedAutomaticRecords(records,pendingIds,{gapSeconds=300}={}){
 const rows=records.filter(r=>!r.manual_managed),intervals=new Map(rows.map(r=>[r.id,recordingInterval(r)])),parents=new Map(rows.map(r=>[r.id,r.id]));
 const root=id=>{let p=id;while(parents.get(p)!==p)p=parents.get(p);while(id!==p){const n=parents.get(id);parents.set(id,p);id=n}return p};
 const union=(a,b)=>parents.set(root(a),root(b)),collections=new Map();
 for(const r of rows){if(collections.has(r.collection_id))union(r.id,collections.get(r.collection_id));else collections.set(r.collection_id,r.id)}
 let active=[];
 for(const r of rows.filter(r=>r.time_trust==='trusted'&&Number.isSafeInteger(r.recorded_at)).sort((a,b)=>a.recorded_at-b.recorded_at)){
  active=active.filter(p=>(intervals.get(p.id)?.end??p.recorded_at)+gapSeconds>=r.recorded_at);
  for(const p of active)if(p.owner===r.owner&&(p.recorded_at===r.recorded_at||(intervals.get(p.id)&&intervals.get(r.id))))union(p.id,r.id);
  active.push(r);
 }
 const touched=new Set(pendingIds.filter(id=>parents.has(id)).map(root));return new Set(rows.filter(r=>touched.has(root(r.id))).map(r=>r.id));
}

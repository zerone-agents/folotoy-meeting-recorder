/** No upload-time guesses: ambiguity or a manual boundary prevents both adjacent edges. */
export function groupRecordings(records,{gapSeconds=300}={}) {
 if(!Number.isFinite(gapSeconds)||gapSeconds<0)throw Error('invalid_gap');
 const owners=new Map();for(const r of records){if(!owners.has(r.owner))owners.set(r.owner,[]);owners.get(r.owner).push(r)}
 const groups=[];
 for(const rows of owners.values()){
  rows.sort((a,b)=>(a.recorded_at??Infinity)-(b.recorded_at??Infinity)||a.id.localeCompare(b.id));
  const blocked=new Set(),valid=r=>r.time_trust==='trusted'&&Number.isSafeInteger(r.recorded_at)&&Number.isSafeInteger(r.duration_ms)&&r.duration_ms>0&&!r.manual_managed&&!['deleted','deleting','cancelled','uploading'].includes(r.state)&&r.last_error!=='integrity';
  // Mark every participant in an overlap, not only the immediate predecessor.
  let active=[];
  for(const r of rows){if(!valid(r)){blocked.add(r.id);continue}active=active.filter(p=>p.recorded_at+p.duration_ms/1000>r.recorded_at);
   for(const p of active){blocked.add(p.id);blocked.add(r.id)}active.push(r);
  }
  let previous=null,group=null;
  for(const r of rows){const gap=previous?r.recorded_at-previous.recorded_at-previous.duration_ms/1000:Infinity;
   if(!previous||!valid(r)||!valid(previous)||blocked.has(r.id)||blocked.has(previous.id)||gap<0||gap>gapSeconds){group={recordingIds:[]};groups.push(group)}
   group.recordingIds.push(r.id);previous=r;
  }
 }
 return groups;
}

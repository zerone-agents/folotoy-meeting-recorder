const MIN_UTC=946684800,MAX_UTC=4102444800;
const utc=value=>Number.isSafeInteger(value)&&value>=MIN_UTC&&value<=MAX_UTC;

/** Missing end is compatible with old devices; malformed non-null end is not. */
export function normalizeRecordingTime(input){
 if(!input||typeof input!=='object'||Array.isArray(input))return null;
 const {recordedAt=null,timeTrust='uncalibrated',endedAt=null}=input;
 if(!['trusted','unverified','uncalibrated'].includes(timeTrust)||
    (recordedAt!==null&&!utc(recordedAt))||(timeTrust==='trusted'&&recordedAt===null)||
    (endedAt!==null&&(!utc(endedAt)||timeTrust!=='trusted'||recordedAt===null||endedAt<recordedAt)))return null;
 return {recordedAt,timeTrust,endedAt};
}

/** Only audio duration is bounded to 30 minutes; session time includes pauses. */
export function recordingTimeFitsDuration(time,durationSeconds){
 const normalized=normalizeRecordingTime(time);
 if(!normalized)return false;
 if(normalized.endedAt===null)return true;
 return Number.isFinite(durationSeconds)&&durationSeconds>0&&durationSeconds<=1800&&
   durationSeconds<=normalized.endedAt-normalized.recordedAt+2;
}

/** Canonical interval for grouping, overlap checks, preview and new snapshots. */
export function recordingInterval(row){
 if(!row||!Number.isFinite(row.duration_ms)||row.duration_ms<=0||row.duration_ms>1800000)return null;
 const time=normalizeRecordingTime({recordedAt:row.recorded_at,timeTrust:row.time_trust,endedAt:row.ended_at});
 if(!time||time.timeTrust!=='trusted'||!recordingTimeFitsDuration(time,row.duration_ms/1000))return null;
 const end=time.endedAt??time.recordedAt+row.duration_ms/1000;
 return Number.isFinite(end)&&end<=MAX_UTC?{start:time.recordedAt,end,source:time.endedAt===null?'estimated':'device'}:null;
}

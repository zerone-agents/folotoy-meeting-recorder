import {formatTranscript} from './transcript-format.mjs';
/** Relative audio time remains local to each source; never synthesize a continuous clock. */
export function formatCollectionTranscript({members,totalSegments=members.length}) {
 if(members.length===1&&totalSegments<=1)return formatTranscript(members[0].transcript);
 return members.map((m,i)=>{
  const date=Number.isFinite(m.recordedAt)&&m.timeTrust!=='uncalibrated'?new Date(m.recordedAt*1000).toISOString().replace('T',' ').slice(0,16)+' UTC'+(m.timeTrust==='trusted'?'':'（未验证）'):'时间未校准';
  return `【第 ${i+1} 段 · ${date} · ${Number.isFinite(m.durationSeconds)?m.durationSeconds+'s':'时长未知'}】\n`+formatTranscript(m.transcript);
 }).join('\n\n');
}

import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {MeetingStore} from '../src/store.mjs';
export function collectionFixture(t,options={}) {
 const directory=mkdtempSync(join(tmpdir(),'collection-')),path=join(directory,'db');
 const store=new MeetingStore(path,options);let closed=false;
 const close=()=>{if(!closed){store.close();closed=true}rmSync(directory,{recursive:true,force:true})};t.after(close);
 const addSource=(id,{owner='device',start=1796000000,trust='trusted',duration=60,endedAt=null,state='queued',transcript=null,minutes=null}={})=>{
  const audio=Buffer.from('fixture audio'),digest=createHash('sha256').update(audio).digest('hex');
  store.create(owner,id);store.put(owner,id,0,audio,digest);store.finalize(owner,id,{count:1,bytes:audio.length,digest,reason:'user',recordedAt:start,timeTrust:trust,endedAt});
  if(duration!==null)store.collections.setDuration(id,duration);
  if(transcript)store.db.prepare('INSERT INTO transcript_versions VALUES(?,?,?)').run(id,transcript.versionId,JSON.stringify(transcript));
  store.db.prepare('UPDATE meetings SET state=?,transcript=?,minutes=? WHERE id=?').run(state,transcript?JSON.stringify(transcript):null,minutes?JSON.stringify(minutes):null,id);
  return store.collections.forRecording(id);
 };
 return {store,addSource,path,close};
}
/** Valid SCR1 silence, with an exact duration, for real ASR-worker integration. */
export function addAudioSource(store,id,{start=1796000000,duration=1,owner='device',endedAt=null}={}) {
 const frames=Math.round(duration*50),audio=Buffer.alloc(96+frames*4);audio.write('SCR1');audio.writeUInt32LE(frames,20);for(let i=0;i<frames;i++){const p=96+i*4;audio[p]=3;audio[p+1]=0xf8;audio[p+2]=0xff;audio[p+3]=0xfe}
 const digest=createHash('sha256').update(audio).digest('hex');store.create(owner,id);store.put(owner,id,0,audio,digest);store.finalize(owner,id,{count:1,bytes:audio.length,digest,reason:'user',recordedAt:start,timeTrust:'trusted',endedAt});return store.collections.forRecording(id);
}

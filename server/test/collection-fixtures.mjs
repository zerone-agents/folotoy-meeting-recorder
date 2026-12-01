import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {MeetingStore} from '../src/store.mjs';
export function collectionFixture(t,options={}) {
 const directory=mkdtempSync(join(tmpdir(),'collection-')),path=join(directory,'db');
 const store=new MeetingStore(path,options);let closed=false;
 const close=()=>{if(!closed){store.close();closed=true}rmSync(directory,{recursive:true,force:true})};t.after(close);
 const addSource=(id,{owner='device',start=1796000000,trust='trusted',duration=60,state='queued',transcript=null,minutes=null}={})=>{
  const audio=Buffer.from('fixture audio'),digest=createHash('sha256').update(audio).digest('hex');
  store.create(owner,id);store.put(owner,id,0,audio,digest);store.finalize(owner,id,{count:1,bytes:audio.length,digest,reason:'user',recordedAt:start,timeTrust:trust});
  if(duration!==null)store.collections.setDuration(id,duration);
  if(transcript)store.db.prepare('INSERT INTO transcript_versions VALUES(?,?,?)').run(id,transcript.versionId,JSON.stringify(transcript));
  store.db.prepare('UPDATE meetings SET state=?,transcript=?,minutes=? WHERE id=?').run(state,transcript?JSON.stringify(transcript):null,minutes?JSON.stringify(minutes):null,id);
  return store.collections.forRecording(id);
 };
 return {store,addSource,path,close};
}

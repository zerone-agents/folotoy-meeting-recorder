import {randomUUID} from 'node:crypto';

const MAX_RUNTIME_BODY_BYTES = 1024 * 1024;

// Runtime 2.8.2 only forwards request aborts in SSE mode. Its JSON transport
// needs an explicit run cancellation. Keep one unref'ed check per aborted
// exchange until its own run appears or the underlying request settles.
function runtimeCancellation(runs,runId){
 let timer=null,settled=false,delay=0;
 const clear=()=>{settled=true;if(timer!==null)clearTimeout(timer);timer=null};
 const check=()=>{
  timer=null;if(settled)return;
  try{
   if(runs.get(runId)){runs.cancel(runId);clear();return}
  }catch{clear();return}
  delay=Math.min(delay?delay*2:10,250);schedule();
 };
 const schedule=()=>{timer=setTimeout(check,delay);timer.unref?.()};
 return {
  abort(){if(!settled&&timer===null&&typeof runs?.get==='function'&&typeof runs?.cancel==='function')schedule()},
  settled:clear,
 };
}

async function readRuntimeBody(stream,{signal,onProgress,onReader}={}) {
 if(!stream)return {body:'',truncated:false};
 const reader=stream.getReader();
 onReader?.(reader);
 const decoder=new TextDecoder();
 let remaining=MAX_RUNTIME_BODY_BYTES,body='';
 try {
  for(;;){
   const {done,value}=await reader.read();
   if(signal?.aborted)throw signal.reason;
   if(done)return {body:body+decoder.decode(),truncated:false};
   if(value.byteLength>remaining){
    body+=decoder.decode(value.subarray(0,remaining),{stream:true});
    onProgress?.(body,true);
    void reader.cancel().catch(()=>{});
    return {body,truncated:true};
   }
   body+=decoder.decode(value,{stream:true});
   onProgress?.(body,false);
   remaining-=value.byteLength;
  }
 }finally{onReader?.(null);reader.releaseLock()}
}

/** Accept a complete JSON document or one complete fenced JSON block only. */
export function parseMinutesJson(text){
 if(typeof text!=='string')throw new Error('minutes_invalid_json');
 const fenced=/^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\s*$/i.exec(text);
 try{return JSON.parse(fenced?fenced[1]:text)}catch{throw new Error('minutes_invalid_json')}
}

/** Keep transport and caller validation inside the same bounded diagnostic scope. */
export async function requestRuntimeMinutes(host,{runtimeKey,prompt,signal,onFailure,validate=value=>value,diagnosticContext={}}){
 const path='/v1/agents/minutes/runs',runId=randomUUID(),requestBody=JSON.stringify({runId,message:prompt}),runtime=runtimeCancellation(host.runs,runId);
 let status=null,responseBody=null,responseTruncated=false,responseComplete=false,reader=null,captured=false,rejectAbort,requestStarted=false;
 const capture=error=>{
  if(captured||!onFailure||signal?.aborted&&signal.reason?.message!=='provider_timeout')return;
  captured=true;
  const bytes=Buffer.from(requestBody),truncated=bytes.length>MAX_RUNTIME_BODY_BYTES;
  onFailure({...diagnosticContext,event:'minutes_runtime_failure',runId,error:error instanceof Error?error.message:String(error),request:{method:'POST',path,body:truncated?new TextDecoder().decode(bytes.subarray(0,MAX_RUNTIME_BODY_BYTES),{stream:true}):requestBody,...(truncated&&{truncated:true})},response:status===null?null:{status,body:responseBody,...(responseTruncated&&{truncated:true}),...(!responseComplete&&{incomplete:true})}});
 };
 const cancelled=signal?new Promise((_,reject)=>{rejectAbort=reject}):null;
 const abort=()=>{
  // Abort dispatch is synchronous: persist while the worker's lease is still
  // current, before its Promise.race resumes and transitions to retry.
  try{if(signal.reason?.message==='provider_timeout')capture(signal.reason)}catch{
   // A failing diagnostic sink must not throw from an AbortSignal listener or
   // prevent cancellation. Keep the original timeout as the processing error.
  }
  if(requestStarted)runtime.abort();
  if(reader)void reader.cancel().catch(()=>{});
  rejectAbort(signal.reason);
 };
 signal?.addEventListener('abort',abort,{once:true});
 try{
  if(signal?.aborted){abort();return await cancelled}
  const exchange=async()=>{
   let res;requestStarted=true;
   try{res=await host.app.request(path,{method:'POST',signal,headers:{'content-type':'application/json','accept':'application/json','x-api-key':runtimeKey},body:requestBody})}finally{runtime.settled()}
   if(signal?.aborted){void res.body?.cancel().catch(()=>{});throw signal.reason}
   status=res.status;responseBody='';
   ({body:responseBody,truncated:responseTruncated}=await readRuntimeBody(res.body,{signal,onReader:value=>{reader=value},onProgress:(body,truncated)=>{responseBody=body;responseTruncated=truncated}}));responseComplete=!responseTruncated;
   if(signal?.aborted)throw signal.reason;
   if(responseTruncated)throw Error('minutes_response_too_large');if(!res.ok)throw Error('minutes_provider_failed');
   const data=JSON.parse(responseBody);
   const legacySuccess=data&&data.state===undefined&&typeof data.runId==='string'&&data.runId.length>0&&typeof data.sessionId==='string'&&data.sessionId.length>0&&Number.isSafeInteger(data.numTurns)&&data.numTurns>0;
   if(!data||typeof data!=='object'||(data.state!=='completed'&&!legacySuccess)||typeof data.text!=='string'||!data.text.trim()||data.finish_reason==='length'||data.finishReason==='length')throw Error('minutes_incomplete');
   const valid=validate(parseMinutesJson(data.text));if(signal?.aborted)throw signal.reason;return valid;
  };
  return await (cancelled?Promise.race([exchange(),cancelled]):exchange());
 }catch(error){
  capture(error);throw error;
 }finally{signal?.removeEventListener('abort',abort)}
}

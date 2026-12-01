const MAX_RUNTIME_BODY_BYTES = 1024 * 1024;

async function readRuntimeBody(stream) {
 if(!stream)return {body:'',truncated:false};
 const reader=stream.getReader();
 const decoder=new TextDecoder();
 let remaining=MAX_RUNTIME_BODY_BYTES,body='';
 try {
  for(;;){
   const {done,value}=await reader.read();
   if(done)return {body:body+decoder.decode(),truncated:false};
   if(value.byteLength>remaining){
    body+=decoder.decode(value.subarray(0,remaining),{stream:true});
    void reader.cancel().catch(()=>{});
    return {body,truncated:true};
   }
   body+=decoder.decode(value,{stream:true});
   remaining-=value.byteLength;
  }
 }finally{reader.releaseLock()}
}

/** Accept a complete JSON document or one complete fenced JSON block only. */
export function parseMinutesJson(text){
 if(typeof text!=='string')throw new Error('minutes_invalid_json');
 const fenced=/^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\s*$/i.exec(text);
 try{return JSON.parse(fenced?fenced[1]:text)}catch{throw new Error('minutes_invalid_json')}
}

/** Keep transport and caller validation inside the same bounded diagnostic scope. */
export async function requestRuntimeMinutes(host,{runtimeKey,prompt,signal,onFailure,validate=value=>value,diagnosticContext={}}){
 const path='/v1/agents/minutes/runs',requestBody=JSON.stringify({message:prompt});
 let status=null,responseBody=null,responseTruncated=false;
 try{
  if(signal?.aborted)throw signal.reason;
  const res=await host.app.request(path,{method:'POST',signal,headers:{'content-type':'application/json','accept':'application/json','x-api-key':runtimeKey},body:requestBody});status=res.status;
  ({body:responseBody,truncated:responseTruncated}=await readRuntimeBody(res.body));
  if(responseTruncated)throw Error('minutes_response_too_large');if(!res.ok)throw Error('minutes_provider_failed');
  const data=JSON.parse(responseBody);
  const legacySuccess=data&&data.state===undefined&&typeof data.runId==='string'&&data.runId.length>0&&typeof data.sessionId==='string'&&data.sessionId.length>0&&Number.isSafeInteger(data.numTurns)&&data.numTurns>0;
  if(!data||typeof data!=='object'||(data.state!=='completed'&&!legacySuccess)||typeof data.text!=='string'||!data.text.trim()||data.finish_reason==='length'||data.finishReason==='length')throw Error('minutes_incomplete');
  const valid=validate(parseMinutesJson(data.text));if(signal?.aborted)throw signal.reason;return valid;
 }catch(error){
  if(!signal?.aborted&&onFailure){const bytes=Buffer.from(requestBody),truncated=bytes.length>MAX_RUNTIME_BODY_BYTES;
   onFailure({...diagnosticContext,event:'minutes_runtime_failure',error:error instanceof Error?error.message:String(error),request:{method:'POST',path,body:truncated?new TextDecoder().decode(bytes.subarray(0,MAX_RUNTIME_BODY_BYTES),{stream:true}):requestBody,...(truncated&&{truncated:true})},response:status===null?null:{status,body:responseBody,...(responseTruncated&&{truncated:true})}});
  }throw error;
 }
}

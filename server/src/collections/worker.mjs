const failureCodes=new Set(['collection_input_too_large','minutes_provider_failed','minutes_incomplete','minutes_invalid_json','minutes_response_too_large','invalid_minutes','invalid_item','duplicate_item','invalid_item_disposition','kept_item_changed','modified_item_missing_new_evidence','modified_item_missing_old_evidence','new_item_missing_new_evidence','invalid_evidence_recording','invalid_evidence_version','invalid_evidence_segment','invalid_evidence_range','invalid_evidence_quote','invalid_evidence_format','invalid_evidence_missing','invalid_evidence_ambiguous','invalid_previous_snapshot','provider_timeout']);
/** Shares the recording worker pool; no parallel second budget. */
// A verified cumulative request can take over nine minutes; allow headroom
// without changing the standalone worker or removing the per-attempt deadline.
export async function processCollectionOne(store,id,{collectionMinutes,leaseSeconds=90,activeWork,shutdownSignal,requestTimeoutMs=1200000}={}){
 if(!Number.isSafeInteger(requestTimeoutMs)||requestTimeoutMs<1)throw Error('invalid_timeout');if(shutdownSignal?.aborted)return false;
 const lease=store.collections.claim(id,{leaseSeconds,modelKey:collectionMinutes?.cacheScope??'collection-default-v1'});if(!lease)return false;
 const abort=new AbortController(),key='collection:'+id;activeWork?.set(key,abort);let lost=false;
 const stop=()=>abort.abort(shutdownSignal.reason);shutdownSignal?.addEventListener('abort',stop,{once:true});
 const timeout=setTimeout(()=>abort.abort(Error('provider_timeout')),requestTimeoutMs);
 const timer=setInterval(()=>{try{if(!store.collections.renew(lease,leaseSeconds)){lost=true;abort.abort()}}catch{lost=true;abort.abort()}},Math.max(1000,leaseSeconds*300));
 try{
  const input=store.collections.job(lease);let minutes=input.minutes;
  if(!lease.reuseRevision){if(typeof collectionMinutes!=='function')throw Error('minutes_provider_failed');
   const cancelled=new Promise((_,reject)=>{if(abort.signal.aborted)reject(abort.signal.reason);else abort.signal.addEventListener('abort',()=>reject(abort.signal.reason),{once:true})});
   minutes=await Promise.race([Promise.resolve().then(()=>collectionMinutes({previous:input.previous,next:input.next,snapshot:lease.snapshot},{signal:abort.signal,transcripts:input.transcripts,onFailure:record=>store.collections.saveFailure(lease,record)})),cancelled]);
  }
  if(!lost&&!abort.signal.aborted)store.collections.publish(lease,{snapshot:lease.snapshot,minutes});
 }catch(error){if(!lost){if(shutdownSignal?.aborted)store.collections.release(lease);else store.collections.retry(lease,failureCodes.has(error?.message)?error.message:'processing_failed')}}
 finally{clearInterval(timer);clearTimeout(timeout);shutdownSignal?.removeEventListener('abort',stop);if(activeWork?.get(key)===abort)activeWork.delete(key)}return true;
}

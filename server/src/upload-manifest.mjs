const fields=new Set(['count','bytes','digest','reason','recordedAt','timeTrust','endedAt']);
/** Bounded flat JSON, rejecting duplicate decoded keys rather than last-key wins. */
export function parseFinalizeManifest(text){
 const invalid=()=>{throw new SyntaxError('invalid_upload_manifest')};
 if(typeof text!=='string'||Buffer.byteLength(text,'utf8')>8192)invalid();
 let p=0;const whitespace=()=>{while(/[\x20\t\r\n]/.test(text[p]??'')&&p<text.length)p++};
 const string=()=>{
  if(text[p]!=='"')invalid();const start=p++;
  while(p<text.length){const c=text[p++];if(c==='\\'){p++;continue}if(c==='"'){try{return JSON.parse(text.slice(start,p))}catch{invalid()}}}
  invalid();
 };
 whitespace();if(text[p++]!=='{')invalid();whitespace();
 const result={},seen=new Set();
 if(text[p]!=='}')for(;;){
  const key=string();if(!fields.has(key)||seen.has(key))invalid();seen.add(key);whitespace();if(text[p++]!==':')invalid();whitespace();
  let value;const valueStart=p;
  if(text[p]==='"')value=string();
  else {const start=p;while(p<text.length&&!/[,}\x20\t\r\n]/.test(text[p]))p++;
   try{value=JSON.parse(text.slice(start,p))}catch{invalid()}
   if(value!==null&&(typeof value==='object'||typeof value==='number'&&!Number.isFinite(value)))invalid();
  }
  if((key==='recordedAt'||key==='endedAt')&&!/^(null|0|[1-9][0-9]*)$/.test(text.slice(valueStart,p)))invalid();
  result[key]=value;whitespace();if(text[p]===','){p++;whitespace();continue}break;
 }
 if(text[p++]!=='}')invalid();whitespace();if(p!==text.length)invalid();return result;
}

import {createHash} from 'node:crypto';
import {StoreError,validId} from './store.mjs';

const hash=token=>createHash('sha256').update(token).digest('hex');
function requireValue(ok,code='invalid'){
 if(!ok)throw new StoreError(code);
}
function credential(db,digest){
 requireValue(typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest));
 const row=db.prepare(`SELECT c.device_id AS id, r.token_hash IS NOT NULL AS revoked
   FROM device_credentials c LEFT JOIN revoked_tokens r USING(token_hash)
   WHERE c.token_hash=?`).get(digest);
 requireValue(row,'not_found');
 return {id:row.id,credentialId:digest,revoked:Boolean(row.revoked)};
}

function operation(db,actorId,kind,operationId){
 requireValue(validId(actorId)&&validId(operationId));
 const row=db.prepare('SELECT * FROM device_operations WHERE kind=? AND operation_id=?').get(kind,operationId);
 requireValue(!row||row.actor_id===actorId,'conflict');
 return row;
}

export function issueDevice(store,actorId,operationId,id,token){
 requireValue(validId(id)&&typeof token==='string'&&/^[A-Za-z0-9_-]{43}$/.test(token)
  &&Buffer.from(token,'base64url').toString('base64url')===token);
 const digest=hash(token);
 return store.tx(db=>{
  const prior=operation(db,actorId,'issue',operationId);
  if(prior){
   requireValue(prior.device_id===id&&prior.credential_id===digest,'conflict');
  }else{
   store.registerDeviceInTx(id,digest);
   db.prepare(`INSERT INTO device_operations(kind,operation_id,actor_id,device_id,credential_id)
    VALUES('issue',?,?,?,?)`).run(operationId,actorId,id,digest);
  }
  return credential(db,digest);
 });
}

export function cancelUpload(store,actorId,operationId,{deviceId,credentialId,uploadId}){
 requireValue(validId(deviceId)&&validId(uploadId));
 return store.tx(db=>{
  const prior=operation(db,actorId,'cancel',operationId);
  if(prior)requireValue(prior.device_id===deviceId&&prior.credential_id===credentialId&&prior.upload_id===uploadId,'conflict');
  requireValue(credential(db,credentialId).id===deviceId,'conflict');
  const meeting=db.prepare('SELECT owner,state FROM meetings WHERE id=?').get(uploadId);
  requireValue(!meeting||meeting.owner===deviceId,'conflict');
  // Replay reads the durable manifest, so later deletion never exposes old metadata.
  // The Agent may discard its cancellation proof only after cleanup finishes.
  requireValue(meeting?.state!=='deleting','conflict');
  const result=meeting?.state==='deleted'
   ?{state:'deleted'}:store.cancelInTx(deviceId,uploadId);
  if(!prior){
   db.prepare(`INSERT INTO device_operations(kind,operation_id,actor_id,device_id,credential_id,upload_id,result)
    VALUES('cancel',?,?,?,?,?,?)`).run(operationId,actorId,deviceId,credentialId,uploadId,result.state);
  }
  return {operationId,deviceId,credentialId,uploadId,...result};
 });
}

export function mountDeviceManagement(app,store,{admin,device,json}){
 async function body(c,fields){
  const value=await json(c.req.raw);
  requireValue(value&&typeof value==='object'&&!Array.isArray(value)
   &&Object.keys(value).length===fields.length&&fields.every(key=>Object.hasOwn(value,key)));
  return value;
 }
 app.get('/device/identity',c=>c.json({
  deviceId:device(c),credentialId:hash(c.get('principal').token),capabilities:{upload:true}
 }));
 app.get('/admin/device-capabilities',c=>{
  admin(c);
  return c.json({identity:true,idempotentIssuance:true,credentialLookup:true,uploadCancellation:true});
 });
 app.get('/admin/device-credentials/:digest',c=>{
  admin(c);
  return c.json(credential(store.db,c.req.param('digest')));
 });
 app.get('/admin/device-issuances/:operationId',c=>{
  admin(c);
  const row=operation(store.db,c.get('principal').id,'issue',c.req.param('operationId'));
  requireValue(row,'not_found');
  return c.json(credential(store.db,row.credential_id));
 });
 app.put('/admin/device-issuances/:operationId',async c=>{
  admin(c);
  const {id,token}=await body(c,['id','token']);
  return c.json(issueDevice(store,c.get('principal').id,c.req.param('operationId'),id,token));
 });
 app.put('/admin/upload-cancellations/:operationId',async c=>{
  admin(c);
  const value=await body(c,['deviceId','credentialId','uploadId']);
  return c.json(cancelUpload(store,c.get('principal').id,c.req.param('operationId'),value));
 });
}

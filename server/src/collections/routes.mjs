import {shareUi} from '../share-ui.mjs';import {renderPreview} from '../markdown-preview.mjs';
import {createCollectionShare,readCollectionShare} from './shares.mjs';
import {activateCollections,collectionsModeStatus,configureCollectionSubscription,collectionDeliveryStatus} from './delivery.mjs';
export function mountCollectionPublicRoutes(app,store){
 app.get('/collection-share',()=>shareUi({collection:true}));
 for(const kind of ['data','minutes','transcript'])app.get('/collection-share/'+(kind==='data'?'data':'download/'+kind),c=>{
  c.header('Referrer-Policy','no-referrer');c.header('X-Content-Type-Options','nosniff');
  const token=/^Bearer ([-_A-Za-z0-9]{43})$/.exec(c.req.header('authorization')??'')?.[1],data=readCollectionShare(store,token,{kind});if(!data)return c.json({error:'not_found'},404);
  c.header('X-Meeting-Snapshot-Id',data.snapshot.snapshotId);c.header('X-Meeting-Input-Hash',data.snapshot.inputHash);
  if(kind==='data')return c.json({...data,minutesHtml:renderPreview(data.minutesMarkdown)});
  c.header('Content-Disposition','attachment; filename='+ (kind==='minutes'?'collection-minutes.md':'collection-transcript.txt'));return c.body(data.body,200,{'Content-Type':kind==='minutes'?'text/markdown; charset=utf-8':'text/plain; charset=utf-8'});
 });
}
export function mountCollectionAdminRoutes(app,store,{admin,json}){
 app.get('/admin/collections-mode',c=>{admin(c);return c.json(collectionsModeStatus(store))});
 app.post('/admin/collections-mode',async c=>{admin(c);const b=await json(c.req.raw);if(b?.enabled!==true||Object.keys(b).length!==1)return c.json({error:'invalid'},400);const result=activateCollections(store);return c.json(result,result.enabled?200:409)});
 app.patch('/admin/subscriptions/:id/collection-mode',async c=>{admin(c);const b=await json(c.req.raw);if(!b||Object.keys(b).some(k=>!['mode','capabilityConfirmed'].includes(k)))return c.json({error:'invalid'},400);try{return c.json(configureCollectionSubscription(store,c.req.param('id'),b))}catch(e){return c.json({error:e.code??'invalid'},400)}});
 app.get('/admin/collection-deliveries',c=>{admin(c);return c.json({deliveries:collectionDeliveryStatus(store)})});
 app.post('/admin/collections/:id/shares',async c=>{admin(c);const b=await json(c.req.raw);if(!b||Object.keys(b).some(k=>!['revision','includeTranscript','allowDownload','days'].includes(k)))return c.json({error:'invalid'},400);return c.json(createCollectionShare(store,{...b,collectionId:c.req.param('id')}),201)});
}

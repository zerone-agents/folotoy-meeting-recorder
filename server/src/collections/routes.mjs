import {minutesForDownload} from '../markdown-minutes.mjs';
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
 const invoke=(c,fn)=>{admin(c);try{return c.json(fn())}catch(e){const status=['conflict','collections_disabled'].includes(e.code)?409:['invalid','invalid_membership_change','owner_mismatch','incomplete_membership'].includes(e.code)?400:['not_found','content_unavailable'].includes(e.code)?404:null;if(status)return c.json({error:e.code},status);throw e}};
 app.get('/admin/collections',c=>invoke(c,()=>store.collections.page({page:Number(c.req.query('page')??1),pageSize:Number(c.req.query('pageSize')??20),search:c.req.query('search')??'',state:c.req.query('state')??'all',utcOffset:Number(c.req.query('utcOffset')??0)})));
 app.post('/admin/collections/membership-preview',async c=>{admin(c);const b=await json(c.req.raw);return invoke(c,()=>{if(store.collections.mode()!=='on'){const e=Error('collections_disabled');e.code=e.message;throw e}return store.collections.previewMembership(b)})});
 app.post('/admin/collections/membership-apply',async c=>{admin(c);const b=await json(c.req.raw);return invoke(c,()=>{if(store.collections.mode()!=='on'){const e=Error('collections_disabled');e.code=e.message;throw e}return store.collections.applyMembership(b?.change,b?.expectedEpochs)})});
 app.get('/admin/collections/:id',c=>invoke(c,()=>{const data=store.collections.detail(c.req.param('id'),{revision:c.req.query('revision')?Number(c.req.query('revision')):null});return {...data,minutesHtml:data.minutesMarkdown===null?null:renderPreview(data.minutesMarkdown)}}));
 app.get('/admin/collections/:id/versions',c=>invoke(c,()=>({versions:store.collections.versions(c.req.param('id'))})));
 app.get('/admin/collections/:id/minutes-failure',c=>invoke(c,()=>store.collections.minutesFailure(c.req.param('id'))));
 for(const [path,fn] of [['minutes','saveEdit'],['title','rename']])app.put('/admin/collections/:id/'+path,async c=>{admin(c);const b=await json(c.req.raw,path==='minutes'?1100000:8192);return invoke(c,()=>store.collections[fn](c.req.param('id'),b??{}))});
 app.post('/admin/collections/:id/retry',async c=>{admin(c);const b=await json(c.req.raw);return invoke(c,()=>store.collections.retryWork(c.req.param('id'),b??{}))});
 app.delete('/admin/collections/:id',async c=>{admin(c);const b=await json(c.req.raw);return invoke(c,()=>store.collections.remove(c.req.param('id'),b??{}))});
 for(const kind of ['transcript.txt','minutes.md'])app.get('/admin/collections/:id/'+kind,c=>{admin(c);const data=store.collections.detail(c.req.param('id'),{revision:c.req.query('revision')?Number(c.req.query('revision')):null});if(!data.snapshot)return c.json({error:'not_found'},404);c.header('Content-Disposition','attachment; filename=collection-'+kind);return c.body(kind==='transcript.txt'?data.transcriptText:minutesForDownload(data.minutesMarkdown,false),200,{'Content-Type':kind==='transcript.txt'?'text/plain; charset=utf-8':'text/markdown; charset=utf-8'})});
 app.get('/admin/collections-mode',c=>{admin(c);return c.json(collectionsModeStatus(store))});
 app.post('/admin/collections-mode',async c=>{admin(c);const b=await json(c.req.raw);if(b?.enabled!==true||Object.keys(b).length!==1)return c.json({error:'invalid'},400);const result=activateCollections(store);return c.json(result,result.enabled?200:409)});
 app.patch('/admin/subscriptions/:id/collection-mode',async c=>{admin(c);const b=await json(c.req.raw);if(!b||Object.keys(b).some(k=>!['mode','capabilityConfirmed'].includes(k)))return c.json({error:'invalid'},400);try{return c.json(configureCollectionSubscription(store,c.req.param('id'),b))}catch(e){return c.json({error:e.code??'invalid'},400)}});
 app.get('/admin/collection-deliveries',c=>{admin(c);return c.json({deliveries:collectionDeliveryStatus(store)})});
 app.post('/admin/collections/:id/shares',async c=>{admin(c);const b=await json(c.req.raw);if(!b||Object.keys(b).some(k=>!['revision','includeTranscript','allowDownload','days'].includes(k)))return c.json({error:'invalid'},400);return c.json(createCollectionShare(store,{...b,collectionId:c.req.param('id')}),201)});
}

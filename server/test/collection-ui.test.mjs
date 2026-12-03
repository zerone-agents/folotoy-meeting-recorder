import {test} from 'node:test';import {strict as a} from 'node:assert';import {runInNewContext} from 'node:vm';import {meetingUi} from '../src/ui.mjs';import {collectionFixture,addAudioSource} from './collection-fixtures.mjs';import {processOne} from '../src/worker.mjs';import {processCollectionOne} from '../src/collections/worker.mjs';import {createMeetingRouter} from '../src/routes.mjs';
class Element{constructor(tag='div'){this.tag=tag;this.children=[];this._text='';this.dataset={};this.value='';this.listeners={};this.classList={add(){},remove(){}};this.scrollTop=0}closest(){return this.scroller??null}get textContent(){return this._text+this.children.map(x=>x.textContent).join('')}set textContent(v){this._text=v;this.children=[]}append(...x){this.children.push(...x)}insertBefore(x,b){const i=this.children.indexOf(b);this.children.splice(i<0?this.children.length:i,0,x)}replaceChildren(...x){this._text='';this.children=x}setAttribute(k,v){this[k]=v}addEventListener(n,fn){this.listeners[n]=fn}click(){return this.listeners.click?.()}focus(){}showModal(){}close(){this.closed=true}querySelector(tag){return descendants(this).find(x=>x.tag===tag)}}
const descendants=x=>x.children.flatMap(c=>[c,...descendants(c)]);
const adapters={asr:async()=> ' 原文\n ',collectionMinutes:async()=>({meeting:{topic:'连续会议'},summary:'讨论',discussion:[],decisions:[],actions:[],openQuestions:[],changes:[]})};
test('legacy minutes without coverage display only their snapshot duration after new members join',async t=>{
 const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000);
 const row=s.db.prepare('SELECT minutes FROM collection_revisions WHERE collection_id=? AND revision=1').get(id),legacy=JSON.parse(row.minutes);delete legacy.coverage;
 const original=JSON.stringify(legacy);s.db.prepare('UPDATE collection_revisions SET minutes=? WHERE collection_id=? AND revision=1').run(original,id);
 await add(s,'b',1796000061);const {ids}=await ui(s);await ids.load.click();await ids.list.children[0].children[1].click();
 await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='版本 1 · 1 段').click();
 a.match(ids.detail.textContent,/有效录音 1s · 累计版本 1，覆盖 1 段/);a.doesNotMatch(ids.detail.textContent,/有效录音 2s/);
 a.equal(s.db.prepare('SELECT minutes FROM collection_revisions WHERE collection_id=? AND revision=1').get(id).minutes,original);
});
async function add(s,id,start){addAudioSource(s,id,{start});await processOne(s,id,'queued',adapters);const c=s.collections.forRecording(id).id;await processCollectionOne(s,c,adapters);return c}
async function ui(s){const names=['token','status','list','detail','more','load','pending','workspace','page-size','page-info','previous-page','next-page','search','filter','refresh','logout'],ids=Object.fromEntries(names.map(n=>[n,new Element()]));ids.token.value='admin-token';ids.workspace.dataset.collections='true';ids.filter.value='all';const app=createMeetingRouter(s,{adminToken:'admin-token'}),requests=[],context={document:{getElementById:id=>ids[id],createElement:tag=>new Element(tag),body:new Element()},location:{href:'https://local/meeting-service/ui'},URL,setTimeout,clearTimeout,confirm:()=>true,fetch:(u,o)=>{const p=new URL(u).pathname.replace('/meeting-service','')+new URL(u).search;requests.push(p);return app.request(p,o)}};const html=await meetingUi({collectionsEnabled:true}).text();a.match(html,/data-collections="true"/);runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],context);return {ids,context,requests}}
test('collection workbench keeps tabs, selection and scroll on refresh and downloads same source text',async t=>{const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000);await add(s,'b',1796000061);const {ids,context,requests}=await ui(s);ids.list.scroller=new Element();ids.detail.scroller=new Element();await ids.load.click();a.match(ids.list.textContent,/2 段/);a.doesNotMatch(ids.list.textContent,new RegExp(id));await ids.list.children[0].children[1].click();const tabs=ids.detail.children.find(x=>x.className==='tabs');a.deepEqual(tabs.children.map(x=>x.textContent),['会议转录','会议纪要']);await tabs.children[0].click();ids.detail.scroller.scrollTop=270;ids.list.scroller.scrollTop=95;await context.load(true);a.equal(ids.detail.scroller.scrollTop,270);a.equal(ids.list.scroller.scrollTop,95);const panels=ids.detail.children.find(x=>x.className==='detail-columns');a.equal(panels.children[0].hidden,false);a.match(panels.children[0].textContent,/第 1 段/);a.match(panels.children[0].textContent,/第 2 段/);a.ok(requests.some(x=>x.startsWith('/admin/collections?')))});
test('new version does not overwrite dirty editor and saved historical draft stays on original revision',async t=>{const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000),{ids,context}=await ui(s);await ids.load.click();await ids.list.children[0].children[1].click();await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要').click();const editor=descendants(ids.detail).find(x=>x.tag==='textarea');editor.value='人工逐字保留\n\n  空白';editor.listeners.input();await add(s,'b',1796000061);await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),editor);await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改').click();a.equal(s.collections.detail(id,{revision:1}).minutesMarkdown,'人工逐字保留\n\n  空白');a.equal(s.collections.detail(id).revision,2);a.doesNotMatch(s.collections.detail(id).minutesMarkdown,/人工逐字保留/)});
test('clicking edit again preserves the open draft and scroll position',async t=>{
 const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();await add(s,'a',1796000000);
 const {ids}=await ui(s);ids.detail.scroller=new Element();await ids.load.click();await ids.list.children[0].children[1].click();
 const edit=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要');await edit.click();
 const editor=descendants(ids.detail).find(x=>x.tag==='textarea');editor.value='还未保存的人工稿\n\n  保留空白';editor.listeners.input();editor.scrollTop=140;ids.detail.scroller.scrollTop=270;
 await edit.click();
 const current=descendants(ids.detail).find(x=>x.tag==='textarea');a.equal(current.value,'还未保存的人工稿\n\n  保留空白');a.equal(current.scrollTop,140);a.equal(ids.detail.scroller.scrollTop,270);
});
test('saving while continuing to type preserves the newer draft and saves it on the next attempt',async t=>{
 const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000);
 const {ids,context}=await ui(s);ids.detail.scroller=new Element();await ids.load.click();await ids.list.children[0].children[1].click();await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要').click();
 const editor=descendants(ids.detail).find(x=>x.tag==='textarea'),save=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改');editor.value='先提交的正文';editor.listeners.input();
 const fetch=context.fetch,arrived=Promise.withResolvers(),release=Promise.withResolvers();let held=false;
 context.fetch=async(u,o)=>{const response=await fetch(u,o);if(o?.method==='PUT'&&!held){held=true;arrived.resolve();await release.promise}return response};
 const saving=save.click();await arrived.promise;
 editor.value='先提交的正文\n保存过程中继续输入';editor.listeners.input();editor.scrollTop=140;ids.detail.scroller.scrollTop=270;release.resolve();await saving;
 const current=descendants(ids.detail).find(x=>x.tag==='textarea');a.ok(current,'newer text remains in the visible editor');a.equal(current.value,'先提交的正文\n保存过程中继续输入');a.equal(current.scrollTop,140);a.equal(ids.detail.scroller.scrollTop,270);
 await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea')?.value,'先提交的正文\n保存过程中继续输入','newer text remains dirty after the first save');
 await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改').click();
 const stored=await (await context.fetch(new URL('/meeting-service/admin/collections/'+id,'https://local'),{headers:{Authorization:'Bearer admin-token'}})).json();a.equal(stored.minutesMarkdown,'先提交的正文\n保存过程中继续输入');a.equal(stored.editRevision,2);a.doesNotMatch(ids.status.textContent,/409/);
});
test('returning to the original text during a pending save survives refresh and can be saved again',async t=>{
 const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000);
 const {ids,context}=await ui(s);await ids.load.click();await ids.list.children[0].children[1].click();await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要').click();
 const editor=descendants(ids.detail).find(x=>x.tag==='textarea'),original=editor.value,save=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改');
 editor.value='本次提交正文';editor.listeners.input();
 const fetch=context.fetch,arrived=Promise.withResolvers(),release=Promise.withResolvers();let held=false;
 context.fetch=async(u,o)=>{const response=await fetch(u,o);if(o?.method==='PUT'&&!held){held=true;arrived.resolve();await release.promise}return response};
 const saving=save.click();await arrived.promise;editor.value=original;editor.listeners.input();
 try{
  let prompts=0;context.confirm=()=>{prompts++;return false};const detailBefore=Array.from(descendants(ids.detail));
  ids.refresh.click();await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='取消编辑').click();await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='最新有效版本').click();
  a.equal(prompts,3,'manual refresh, cancel and revision switching must confirm discarding the pending draft');a.deepEqual(descendants(ids.detail),detailBefore);
  await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea')?.value,original,'refresh must preserve the text typed after submitting, even when it equals the old original');
 }finally{release.resolve();await saving}
 await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea')?.value,original,'returning to the old original remains unsaved after the first save');
 await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改').click();
 const stored=await (await context.fetch(new URL('/meeting-service/admin/collections/'+id,'https://local'),{headers:{Authorization:'Bearer admin-token'}})).json();a.equal(stored.minutesMarkdown,original);a.equal(stored.editRevision,2);
});
test('failed or conflicting saves keep a return to the old original protected until explicitly discarded',async t=>{
 for(const outcome of ['committed response lost','conflict'])await t.test(outcome,async t=>{
  const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000);
  const {ids,context}=await ui(s);await ids.load.click();await ids.list.children[0].children[1].click();await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要').click();
  const editor=descendants(ids.detail).find(x=>x.tag==='textarea'),original=editor.value,save=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改');
  const fetch=context.fetch,arrived=Promise.withResolvers(),release=Promise.withResolvers(),url=new URL('/meeting-service/admin/collections/'+id,'https://local');let held=false;
  if(outcome==='conflict')a.equal((await fetch(new URL(url+'/minutes'),{method:'PUT',headers:{Authorization:'Bearer admin-token','content-type':'application/json'},body:JSON.stringify({sourceRevision:1,editRevision:0,markdown:'其他管理员的修改'})})).status,200);
  context.fetch=async(u,o)=>{const response=await fetch(u,o);if(o?.method==='PUT'&&!held){held=true;a.equal(response.status,outcome==='conflict'?409:200);arrived.resolve();await release.promise;if(outcome!=='conflict')throw Error('response connection lost')}return response};
  editor.value='本次提交正文';editor.listeners.input();const saving=save.click();await arrived.promise;editor.value=original;editor.listeners.input();
  try{await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),editor)}finally{release.resolve();await saving}
  a.equal(save.disabled,false);a.match(ids.status.textContent,outcome==='conflict'?/HTTP 409/:/response connection lost/);
  const stored=await (await fetch(url,{headers:{Authorization:'Bearer admin-token'}})).json();a.equal(stored.minutesMarkdown,outcome==='conflict'?'其他管理员的修改':'本次提交正文');
  await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea')?.value,original,'an unconfirmed save must not make the reverted local draft disposable');
  editor.value='失败后继续输入';editor.listeners.input();editor.value=original;editor.listeners.input();await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),editor,'typing back to the old baseline must not clear an uncertain save');
  context.confirm=()=>false;await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='取消编辑').click();a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),editor);
  context.confirm=()=>true;await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='取消编辑').click();a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),undefined);a.match(ids.detail.textContent,outcome==='conflict'?/其他管理员的修改/:/本次提交正文/);
 });
});
test('a confirmed retry clears draft protection after a failed save',async t=>{
 const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000);
 const {ids,context}=await ui(s);await ids.load.click();await ids.list.children[0].children[1].click();await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要').click();
 const editor=descendants(ids.detail).find(x=>x.tag==='textarea'),original=editor.value,save=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改'),fetch=context.fetch;let failed=false;
 context.fetch=async(u,o)=>{if(o?.method==='PUT'&&!failed){failed=true;throw Error('request not delivered')}return fetch(u,o)};
 editor.value='尚未送达服务端';editor.listeners.input();await save.click();a.match(ids.status.textContent,/request not delivered/);
 editor.value=original;editor.listeners.input();await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),editor);
 await save.click();a.equal(ids.status.textContent,'纪要已保存。');await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),undefined);
 const stored=await (await fetch(new URL('/meeting-service/admin/collections/'+id,'https://local'),{headers:{Authorization:'Bearer admin-token'}})).json();a.equal(stored.minutesMarkdown,original);a.equal(stored.editRevision,1);
});
test('late save responses cannot change the status or draft after cancelling, switching or signing out',async t=>{
 for(const outcome of ['success','failure'])for(const navigation of ['cancel','switch','sign out'])await t.test(outcome+' after '+navigation,async t=>{
  const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const first=await add(s,'a',1796000000),second=await add(s,'b',1796003600);
  const {ids,context}=await ui(s);await ids.load.click();await descendants(ids.list).find(x=>x['data-meeting-id']===first).click();await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要').click();
  const editor=descendants(ids.detail).find(x=>x.tag==='textarea'),original=editor.value;editor.value='旧视图提交';editor.listeners.input();
  const fetch=context.fetch,arrived=Promise.withResolvers(),release=Promise.withResolvers();let held=false;
  context.fetch=async(u,o)=>{const response=await fetch(u,o);if(o?.method==='PUT'&&!held){held=true;arrived.resolve();await release.promise;if(outcome==='failure')throw Error('旧视图保存失败')}return response};
  const saving=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改').click();await arrived.promise;editor.value=original;editor.listeners.input();
  try{
   const leave=()=>navigation==='cancel'?descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='取消编辑').click():navigation==='switch'?descendants(ids.list).find(x=>x['data-meeting-id']===second).click():ids.logout.click();
   let prompts=0;context.confirm=()=>{prompts++;return false};await leave();a.equal(prompts,1);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),editor);
   context.confirm=()=>true;await leave();
   if(navigation==='sign out'){ids.token.value='admin-token';await ids.load.click();await descendants(ids.list).find(x=>x['data-meeting-id']===second).click()}
   await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要').click();
   const current=descendants(ids.detail).find(x=>x.tag==='textarea');current.value='新视图的未保存草稿';current.listeners.input();const statusBefore=ids.status.textContent;
   release.resolve();await saving;
   a.equal(ids.status.textContent,statusBefore,'a late response belongs to the abandoned view');await context.load(true);a.equal(descendants(ids.detail).find(x=>x.tag==='textarea'),current);a.equal(current.value,'新视图的未保存草稿');
  }finally{release.resolve();await saving}
 });
});
test('latest version identifies older human drafts and lets users compare and continue editing with draft protection',async t=>{
 const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000),{ids,context}=await ui(s);
 const result=await context.fetch(new URL('/meeting-service/admin/collections/'+id+'/minutes','https://local'),{method:'PUT',headers:{Authorization:'Bearer admin-token','content-type':'application/json'},body:JSON.stringify({sourceRevision:1,editRevision:0,markdown:'上一版人工校订的结论'})});a.equal(result.status,200);await add(s,'b',1796000061);
 await ids.load.click();await ids.list.children[0].children[1].click();
 a.match(ids.detail.textContent,/旧累计版本的人工稿/);a.match(ids.detail.textContent,/当前版本 2 覆盖 2 段/);a.doesNotMatch(ids.detail.textContent,/上一版人工校订的结论/);
 const older=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='查看版本 1 人工稿（覆盖 1 段）');a.ok(older);await older.click();
 a.match(ids.detail.textContent,/正在查看历史版本/);a.match(ids.detail.textContent,/上一版人工校订的结论/);a.ok(descendants(ids.detail).some(x=>x.tag==='button'&&x.textContent==='版本 1 · 1 段 · 人工稿'));
 await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='编辑纪要').click();const editor=descendants(ids.detail).find(x=>x.tag==='textarea');editor.value='继续编辑旧版人工稿';editor.listeners.input();context.confirm=()=>false;
 await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='最新有效版本').click();a.equal(descendants(ids.detail).find(x=>x.tag==='textarea')?.value,'继续编辑旧版人工稿');
 await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='保存修改').click();context.confirm=()=>true;await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='最新有效版本').click();
 a.match(ids.detail.textContent,/当前版本 2 覆盖 2 段/);a.doesNotMatch(ids.detail.textContent,/继续编辑旧版人工稿/);
 const stored=await (await context.fetch(new URL('/meeting-service/admin/collections/'+id+'?revision=1','https://local'),{headers:{Authorization:'Bearer admin-token'}})).json();a.equal(stored.minutesMarkdown,'继续编辑旧版人工稿');
});
test('split preview shows grouping boundary and external impact; conflict refreshes instead of leaving a stuck apply',async t=>{
 const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();const id=await add(s,'a',1796000000);await add(s,'b',1796000061);const {ids,context,requests}=await ui(s);await ids.load.click();await ids.list.children[0].children[1].click();const split=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent.includes('从此处拆分'));a.ok(split);await split.click();const dialog=context.document.body.children.at(-1);await descendants(dialog).find(x=>x.textContent==='预览影响').click();a.match(dialog.textContent,/调整前/);a.match(dialog.textContent,/调整后/);a.match(dialog.textContent,/分组 2/);a.match(dialog.textContent,/手动管理/);a.match(dialog.textContent,/已外发来源/);
 const dissolve={type:'dissolve',collectionId:id},p=s.collections.previewMembership(dissolve);s.collections.applyMembership(dissolve,p.expectedEpochs);const before=requests.length;await descendants(dialog).find(x=>x.textContent==='确认应用').click();a.equal(dialog.closed,true);a.ok(requests.slice(before).some(x=>x.startsWith('/admin/collections?')));a.match(ids.status.textContent,/成员已变化/);
});

test('member details show observed and estimated ends and preview uses the server intervals',async t=>{
 const {store:s}=collectionFixture(t);s.db.prepare("UPDATE service_metadata SET value='on' WHERE key='collections_mode'").run();
 const S=1796000000;addAudioSource(s,'observed',{start:S,duration:20,endedAt:S+380});await processOne(s,'observed','queued',adapters);const id=s.collections.forRecording('observed').id;await processCollectionOne(s,id,adapters);
 addAudioSource(s,'estimated',{start:S+440,duration:20});await processOne(s,'estimated','queued',adapters);await processCollectionOne(s,id,adapters);
 const {ids,context}=await ui(s);await ids.load.click();await ids.list.children[0].children[1].click();
 a.match(ids.detail.textContent,/会话结束/);a.match(ids.detail.textContent,/结束时间（估算）/);a.match(ids.detail.textContent,/有效录音时长：20s/);a.match(ids.detail.textContent,/会话跨度.*460s.*含估算/);
 const split=descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='从此处拆分');await split.click();
 a.match(context.document.body.textContent,/会话结束/);a.match(context.document.body.textContent,/结束时间（估算）/);
 await descendants(ids.detail).find(x=>x.tag==='button'&&x.textContent==='版本 1 · 1 段').click();
 a.match(ids.detail.textContent,/本版本会话跨度：380s（设备会话时间）/);a.doesNotMatch(ids.detail.textContent,/会话跨度：460s/);
});

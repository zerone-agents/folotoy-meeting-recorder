import {test} from 'node:test';import {strict as a} from 'node:assert';import {MeetingStore} from '../src/store.mjs';import {createMeetingRouter} from '../src/routes.mjs';
test('date search accepts padded sidebar time and legacy dates with the requested timezone',async()=>{
 const store=new MeetingStore(':memory:'),token='date-search-test',app=createMeetingRouter(store,{adminToken:token});
 try{
  for(const [id,trust] of [['clock','trusted'],['unknown-clock','uncalibrated']]){
   store.create('d',id);
   store.db.prepare('UPDATE meetings SET recorded_at=?,time_trust=? WHERE id=?').run(Date.UTC(2026,0,4,23,3,59)/1000,trust,id);
  }
  for(const [search,utcOffset,expected] of [
   ['01/05 09:03',600,['clock']],
   ['2026/1/5 09:03:59',600,['clock']],
   ['01/04 18:03',-300,['clock']],
   ['01/05 09:04',600,[]],
   ['录音时间未校准',600,['unknown-clock']],
  ]){
   const query=new URLSearchParams({page:'1',pageSize:'20',search,utcOffset:String(utcOffset)});
   const response=await app.request('/admin/meetings?'+query,{headers:{Authorization:'Bearer '+token}});
   a.equal(response.status,200);
   const result=await response.json();
   a.deepEqual(result.meetings.map(item=>item.id),expected,search);
   a.equal(result.total,expected.length,search);
  }
 }finally{store.close()}
});
test('admin pagination searches all meetings, filters and clamps pages while preserving cursor API',async()=>{const s=new MeetingStore(':memory:'),token='a'.repeat(40),app=createMeetingRouter(s,{adminToken:token});try{for(let i=0;i<25;i++){s.create('d','m'+i);s.db.prepare('UPDATE meetings SET state=?,minutes=? WHERE id=?').run(i===0?'completed':'failed',i===0?JSON.stringify({meeting:{topic:'项目规划'}}):null,'m'+i)}const get=async(q)=>{const r=await app.request('/admin/meetings'+q,{headers:{Authorization:'Bearer '+token}});return [r.status,await r.json()]};let [status,p]=await get('?page=1&pageSize=10');a.equal(status,200);a.equal(p.total,25);a.equal(p.meetings.length,10);a.equal(p.totalPages,3);[,p]=await get('?page=1&pageSize=20&search=%E9%A1%B9%E7%9B%AE');a.equal(p.total,1);a.equal(p.meetings[0].title,'项目规划');[,p]=await get('?page=99&pageSize=10&state=completed');a.equal(p.page,1);a.equal(p.total,1);[status]=await get('?page=1&pageSize=11');a.equal(status,400);[,p]=await get('');a.ok(Array.isArray(p.meetings));a.ok('nextCursor' in p)}finally{s.close()}});
test('page search is literal and malformed minutes or unknown topics safely fall back',async()=>{const s=new MeetingStore(':memory:');try{for(const [id,minutes] of [['bad','not json'],['unknown',JSON.stringify({meeting:{topic:'待确认'}})],['literal',JSON.stringify({meeting:{topic:'100% _ <script>'}})]]){s.create('d',id);s.db.prepare('UPDATE meetings SET state=?,minutes=? WHERE id=?').run('completed',minutes,id)}const all=s.adminPage();a.equal(all.meetings.find(x=>x.id==='bad').title,null);a.equal(all.meetings.find(x=>x.id==='unknown').title,null);a.equal(s.adminPage({search:'% _'}).total,1);a.equal(s.adminPage({search:'%'}).total,1);a.throws(()=>s.adminPage({search:'x'.repeat(201)}),/invalid/);a.throws(()=>s.adminPage({page:Number.MAX_SAFE_INTEGER+1}),/invalid/)}finally{s.close()}});
test('search finds displayed recording dates, uncalibrated labels, and state descriptions',()=>{const s=new MeetingStore(':memory:');try{s.create('d','clock');s.create('d','unknown-clock');s.db.prepare('UPDATE meetings SET state=?,recorded_at=?,time_trust=? WHERE id=?').run('failed',1793940000,'trusted','clock');s.db.prepare('UPDATE meetings SET state=?,time_trust=? WHERE id=?').run('queued','uncalibrated','unknown-clock');a.equal(s.adminPage({search:'2026/11/6',utcOffset:480}).total,1);a.equal(s.adminPage({search:'处理失败'}).meetings[0].id,'clock');a.equal(s.adminPage({search:'录音时间未校准'}).meetings[0].id,'unknown-clock')}finally{s.close()}});
test('search trims surrounding whitespace and treats whitespace-only input as empty',async()=>{const s=new MeetingStore(':memory:'),app=createMeetingRouter(s,{adminToken:'preview-test'});try{for(const [id,topic] of [['one','项目会议'],['two','其他会议']]){s.create('d',id);s.db.prepare('UPDATE meetings SET state=?,minutes=? WHERE id=?').run('completed',JSON.stringify({meeting:{topic}}),id)}const get=async q=>{const r=await app.request('/admin/meetings?page=1&pageSize=20&search='+encodeURIComponent(q),{headers:{Authorization:'Bearer preview-test'}});return r.json()};a.equal((await get('  项目  ')).meetings[0]?.id,'one');a.equal((await get(' \t　 ')).total,2)}finally{s.close()}});

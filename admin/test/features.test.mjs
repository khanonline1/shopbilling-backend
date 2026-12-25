import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {existsSync,mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createAdminServer} from '../server.mjs';
import {createAdminUser} from '../auth.mjs';
import {createBillingServer} from '../../backend server/server.mjs';

const DAY=86400000,WHY='Automated test reason',{privateKey}=generateKeyPairSync('ed25519');
async function world(){
 const dir=mkdtempSync(join(tmpdir(),'sb-admin-')),dbPath=join(dir,'db.sqlite'),authKey=randomBytes(32),state={time:Date.now(),cancelFails:false,cancelled:0,mail:[]};
 const mailer={configured:true,send:async m=>state.mail.push(m)};
 const payments={mode:'test',hasRazor:true,hasGoogle:true,supported:()=>true,createCheckout:async()=>({id:'sub_'+randomBytes(4).toString('hex'),url:'https://rzp.io/i/x'}),verifyCheckout:async()=>({active:true,expiry:state.time+30*DAY}),verifyPlay:async()=>({active:true,expiry:state.time+30*DAY}),cancelCheckout:async()=>{if(state.cancelFails)throw Error('down');state.cancelled++}};
 const now=()=>state.time,billing=createBillingServer({dbPath,privateKey,payments,now,env:{}}),admin=createAdminServer({dbPath,privateKey,authKey,payments,now,env:{},mailer,backupDir:join(dir,'backups')});
 const urls=await Promise.all([billing,admin].map(s=>new Promise(ok=>s.server.listen(0,'127.0.0.1',()=>ok('http://127.0.0.1:'+s.server.address().port))))),users={};
 for(const role of ['owner','support','analyst'])users[role]=createAdminUser(admin.db,{email:role+'@test.example',name:role,role,password:role+'-long-password'},state.time);
 const call=async(base,path,body,headers={})=>{const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...headers,...(body===undefined?{}:{'content-type':'application/json',origin:base})},...(body===undefined?{}:{body:JSON.stringify(body)})});const t=await r.text();return {status:r.status,cookies:r.headers.getSetCookie(),data:r.headers.get('content-type').includes('json')?JSON.parse(t):t}};
 const signIn=async(role,password=role+'-long-password')=>{state.time+=31000;const first=await call(urls[1],'/api/login',{email:role+'@test.example',password});if(first.status!==200)return first;const code=/code is (\d{6})/.exec(state.mail.at(-1).text)[1],r=await call(urls[1],'/api/login/verify',{challenge:first.data.challenge,code});if(r.status!==200)return r;const cookie=r.cookies.map(c=>c.split(';')[0]).join('; '),h={cookie,'x-csrf-token':/sbcsrf=([^;]+)/.exec(cookie)[1]};return Object.assign((p,b)=>call(urls[1],'/api/'+p,b,h),{status:200})};
 const app=(path,body,session)=>call(urls[0],'/v1/'+path,body,session?{authorization:'Bearer '+session}:{});
 const shop=async name=>{state.time+=61000;const u={email:name+'@shop.example',password:'customer-password',business:name,country:'IN',deviceId:name+'-device-1234567',platform:'windows'},r=await app('register',u);assert.equal(r.status,200,JSON.stringify(r.data));return {...u,id:r.data.account.id,session:r.data.session}};
 return {dir,db:admin.db,state,users,signIn,app,shop,close:async()=>{await Promise.all([admin,billing].map(s=>new Promise(ok=>s.server.close(ok))));admin.db.close();billing.db.close();rmSync(dir,{recursive:true,force:true})}};
}

test('every route enforces its role',async()=>{
 const w=await world();try{
  const owner=await w.signIn('owner'),support=await w.signIn('support'),analyst=await w.signIn('analyst');
  for(const p of ['attention','tickets','payments','search?q=ab','tags'])assert.deepEqual([(await owner(p)).status,(await support(p)).status,(await analyst(p)).status],[200,200,403],p);
  for(const p of ['promos','announcements','settings','system','team','audit','grants','offline'])assert.deepEqual([(await owner(p)).status,(await support(p)).status,(await analyst(p)).status],[200,403,403],p);
  assert.deepEqual([(await owner('revenue')).status,(await support('revenue')).status,(await analyst('revenue')).status],[200,403,200]);
  for(const p of ['account/update','account/delete','accounts/bulk','grants/extend','announcements/save','announcements/toggle','promos/create','promos/toggle','settings','system/run','team/role','team/enable','team/reset']){assert.equal((await support(p,{reason:WHY})).status,403,p);assert.equal((await analyst(p,{reason:WHY})).status,403,p)}
  for(const p of ['account/note','account/tags','account/signout','account/reset-code','ticket/reply','ticket/update'])assert.equal((await analyst(p,{reason:WHY})).status,403,p);
  assert.equal((await owner('constructor')).status,404);assert.equal((await owner('__proto__',{})).status,404);
 }finally{await w.close()}
});

test('support works a request end to end and the customer sees only replies',async()=>{
 const w=await world();try{
  const support=await w.signIn('support'),a=await w.shop('alpha'),t=(await w.app('tickets',{subject:'Printer',category:'bug',body:'The bill prints twice.'},a.session)).data;
  assert.equal((await support('tickets?status=open')).data.total,1);assert.equal((await support('search?q=%23'+t.number)).data.tickets.length,1);
  await support('ticket/reply',{id:t.id,body:'Check with the owner',internal:true});assert.equal((await support('ticket?id='+t.id)).data.ticket.status,'open');
  const replied=await support('ticket/reply',{id:t.id,body:'Please update the app.'});assert.equal(replied.data.ticket.status,'waiting');assert.equal(replied.data.ticket.assigned_name,'support');
  assert.deepEqual((await w.app('tickets/'+t.id,undefined,a.session)).data.messages.map(m=>m.body),['The bill prints twice.','Please update the app.']);
  assert.equal((await support('ticket/update',{id:t.id,status:'resolved',priority:'low',assignedTo:w.users.analyst.id})).status,400);
  assert.equal((await support('ticket/update',{id:t.id,status:'resolved',priority:'low',assignedTo:''})).status,200);
  await w.app('tickets/'+t.id+'/reply',{body:'Still happens'},a.session);assert.equal((await support('ticket?id='+t.id)).data.ticket.status,'open','a customer reply reopens it');
 }finally{await w.close()}
});

test('a reset code from support restores access once',async()=>{
 const w=await world();try{
  const support=await w.signIn('support'),a=await w.shop('alpha'),r=await support('account/reset-code',{accountId:a.id,reason:WHY});assert.equal(r.status,200);
  assert.equal((await w.app('password/reset',{email:a.email,code:r.data.code,password:'brand-new-password'})).status,200);
  assert.equal((await w.app('me',undefined,a.session)).status,401);assert.equal((await w.app('login',{...a,password:'brand-new-password'})).status,200);
  const owner=await w.signIn('owner'),log=JSON.stringify((await owner('audit')).data);assert.ok(log.includes('account.reset_code'));assert.ok(!log.includes(r.data.code));
 }finally{await w.close()}
});

test('bulk actions, plans, tags, notes and grant extension',async()=>{
 const w=await world();try{
  const owner=await w.signIn('owner'),a=await w.shop('alpha'),b=await w.shop('bravo');
  assert.deepEqual((await owner('accounts/bulk',{ids:[a.id],action:'grant',tier:'business',days:10,reason:WHY})).data,{ok:true,changed:1,skipped:0});
  assert.deepEqual((await owner('accounts/bulk',{ids:[a.id,b.id],action:'grant',tier:'pro',days:10,reason:WHY})).data,{ok:true,changed:1,skipped:1});
  assert.deepEqual((await owner('accounts?plan=business')).data.rows.map(x=>x.business),['alpha']);assert.deepEqual((await owner('accounts?plan=pro')).data.rows.map(x=>x.business),['bravo']);assert.equal((await owner('accounts?plan=free')).data.total,0);
  assert.equal((await owner('accounts?sort=name')).data.rows[0].business,'alpha');assert.equal((await owner('accounts?sort=evil;drop')).status,200);
  assert.equal((await owner('accounts/bulk',{ids:[a.id,'missing'],action:'pause',reason:WHY})).status,404);assert.equal((await w.app('me',undefined,a.session)).data.tier,'business','a failed bulk change alters nothing');
  assert.equal((await owner('account/tags',{accountId:a.id,tags:['VIP','vip','<b>']})).status,400);assert.equal((await owner('account/tags',{accountId:a.id,tags:['VIP','vip']})).status,200);assert.equal((await owner('accounts?tag=vip')).data.total,1);
  await owner('account/note',{accountId:a.id,body:'Prefers calls'});const d=(await owner('account?id='+a.id)).data;assert.equal(d.plan,'business');assert.deepEqual(d.tags,['vip']);assert.equal(d.notes[0].body,'Prefers calls');assert.ok(d.timeline.some(x=>x.action==='grant.issue'));
  const before=d.grants[0].expiry,after=await owner('grants/extend',{id:d.grants[0].id,days:5,reason:WHY});assert.equal(after.data.expiry,before+5*DAY);
 }finally{await w.close()}
});

test('deleting an account needs the exact email and a confirmed cancellation',async()=>{
 const w=await world();try{
  const owner=await w.signIn('owner'),a=await w.shop('alpha');await w.app('windows/checkout',{product:'pro_monthly'},a.session);
  assert.equal((await owner('account/delete',{accountId:a.id,confirm:'other@shop.example',reason:WHY})).status,400);
  w.state.cancelFails=true;assert.equal((await owner('account/delete',{accountId:a.id,confirm:a.email,reason:WHY})).status,502);assert.equal((await w.app('me',undefined,a.session)).status,200);
  w.state.cancelFails=false;assert.equal((await owner('account/delete',{accountId:a.id,confirm:a.email,reason:WHY})).status,200);assert.equal(w.state.cancelled,1);
  assert.equal((await owner('accounts')).data.total,0);assert.equal((await owner('account?id='+a.id)).data.deleted,true);assert.equal((await owner('account/note',{accountId:a.id,body:'hello'})).status,409);
 }finally{await w.close()}
});

test('promo codes, announcements and settings reach the apps',async()=>{
 const w=await world();try{
  const owner=await w.signIn('owner'),a=await w.shop('alpha'),p=await owner('promos/create',{code:'fair-2027',tier:'pro',days:30,maxUses:5,validDays:30});assert.equal(p.data.code,'FAIR2027');assert.equal((await owner('promos/create',{code:'FAIR2027',tier:'pro',days:30,maxUses:5,validDays:30})).status,409);
  assert.equal((await w.app('promo/redeem',{code:'fair2027'},a.session)).data.tier,'pro');
  const say={title:'Planned work',body:'Sunday night',level:'warning',platform:'windows',audience:'paid',starts:w.state.time-1,ends:w.state.time+DAY};
  assert.equal((await owner('announcements/save',{...say,url:'javascript:alert(1)'})).status,400);const saved=await owner('announcements/save',say);assert.equal(saved.status,200);
  assert.equal((await w.app('app-config?platform=windows',undefined,a.session)).data.announcements.length,1);assert.equal((await w.app('app-config?platform=windows')).data.announcements.length,0);
  await owner('announcements/toggle',{id:saved.data.id});assert.equal((await w.app('app-config?platform=windows',undefined,a.session)).data.announcements.length,0);
  const base=(await owner('settings')).data.settings;assert.equal((await owner('settings',{...base,latestWindowsVersion:'two',reason:WHY})).status,400);assert.equal((await owner('settings',{...base,downloadUrl:'x',windowsDownloadUrl:'http://insecure.example',reason:WHY})).status,400);
  assert.deepEqual((await owner('settings',{...base,supportEmail:'help@shop.example',latestWindowsVersion:'9.0.0',reason:WHY})).data.changed,['supportEmail','latestWindowsVersion']);
  const c=(await w.app('app-config?platform=windows&version=1.0.0')).data;assert.equal(c.updateAvailable,true);assert.equal(c.support.email,'help@shop.example');
 }finally{await w.close()}
});

test('staff management keeps an owner and replaces lost sign-ins',async()=>{
 const w=await world();try{
  const owner=await w.signIn('owner'),support=await w.signIn('support'),id=w.users.support.id;
  assert.equal((await owner('team/role',{id:w.users.owner.id,role:'support',reason:WHY})).status,400);
  assert.equal((await owner('team/role',{id,role:'analyst',reason:WHY})).status,200);assert.equal((await support('me')).status,401,'a role change ends sessions');
  const r=await owner('team/reset',{id,password:'replacement-password',reason:WHY});assert.equal(r.status,200);assert.equal((await w.signIn('support')).status,401);assert.equal((await w.signIn('support','replacement-password')).status,200);
  await owner('team/disable',{id,reason:WHY});assert.equal((await w.signIn('support','replacement-password')).status,401);await owner('team/enable',{id,reason:WHY});const back=await w.signIn('support','replacement-password');assert.equal(back.status,200);
  const again=await w.signIn('support','replacement-password');assert.equal((await again('sessions')).data.rows.length,2);await again('sessions/end-others',{});assert.equal((await back('me')).status,401);
 }finally{await w.close()}
});

test('system jobs, revenue totals and exports',async()=>{
 const w=await world();try{
  const owner=await w.signIn('owner'),a=await w.shop('alpha');await w.app('windows/checkout',{product:'pro_yearly'},a.session);
  assert.ok((await owner('attention')).data.items.some(i=>/No database backup/.test(i.title)));
  assert.equal((await owner('system/run',{job:'backup'})).status,200);assert.equal(readdirSync(join(w.dir,'backups')).length,1);assert.equal((await owner('system/run',{job:'reconcile'})).data.details.active,1);assert.equal((await owner('system/run',{job:'toString'})).status,400);
  const s=(await owner('system')).data;assert.ok(s.databaseSize>0);assert.equal(s.backups.length,1);assert.ok(!(await owner('attention')).data.items.some(i=>/backup/.test(i.title)));
  const row=w.db.prepare('SELECT checkout_id FROM purchases').get().checkout_id;w.db.prepare('INSERT INTO payments VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('pay_1','razorpay',a.id,row,'pro_yearly',149900,49900,'INR','refunded',w.state.time,w.state.time);
  const r=(await owner('revenue')).data;assert.equal(r.series.length,12);assert.equal(r.totals.thisMonth,100000);assert.equal(r.series.at(-1).net,100000);assert.equal(r.totals.estimatedMonthly,Math.round(149900/12));
  const csv=await owner('export?kind=payments');assert.ok(csv.data.includes('pay_1'));assert.equal((await owner('export?kind=team')).status,400);
 }finally{await w.close()}
});

test('console recovery replaces an administrator sign-in',()=>{
 const dir=mkdtempSync(join(tmpdir(),'sb-reset-'));try{
  const {privateKey}=generateKeyPairSync('ed25519'),env={...process.env,ADMIN_DB_PATH:join(dir,'a.sqlite'),ADMIN_AUTH_KEY_PATH:join(dir,'auth.bin'),SIGNING_KEY_PATH:join(dir,'k.pem')};
  spawnSync(process.execPath,['-e',"require('fs').writeFileSync(process.argv[1],process.argv[2])",env.SIGNING_KEY_PATH,privateKey.export({type:'pkcs8',format:'pem'})]);
  const run=(file,input)=>spawnSync(process.execPath,[file],{cwd:new URL('..',import.meta.url),env,input:JSON.stringify(input),encoding:'utf8'});
  assert.equal(run('init-owner.mjs',{email:'o@x.example',name:'O',password:'first-owner-password'}).status,0);const db=new DatabaseSync(env.ADMIN_DB_PATH),before=db.prepare('SELECT password,totp FROM admin_users').get();
  assert.equal(run('reset-admin.mjs',{email:'nobody@x.example',password:'second-owner-password'}).status,1);const r=run('reset-admin.mjs',{email:'o@x.example',password:'second-owner-password'});assert.equal(r.status,0,r.stderr);
  const after=db.prepare('SELECT password,totp FROM admin_users').get();assert.notEqual(before.password,after.password);assert.equal(after.totp,null);db.close();
 }finally{if(existsSync(dir))rmSync(dir,{recursive:true,force:true})}
});

test('synced businesses show their size and never their contents',async()=>{
 const w=await world();try{
  const owner=await w.signIn('owner'),a=await w.shop('alpha');
  assert.equal((await w.app('sync/companies',{name:'Alpha',salt:'c'.repeat(24),check:'d'.repeat(40)},a.session)).status,402,'the free plan cannot upload');
  w.db.prepare("INSERT INTO sync_companies(id,account_id,name,salt,check_text,created,updated,bytes,records) VALUES('x',?,'Alpha','s','c',1,2,300,4)").run(a.id);
  const d=(await owner('account?id='+a.id)).data;assert.deepEqual([d.sync[0].name,d.sync[0].records,d.sync[0].bytes],['Alpha',4,300]);assert.equal(d.sync[0].salt,undefined);
  const s=(await owner('system')).data.counts;assert.deepEqual([s.synced,s.syncedBytes],[1,300]);
 }finally{await w.close()}
});

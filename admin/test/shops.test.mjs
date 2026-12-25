// Trades, tools in plans, tax rules, recalls, online pages and who opened what.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {createAdminServer} from '../server.mjs';
import {createAdminUser} from '../auth.mjs';
import {demoPayments,seedDemo} from '../demo.mjs';
import {activeAnnouncements} from '../../backend server/platform.mjs';
import {rulesFor,recallsFor,toolsFor} from '../../backend server/shops.mjs';

async function start(){
 const sent=[],{server,db}=createAdminServer({demo:true,privateKey:generateKeyPairSync('ed25519').privateKey,authKey:randomBytes(32),payments:demoPayments,env:{},mailer:{configured:true,send:async m=>sent.push(m)}}),{password}=seedDemo(db);
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const base='http://127.0.0.1:'+server.address().port;
 const login=async email=>{
  const post=(path,body,extra={})=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json',origin:base,...extra},body:JSON.stringify(body)});
  const {challenge}=await (await post('/api/login',{email,password})).json(),r=await post('/api/login/verify',{challenge,code:/is (\d{6})/.exec(sent.at(-1).text)[1]}),cookies=r.headers.getSetCookie().map(c=>c.split(';')[0]),csrf=cookies.find(c=>c.startsWith('sbcsrf=')).slice(7),cookie=cookies.join('; ');
  return {get:async path=>{const x=await fetch(base+'/api/'+path,{headers:{cookie}});return {status:x.status,data:await x.json()}},post:async(path,body)=>{const x=await post('/api/'+path,body,{cookie,'x-csrf-token':csrf});return {status:x.status,data:await x.json()}}};
 };
 return {db,login,close:async()=>{await new Promise(ok=>server.close(ok));db.close()}};
}
const reason='Checked by the test';

test('the new pages answer every role as they should',async()=>{
 const h=await start();try{
  const owner=await h.login('owner@demo.example'),support=await h.login('support@demo.example'),analyst=await h.login('analyst@demo.example');
  for(const [path,who] of [['shops','osa'],['names','osa'],['sync','os'],['pages','os'],['problems','os'],['recalls','o'],['rules','o'],['access','o']])
   for(const [key,user] of [['o',owner],['s',support],['a',analyst]])assert.equal((await user.get(path)).status,who.includes(key)?200:403,path+' '+key);
  for(const path of ['tools/save','rules/save','rules/stop','recalls/save','recalls/toggle'])for(const user of [support,analyst])assert.equal((await user.post(path,{reason})).status,403,path);
  assert.equal((await analyst.post('pages/toggle',{reason})).status,403);
  const d=(await owner.get('shops')).data;assert.equal(d.trades.reduce((s,t)=>s+t.total,0),d.total);assert.equal(d.trades.every(t=>t.retail+t.wholesale+t.both+t.simple===t.total),true);
  const chemists=(await owner.get('accounts?trade=pharmacy&mode=both')).data;assert.equal(chemists.total>0&&chemists.rows.every(r=>r.trades==='pharmacy'&&r.modes==='both'),true);
  assert.equal((await owner.get('accounts?trade=none')).data.rows.every(r=>r.trades===null),true);
  assert.equal((await owner.get('sync?status=outdated')).data.rows.every(r=>r.outdated>0),true);assert.equal((await owner.get('attention')).data.items.some(i=>i.route==='sync'),true);
 }finally{await h.close()}
});

test('tools move into plans with a reason, and shops that use them keep them',async()=>{
 const h=await start();try{
  const owner=await h.login('owner@demo.example'),save=body=>owner.post('tools/save',{reason,...body});
  assert.equal((await save({plans:{offers:'gold'}})).status,400);assert.equal((await save({plans:{nonsense:'pro'}})).status,400);assert.equal((await owner.post('tools/save',{plans:{offers:'pro'}})).status,400,'a reason is needed');
  assert.deepEqual((await save({plans:{offers:'pro',points:'free'}})).data.changed,{points:'free',offers:'pro'});
  const user=h.db.prepare("SELECT account_id id FROM shop_profiles WHERE tools LIKE '%\"offers\"%' LIMIT 1").get().id,other=h.db.prepare("SELECT id FROM accounts WHERE id NOT IN (SELECT account_id FROM shop_profiles WHERE tools LIKE '%\"offers\"%') LIMIT 1").get().id;
  assert.equal(toolsFor(h.db,user).offers,undefined);assert.equal(toolsFor(h.db,other).offers,'pro');assert.equal(toolsFor(h.db,other).pay,'business','what was not sent stays as it was');
  assert.equal(h.db.prepare("SELECT reason FROM admin_audit WHERE action='tools.plans'").get().reason,reason);
 }finally{await h.close()}
});

test('a tax rule starts on its day and can be stopped',async()=>{
 const h=await start();try{
  const owner=await h.login('owner@demo.example'),rule={name:'einvoice.days',value:'45',starts:'2027-04-01',source:'https://example.com/n',reason},save=extra=>owner.post('rules/save',{...rule,...extra});
  for(const bad of [{value:'soon'},{starts:'2027-02-30'},{starts:''},{name:'x'},{source:'http://example.com'},{country:'India'}])assert.equal((await save(bad)).status,400,JSON.stringify(bad));
  const made=await save({});assert.equal(made.status,200);assert.equal((await save({value:'50'})).status,409);assert.deepEqual(rulesFor(h.db,'IN').find(r=>r.name==='einvoice.days')&&true,true);
  assert.equal((await owner.post('rules/stop',{id:made.data.id,reason})).status,200);assert.equal(rulesFor(h.db,'IN').some(r=>r.name==='einvoice.days'),false);assert.equal((await save({value:'50'})).status,200,'the day is free again');
 }finally{await h.close()}
});

test('recalls and targeted notices reach the right shops',async()=>{
 const h=await start();try{
  const owner=await h.login('owner@demo.example'),t=Date.now(),recall={product:'Coldex 500',maker:'Labs',batches:'cx17, CX18 cx17',cause:'Failed a quality test',reason};
  assert.equal((await owner.post('recalls/save',{...recall,batches:' ,'})).status,400);const {id}=(await owner.post('recalls/save',recall)).data;assert.deepEqual(recallsFor(h.db,'IN',t).find(r=>r.id===id).batches,['CX17','CX18']);
  await owner.post('recalls/toggle',{id,reason});assert.equal(recallsFor(h.db,'IN',t).some(r=>r.id===id),false);
  const notice={title:'New GST rate',body:'For footwear',level:'info',platform:'all',audience:'all',starts:t-1000,ends:t+86400000,trades:['shoes','clothes'],modes:['retail']};
  assert.equal((await owner.post('announcements/save',{...notice,trades:['casino']})).status,400);assert.equal((await owner.post('announcements/save',notice)).status,200);
  const sees=(trade,mode)=>activeAnnouncements(h.db,{platform:'android',paid:null,now:t,trade,mode}).some(a=>a.title==='New GST rate');assert.deepEqual([sees('shoes','retail'),sees('shoes','both'),sees('shoes','wholesale'),sees('cafe','retail'),sees('','')],[true,true,false,false,false]);
 }finally{await h.close()}
});

test('a reported page is stopped, and reading a customer page is written down once',async()=>{
 const h=await start();try{
  const owner=await h.login('owner@demo.example'),support=await h.login('support@demo.example'),page=(await support.get('pages?kind=shop&status=running')).data.rows[0];
  assert.equal((await support.get('pages?q='+encodeURIComponent('https://api.example.com/p/'+page.id))).data.rows[0].id,page.id,'found by the link someone reported');
  assert.equal((await support.post('pages/toggle',{id:page.id,kind:'shop'})).status,400);assert.equal((await support.post('pages/toggle',{id:page.id,kind:'shop',reason})).status,200);assert.equal(h.db.prepare('SELECT stopped FROM portal_pages WHERE id=?').get(page.id).stopped,1);
  const before=h.db.prepare('SELECT COUNT(*) n FROM admin_access').get().n;for(let i=0;i<3;i++)assert.equal((await support.get('account?id='+page.account_id)).status,200);assert.equal(h.db.prepare('SELECT COUNT(*) n FROM admin_access').get().n,before+1);
  const seen=(await owner.get('account?id='+page.account_id)).data;assert.equal(seen.access.some(a=>a.actor_email==='support@demo.example'),true);assert.deepEqual((await support.get('account?id='+page.account_id)).data.access,[],'only an owner sees who looked');
  assert.equal(JSON.stringify(seen).includes('"body"'),false);assert.equal(seen.shops.length>=0&&Array.isArray(seen.webShops),true);
 }finally{await h.close()}
});

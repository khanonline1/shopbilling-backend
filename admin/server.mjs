import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {randomUUID,sign} from 'node:crypto';
import {initBillingSchema,policy,DAY,blocked} from '../backend server/admin-policy.mjs';
import {providers,catalog} from '../backend server/providers.mjs';
import {createMailer} from '../backend server/mailer.mjs';
import {hash,newToken,safeEqual,verifyPasswordAsync,validPassword,passwordHashAsync,newEmailCode,codeHash,maskEmail} from './auth.mjs';
import {queries} from './queries.mjs';
import {createFeatures} from './features.mjs';

class HttpError extends Error{constructor(status,message){super(message);this.status=status}}
const fail=(s,m)=>{throw new HttpError(s,m)};
const str=(v,min=1,max=500)=>{if(typeof v!=='string'||v.trim().length<min||v.trim().length>max)fail(400,'Check the required fields.');return v.trim()};
const int=(v,min,max)=>{if(!Number.isInteger(v)||v<min||v>max)fail(400,'Number outside allowed limits.');return v};
const reason=b=>str(b.reason,5,500);
const iso=t=>new Date(t).toISOString();
const staticFiles={'/':['index.html','text/html'],'/index.html':['index.html','text/html'],'/styles.css':['styles.css','text/css'],...Object.fromEntries(['app.js','core.js','charts.js','pages.js','account.js','support.js','shops.js'].map(f=>['/'+f,[f,'text/javascript']]))};
const LISTS={accounts:['owner','support'],devices:['owner','support'],subscriptions:['owner','support'],tickets:['owner','support'],payments:['owner','support'],offline:['owner'],grants:['owner'],audit:['owner'],promos:['owner'],announcements:['owner'],sync:['owner','support'],pages:['owner','support'],problems:['owner','support'],licenceEvents:['owner','support'],recalls:['owner'],rules:['owner'],access:['owner']};
const EXPORTS=Object.keys(LISTS).filter(k=>k!=='announcements');
const safeCSV=v=>{let s=String(v??'');if(/^\s*[=+\-@\t\r]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"'};
export function createAdminServer({dbPath=':memory:',privateKey,authKey,env=process.env,payments=providers(env),now=Date.now,publicOrigin=null,demo=false,backupDir=null,mailer=createMailer(env)}={}){
 if(!authKey||authKey.length!==32||privateKey?.asymmetricKeyType!=='ed25519')throw Error('Admin encryption key and Ed25519 signing key required');
 if(publicOrigin&&(!/^https:\/\//.test(publicOrigin)||new URL(publicOrigin).origin!==publicOrigin))throw Error('Use an exact HTTPS admin origin');
 const db=new DatabaseSync(dbPath);initBillingSchema(db);const q=queries(db,now,payments);
 const get=(s,...a)=>db.prepare(s).get(...a),all=(s,...a)=>db.prepare(s).all(...a),run=(s,...a)=>db.prepare(s).run(...a);
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}};
 const audit=(u,action,type,id,why='',details={})=>run('INSERT INTO admin_audit(actor_id,actor_email,action,target_type,target_id,reason,details,at) VALUES(?,?,?,?,?,?,?,?)',u.id,u.email,action,type,id,why,JSON.stringify(details),now());
 const name=publicOrigin?'__Host-sbadmin':'sbadmin',csrfName=publicOrigin?'__Host-sbcsrf':'sbcsrf',secure=publicOrigin?'; Secure':'';
 const cookie=(k,v,httpOnly=false,age=28800)=>k+'='+v+'; Path=/; SameSite=Strict; Max-Age='+age+secure+(httpOnly?'; HttpOnly':'');
 const cookies=req=>Object.fromEntries((req.headers.cookie||'').split(';').map(x=>x.trim().split('=')).filter(x=>x.length===2));
 const attempts=new Map(),MAX_ATTEMPTS=20000;
 let nextAttemptPrune=0;
 const CODE_LIFE=10*60000,CODE_TRIES=5,CODE_SENDS=3,CODE_WINDOW=15*60000,CODE_WINDOW_SENDS=6,RESEND_WAIT=30000;
 const pruneAttempts=t=>{for(const [k,v] of attempts)if(v.expires<t)attempts.delete(k);if(attempts.size>=MAX_ATTEMPTS){const drop=attempts.size-10000;let i=0;for(const k of attempts.keys()){attempts.delete(k);if(++i>=drop)break}}nextAttemptPrune=t+30000};
 const limit=(key,max,t)=>{if((attempts.size>2000&&t>=nextAttemptPrune)||attempts.size>=MAX_ATTEMPTS)pruneAttempts(t);const at=attempts.get(key)||{count:0,expires:t+15*60000};if(at.expires<t){at.count=0;at.expires=t+15*60000}if(at.count>=max)fail(429,'Too many attempts. Retry in 15 minutes.');at.count++;attempts.set(key,at)};
 const sentLately=(userId,t)=>get('SELECT COALESCE(SUM(sends),0) n FROM admin_email_codes WHERE user_id=? AND created>?',userId,t-CODE_WINDOW).n;
 const emailCode=async(u,code,id)=>{try{await mailer.send({to:u.email,subject:'Your Shop Billing Admin sign-in code',text:'Your sign-in code is '+code+'\n\nIt works once and expires in 10 minutes. If you did not try to sign in, change your password and tell the owner.\n'})}catch(e){console.error('Sign-in email failed:',e.message);run('UPDATE admin_email_codes SET used=1 WHERE id=?',id);fail(502,'The sign-in code could not be emailed. Try again, or ask the server owner to check the email settings.')}};
 const cleanUser=u=>({id:u.id,email:u.email,name:u.name,role:u.role});
 const account=id=>{const a=get('SELECT id,email,business,country,created FROM accounts WHERE id=?',id);if(!a)fail(404,'Business not found.');return a};
 const liveAccount=id=>{const a=account(id);if(get('SELECT password FROM accounts WHERE id=?',id).password==='!')fail(409,'This account was deleted.');return a};
 const authorize=(u,roles)=>{if(!roles.includes(u.role))fail(403,'Your role cannot perform this action.')};
 const json=(res,body,status=200)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(body))};
 const read=async req=>{if(!String(req.headers['content-type']).startsWith('application/json'))fail(415,'JSON required.');const chunks=[];let size=0;for await(const c of req){size+=c.length;if(size>32000)fail(413,'Request too large.');chunks.push(c)}try{const b=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!b||typeof b!=='object'||Array.isArray(b))fail(400,'Invalid JSON object.');return b}catch{fail(400,'Invalid JSON object.')}};
 const clientIp=req=>(env.ADMIN_TRUST_PROXY==='1'&&String(req.headers['x-forwarded-for']||'').split(',').pop().trim())||req.socket.remoteAddress||'local';
 const features=createFeatures({db,q,get,all,run,tx,audit,account,payments,now,env,mailer,backupDir,demo,fail,str,int,reason});
 const server=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'");
  if(publicOrigin)res.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');
  try{
   const host=req.headers.host||'',origin=publicOrigin||'http://'+host;
   if(!publicOrigin&&!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host))fail(403,'Local access only.');
   const url=new URL(req.url,origin),path=url.pathname,method=req.method;
   if(method==='GET'&&staticFiles[path]){const [f,m]=staticFiles[path];res.writeHead(200,{'content-type':m+'; charset=utf-8'});return res.end(readFileSync(new URL('./public/'+f,import.meta.url)))}
   if(method==='GET'&&path==='/health'){get('SELECT 1 FROM accounts LIMIT 1');return json(res,{ok:true})}
   if(method==='GET'&&path==='/api/status')return json(res,{initialized:!!get('SELECT id FROM admin_users WHERE active=1 LIMIT 1'),demo});
   if(method==='POST'&&(req.headers.origin!==origin||(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')))fail(403,'Invalid request origin.');
   // Step 1: password. Only a correct one gets a code, sent to the account's email.
   if(method==='POST'&&path==='/api/login'){
    const b=await read(req),email=String(b.email||'').trim().toLowerCase().slice(0,254),key=clientIp(req),acctKey='acct:'+email,t=now();
    limit(key,10,t);limit(acctKey,20,t);
    const u=get('SELECT * FROM admin_users WHERE email=?',email);
    if(!await verifyPasswordAsync(b.password,u?.password)||!u?.active)fail(401,'Invalid email or password.');
    if(!mailer.configured)fail(503,'Email sign-in codes are not set up on this server. Add the SMTP settings and restart.');
    if(sentLately(u.id,t)>=CODE_WINDOW_SENDS)fail(429,'Too many codes requested. Retry in 15 minutes.');
    const challenge=newToken(),id=hash(challenge),code=newEmailCode();
    tx(()=>{run('DELETE FROM admin_email_codes WHERE created<=?',t-CODE_WINDOW);run('UPDATE admin_email_codes SET used=1 WHERE user_id=?',u.id);run('INSERT INTO admin_email_codes(id,user_id,code_hash,password_hash,created,expires,sent_at) VALUES(?,?,?,?,?,?,?)',id,u.id,codeHash(authKey,id,code),hash(u.password),t,t+CODE_LIFE,t)});
    await emailCode(u,code,id);
    return json(res,{challenge,sentTo:maskEmail(u.email)});
   }
   // Step 2: the emailed code. A session is created only here.
   if(method==='POST'&&(path==='/api/login/verify'||path==='/api/login/resend')){
    const b=await read(req),key='code:'+clientIp(req),t=now();limit(key,30,t);
    const id=hash(String(b.challenge||'')),c=get('SELECT * FROM admin_email_codes WHERE id=?',id),u=c&&get('SELECT * FROM admin_users WHERE id=?',c.user_id);
    if(!c||c.used||c.expires<=t||!u.active||hash(u.password)!==c.password_hash)fail(401,'This sign-in has expired. Start again.');
    if(c.attempts>=CODE_TRIES)fail(429,'Too many wrong codes. Start again.');
    if(path==='/api/login/resend'){
     if(t-c.sent_at<RESEND_WAIT)fail(429,'Wait 30 seconds before asking for a new code.');
     if(c.sends>=CODE_SENDS||sentLately(u.id,t)>=CODE_WINDOW_SENDS)fail(429,'Too many codes requested. Retry in 15 minutes.');
     const code=newEmailCode();run('UPDATE admin_email_codes SET code_hash=?,sends=sends+1,sent_at=?,expires=? WHERE id=?',codeHash(authKey,id,code),t,t+CODE_LIFE,id);
     await emailCode(u,code,id);return json(res,{ok:true,sentTo:maskEmail(u.email)});
    }
    run('UPDATE admin_email_codes SET attempts=attempts+1 WHERE id=?',id);
    if(!safeEqual(codeHash(authKey,id,String(b.code||'').trim()),c.code_hash)){if(c.attempts+1>=CODE_TRIES){audit(u,'admin.code_locked','admin',u.id);fail(429,'Too many wrong codes. Start again.')}fail(401,'That code is not right.')}
    const token=newToken(),csrf=newToken();tx(()=>{if(!run('DELETE FROM admin_email_codes WHERE id=? AND used=0',id).changes)fail(401,'This sign-in has expired. Start again.');run('DELETE FROM admin_email_codes WHERE user_id=?',u.id);run('UPDATE admin_users SET last_login=? WHERE id=?',t,u.id);run('DELETE FROM admin_sessions WHERE expiry<=? OR last_seen<?',t,t-45*60000);run('INSERT INTO admin_sessions VALUES(?,?,?,?,?,?)',hash(token),u.id,hash(csrf),t,t+8*3600000,t);audit(u,'admin.login','admin',u.id)});attempts.delete(key);attempts.delete('acct:'+u.email);res.setHeader('Set-Cookie',[cookie(name,token,true),cookie(csrfName,csrf)]);return json(res,{user:cleanUser(u),demo});
   }
   const token=cookies(req)[name],s=token&&get('SELECT s.hash,s.csrf_hash,s.expiry,s.last_seen,u.id,u.email,u.name,u.role,u.active FROM admin_sessions s JOIN admin_users u ON u.id=s.user_id WHERE s.hash=?',hash(token));
   if(!s||!s.active||s.expiry<=now()||s.last_seen<now()-45*60000)fail(401,'Sign in required.');
   if(method==='POST'&&!safeEqual(hash(String(req.headers['x-csrf-token']||'')),s.csrf_hash))fail(403,'Invalid security token.');
   if(now()-s.last_seen>30000)run('UPDATE admin_sessions SET last_seen=? WHERE hash=?',now(),s.hash);
   if(method==='GET'){
    if(path==='/api/me')return json(res,{user:cleanUser(s),demo});
    if(path==='/api/overview')return json(res,q.overview([7,30,90].includes(+url.searchParams.get('days'))?+url.searchParams.get('days'):30));
    if(path==='/api/catalog')return json(res,{policy:policy(db),products:catalog});
    const kind=path.slice(5);
    if(Object.hasOwn(LISTS,kind)){authorize(s,LISTS[kind]);return json(res,q[kind](url))}
    const feature=Object.hasOwn(features.get,kind)?features.get[kind]:null;if(feature){authorize(s,feature.roles);return json(res,await feature.run(url,s))}
    if(path==='/api/team'){authorize(s,['owner']);return json(res,{rows:all('SELECT id,email,name,role,active,created,last_login FROM admin_users ORDER BY created')})}
    if(path==='/api/export'){authorize(s,['owner']);const k=url.searchParams.get('kind');if(!EXPORTS.includes(k))fail(400,'Invalid export.');url.searchParams.set('size','100');const rows=[];let p=1,total;do{url.searchParams.set('page',String(p++));const result=q[k](url);total=result.total;if(!result.rows.length)break;rows.push(...result.rows);if(result.rows.length<100||p>100)break}while(rows.length<Math.min(total,10000));audit(s,'export.csv',k,'filtered','CSV export',{rows:rows.length});const fields=Object.keys(rows[0]||{empty:''});res.writeHead(200,{'content-type':'text/csv; charset=utf-8','content-disposition':'attachment; filename="shopbilling-'+k+'.csv"'});return res.end('\uFEFF'+[fields.map(safeCSV).join(','),...rows.map(r=>fields.map(k=>safeCSV(r[k])).join(','))].join('\r\n'))}
   }
   if(method!=='POST')fail(404,'Not found.');
   const b=await read(req);
   if(path==='/api/logout'){run('DELETE FROM admin_sessions WHERE hash=?',s.hash);res.setHeader('Set-Cookie',[cookie(name,'',true,0),cookie(csrfName,'',false,0)]);return json(res,{ok:true})}
   if(path==='/api/team/password'){
    limit('pw:'+s.id,10,now());
    if(!await verifyPasswordAsync(b.current,get('SELECT password FROM admin_users WHERE id=?',s.id).password)){audit(s,'admin.password_failed','admin',s.id);fail(400,'Check current password and use 14–128 characters.');}
    if(!validPassword(b.password))fail(400,'Check current password and use 14–128 characters.');
    const encoded=await passwordHashAsync(b.password);
    tx(()=>{run('UPDATE admin_users SET password=? WHERE id=?',encoded,s.id);run('DELETE FROM admin_sessions WHERE user_id=? AND hash<>?',s.id,s.hash);audit(s,'admin.password','admin',s.id)});
    attempts.delete('pw:'+s.id);
    return json(res,{ok:true});
   }
   if(path==='/api/device/control'){
    authorize(s,['owner','support']);const a=account(str(b.accountId)),d=str(b.deviceId),why=reason(b),action=str(b.action);if(!get('SELECT device_id FROM devices WHERE account_id=? AND device_id=?',a.id,d))fail(404,'Device not found.');if(!['block','revoke','unblock'].includes(action))fail(400,'Invalid device action.');
    tx(()=>{if(action!=='revoke')run('INSERT INTO admin_device_blocks VALUES(?,?,?,?,?) ON CONFLICT(account_id,device_id) DO UPDATE SET blocked=excluded.blocked,reason=excluded.reason,updated=excluded.updated',a.id,d,action==='block'?1:0,why,now());if(action!=='unblock'){run('UPDATE devices SET revoked=1 WHERE account_id=? AND device_id=?',a.id,d);run('DELETE FROM sessions WHERE account_id=? AND device_id=?',a.id,d)}audit(s,'device.'+action,'device',d,why,{accountId:a.id})});return json(res,{ok:true});
   }
   if(path==='/api/subscriptions/verify'){
    authorize(s,['owner','support']);const why=reason(b),r=get('SELECT * FROM purchases WHERE checkout_id=?',str(b.id));if(!r||!r.provider_id)fail(404,'No provider record to verify.');
    let result;try{result=r.provider==='play'?await payments.verifyPlay(r.provider_id,r.account_id,r.product):await payments.verifyCheckout(r)}catch{audit(s,'subscription.verify_failed','subscription',r.checkout_id,why);fail(502,'Provider verification failed; existing status preserved.')}
    tx(()=>{run('UPDATE purchases SET status=?,expiry=?,verified=? WHERE checkout_id=?',result.active?'active':result.pending?'pending':'inactive',result.expiry||0,now(),r.checkout_id);audit(s,'subscription.verify','subscription',r.checkout_id,why,{active:!!result.active})});return json(res,{ok:true});
   }
   const feature=Object.hasOwn(features.post,path.slice(5))?features.post[path.slice(5)]:null;
   if(feature){authorize(s,feature.roles);return json(res,await feature.run(b,s))}
   authorize(s,['owner']);
   if(path==='/api/account/control'){
    const a=liveAccount(str(b.accountId)),why=reason(b);if(typeof b.paused!=='boolean')fail(400,'Invalid paid access setting.');const limit=b.deviceLimit===null?null:int(b.deviceLimit,1,100);
    tx(()=>{run('INSERT INTO admin_account_controls VALUES(?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET paused=excluded.paused,device_limit=excluded.device_limit,reason=excluded.reason,updated=excluded.updated',a.id,b.paused?1:0,limit,why,now());audit(s,'account.control','account',a.id,why,{paused:b.paused,deviceLimit:limit})});return json(res,{ok:true});
   }
   if(path==='/api/grants/issue'){
    const a=liveAccount(str(b.accountId)),why=reason(b),product=b.tier==='pro'?'pro_monthly':b.tier==='business'?'business_monthly':null;if(!product)fail(400,'Select a plan.');const days=int(b.days,1,365),id=randomUUID();
    tx(()=>{if(get('SELECT id FROM admin_grants WHERE account_id=? AND revoked=0 AND expiry>?',a.id,now()))fail(409,'Revoke the current grant before creating another.');run('INSERT INTO admin_grants(id,account_id,product,created,expiry,reason,issued_by) VALUES(?,?,?,?,?,?,?)',id,a.id,product,now(),now()+days*DAY,why,s.email);audit(s,'grant.issue','grant',id,why,{accountId:a.id,product,days})});return json(res,{ok:true,id});
   }
   if(path==='/api/grants/revoke'){const id=str(b.id),why=reason(b);tx(()=>{if(!run('UPDATE admin_grants SET revoked=1 WHERE id=? AND revoked=0',id).changes)fail(404,'Active grant not found.');audit(s,'grant.revoke','grant',id,why)});return json(res,{ok:true})}
   if(path==='/api/offline/issue'){
    const deviceId=str(b.deviceId,16,80),business=str(b.business,1,120),accountId=b.accountId?liveAccount(str(b.accountId)).id:null,days=int(b.days,1,3650),why=reason(b),id=randomUUID(),t=now(),end=t+days*DAY;
    if(!/^[a-zA-Z0-9_-]+$/.test(deviceId))fail(400,'Invalid installation ID.');if(get("SELECT device_id FROM devices WHERE device_id=? AND platform<>'windows'",deviceId))fail(400,'Offline licences are for Windows only.');if(get('SELECT device_id FROM admin_device_blocks WHERE device_id=? AND blocked=1',deviceId))fail(409,'Installation is blocked.');
    const payload=Buffer.from(JSON.stringify({v:2,b:business,d:deviceId,p:'pro',product:'offline_pc',iat:iso(t),e:iso(end),paidUntil:iso(end)})),code=payload.toString('base64url')+'.'+sign(null,payload,privateKey).toString('base64url');
    tx(()=>{if(get('SELECT id FROM admin_offline_licences WHERE device_id=? AND retired=0 AND expiry>?',deviceId,t))fail(409,'A valid key is already recorded for this installation.');run('INSERT INTO admin_offline_licences(id,device_id,business,account_id,created,expiry,reason,issued_by,code_hash) VALUES(?,?,?,?,?,?,?,?,?)',id,deviceId,business,accountId,t,end,why,s.email,hash(code));audit(s,'offline.issue','offline',id,why,{deviceId,days,accountId})});return json(res,{ok:true,id,code,expiry:end});
   }
   if(path==='/api/offline/retire'){const id=str(b.id),why=reason(b);tx(()=>{if(!run('UPDATE admin_offline_licences SET retired=1 WHERE id=? AND retired=0',id).changes)fail(404,'Licence not found.');audit(s,'offline.retire','offline',id,why)});return json(res,{ok:true})}
   if(path==='/api/policy'){const why=reason(b),next={freeDevices:int(b.freeDevices,1,20),proDevices:int(b.proDevices,1,50),businessDevices:int(b.businessDevices,1,100),leaseDays:int(b.leaseDays,1,7)};if(next.proDevices<next.freeDevices||next.businessDevices<next.proDevices)fail(400,'Device limits must increase by tier.');tx(()=>{for(const [k,v] of Object.entries(next))run('UPDATE admin_policy SET value=? WHERE key=?',v,k);audit(s,'policy.update','policy','global',why,next)});return json(res,{ok:true})}
   if(path==='/api/team/create'){
    const why=reason(b),email=String(b.email||'').trim().toLowerCase(),name=String(b.name||'').trim();
    if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!name||name.length>100||!['owner','support','analyst'].includes(b.role)||!validPassword(b.password))fail(400,'Valid email, name, role and 14–128 character password required.');
    const encoded=await passwordHashAsync(b.password),id=randomUUID();
    tx(()=>{if(get('SELECT id FROM admin_users WHERE email=?',email))fail(409,'Email already registered.');run('INSERT INTO admin_users(id,email,name,role,password,created) VALUES(?,?,?,?,?,?)',id,email,name,b.role,encoded,now());audit(s,'admin.create','admin',id,why,{role:b.role})});
    return json(res,{user:{id,email,name,role:b.role}});
   }
   if(path==='/api/team/disable'){const id=str(b.id),why=reason(b);if(id===s.id)fail(400,'You cannot disable your own account.');tx(()=>{if(!run('UPDATE admin_users SET active=0 WHERE id=? AND active=1',id).changes)fail(404,'Active administrator not found.');run('DELETE FROM admin_sessions WHERE user_id=?',id);audit(s,'admin.disable','admin',id,why)});return json(res,{ok:true})}
   fail(404,'Not found.');
  }catch(e){if(!(e instanceof HttpError))console.error('Admin request error:',e.code||e.name);if(!res.headersSent)json(res,{error:e instanceof HttpError?e.message:'Unexpected server error.'},e instanceof HttpError?e.status:500);else res.end()}
 });
 server.requestTimeout=30000;server.headersTimeout=10000;return {server,db,close:()=>{server.close();db.close()}};
}


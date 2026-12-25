import { createServer } from 'node:http';
import { randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual, createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { catalog, playProducts, providers, verifyWebhook, ProviderError } from './providers.mjs';
import { initBillingSchema, policy, paused, blocked, deviceLimit, noteCheckin, adminGrant } from './admin-policy.mjs';
import { appSettings, activeAnnouncements, compareVersions, versionPattern, normalizeCode, sha256, recordPayment, redeemPromo, grantSignupTrial, createTicket, addTicketMessage, eraseAccount, cancelRenewals, TICKET_CATEGORIES } from './platform.mjs';
import { handleSync, syncSummary } from './sync.mjs';
import { saveShops, shopsOf, toolsFor, rulesFor, recallsFor, noteProblems } from './shops.mjs';
import { handlePortal, handlePublic, pagesOf, webShopsOf } from './portal.mjs';
import { createMailer } from './mailer.mjs';
import { refreshPurchase, startMaintenance } from './maintenance.mjs';
const hashPassword=promisify(scrypt);
const DAY=86400000;
const digest=s=>createHash('sha256').update(s).digest('hex');
const token=()=>randomBytes(32).toString('base64url');
const devicePattern=/^[A-Za-z0-9_-]{16,80}$/;
const iso=n=>new Date(n).toISOString();
const rank={free:0,pro:1,business:2};
const fail=(s,m)=>{throw new ProviderError(m,s);};
function jsonBody(raw){try{const obj=JSON.parse(raw.toString('utf8'));if(!obj||typeof obj!=='object'||Array.isArray(obj))fail(400,'Invalid request.');return obj;}catch(e){if(e instanceof ProviderError)throw e;fail(400,'Invalid JSON.');}}
async function read(req,limit=65536){const all=[];let size=0;for await(const chunk of req){ size+=chunk.length;if(size>limit)fail(413,'Request too large.');all.push(chunk);}const body=Buffer.concat(all);if(req.signedBody&&createHash('sha256').update(body).digest('hex')!==req.signedBody)fail(401,'The request was changed on the way. Try again.');return body;}
// An unchanged answer to a GET is not sent again: the app keeps its copy and
// sends back the tag it was given.
function respond(res,status,obj){const body=JSON.stringify(obj);if(status===200&&res.req.method==='GET'){const etag='"'+digest(body).slice(0,32)+'"';res.setHeader('etag',etag);if(res.req.headers['if-none-match']===etag){res.writeHead(304,{'cache-control':'no-store'});return res.end();}}res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','content-length':Buffer.byteLength(body)});res.end(body);}
function validText(v,min,max){return typeof v==='string'&&v.trim().length>=min&&v.trim().length<=max;}
function cred(body,requireName=false){
 const email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254||typeof body.password!=='string'||body.password.length<10||body.password.length>128)fail(400,'Enter a valid email and a password of 10–128 characters.');
 if(!devicePattern.test(body.deviceId||'')||!['android','windows','ios'].includes(body.platform))fail(400,'Invalid device.');
 if(requireName && (!validText(body.business,1,120)||!/^[A-Z]{2}$/.test(body.country||'')))fail(400,'Enter your business and country.');
 return email;
}
function httpsCheckout(url){try{const u=new URL(url);if(u.protocol==='https:'&&['rzp.io','razorpay.com','api.razorpay.com'].some(h=>u.hostname===h||u.hostname.endsWith('.'+h)))return u.href;}catch{}fail(502,'Payment provider returned an invalid checkout URL.');}
export function createBillingServer({dbPath=':memory:',privateKey,env=process.env,payments=providers(env),now=Date.now,log=()=>{},mailer=createMailer(env)}={}){
 if(!privateKey) throw new Error('Ed25519 signing key is required');
 if(dbPath!==':memory:')mkdirSync(dirname(resolve(dbPath)),{recursive:true});
 let webshopKey=null;
 if(env.WEBSHOP_SECRET_KEY){const buf=Buffer.from(env.WEBSHOP_SECRET_KEY,/^[0-9a-f]{64}$/i.test(env.WEBSHOP_SECRET_KEY)?'hex':'base64');if(buf.length===32)webshopKey=buf;}
 else if(dbPath!==':memory:'){const kp=env.WEBSHOP_KEY_PATH||resolve(dirname(resolve(dbPath)),'webshop-key.bin');if(!existsSync(kp))try{writeFileSync(kp,randomBytes(32),{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;}const buf=readFileSync(kp);if(buf.length===32)webshopKey=buf;}
 const db=new DatabaseSync(dbPath);
 initBillingSchema(db);
 const get=(sql,...args)=>db.prepare(sql).get(...args),all=(sql,...args)=>db.prepare(sql).all(...args),run=(sql,...args)=>db.prepare(sql).run(...args);
 const throttles=new Map(), inFlight=new Set(), nonces=new Map();
 const MAX_THROTTLES=50000, MAX_NONCES=50000;
 let nextThrottlePrune=0, nextNoncePrune=0;
 function pruneMap(map,t,soft,hard,isExpired){
  for(const [k,v] of map)if(isExpired(v,t))map.delete(k);
  if(map.size>=hard){const drop=map.size-Math.floor(soft/2);let i=0;for(const k of map.keys()){map.delete(k);if(++i>=drop)break;}}
 }
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
 // Behind a reverse proxy every socket has the proxy's address. TRUST_PROXY=1
 // uses the last forwarded hop, which the proxy itself wrote.
 const clientIp=req=>(env.TRUST_PROXY==='1'&&String(req.headers['x-forwarded-for']||'').split(',').pop().trim())||req.socket.remoteAddress||'unknown';
 function count(key,windowMs){const t=now();if((throttles.size>5000&&t>=nextThrottlePrune)||throttles.size>=MAX_THROTTLES){pruneMap(throttles,t,5000,MAX_THROTTLES,(v,x)=>v.until<x);nextThrottlePrune=t+30000;}let entry=throttles.get(key);if(!entry||entry.until<t){entry={n:0,until:t+windowMs};throttles.set(key,entry);}entry.n++;return entry.n;}
 function throttle(req,route,max){if(count(clientIp(req)+':'+route,60000)>max)fail(429,'Too many requests. Try again in a minute.');}
 // Failed sign-ins are scoped per IP + email so an attacker from other networks
 // cannot lock the shop owner out of their account or security settings.
 const failureKey=(req,email)=>'fail:'+clientIp(req)+':'+email;
 function guardSignIn(req,email){const e=throttles.get(failureKey(req,email));if(e&&e.until>=now()&&e.n>=10)fail(429,'Too many failed attempts. Try again in 15 minutes.');}
 const noteFailure=(req,email)=>count(failureKey(req,email),15*60000);
 const clearFailures=(req,email)=>throttles.delete(failureKey(req,email));
 async function passwordMatches(password,encoded){const [salt,expected]=(encoded&&encoded.includes(':')?encoded:'0'.repeat(32)+':'+'0'.repeat(128)).split(':');const p=await hashPassword(String(password),salt,64);return timingSafeEqual(p,Buffer.from(expected,'hex'))&&!!encoded&&encoded.includes(':');}
 async function encodePassword(password){const salt=randomBytes(16).toString('hex');return salt+':'+(await hashPassword(password,salt,64)).toString('hex');}
 const validPassword=v=>typeof v==='string'&&v.length>=10&&v.length<=128;
 const appVersion=req=>{const v=String(req.headers['x-app-version']||'');return versionPattern.test(v)?v:'';};
 const boundOnly=env.REQUIRE_DEVICE_KEY==='1';
 const keyPattern=/^[A-Za-z0-9_-]{43}$/;
 // A session made with a device key is useless without the private half, which
 // never leaves the device: every request is signed, fresh and used only once.
 function proveDevice(req,hash){
  const key=get('SELECT public_key AS k FROM session_keys WHERE hash=?',hash)?.k;
  if(!key){if(boundOnly)fail(401,'Update the app and sign in again.');return;}
  const h=name=>String(req.headers[name]||''),at=h('x-signed-at'),nonce=h('x-nonce'),body=h('x-body-sha256'),signature=h('x-signature');
  let ok=false;
  if(/^\d{10,16}$/.test(at)&&/^[A-Za-z0-9_-]{16,64}$/.test(nonce)&&/^[0-9a-f]{64}$/.test(body)&&/^[A-Za-z0-9_-]{86}$/.test(signature)){
   try{ok=verify(null,Buffer.from([req.method,req.url,at,nonce,body].join('\n')),createPublicKey({key:{kty:'OKP',crv:'Ed25519',x:key},format:'jwk'}),Buffer.from(signature,'base64url'));}catch{ok=false;}
  }
  if(!ok)fail(401,'This sign-in belongs to another device. Sign in again.');
  const t=now();
  if(Math.abs(t-Number(at))>300000)throw Object.assign(new ProviderError('Check the date and time on this device.',401),{serverTime:t});
  if((nonces.size>10000&&t>=nextNoncePrune)||nonces.size>=MAX_NONCES){pruneMap(nonces,t,10000,MAX_NONCES,(until,x)=>until<x);nextNoncePrune=t+30000;}
  const seen=hash+nonce;if(nonces.get(seen)>=t)fail(401,'This request was already used.');nonces.set(seen,t+600000);
  req.signedBody=body;
 }
 function access(req){const header=req.headers.authorization||'';if(!header.startsWith('Bearer ')||header.length>150)fail(401,'Please sign in.');const session=get(`SELECT s.*,a.email,a.business,a.country,d.platform FROM sessions s JOIN accounts a ON a.id=s.account_id JOIN devices d ON d.account_id=s.account_id AND d.device_id=s.device_id WHERE s.hash=? AND s.expiry>? AND d.revoked=0`,digest(header.slice(7)),now());if(!session||blocked(db,session.account_id,session.device_id))fail(401,'Session expired or device blocked. Sign in again.');proveDevice(req,session.hash);run('UPDATE devices SET last_seen=? WHERE account_id=? AND device_id=?',now(),session.account_id,session.device_id);noteCheckin(db,session.account_id,session.device_id,session.platform,now());const version=appVersion(req);if(version)run('INSERT INTO device_versions VALUES(?,?,?,?) ON CONFLICT(account_id,device_id) DO UPDATE SET version=excluded.version,updated=excluded.updated',session.account_id,session.device_id,version,now());return {...session,id:session.account_id};}
 function providerBest(accountId,deviceId,platform){const t=now();return all('SELECT * FROM purchases WHERE account_id=? AND status=? AND expiry>? AND verified>?',accountId,'active',t,t-policy(db).leaseDays*DAY).filter(x=>x.product!=='lifetime_pc'||(platform==='windows'&&x.device_id===deviceId)).sort((a,b)=>rank[catalog[b.product].tier]-rank[catalog[a.product].tier]||b.expiry-a.expiry)[0];}
 function best(accountId,deviceId,platform){if(paused(db,accountId))return null;const paid=providerBest(accountId,deviceId,platform),grant=adminGrant(db,accountId,now());return [paid,grant].filter(Boolean).sort((a,b)=>rank[catalog[b.product].tier]-rank[catalog[a.product].tier]||b.expiry-a.expiry)[0];}
 function signEntitlement(a,row){if(!row)return null;const t=now();const end=Math.min(row.expiry,row.verified+policy(db).leaseDays*DAY);const payload=Buffer.from(JSON.stringify({v:2,b:a.business,a:a.id,d:a.device_id,p:catalog[row.product].tier,product:row.product,e:iso(end),paidUntil:iso(row.expiry),iat:iso(t)}));return payload.toString('base64url')+'.'+sign(null,payload,privateKey).toString('base64url');}
 const emailVerified=a=>get('SELECT email FROM verified_emails WHERE account_id=?',a.id)?.email===a.email;
 const tierOf=a=>{const row=best(a.id,a.device_id,a.platform);return row?catalog[row.product].tier:'free';};
 function profile(a){const row=best(a.id,a.device_id,a.platform);return {account:{id:a.id,email:a.email,business:a.business,country:a.country,emailVerified:emailVerified(a)},tier:row?catalog[row.product].tier:'free',licence:signEntitlement(a,row),devices:all('SELECT device_id AS id,platform,last_seen AS lastSeen,revoked FROM devices WHERE account_id=? ORDER BY last_seen DESC',a.id),subscriptions:all('SELECT checkout_id AS id,product,provider,status,expiry,url,created,canceled FROM purchases WHERE account_id=? ORDER BY created DESC LIMIT 20',a.id).map(x=>({...x,url:x.status==='pending'?x.url:null})),mode:payments.mode,playAvailable:payments.hasGoogle,windowsProducts:Object.keys(catalog).filter(p=>payments.supported(p,a.country))};}
 const refreshRow=row=>refreshPurchase(db,payments,row,now);
 async function refreshAccount(a,force=false){const rows=all('SELECT * FROM purchases WHERE account_id=? AND provider_id IS NOT NULL ORDER BY created DESC LIMIT 20',a.id);for(const row of rows){if(!force&&row.verified>now()-60000)continue;try{await refreshRow(row);}catch{/* Existing signed access can last only until its verified offline deadline. */}}}
 function createSession(a,body){
  if(body.deviceKey!==undefined&&!keyPattern.test(body.deviceKey))fail(400,'Invalid device.');
  if(boundOnly&&!body.deviceKey)fail(426,'Update the app to sign in.');
  const existing=get('SELECT * FROM devices WHERE account_id=? AND device_id=?',a.id,body.deviceId);
  if(existing&&existing.platform!==body.platform)fail(400,'Device platform changed.');
  if(blocked(db,a.id,body.deviceId))fail(403,'This device is blocked by the licence administrator. Contact support.');
  const entitlement=best(a.id,body.deviceId,body.platform);const max=deviceLimit(db,a.id,entitlement?catalog[entitlement.product].tier:'free');
  const count=get('SELECT count(*) AS n FROM devices WHERE account_id=? AND revoked=0',a.id).n;
  if((!existing||existing.revoked)&&count>=max)fail(409,'Device limit reached. Remove another device from your signed-in account.');
  run('INSERT INTO devices(account_id,device_id,platform,created,last_seen,revoked) VALUES(?,?,?,?,?,0) ON CONFLICT(account_id,device_id) DO UPDATE SET last_seen=excluded.last_seen,revoked=0',a.id,body.deviceId,body.platform,now(),now());
  noteCheckin(db,a.id,body.deviceId,body.platform,now());
  const session=token();run('DELETE FROM sessions WHERE account_id=? AND device_id=?',a.id,body.deviceId);run('INSERT INTO sessions VALUES(?,?,?,?)',digest(session),a.id,body.deviceId,now()+30*DAY);
  if(body.deviceKey)run('INSERT INTO session_keys VALUES(?,?)',digest(session),body.deviceKey);
  return {session,...profile({...a,device_id:body.deviceId,platform:body.platform})};
 }
 const server=createServer(async(req,res)=>{
  const started=performance.now(),requestId=randomUUID();res.setHeader('x-request-id',requestId);
  // Paths carry no personal data; addresses, emails and bodies are never logged.
  res.on('finish',()=>{if(req.url!=='/health')log(res.statusCode>=500?'error':'info','request',{id:requestId,method:req.method,path:String(req.url).split('?')[0].replace(/^\/(p|in)\/[^/.]+(?=\/|$)/,'/$1/*').slice(0,120),status:res.statusCode,ms:Math.round(performance.now()-started)});});
  try {
   const uri=new URL(req.url,'http://localhost'),path=uri.pathname,method=req.method;
   if(method==='GET'&&path==='/health')return respond(res,200,{ok:true});
   if(method==='GET'&&path==='/ready'){get('SELECT 1 FROM accounts LIMIT 1');return respond(res,200,{ok:true});}
   if(method==='GET'&&path==='/v1/catalog')return respond(res,200,{products:Object.entries(catalog).map(([id,p])=>({id,tier:p.tier,period:p.period,currency:'INR',amount:p.amount})),mode:payments.mode,playAvailable:payments.hasGoogle});
   if(method==='POST'&&path==='/v1/licence/check'){
    throttle(req,'licence_check',30);
    const body=jsonBody(await read(req));
    const deviceId=typeof body.deviceId==='string'?body.deviceId:'';
    const platform=typeof body.platform==='string'?body.platform:'';
    const allowedStatuses=new Set(['missing','expired','invalid_key','offline_active','clock_rollback','trial_expired']);
    let status=allowedStatuses.has(body.status)?body.status:'missing';
    if(!devicePattern.test(deviceId)||!['android','windows','ios'].includes(platform))fail(400,'Invalid device.');
    const codeHash=typeof body.codeHash==='string'&&/^[0-9a-f]{64}$/.test(body.codeHash)?body.codeHash:'';
    const t=now();
    if(Number.isFinite(Number(body.clientTime))&&Math.abs(t-Number(body.clientTime))>3600000&&status==='offline_active')status='clock_rollback';
    let revoked=false, reason='';
    const blk=get('SELECT 1 FROM admin_device_blocks WHERE device_id=? AND blocked=1',deviceId);
    if(blk){revoked=true;reason='device_blocked';}
    else if(codeHash){
     const off=get('SELECT device_id,expiry,retired FROM admin_offline_licences WHERE code_hash=?',codeHash);
     if(off){
      if(off.retired===1){revoked=true;reason='licence_retired';}
      else if(off.device_id!==deviceId){revoked=true;reason='wrong_device';}
      else if(off.expiry<=t){revoked=true;reason='licence_expired';}
     }
    }
    const logStatus=revoked?reason:status;
    if(logStatus!=='offline_active'){
     const recent=get('SELECT 1 FROM licence_events WHERE device_id=? AND status=? AND created>?',deviceId,logStatus,t-600000);
     if(!recent)run('INSERT INTO licence_events(device_hash,device_id,platform,app_version,status,code_hash,server_time,created) VALUES(?,?,?,?,?,?,?,?)',sha256('dev:'+deviceId),deviceId,platform,appVersion(req),logStatus,codeHash,t,t);
    }
    const payload=Buffer.from(JSON.stringify({v:1,d:deviceId,status:logStatus,revoked,reason,serverTime:t}));
    const sig=sign(null,payload,privateKey).toString('base64url');
    return respond(res,200,{deviceId,status:logStatus,revoked,reason,serverTime:t,proof:payload.toString('base64url')+'.'+sig});
   }
   if(method==='POST'&&path==='/webhooks/razorpay'){
    throttle(req,'webhook_rzp',300);
    const raw=await read(req,1024*1024);if(!verifyWebhook(raw,req.headers['x-razorpay-signature'],env.RAZORPAY_WEBHOOK_SECRET))fail(401,'Invalid webhook signature.');
    const event=jsonBody(raw),id=req.headers['x-razorpay-event-id']||digest(raw);if(typeof id!=='string'||id.length>200)fail(400,'Invalid event ID.');if(get('SELECT id FROM webhooks WHERE id=?',id))return respond(res,200,{ok:true});
    const payment=event.payload?.payment?.entity,providerId=event.payload?.subscription?.entity?.id||event.payload?.payment_link?.entity?.id;
    // Refund events name only the payment, so find its purchase in the ledger.
    const row=providerId?get('SELECT * FROM purchases WHERE provider=? AND provider_id=?','razorpay',providerId):payment?.id?get('SELECT p.* FROM purchases p JOIN payments m ON m.checkout_id=p.checkout_id WHERE m.id=?',String(payment.id)):null;
    if(row){if(payment&&['captured','refunded'].includes(payment.status))recordPayment(db,row,payment,now());await refreshRow(row);run('INSERT OR IGNORE INTO webhooks VALUES(?,?)',id,now());}
    return respond(res,200,{ok:true});
   }
   if(method==='POST'&&path==='/webhooks/google-play'){
    // The notification only says "look again"; Google's API remains the source of truth.
    const secret=env.GOOGLE_RTDN_TOKEN||'';if(secret.length<24||!timingSafeEqual(Buffer.from(sha256(uri.searchParams.get('token')||'')),Buffer.from(sha256(secret))))fail(401,'Invalid notification token.');
    const message=jsonBody(await read(req,1024*1024)).message;let note={};try{note=JSON.parse(Buffer.from(String(message?.data||''),'base64').toString('utf8'))||{};}catch{fail(400,'Invalid notification.');}
    const purchaseToken=note.subscriptionNotification?.purchaseToken||note.voidedPurchaseNotification?.purchaseToken;
    const row=typeof purchaseToken==='string'?get('SELECT * FROM purchases WHERE provider=? AND provider_id=?','play',purchaseToken):null;
    if(row)try{await refreshRow(row);}catch(e){if(!e.status||e.status>=500)throw e;}
    return respond(res,200,{ok:true});
   }
   const settings=appSettings(db);
   if(path.startsWith('/p/')||path.startsWith('/in/')){if(settings.maintenance==='on')fail(503,'This page is not available for a short time. Try again later.');return await handlePublic({db,tx,req,res,method,path,uri,read,respond,throttle,fail,now,secretKey:webshopKey});}
   if(method==='GET'&&path==='/v1/app-config'){
    throttle(req,'config',60);const platform=uri.searchParams.get('platform')==='windows'?'windows':'android',version=uri.searchParams.get('version')||'',name=platform==='windows'?'Windows':'Android';
    let paid=null,who=null;if(req.headers.authorization)try{who=access(req);paid=!!best(who.id,who.device_id,who.platform);}catch(e){if(!(e instanceof ProviderError))throw e;}
    // Trade and way of selling only choose what is shown; nothing of it is kept here.
    const trade=uri.searchParams.get('trade')||'',mode=uri.searchParams.get('mode')||'',land=who?.country||uri.searchParams.get('country')||'IN';
    return respond(res,200,{maintenance:settings.maintenance==='on',maintenanceMessage:settings.maintenanceMessage,registrations:settings.registrations==='on',trial:{plan:settings.trialPlan,days:Number(settings.trialDays)||0},latestVersion:settings['latest'+name+'Version'],downloadUrl:settings[platform+'DownloadUrl'],updateAvailable:compareVersions(version,settings['latest'+name+'Version'])<0,updateRequired:compareVersions(version,settings['min'+name+'Version'])<0,support:{email:settings.supportEmail,phone:settings.supportPhone},privacyUrl:settings.privacyUrl,termsUrl:settings.termsUrl,announcements:activeAnnouncements(db,{platform,paid,now:now(),trade,mode}),tools:toolsFor(db,who?.id),rules:rulesFor(db,land),recalls:trade==='pharmacy'?recallsFor(db,land,now()):[],mail:mailer.configured});
   }
   if(settings.maintenance==='on')fail(503,settings.maintenanceMessage||'The account service is under maintenance. Billing on this device keeps working.');
   if(method==='POST'&&['/v1/register','/v1/login'].includes(path)){
    throttle(req,'auth',8);const body=jsonBody(await read(req)),registration=path.endsWith('register'),email=cred(body,registration);let a=get('SELECT * FROM accounts WHERE email=?',email);
    if(registration){if(settings.registrations!=='on')fail(403,'New accounts are closed at the moment. Billing works without an account.');if(a)fail(409,'Account already exists. Please sign in.');const encoded=await encodePassword(body.password),id=randomUUID();try{tx(()=>{run('INSERT INTO accounts VALUES(?,?,?,?,?,?)',id,email,body.business.trim(),body.country,encoded,now());grantSignupTrial(db,id,now(),body.deviceId);});}catch{fail(409,'Account already exists.');}a=get('SELECT * FROM accounts WHERE id=?',id);}
    else {guardSignIn(req,email);if(!await passwordMatches(body.password,a?.password)){noteFailure(req,email);fail(401,'Incorrect email or password.');}clearFailures(req,email);}
    return respond(res,200,createSession(a,body));
   }
   if(method==='POST'&&path==='/v1/password/reset'){
    throttle(req,'auth',8);const body=jsonBody(await read(req)),email=typeof body.email==='string'?body.email.trim().toLowerCase().slice(0,254):'';guardSignIn(req,email);
    if(!validPassword(body.password))fail(400,'Use a new password of 10–128 characters.');
    const encoded=await encodePassword(body.password),reset=get('SELECT r.hash,r.account_id FROM password_resets r JOIN accounts a ON a.id=r.account_id WHERE a.email=? AND r.hash=? AND r.used=0 AND r.expiry>?',email,sha256(normalizeCode(body.code)),now());
    if(!reset){noteFailure(req,email);fail(400,'The reset code is wrong or has expired. Ask support for a new one.');}
    tx(()=>{run('UPDATE password_resets SET used=1 WHERE hash=?',reset.hash);run('UPDATE accounts SET password=? WHERE id=?',encoded,reset.account_id);run('DELETE FROM sessions WHERE account_id=?',reset.account_id);});
    clearFailures(req,email);return respond(res,200,{ok:true});
   }
   if(path.startsWith('/v1/sync/')){
    // Syncing several devices behind one shop router needs more room.
    throttle(req,'sync',400);const a=access(req);
    const [status,answer]=await handleSync({db,tx,a,method,path,uri,fail,now,version:appVersion(req),readJson:async max=>jsonBody(await read(req,max)),canWrite:async()=>{const ok=()=>{const p=best(a.id,a.device_id,a.platform);return !!p&&p.product!=='lifetime_pc';};if(ok())return true;await refreshAccount(a);return ok();}});
    return respond(res,status,answer);
   }
   throttle(req,'api',90);const a=access(req);
   if(/^\/v1\/(pages|inbox|webshops)(\/|$)/.test(path)){
    const [status,answer]=await handlePortal({db,tx,a,method,path,uri,fail,now,secretKey:webshopKey,readJson:async max=>jsonBody(await read(req,max)),tier:async()=>{if(tierOf(a)==='free')await refreshAccount(a);return tierOf(a);}});
    return respond(res,status,answer);
   }
   if(method==='POST'&&(path==='/v1/shops'||path==='/v1/problems')){
    const body=jsonBody(await read(req)),problem=tx(()=>path==='/v1/shops'?saveShops(db,a,body,now()):noteProblems(db,a,body,appVersion(req),now()));if(problem)fail(400,problem);return respond(res,200,{ok:true});
   }
   // The day's figures are only ever sent to the account's own, confirmed address.
   if(method==='POST'&&path==='/v1/email/code'){
    if(!mailer.configured)fail(503,'This service cannot send e-mail yet.');if(emailVerified(a))return respond(res,200,profile(a));
    const last=get('SELECT sent FROM email_codes WHERE account_id=?',a.id)?.sent||0;if(last>now()-60000||count('mail:'+a.id,DAY)>6)fail(429,'A code was sent a moment ago. Look in your inbox and in spam.');
    const code=String(randomInt(1000000)).padStart(6,'0');run('INSERT INTO email_codes(account_id,hash,email,expires,sent) VALUES(?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET hash=excluded.hash,email=excluded.email,expires=excluded.expires,sent=excluded.sent,tries=0',a.id,sha256(a.id+code),a.email,now()+15*60000,now());
    try{await mailer.send({to:a.email,subject:'Your code: '+code,text:'Your code to confirm this address for '+a.business+' is '+code+'\n\nIt works for 15 minutes. If you did not ask for it, nothing needs to be done.\n'});}catch(e){log('error','mail',{message:String(e?.message||e).slice(0,200)});run('DELETE FROM email_codes WHERE account_id=?',a.id);fail(502,'The e-mail could not be sent. Try again later.');}
    return respond(res,200,{ok:true});
   }
   if(method==='POST'&&path==='/v1/email/confirm'){
    const body=jsonBody(await read(req)),row=get('SELECT * FROM email_codes WHERE account_id=?',a.id);if(!row||row.expires<=now()||row.email!==a.email||row.tries>=5)fail(400,'Ask for a new code.');
    run('UPDATE email_codes SET tries=tries+1 WHERE account_id=?',a.id);if(sha256(a.id+String(body.code||'').trim())!==row.hash)fail(400,'This code is not right.');
    tx(()=>{run('DELETE FROM email_codes WHERE account_id=?',a.id);run('INSERT INTO verified_emails VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET email=excluded.email,at=excluded.at',a.id,a.email,now());});return respond(res,200,profile(a));
   }
   if(method==='POST'&&path==='/v1/mail/figures'){
    const body=jsonBody(await read(req));if(!mailer.configured)fail(503,'This service cannot send e-mail yet.');if(!emailVerified(a))fail(403,'Confirm your e-mail address first.');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(body.day||'')||!validText(body.business,1,120)||!validText(body.text,1,6000))fail(400,'Invalid request.');if(count('figures:'+a.id,DAY)>12)fail(429,'Enough figures were sent today.');
    try{await mailer.send({to:a.email,subject:'Figures of '+body.day+', '+body.business.trim(),text:body.text.trim()+'\n\nSent because it is switched on in Shop Billing. You can switch it off there under Settings.\n'});}catch(e){log('error','mail',{message:String(e?.message||e).slice(0,200)});fail(502,'The e-mail could not be sent. It is tried again later.');}
    return respond(res,200,{ok:true});
   }
   if(method==='GET'&&path==='/v1/me'){await refreshAccount(a);return respond(res,200,profile(a));}
   // Lets a sign-in made by an older app be tied to this device's key.
   if(method==='POST'&&path==='/v1/session/rotate'){
    const body=jsonBody(await read(req));if(!keyPattern.test(body.deviceKey||''))fail(400,'Invalid device.');const next=token();
    tx(()=>{if(!run('UPDATE sessions SET hash=? WHERE hash=?',digest(next),a.hash).changes)fail(401,'Please sign in.');run('DELETE FROM session_keys WHERE hash=?',a.hash);run('INSERT INTO session_keys VALUES(?,?)',digest(next),body.deviceKey);});
    return respond(res,200,{session:next});
   }
   if(method==='POST'&&path==='/v1/logout'){run('DELETE FROM sessions WHERE hash=?',a.hash);return respond(res,200,{ok:true});}
   if(method==='POST'&&path==='/v1/devices/revoke'){const body=jsonBody(await read(req));if(!devicePattern.test(body.id||'')||body.id===a.device_id)fail(400,'Sign out this device instead.');run('UPDATE devices SET revoked=1 WHERE account_id=? AND device_id=?',a.id,body.id);run('DELETE FROM sessions WHERE account_id=? AND device_id=?',a.id,body.id);return respond(res,200,profile(a));}
   if(method==='POST'&&path==='/v1/password/change'){
    throttle(req,'auth',8);const body=jsonBody(await read(req));if(!validPassword(body.password))fail(400,'Use a new password of 10–128 characters.');guardSignIn(req,a.email);
    if(!await passwordMatches(body.current,get('SELECT password FROM accounts WHERE id=?',a.id).password)){noteFailure(req,a.email);fail(403,'Your current password is not correct.');}
    clearFailures(req,a.email);
    const encoded=await encodePassword(body.password);tx(()=>{run('UPDATE accounts SET password=? WHERE id=?',encoded,a.id);run('DELETE FROM sessions WHERE account_id=? AND hash<>?',a.id,a.hash);run('DELETE FROM password_resets WHERE account_id=?',a.id);});return respond(res,200,{ok:true});
   }
   if(method==='POST'&&path==='/v1/account/profile'){
    const body=jsonBody(await read(req));if(!validText(body.business,1,120))fail(400,'Enter your business name.');run('UPDATE accounts SET business=? WHERE id=?',body.business.trim(),a.id);return respond(res,200,profile({...a,business:body.business.trim()}));
   }
   if(method==='GET'&&path==='/v1/account/export'){
    return respond(res,200,{exportedAt:iso(now()),account:get('SELECT id,email,business,country,created FROM accounts WHERE id=?',a.id),devices:all('SELECT device_id,platform,created,last_seen,revoked FROM devices WHERE account_id=?',a.id),purchases:all('SELECT checkout_id,product,provider,status,expiry,created FROM purchases WHERE account_id=?',a.id),payments:all('SELECT id,product,amount,refunded,currency,status,created FROM payments WHERE account_id=?',a.id),cloudBackups:all('SELECT id,device_id,created,length(bytes) AS size FROM cloud_backups WHERE account_id=?',a.id),syncedBusinesses:syncSummary(db,a.id),shops:shopsOf(db,a.id),onlinePages:pagesOf(db,a.id),webShops:webShopsOf(db,a.id),technicalProblems:all('SELECT device_id,code,version,count,first,last FROM app_problems WHERE account_id=?',a.id),supportTickets:all('SELECT id,number,subject,category,status,created FROM support_tickets WHERE account_id=?',a.id).map(t=>({...t,messages:all('SELECT author,body,created FROM support_messages WHERE ticket_id=? AND internal=0 ORDER BY created,rowid',t.id)}))});
   }
   if(method==='POST'&&path==='/v1/account/delete'){
    throttle(req,'auth',8);const body=jsonBody(await read(req));if(body.confirm!=='DELETE')fail(400,'Type DELETE to confirm.');guardSignIn(req,a.email);
    if(!await passwordMatches(body.password,get('SELECT password FROM accounts WHERE id=?',a.id).password)){noteFailure(req,a.email);fail(403,'Your password is not correct.');}
    if(inFlight.has(a.id))fail(409,'A checkout is in progress. Please try again in a moment.');
    // Stop future charges first. If that fails the account is left untouched.
    const play=await cancelRenewals(db,payments,a.id,now());
    tx(()=>{if(get("SELECT 1 FROM purchases WHERE account_id=? AND provider='razorpay' AND canceled=0 AND provider_id IS NOT NULL AND ((status='active' AND product<>'lifetime_pc') OR status='pending')",a.id))fail(409,'A new checkout started while cancelling. Please retry deletion.');eraseAccount(db,a.id);});return respond(res,200,{ok:true,cancelInGooglePlay:play});
   }
   if(method==='POST'&&path==='/v1/promo/redeem'){
    throttle(req,'promo',6);const body=jsonBody(await read(req));if(!validText(body.code,4,40))fail(400,'Enter a promo code.');if(paused(db,a.id))fail(403,'Paid access is paused on this account. Contact support.');
    const problem=tx(()=>redeemPromo(db,a.id,body.code,now()));if(problem)fail(400,problem);return respond(res,200,profile(a));
   }
   if(path==='/v1/tickets'&&method==='GET')return respond(res,200,{tickets:all('SELECT id,number,subject,category,status,created,updated FROM support_tickets WHERE account_id=? ORDER BY updated DESC LIMIT 50',a.id)});
   if(path==='/v1/tickets'&&method==='POST'){
    throttle(req,'ticket',6);const body=jsonBody(await read(req));if(!validText(body.subject,3,140)||!validText(body.body,10,4000)||!TICKET_CATEGORIES.includes(body.category))fail(400,'Add a subject and describe the problem in at least 10 characters.');
    if(get("SELECT COUNT(*) AS n FROM support_tickets WHERE account_id=? AND status<>'resolved'",a.id).n>=10)fail(409,'You already have 10 open requests. Reply to one of them instead.');
    return respond(res,201,tx(()=>createTicket(db,a,{subject:body.subject.trim(),category:body.category,body:body.body.trim(),platform:a.platform,appVersion:appVersion(req)},now())));
   }
   const ticketPath=/^\/v1\/tickets\/([0-9a-f-]{36})(\/reply)?$/.exec(path);
   if(ticketPath&&(ticketPath[2]?method==='POST':method==='GET')){
    const ticket=get('SELECT id,number,subject,category,status,created,updated FROM support_tickets WHERE id=? AND account_id=?',ticketPath[1],a.id);if(!ticket)fail(404,'Request not found.');
    if(ticketPath[2]){throttle(req,'ticket',12);const body=jsonBody(await read(req));if(!validText(body.body,1,4000))fail(400,'Write a message first.');tx(()=>{addTicketMessage(db,ticket.id,{author:'customer',name:a.business,body:body.body.trim()},now());run("UPDATE support_tickets SET status='open',updated=? WHERE id=?",now(),ticket.id);});ticket.status='open';}
    // Internal staff notes are never sent to the customer.
    return respond(res,200,{ticket,messages:all('SELECT author,author_name AS name,body,created FROM support_messages WHERE ticket_id=? AND internal=0 ORDER BY created,rowid',ticket.id)});
   }
   if(method==='GET'&&path==='/v1/backups'){
    return respond(res,200,{backups:all('SELECT id,device_id AS deviceId,created,length(bytes) AS size FROM cloud_backups WHERE account_id=? ORDER BY created DESC',a.id)});
   }
   if(method==='POST'&&path==='/v1/backups'){
    await refreshAccount(a);const paid=best(a.id,a.device_id,a.platform);if(!paid||paid.product==='lifetime_pc')fail(403,'An active recurring Pro or Business subscription is required for cloud uploads.');
    const bytes=await read(req,20*1024*1024);if(bytes.length<50||bytes.subarray(0,4).toString()!=='SBK1'||![1,2].includes(bytes[4]))fail(400,'Upload a password-encrypted Shop Billing backup.');
    const id=randomUUID();db.exec('BEGIN IMMEDIATE');try{run('INSERT INTO cloud_backups VALUES(?,?,?,?,?)',id,a.id,a.device_id,now(),bytes);run('DELETE FROM cloud_backups WHERE account_id=? AND id NOT IN (SELECT id FROM cloud_backups WHERE account_id=? ORDER BY created DESC,rowid DESC LIMIT 3)',a.id,a.id);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}return respond(res,201,{id});
   }
   if(method==='GET'&&/^\/v1\/backups\/[0-9a-f-]{36}$/.test(path)){
    const row=get('SELECT bytes FROM cloud_backups WHERE id=? AND account_id=?',path.split('/').pop(),a.id);if(!row)fail(404,'Backup not found.');res.writeHead(200,{'content-type':'application/octet-stream','cache-control':'no-store','content-length':row.bytes.length});return res.end(Buffer.from(row.bytes));
   }
   if(method==='DELETE'&&/^\/v1\/backups\/[0-9a-f-]{36}$/.test(path)){
    run('DELETE FROM cloud_backups WHERE id=? AND account_id=?',path.split('/').pop(),a.id);return respond(res,200,{ok:true});
   }
   if(method==='POST'&&path==='/v1/windows/checkout'){
    if(a.platform!=='windows')fail(403,'Windows checkout is not available on this platform.');const body=jsonBody(await read(req)),product=body.product;if(!Object.hasOwn(catalog,product)||!payments.supported(product,a.country))fail(503,'Payment is not configured for this plan or country.');
    await refreshAccount(a,true);const paid=providerBest(a.id,a.device_id,a.platform);if(paid&&paid.product===product)fail(409,'This plan is already active.');
    // Do not create a second recurring mandate while one remains active.
    if(paid&&paid.product!=='lifetime_pc'&&product!=='lifetime_pc')fail(409,'Cancel or let the current recurring plan expire before starting another.');
    const pending=get('SELECT * FROM purchases WHERE account_id=? AND provider=? AND product=? AND status=? AND created>? AND url IS NOT NULL',a.id,'razorpay',product,'pending',now()-DAY);if(pending)return respond(res,200,{id:pending.checkout_id,url:pending.url});
    const otherPending=get('SELECT checkout_id FROM purchases WHERE account_id=? AND provider=? AND status=? AND product<>? AND created>?',a.id,'razorpay','pending',product,now()-DAY);if(otherPending)fail(409,'A different payment is awaiting completion. Finish or cancel it before choosing a new plan.');
    if(inFlight.has(a.id))fail(409,'Checkout is already being created.');inFlight.add(a.id);try{const id=randomUUID();const result=await payments.createCheckout(product,a,id);const url=httpsCheckout(result.url);run('INSERT INTO purchases(checkout_id,account_id,device_id,product,provider,provider_id,url,status,created) VALUES(?,?,?,?,?,?,?,?,?)',id,a.id,a.device_id,product,'razorpay',result.id,url,'pending',now());return respond(res,200,{id,url});}finally{inFlight.delete(a.id);}
   }
   if(method==='POST'&&path==='/v1/windows/cancel'){
    const body=jsonBody(await read(req));const row=get('SELECT * FROM purchases WHERE checkout_id=? AND account_id=? AND provider=?',String(body.id||''),a.id,'razorpay');if(!row||!row.provider_id)fail(404,'Subscription not found.');await payments.cancelCheckout(row);run('UPDATE purchases SET canceled=1 WHERE checkout_id=?',row.checkout_id);await refreshRow(row);return respond(res,200,profile(a));
   }
   if(method==='POST'&&path==='/v1/play/verify'){
    if(a.platform!=='android')fail(403,'Google Play verification requires Android.');const body=jsonBody(await read(req));if(!playProducts.includes(body.product)||!validText(body.token,10,8192))fail(400,'Invalid purchase.');const prior=get('SELECT * FROM purchases WHERE provider_id=?',body.token);if(prior&&prior.account_id!==a.id)fail(409,'Purchase is already associated with another business account.');
    const result=await payments.verifyPlay(body.token,a.id,body.product);if(!result.active)fail(409,'Subscription is not active.');
    tx(()=>{const cur=get('SELECT * FROM purchases WHERE provider_id=?',body.token);if(cur&&cur.account_id!==a.id)fail(409,'Purchase is already associated with another business account.');let cid=cur?.checkout_id;if(cur){run('UPDATE purchases SET product=?,status=?,expiry=?,verified=? WHERE checkout_id=?',body.product,'active',result.expiry,now(),cur.checkout_id);}else{cid=randomUUID();run('INSERT INTO purchases(checkout_id,account_id,device_id,product,provider,provider_id,status,expiry,verified,created) VALUES(?,?,?,?,?,?,?,?,?,?)',cid,a.id,a.device_id,body.product,'play',body.token,'active',result.expiry,now(),now());}const pid='play_'+sha256(body.token+':'+result.expiry).slice(0,24);run('INSERT OR IGNORE INTO payments(id,provider,account_id,checkout_id,product,amount,refunded,currency,status,created,recorded) VALUES(?,?,?,?,?,?,0,?,?,?,?)',pid,'play',a.id,cid,body.product,catalog[body.product].amount,'INR','captured',now(),now());});return respond(res,200,profile(a));
   }
   fail(404,'Not found.');
  } catch(e){if(!(e instanceof ProviderError))log('error','request.failure',{id:requestId,error:e?.code||e?.name||'Error',message:String(e?.message||'').slice(0,200)});if(!res.headersSent)respond(res,e instanceof ProviderError?e.status:500,{error:e instanceof ProviderError?e.message:'Server error. Please try again.',serverTime:e?.serverTime});else res.end();}
 });
 server.requestTimeout=60000;server.headersTimeout=15000;server.keepAliveTimeout=65000;
 return {server,db,payments,close:()=>{server.close();db.close();}};
}

export function checkConfiguration(env){
 const problems=[],warnings=[];
 if(env.PAYMENT_MODE==='live'){
  if(!env.RAZORPAY_KEY_ID)warnings.push('PAYMENT_MODE is live but RAZORPAY_KEY_ID is not set; Windows Razorpay checkout is disabled.');
  if(env.RAZORPAY_KEY_ID&&!env.RAZORPAY_KEY_ID.startsWith('rzp_live_'))problems.push('PAYMENT_MODE is live but RAZORPAY_KEY_ID is not a live key.');
  if(env.RAZORPAY_KEY_ID&&!env.RAZORPAY_WEBHOOK_SECRET)problems.push('RAZORPAY_WEBHOOK_SECRET is required in live mode.');
  if(env.REQUIRE_DEVICE_KEY!=='1')warnings.push('REQUIRE_DEVICE_KEY is not 1; plan rollout to require Ed25519 device-bound sessions.');
  for(const k of ['RAZORPAY_PRO_MONTHLY_PLAN','RAZORPAY_PRO_YEARLY_PLAN','RAZORPAY_BUSINESS_MONTHLY_PLAN','RAZORPAY_BUSINESS_YEARLY_PLAN'])if(env.RAZORPAY_KEY_ID&&!env[k])warnings.push(k+' is not set.');
  if(!env.SMTP_HOST)warnings.push('SMTP_HOST is not set; Admin 2FA and email verification cannot send mail.');
  if(env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH&&!env.GOOGLE_RTDN_TOKEN)warnings.push('GOOGLE_RTDN_TOKEN is not set; Google Play renewal webhooks are disabled.');
  if(!env.WEBSHOP_SECRET_KEY)warnings.push('WEBSHOP_SECRET_KEY is not set; using local webshop-key.bin next to the database.');
 }else warnings.push('PAYMENT_MODE is test. No real payment can be taken.');
 if(env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH&&!existsSync(env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH))problems.push('GOOGLE_PLAY_SERVICE_ACCOUNT_PATH does not exist.');
 if(env.GOOGLE_RTDN_TOKEN&&env.GOOGLE_RTDN_TOKEN.length<24)problems.push('GOOGLE_RTDN_TOKEN must be at least 24 characters.');
 if(!['127.0.0.1','localhost','::1',undefined,''].includes(env.HOST)&&env.TRUST_PROXY!=='1')warnings.push('Listening beyond this computer without TRUST_PROXY=1. Put a TLS reverse proxy in front.');
 return {problems,warnings};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const env=process.env,log=(level,event,fields={})=>console[level==='error'?'error':'log'](JSON.stringify({time:new Date().toISOString(),level,event,...fields}));
 const {problems,warnings}=checkConfiguration(env);for(const w of warnings)log('warn','config',{message:w});
 if(problems.length){for(const p of problems)log('error','config',{message:p});process.exit(1);}
 const privateKey=createPrivateKey(readFileSync(env.SIGNING_KEY_PATH||'data/signing-key.pem'));if(privateKey.asymmetricKeyType!=='ed25519')throw new Error('Use an Ed25519 signing key.');
 const dbPath=env.DATABASE_PATH||'data/entitlements.sqlite',{server,db,payments}=createBillingServer({dbPath,privateKey,log});
 const jobs=startMaintenance({db,dbPath,payments,log,backupDir:env.BACKUP_DIR||resolve(dirname(resolve(dbPath)),'backups'),keep:Math.max(1,Number(env.BACKUP_KEEP)||14)});
 server.listen(Number(env.PORT||8787),env.HOST||'127.0.0.1',()=>log('info','listening',{port:Number(env.PORT||8787)}));
 let stopping=false;const stop=signal=>{if(stopping)return;stopping=true;log('info','stopping',{signal});jobs.stop();const force=setTimeout(()=>process.exit(1),10000);force.unref();server.close(()=>{db.close();process.exit(0);});server.closeIdleConnections();};
 process.on('SIGTERM',()=>stop('SIGTERM'));process.on('SIGINT',()=>stop('SIGINT'));
}

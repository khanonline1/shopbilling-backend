// Admin features beyond plain record lists. Each route names the roles that may
// use it; server.mjs checks the role before run() is called.
import {randomUUID} from 'node:crypto';
import {existsSync,statSync} from 'node:fs';
import {DAY,policy,isoDay} from '../backend server/admin-policy.mjs';
import {catalog} from '../backend server/providers.mjs';
import {checkConfiguration} from '../backend server/server.mjs';
import {APP_SETTINGS,appSettings,versionPattern,compareVersions,issuePasswordReset,readableCode,normalizeCode,PROMO_PRODUCTS,addTicketMessage,cancelRenewals,eraseAccount,TICKET_STATUSES,TICKET_PRIORITIES} from '../backend server/platform.mjs';
import {syncSummary,syncMembers,SYNC_LIMITS} from '../backend server/sync.mjs';
import {TRADES,TOOLS,MODES,RULES,PROBLEMS,ALL_SHOPS,shopsOf,toolPlans,saveToolPlans,ruleValue} from '../backend server/shops.mjs';
import {pagesOf,webShopsOf} from '../backend server/portal.mjs';
import {backupDatabase,listBackups,reconcile,cleanup,drill,runJob} from '../backend server/maintenance.mjs';
import {passwordHashAsync,validPassword} from './auth.mjs';

const OWNER=['owner'],STAFF=['owner','support'],EVERYONE=['owner','support','analyst'];
const HOUR=3600000;

export function createFeatures({db,q,get,all,run,tx,audit,account,payments,now,env,mailer,backupDir,demo,fail,str,int,reason}){
 const n=(sql,...a)=>get(sql,...a).n;
 const oneOf=(value,options,message)=>options.includes(value)?value:fail(400,message);
 const live=id=>{const a=account(id);if(get('SELECT password FROM accounts WHERE id=?',id).password==='!')fail(409,'This account was deleted.');return a};
 const link=v=>{if(!v)return '';try{const u=new URL(str(v,1,500));if(u.protocol==='https:')return u.href}catch{}fail(400,'Links must start with https://.')};
 const tagOf=v=>{const t=str(v,1,24).toLowerCase();if(!/^[a-z0-9][a-z0-9 _-]*$/.test(t))fail(400,'Tags use letters, numbers, spaces and dashes.');return t};
 const isOwner=id=>get("SELECT 1 FROM admin_users WHERE id=? AND role='owner' AND active=1",id);
 const keepOneOwner=id=>{if(isOwner(id)&&n("SELECT COUNT(*) n FROM admin_users WHERE role='owner' AND active=1")<2)fail(400,'At least one active owner is required.')};
 const staff=id=>get('SELECT id,email,name,role,active FROM admin_users WHERE id=?',id)||fail(404,'Administrator not found.');
 const grant=(user,accountId,product,days,why)=>{
  const id=randomUUID();run('INSERT INTO admin_grants(id,account_id,product,created,expiry,reason,issued_by) VALUES(?,?,?,?,?,?,?)',id,accountId,product,now(),now()+days*DAY,why,user.email);
  audit(user,'grant.issue','grant',id,why,{accountId,product,days});
 };
 const setPaused=(user,accountId,value,why)=>{
  run('INSERT INTO admin_account_controls(account_id,paused,reason,updated) VALUES(?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET paused=excluded.paused,reason=excluded.reason,updated=excluded.updated',accountId,value?1:0,why,now());
  audit(user,'account.control','account',accountId,why,{paused:value});
 };

 // Reading a customer's page is written down as well, once in ten minutes.
 const opened=(user,what,accountId)=>{if(!get('SELECT 1 FROM admin_access WHERE actor_id=? AND what=? AND target_id=? AND at>?',user.id,what,accountId,now()-600000))run('INSERT INTO admin_access(actor_id,actor_email,what,target_id,at) VALUES(?,?,?,?,?)',user.id,user.email,what,accountId,now())};
 const countryOf=v=>{const c=str(v,2,2).toUpperCase();if(!/^[A-Z]{2}$/.test(c))fail(400,'Use the two letters of the country, for example IN.');return c};
 const picked=(list,known,message)=>{if(list==null)return '';if(!Array.isArray(list)||list.length>60||list.some(x=>!Object.hasOwn(known,x)))fail(400,message);return [...new Set(list)].join(',')};

 function shops(){
  const rows=all(`SELECT trade,mode,COUNT(*) n FROM (${ALL_SHOPS}) GROUP BY trade,mode`),by=new Map();for(const r of rows){const t=by.get(r.trade)||{trade:r.trade,label:TRADES[r.trade]||r.trade,total:0,retail:0,wholesale:0,both:0,simple:0};t[r.mode||'simple']+=r.n;t.total+=r.n;by.set(r.trade,t)}
  const used=new Map();for(const {tools} of all(`SELECT tools FROM (${ALL_SHOPS}) WHERE mode<>''`))for(const t of JSON.parse(tools))used.set(t,(used.get(t)||0)+1);
  const plans=toolPlans(db),keepers=new Map(all('SELECT tool,COUNT(*) n FROM tool_keepers GROUP BY tool').map(r=>[r.tool,r.n])),total=rows.reduce((s,r)=>s+r.n,0),advanced=rows.filter(r=>r.mode).reduce((s,r)=>s+r.n,0);
  return {total,advanced,accounts:n('SELECT COUNT(DISTINCT account_id) n FROM shop_profiles'),trades:[...by.values()].sort((a,b)=>b.total-a.total),tools:Object.entries(TOOLS).map(([tool,label])=>({tool,label,used:used.get(tool)||0,tier:plans[tool]||'free',keepers:keepers.get(tool)||0})).sort((a,b)=>b.used-a.used||a.label.localeCompare(b.label))};
 }

 function attention(){
  const t=now(),items=[],add=(level,title,text,route,filters={})=>items.push({level,title,text,route,filters});
  const urgent=n("SELECT COUNT(*) n FROM support_tickets WHERE status='open' AND priority IN ('urgent','high')"),late=n("SELECT COUNT(*) n FROM support_tickets WHERE status='open' AND updated<?",t-DAY);
  if(urgent)add('critical',urgent+' high-priority support request'+(urgent>1?'s':''),'Waiting for a reply from your team.','tickets',{status:'open'});
  if(late)add('warning',late+' request'+(late>1?'s':'')+' unanswered for over a day','Customers are waiting for a first or follow-up reply.','tickets',{status:'open'});
  const stale=n("SELECT COUNT(*) n FROM purchases WHERE status='active' AND expiry>? AND verified<=?",t,t-policy(db).leaseDays*DAY);
  if(stale)add('critical',stale+' paid subscription'+(stale>1?'s':'')+' not verified in time','These customers may have lost paid features. Verify them with the provider.','subscriptions',{status:'stale'});
  const ending=n("SELECT COUNT(*) n FROM purchases WHERE status='active' AND product<>'lifetime_pc' AND canceled=1 AND expiry BETWEEN ? AND ?",t,t+14*DAY);
  if(ending)add('warning',ending+' cancelled plan'+(ending>1?'s':'')+' ending within 14 days','A good time to contact these customers.','subscriptions',{status:'verified'});
  const grants=n('SELECT COUNT(*) n FROM admin_grants WHERE revoked=0 AND expiry BETWEEN ? AND ?',t,t+7*DAY);
  if(grants)add('info',grants+' access grant'+(grants>1?'s':'')+' ending within 7 days','Extend them or let them end.','grants',{status:'valid'});
  const old=n('SELECT COUNT(DISTINCT m.company_id) n FROM sync_members m JOIN sync_companies c ON c.id=m.company_id WHERE m.schema<c.schema AND m.last_seen>?',t-14*DAY),full=n('SELECT COUNT(*) n FROM sync_companies WHERE bytes>?',SYNC_LIMITS.companyBytes*.8),broken=n("SELECT COUNT(DISTINCT account_id) n FROM app_problems WHERE code='books.differ' AND last>?",t-7*DAY),refused=n('SELECT COUNT(*) n FROM web_shops WHERE stopped=0 AND refused>5 AND orders=0');
  if(broken)add('critical',broken+' business'+(broken>1?'es report':' reports')+' that books and stock differ','Reported by the app in the last 7 days. Contact the owner.','problems',{code:'books.differ'});
  if(old)add('warning',old+' synced business'+(old>1?'es have':' has')+' a device with an old app','That device no longer gets changes until it is updated.','sync',{status:'outdated'});
  if(full)add('warning',full+' synced business'+(full>1?'es are':' is')+' almost full','Sync stops when the space is used up.','sync',{status:'full'});
  if(refused)add('info',refused+' web shop'+(refused>1?'s send':' sends')+' orders with a wrong secret','No order has arrived yet. The owner should compare the secret.','pages',{kind:'web'});
  if(appSettings(db).maintenance==='on')add('critical','Maintenance mode is on','Customers cannot sign in or refresh plans.','settings');
  for(const job of all('SELECT name,ok,finished FROM job_runs WHERE ok=0 AND finished IS NOT NULL'))add('critical','The last '+job.name+' job failed','Open System health for details.','system');
  if(!demo&&backupDir){const last=listBackups(backupDir)[0];if(!last||last.created<t-2*DAY)add('critical',last?'No database backup in the last 2 days':'No database backup yet','Keep the billing server running, or back up now from System health.','system')}
  return items;
 }

 function revenue(url){
  const months=[12,24].includes(+url.searchParams.get('months'))?+url.searchParams.get('months'):12,t=now(),d=new Date(t),from=Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-months+1,1),thisMonth=Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1),lastMonth=Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-1,1);
  const byMonth=new Map(all("SELECT strftime('%Y-%m',created/1000,'unixepoch') m,SUM(amount) gross,SUM(refunded) refunded,COUNT(*) n FROM payments WHERE created>=? GROUP BY m",from).map(r=>[r.m,r])),series=[];
  for(let i=months-1;i>=0;i--){const m=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-i,1)).toISOString().slice(0,7),r=byMonth.get(m);series.push({month:m,gross:r?.gross||0,refunded:r?.refunded||0,net:(r?.gross||0)-(r?.refunded||0),count:r?.n||0})}
  const live=all("SELECT product,provider,account_id,canceled FROM purchases WHERE status='active' AND expiry>? AND verified>?",t,t-policy(db).leaseDays*DAY),monthly=p=>{const c=catalog[p.product];return !c||c.period==='lifetime'?0:c.amount/(c.period==='yearly'?12:1)};
  const plans=Object.keys(catalog).map(product=>{const rows=live.filter(p=>p.product===product);return {product,count:rows.length,monthly:Math.round(rows.reduce((s,p)=>s+monthly(p),0))}});
  const businesses=n("SELECT COUNT(*) n FROM accounts WHERE password<>'!'"),paying=new Set(live.map(p=>p.account_id)).size,net=(a,b)=>n('SELECT COALESCE(SUM(amount-refunded),0) n FROM payments WHERE created>=? AND created<?',a,b);
  const activeTrials=n("SELECT COUNT(DISTINCT account_id) n FROM admin_grants WHERE issued_by='trial' AND revoked=0 AND expiry>?",t);
  const totalTrials=n("SELECT COUNT(DISTINCT account_id) n FROM admin_grants WHERE issued_by='trial'");
  const convertedTrials=n("SELECT COUNT(DISTINCT g.account_id) n FROM admin_grants g JOIN purchases p ON p.account_id=g.account_id WHERE g.issued_by='trial' AND p.status='active'");
  const razorCollected=n("SELECT COALESCE(SUM(amount-refunded),0) n FROM payments WHERE provider='razorpay'"),playCollected=n("SELECT COALESCE(SUM(amount-refunded),0) n FROM payments WHERE provider='play'");
  return {months,series,plans,totals:{thisMonth:net(thisMonth,t+1),lastMonth:net(lastMonth,thisMonth),allTime:n('SELECT COALESCE(SUM(amount-refunded),0) n FROM payments'),razorCollected,playCollected,refunded:n('SELECT COALESCE(SUM(refunded),0) n FROM payments'),payments:n('SELECT COUNT(*) n FROM payments'),estimatedMonthly:plans.reduce((s,p)=>s+p.monthly,0),atRisk:Math.round(live.filter(p=>p.canceled).reduce((s,p)=>s+monthly(p),0)),paying,businesses,lapsed:n("SELECT COUNT(*) n FROM purchases WHERE product<>'lifetime_pc' AND expiry BETWEEN ? AND ? AND NOT (status='active' AND expiry>?)",t-30*DAY,t,t),activeTrials,totalTrials,convertedTrials,trialConversion:totalTrials?Math.round(convertedTrials/totalTrials*100):0},ledgerStart:get('SELECT MIN(created) v FROM payments').v};
 }

 function accountDetail(url,user){
  const a=account(url.searchParams.get('id')),t=now();opened(user,'account',a.id);
  return {...a,deleted:get('SELECT password FROM accounts WHERE id=?',a.id).password==='!',plan:['free','pro','business'][get('SELECT '+q.planSql+' r FROM accounts a WHERE a.id=?3',t,t-policy(db).leaseDays*DAY,a.id).r],
   control:get('SELECT paused,device_limit,reason FROM admin_account_controls WHERE account_id=?',a.id)||{},
   tags:all('SELECT tag FROM account_tags WHERE account_id=? ORDER BY tag',a.id).map(r=>r.tag),notes:all('SELECT id,author,body,created FROM account_notes WHERE account_id=? ORDER BY created DESC,rowid DESC LIMIT 100',a.id),
   devices:all('SELECT d.account_id,d.device_id,d.platform,d.created,d.last_seen,d.revoked,v.version app_version,COALESCE(b.blocked,0) blocked FROM devices d LEFT JOIN admin_device_blocks b ON b.account_id=d.account_id AND b.device_id=d.device_id LEFT JOIN device_versions v ON v.account_id=d.account_id AND v.device_id=d.device_id WHERE d.account_id=? ORDER BY d.last_seen DESC',a.id),
   subscriptions:all('SELECT checkout_id id,product,provider,status,expiry,verified,created,canceled FROM purchases WHERE account_id=? ORDER BY created DESC',a.id).map(p=>({...p,state:q.state(p,t)})),
   payments:all('SELECT id,product,amount,refunded,currency,status,created FROM payments WHERE account_id=? ORDER BY created DESC LIMIT 50',a.id),
   paidTotal:n('SELECT COALESCE(SUM(amount-refunded),0) n FROM payments WHERE account_id=?',a.id),
   grants:all('SELECT id,product,created,expiry,revoked,reason FROM admin_grants WHERE account_id=? ORDER BY created DESC',a.id),
   tickets:all('SELECT id,number,subject,status,priority,updated FROM support_tickets WHERE account_id=? ORDER BY updated DESC LIMIT 50',a.id),
   backups:all('SELECT id,device_id,created,length(bytes) size FROM cloud_backups WHERE account_id=? ORDER BY created DESC',a.id),
   sync:syncSummary(db,a.id).map(c=>({...c,members:syncMembers(db,c.id).map(({id:_,...m})=>m)})),
   shops:shopsOf(db,a.id).map(s=>({...s,label:TRADES[s.trade]||s.trade,tools:s.tools.map(x=>TOOLS[x]||x)})),pages:pagesOf(db,a.id).slice(0,50),webShops:webShopsOf(db,a.id),
   problems:all('SELECT device_id,code,version,platform,count,last FROM app_problems WHERE account_id=? ORDER BY last DESC LIMIT 20',a.id).map(p=>({...p,problem:PROBLEMS[p.code]||p.code})),
   access:user.role==='owner'?all('SELECT actor_email,what,at FROM admin_access WHERE target_id=? ORDER BY id DESC LIMIT 15',a.id):[],
   sessions:n('SELECT COUNT(*) n FROM sessions WHERE account_id=? AND expiry>?',a.id,t),
   timeline:all(`SELECT actor_email,action,reason,at FROM admin_audit WHERE target_id=? OR details LIKE ? ORDER BY id DESC LIMIT 40`,a.id,'%"accountId":"'+a.id+'"%')};
 }

 function search(url){
  const text=String(url.searchParams.get('q')||'').trim().slice(0,80);if(text.length<2)return {accounts:[],devices:[],tickets:[]};
  const l='%'+text.replace(/[\\%_]/g,m=>'\\'+m)+'%';
  return {accounts:all("SELECT id,business,email FROM accounts WHERE password<>'!' AND (business LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR id=?) ORDER BY business LIMIT 6",l,l,text),
   devices:all("SELECT d.device_id,d.account_id,d.platform,a.business FROM devices d JOIN accounts a ON a.id=d.account_id WHERE d.device_id LIKE ? ESCAPE '\\' LIMIT 4",l),
   tickets:all("SELECT id,number,subject,status FROM support_tickets WHERE subject LIKE ? ESCAPE '\\' OR CAST(number AS TEXT)=? ORDER BY updated DESC LIMIT 5",l,text.replace(/^#/,''))};
 }

 const ticketRow=id=>get('SELECT t.*,a.business,a.email,(SELECT GROUP_CONCAT(DISTINCT s.trade) FROM shop_profiles s WHERE s.account_id=t.account_id) trades,(SELECT GROUP_CONCAT(DISTINCT s.mode) FROM shop_profiles s WHERE s.account_id=t.account_id AND s.mode<>\'\') modes,u.name assigned_name FROM support_tickets t JOIN accounts a ON a.id=t.account_id LEFT JOIN admin_users u ON u.id=t.assigned_to WHERE t.id=?',id)||fail(404,'Request not found.');
 const ticketDetail=id=>({ticket:ticketRow(id),messages:all('SELECT author,author_name,body,internal,created FROM support_messages WHERE ticket_id=? ORDER BY created,rowid',id),staff:all("SELECT id,name FROM admin_users WHERE active=1 AND role IN ('owner','support') ORDER BY name")});

 function system(){
  const dbFile=get('PRAGMA database_list').file,size=dbFile&&existsSync(dbFile)?statSync(dbFile).size:0,{problems,warnings}=checkConfiguration(env);
  return {demo,databaseSize:size,node:process.version,uptime:Math.round(process.uptime()),jobs:all('SELECT name,started,finished,ok,details FROM job_runs ORDER BY name'),backups:backupDir?listBackups(backupDir):[],backupsEnabled:!!backupDir,problems,warnings:demo?[]:mailer.configured?warnings:[...warnings,mailer.problem||'Email sign-in codes are not set up.'],
   providers:{mode:payments.mode,razorpay:!!payments.hasRazor,play:!!payments.hasGoogle,playNotifications:(env.GOOGLE_RTDN_TOKEN||'').length>=24},
   counts:{accounts:n('SELECT COUNT(*) n FROM accounts'),devices:n('SELECT COUNT(*) n FROM devices'),sessions:n('SELECT COUNT(*) n FROM sessions WHERE expiry>?',now()),cloudBackups:n('SELECT COUNT(*) n FROM cloud_backups'),cloudBytes:n('SELECT COALESCE(SUM(length(bytes)),0) n FROM cloud_backups'),synced:n('SELECT COUNT(*) n FROM sync_companies'),syncedBytes:n('SELECT COALESCE(SUM(bytes),0) n FROM sync_companies'),pages:n('SELECT COUNT(*) n FROM portal_pages'),pageBytes:n('SELECT COALESCE(SUM(length(body)),0) n FROM portal_pages'),waiting:n('SELECT COUNT(*) n FROM portal_inbox WHERE done=0'),webShops:n('SELECT COUNT(*) n FROM web_shops WHERE stopped=0'),webhooks:n('SELECT COUNT(*) n FROM webhooks WHERE created>?',now()-7*DAY)},
   mail:mailer.configured,lastWebhook:get('SELECT MAX(created) v FROM webhooks').v,versions:all('SELECT v.version,d.platform,COUNT(*) count FROM device_versions v JOIN devices d ON d.account_id=v.account_id AND d.device_id=v.device_id WHERE d.revoked=0 GROUP BY v.version,d.platform ORDER BY count DESC LIMIT 12')};
 }

 const routes={get:{
  attention:{roles:STAFF,run:()=>({items:attention()})},
  revenue:{roles:['owner','analyst'],run:revenue},
  account:{roles:STAFF,run:accountDetail},
  search:{roles:STAFF,run:search},
  ticket:{roles:STAFF,run:(url,s)=>{const d=ticketDetail(url.searchParams.get('id'));opened(s,'request',d.ticket.account_id);return d}},
  shops:{roles:EVERYONE,run:shops},
  names:{roles:EVERYONE,run:()=>({trades:TRADES,modes:MODES,tools:TOOLS,rules:RULES,problems:PROBLEMS})},
  tags:{roles:STAFF,run:()=>({tags:all('SELECT tag,COUNT(*) count FROM account_tags GROUP BY tag ORDER BY count DESC,tag LIMIT 50')})},
  settings:{roles:OWNER,run:()=>({settings:appSettings(db)})},
  system:{roles:OWNER,run:system},
  sessions:{roles:EVERYONE,run:(url,s)=>({rows:all('SELECT created,last_seen,hash FROM admin_sessions WHERE user_id=? AND expiry>? AND last_seen>? ORDER BY last_seen DESC',s.id,now(),now()-45*60000).map(({hash,...r})=>({...r,current:hash===s.hash}))})},
 },post:{
  'sessions/end-others':{roles:EVERYONE,run:(b,s)=>tx(()=>{const ended=Number(run('DELETE FROM admin_sessions WHERE user_id=? AND hash<>?',s.id,s.hash).changes);audit(s,'admin.sessions_ended','admin',s.id,'',{ended});return {ok:true,ended}})},

  'account/note':{roles:STAFF,run:(b,s)=>{const a=live(str(b.accountId)),body=str(b.body,2,2000);return tx(()=>{const id=randomUUID();run('INSERT INTO account_notes VALUES(?,?,?,?,?)',id,a.id,s.email,body,now());audit(s,'account.note','account',a.id);return {ok:true,id}})}},
  'account/note-delete':{roles:STAFF,run:(b,s)=>tx(()=>{const note=get('SELECT * FROM account_notes WHERE id=?',str(b.id))||fail(404,'Note not found.');if(note.author!==s.email&&s.role!=='owner')fail(403,'Only the author or an owner can delete this note.');run('DELETE FROM account_notes WHERE id=?',note.id);audit(s,'account.note_delete','account',note.account_id);return {ok:true}})},
  'account/tags':{roles:STAFF,run:(b,s)=>{const a=live(str(b.accountId));if(!Array.isArray(b.tags)||b.tags.length>12)fail(400,'Use up to 12 tags.');const tags=[...new Set(b.tags.map(tagOf))];return tx(()=>{run('DELETE FROM account_tags WHERE account_id=?',a.id);for(const t of tags)run('INSERT INTO account_tags VALUES(?,?)',a.id,t);audit(s,'account.tags','account',a.id,'',{tags});return {ok:true}})}},
  'account/update':{roles:OWNER,run:(b,s)=>{const a=live(str(b.accountId)),why=reason(b),business=str(b.business,1,120),country=str(b.country,2,2).toUpperCase(),email=str(b.email,5,254).toLowerCase();if(!/^[A-Z]{2}$/.test(country)||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail(400,'Check the email and two-letter country code.');return tx(()=>{if(get('SELECT 1 FROM accounts WHERE email=? AND id<>?',email,a.id))fail(409,'Another account already uses this email.');run('UPDATE accounts SET business=?,country=?,email=? WHERE id=?',business,country,email,a.id);audit(s,'account.update','account',a.id,why,{changed:['business','country','email'].filter(k=>a[k]!==({business,country,email})[k])});return {ok:true}})}},
  'account/signout':{roles:STAFF,run:(b,s)=>{const a=account(str(b.accountId)),why=reason(b);return tx(()=>{const ended=Number(run('DELETE FROM sessions WHERE account_id=?',a.id).changes);audit(s,'account.signout','account',a.id,why,{ended});return {ok:true,ended}})}},
  'account/reset-code':{roles:STAFF,run:(b,s)=>{const a=live(str(b.accountId)),why=reason(b);return tx(()=>{const r=issuePasswordReset(db,a.id,s.email,now());audit(s,'account.reset_code','account',a.id,why);return {ok:true,...r}})}},
  'account/delete':{roles:OWNER,run:async(b,s)=>{const a=live(str(b.accountId)),why=reason(b);if(String(b.confirm||'').trim().toLowerCase()!==a.email)fail(400,'Type the account email exactly to confirm.');let play;try{play=await cancelRenewals(db,payments,a.id,now())}catch{fail(502,'The payment provider did not confirm cancellation, so nothing was deleted. Try again.')}return tx(()=>{if(get("SELECT 1 FROM purchases WHERE account_id=? AND provider='razorpay' AND canceled=0 AND provider_id IS NOT NULL AND ((status='active' AND product<>'lifetime_pc') OR status='pending')",a.id))fail(409,'A new checkout started while cancelling. Please retry deletion.');eraseAccount(db,a.id);audit(s,'account.delete','account',a.id,why);return {ok:true,cancelInGooglePlay:play}})}},
  'accounts/bulk':{roles:OWNER,run:(b,s)=>{
   if(!Array.isArray(b.ids)||!b.ids.length||b.ids.length>200)fail(400,'Select 1 to 200 businesses.');const why=reason(b),ids=[...new Set(b.ids.map(x=>live(str(x)).id))];
   return tx(()=>{let changed=0,skipped=0;
    if(b.action==='grant'){const product=Object.hasOwn(PROMO_PRODUCTS,b.tier)?PROMO_PRODUCTS[b.tier]:fail(400,'Select a plan.'),days=int(b.days,1,365);for(const id of ids){if(get('SELECT 1 FROM admin_grants WHERE account_id=? AND revoked=0 AND expiry>?',id,now())){skipped++;continue}grant(s,id,product,days,why);changed++}}
    else if(b.action==='pause'||b.action==='resume')for(const id of ids){setPaused(s,id,b.action==='pause',why);changed++}
    else if(b.action==='tag'){const tag=tagOf(b.tag);for(const id of ids){const c=run('INSERT OR IGNORE INTO account_tags VALUES(?,?)',id,tag).changes;if(c){audit(s,'account.tags','account',id,why,{added:tag});changed++}else skipped++}}
    else fail(400,'Choose an action.');
    return {ok:true,changed,skipped}})}},
  'grants/extend':{roles:OWNER,run:(b,s)=>{const id=str(b.id),why=reason(b),days=int(b.days,1,365);return tx(()=>{const g=get('SELECT * FROM admin_grants WHERE id=? AND revoked=0',id)||fail(404,'Active grant not found.'),expiry=Math.max(now(),g.expiry)+days*DAY;run('UPDATE admin_grants SET expiry=? WHERE id=?',expiry,id);audit(s,'grant.extend','grant',id,why,{accountId:g.account_id,days});return {ok:true,expiry}})}},

  'ticket/reply':{roles:STAFF,run:(b,s)=>{const t=ticketRow(str(b.id)),body=str(b.body,1,4000),internal=b.internal===true;return tx(()=>{addTicketMessage(db,t.id,{author:'staff',name:s.name,body,internal},now());if(!internal)run("UPDATE support_tickets SET status='waiting',updated=?,assigned_to=COALESCE(assigned_to,?) WHERE id=?",now(),s.id,t.id);audit(s,internal?'ticket.note':'ticket.reply','ticket',t.id,'',{accountId:t.account_id,number:t.number});return ticketDetail(t.id)})}},
  'ticket/update':{roles:STAFF,run:(b,s)=>{const t=ticketRow(str(b.id)),status=oneOf(b.status,TICKET_STATUSES,'Invalid status.'),priority=oneOf(b.priority,TICKET_PRIORITIES,'Invalid priority.'),assigned=b.assignedTo?str(b.assignedTo):null;if(assigned&&!get("SELECT 1 FROM admin_users WHERE id=? AND active=1 AND role IN ('owner','support')",assigned))fail(400,'Choose an active team member.');return tx(()=>{run('UPDATE support_tickets SET status=?,priority=?,assigned_to=?,updated=? WHERE id=?',status,priority,assigned,now(),t.id);audit(s,'ticket.update','ticket',t.id,'',{accountId:t.account_id,number:t.number,status,priority});return ticketDetail(t.id)})}},

  'tools/save':{roles:OWNER,run:(b,s)=>{
   const why=reason(b),next={};if(!b.plans||typeof b.plans!=='object')fail(400,'Choose a plan for every tool.');
   for(const [tool,tier] of Object.entries(b.plans)){if(!Object.hasOwn(TOOLS,tool))fail(400,'Unknown tool.');next[tool]=oneOf(tier,['free','pro','business'],'Choose a plan for every tool.')}
   return tx(()=>{const changed=saveToolPlans(db,{...toolPlans(db),...next},{keep:b.keep!==false,by:s.email,now:now()});if(Object.keys(changed).length)audit(s,'tools.plans','tools','global',why,{...changed,keep:b.keep!==false});return {ok:true,changed}})}},
  'rules/save':{roles:OWNER,run:(b,s)=>{
   const why=reason(b),name=str(b.name,1,40),value=ruleValue(name,b.value),country=countryOf(b.country||'IN'),starts=str(b.starts,10,10),source=link(b.source),note=b.note?str(b.note,1,300):'';if(value===null)fail(400,'This value does not fit the rule.');
   if(!/^\d{4}-\d{2}-\d{2}$/.test(starts)||isNaN(Date.parse(starts))||isoDay(Date.parse(starts))!==starts)fail(400,'Choose the day it starts.');
   return tx(()=>{if(get('SELECT 1 FROM law_rules WHERE active=1 AND country=? AND name=? AND starts=?',country,name,starts))fail(409,'There is already a value that starts on this day. Stop it first.');const id=randomUUID();run('INSERT INTO law_rules(id,country,name,value,starts,source,note,created,created_by) VALUES(?,?,?,?,?,?,?,?,?)',id,country,name,value,starts,source,note,now(),s.email);audit(s,'rule.publish','rule',id,why,{country,name,value,starts});return {ok:true,id}})}},
  'rules/stop':{roles:OWNER,run:(b,s)=>{const id=str(b.id),why=reason(b);return tx(()=>{const r=get('SELECT name,value,starts FROM law_rules WHERE id=? AND active=1',id)||fail(404,'Rule not found.');run('UPDATE law_rules SET active=0 WHERE id=?',id);audit(s,'rule.stop','rule',id,why,r);return {ok:true}})}},
  'recalls/save':{roles:OWNER,run:(b,s)=>{
   const why=reason(b),product=str(b.product,3,120),maker=b.maker?str(b.maker,1,120):'',cause=str(b.cause,5,400),url=link(b.url),country=countryOf(b.country||'IN'),batches=[...new Set(str(b.batches,1,2000).split(/[,;\s]+/).map(x=>x.trim().toUpperCase()).filter(Boolean))];if(!batches.length||batches.length>50||batches.some(x=>x.length>40))fail(400,'Enter 1 to 50 batch numbers.');
   return tx(()=>{const id=randomUUID();run('INSERT INTO recalls(id,product,maker,batches,reason,url,country,created,created_by) VALUES(?,?,?,?,?,?,?,?,?)',id,product,maker,JSON.stringify(batches),cause,url,country,now(),s.email);audit(s,'recall.publish','recall',id,why,{product,batches});return {ok:true,id}})}},
  'recalls/toggle':{roles:OWNER,run:(b,s)=>{const id=str(b.id),why=reason(b);return tx(()=>{const r=get('SELECT active,product FROM recalls WHERE id=?',id)||fail(404,'Recall notice not found.');run('UPDATE recalls SET active=? WHERE id=?',r.active?0:1,id);audit(s,r.active?'recall.stop':'recall.resume','recall',id,why,{product:r.product});return {ok:true}})}},
  // Nobody here can read a page, but a page that was reported can be closed.
  'pages/toggle':{roles:STAFF,run:(b,s)=>{const id=str(b.id),why=reason(b),table=b.kind==='web'?'web_shops':'portal_pages';return tx(()=>{const r=get('SELECT stopped,account_id FROM '+table+' WHERE id=?',id)||fail(404,'Page not found.');run('UPDATE '+table+' SET stopped=?,reason=? WHERE id=?',r.stopped?0:1,r.stopped?'':why,id);audit(s,r.stopped?'page.resume':'page.stop',b.kind==='web'?'web_shop':'page',id,why,{accountId:r.account_id});return {ok:true}})}},

  'announcements/save':{roles:OWNER,run:(b,s)=>{
   const id=b.id?str(b.id):randomUUID(),title=str(b.title,3,100),body=str(b.body,3,600),level=oneOf(b.level,['info','warning','critical'],'Choose a level.'),platform=oneOf(b.platform,['all','android','windows'],'Choose a platform.'),audience=oneOf(b.audience,['all','free','paid'],'Choose an audience.'),url=link(b.url),starts=int(b.starts,1,4102444800000),ends=int(b.ends,1,4102444800000),trades=picked(b.trades,TRADES,'Unknown trade.'),modes=picked(b.modes,MODES,'Unknown way of selling.');if(ends<=starts)fail(400,'The end must be after the start.');
   return tx(()=>{if(b.id){if(!run('UPDATE announcements SET title=?,body=?,level=?,platform=?,audience=?,url=?,starts=?,ends=?,trades=?,modes=? WHERE id=?',title,body,level,platform,audience,url,starts,ends,trades,modes,id).changes)fail(404,'Announcement not found.')}else run('INSERT INTO announcements(id,title,body,level,platform,audience,url,starts,ends,created,created_by,trades,modes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',id,title,body,level,platform,audience,url,starts,ends,now(),s.email,trades,modes);audit(s,b.id?'announcement.update':'announcement.create','announcement',id,title);return {ok:true,id}})}},
  'announcements/toggle':{roles:OWNER,run:(b,s)=>{const id=str(b.id);return tx(()=>{const row=get('SELECT active,title FROM announcements WHERE id=?',id)||fail(404,'Announcement not found.');run('UPDATE announcements SET active=? WHERE id=?',row.active?0:1,id);audit(s,row.active?'announcement.stop':'announcement.resume','announcement',id,row.title);return {ok:true}})}},

  'promos/create':{roles:OWNER,run:(b,s)=>{
   const product=Object.hasOwn(PROMO_PRODUCTS,b.tier)?PROMO_PRODUCTS[b.tier]:fail(400,'Select a plan.'),days=int(b.days,1,365),max=int(b.maxUses,1,100000),valid=int(b.validDays,1,730),note=b.note?str(b.note,1,200):'',code=b.code?normalizeCode(b.code):readableCode(10);if(code.length<6||code.length>24)fail(400,'Codes need 6 to 24 letters or numbers.');
   return tx(()=>{if(get('SELECT 1 FROM promo_codes WHERE code=?',code))fail(409,'This code already exists.');const id=randomUUID();run('INSERT INTO promo_codes(id,code,product,days,max_uses,expires,note,created,created_by) VALUES(?,?,?,?,?,?,?,?,?)',id,code,product,days,max,now()+valid*DAY,note,now(),s.email);audit(s,'promo.create','promo',id,note,{code,product,days,max});return {ok:true,id,code}})}},
  'promos/toggle':{roles:OWNER,run:(b,s)=>{const id=str(b.id);return tx(()=>{const row=get('SELECT active,code FROM promo_codes WHERE id=?',id)||fail(404,'Promo code not found.');run('UPDATE promo_codes SET active=? WHERE id=?',row.active?0:1,id);audit(s,row.active?'promo.stop':'promo.resume','promo',id,row.code);return {ok:true}})}},

  'settings':{roles:OWNER,run:(b,s)=>{
   const why=reason(b),next={};
   for(const key of Object.keys(APP_SETTINGS)){const raw=b[key]??(key==='trialPlan'?'off':key==='trialDays'?'0':'');const v=String(raw).trim();if(v.length>300)fail(400,'A setting is too long.');next[key]=/Url$/.test(key)?link(v):v}
   for(const key of Object.keys(next).filter(k=>k.endsWith('Version')))if(next[key]&&!versionPattern.test(next[key]))fail(400,'Versions look like 1.2.0.');
   for(const os of ['Android','Windows']){const min=next['min'+os+'Version'],latest=next['latest'+os+'Version'];if(min&&latest&&compareVersions(min,latest)>0)fail(400,os+' minimum version cannot be newer than the latest version.');}
   if(next.supportEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.supportEmail))fail(400,'Check the support email.');
   if(next.supportPhone&&!/^\+?[0-9 -]{6,20}$/.test(next.supportPhone))fail(400,'Check the support phone number.');
   oneOf(next.maintenance,['on','off'],'Invalid maintenance setting.');oneOf(next.registrations,['on','off'],'Invalid registration setting.');
   oneOf(next.trialPlan,['off','pro','business'],'Choose Off, Pro or Business for the free trial.');
   if(!/^\d+$/.test(next.trialDays||'')||Number(next.trialDays)<0||Number(next.trialDays)>365)fail(400,'Trial days must be a whole number from 0 to 365.');
   if(next.trialPlan!=='off'&&Number(next.trialDays)<1)fail(400,'Enter at least 1 trial day when the free trial is enabled.');
   return tx(()=>{const before=appSettings(db),changed=Object.keys(next).filter(k=>before[k]!==next[k]);for(const k of changed)run('INSERT INTO app_settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',k,next[k]);audit(s,'settings.update','settings','app',why,Object.fromEntries(changed.map(k=>[k,next[k]])));return {ok:true,changed}})}},
  'system/run':{roles:OWNER,run:async(b,s)=>{
   const jobs={backup:()=>backupDir?backupDatabase(db,backupDir,now(),Math.max(1,Number(env.BACKUP_KEEP)||14)):fail(400,'Backups are not available in the demo.'),reconcile:()=>reconcile(db,payments,now,{olderThan:HOUR}),cleanup:()=>cleanup(db,now()),drill:()=>backupDir?drill(db,backupDir,now()):fail(400,'Backups are not available in the demo.')},job=Object.hasOwn(jobs,b.job)?jobs[b.job]:fail(400,'Unknown job.');
   if(['backup','drill'].includes(b.job)&&!backupDir)job();const result=await runJob(db,b.job,now,job);audit(s,'system.'+b.job,'system',b.job,'',{ok:result.ok});if(!result.ok&&result.error)fail(500,'The '+b.job+' job failed: '+result.error);return result}},

  'team/role':{roles:OWNER,run:(b,s)=>{const u=staff(str(b.id)),why=reason(b),role=oneOf(b.role,EVERYONE,'Choose a role.');if(u.id===s.id)fail(400,'You cannot change your own role.');return tx(()=>{if(role!=='owner')keepOneOwner(u.id);run('UPDATE admin_users SET role=? WHERE id=?',role,u.id);run('DELETE FROM admin_sessions WHERE user_id=?',u.id);audit(s,'admin.role','admin',u.id,why,{from:u.role,to:role});return {ok:true}})}},
  'team/enable':{roles:OWNER,run:(b,s)=>{const u=staff(str(b.id)),why=reason(b);return tx(()=>{run('UPDATE admin_users SET active=1 WHERE id=?',u.id);audit(s,'admin.enable','admin',u.id,why);return {ok:true}})}},
  'team/reset':{roles:OWNER,run:async(b,s)=>{const u=staff(str(b.id)),why=reason(b);if(u.id===s.id)fail(400,'Use Change password for your own account.');if(!validPassword(b.password))fail(400,'Use a temporary password of 14–128 characters.');const encoded=await passwordHashAsync(b.password);return tx(()=>{run('UPDATE admin_users SET password=? WHERE id=?',encoded,u.id);run('DELETE FROM admin_sessions WHERE user_id=?',u.id);audit(s,'admin.credentials_reset','admin',u.id,why);return {ok:true}})}},
 }};
 return routes;
}

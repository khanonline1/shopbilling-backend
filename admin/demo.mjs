// Synthetic records for `node start.mjs --demo`. Never touches a real database.
import {randomBytes,randomUUID} from 'node:crypto';
import {createAdminUser} from './auth.mjs';
import {DAY,isoDay} from '../backend server/admin-policy.mjs';
import {catalog} from '../backend server/providers.mjs';
import {createTicket,addTicketMessage} from '../backend server/platform.mjs';
import {saveToolPlans} from '../backend server/shops.mjs';

export const demoPayments={mode:'demo',hasGoogle:true,hasRazor:true,cancelCheckout:async()=>({}),verifyCheckout:async r=>({active:r.status==='active',pending:r.status==='pending',expiry:r.expiry}),verifyPlay:async r=>({active:true,expiry:Date.now()+30*DAY})};

export function seedDemo(db){
 const password=randomBytes(14).toString('base64url'),owner=createAdminUser(db,{email:'owner@demo.example',name:'Demo owner',role:'owner',password}),support=createAdminUser(db,{email:'support@demo.example',name:'Demo support',role:'support',password});
 createAdminUser(db,{email:'analyst@demo.example',name:'Demo analyst',role:'analyst',password});
 const t=Date.now(),products=Object.keys(catalog),names=['Fresh Basket','City Optical','Lotus Pharmacy','Urban Footwear','Green Studio','Royal Jewels','Daily Market','Craft House','Sunrise Cafe','Blue Hardware','Metro Electronics','Nexa Services'],versions=['1.6.0','1.6.0','1.5.0'],ids=[],first=[];
 const trades=['grocery','optical','pharmacy','shoes','salon','jewellery','general','gifts','cafe','hardware','electronics','mobile'],modes=['retail','','both','retail','retail','','wholesale','','retail','','both','retail'],kits={grocery:['offers','points','scale','batches','reorder','count'],pharmacy:['orders','batches','shifts','eInvoice','reorder'],shoes:['sizes','offers','points','vouchers','count'],salon:['plans','offers','staff','pay'],general:['orders','reorder','places','orderForm','count'],cafe:['recipes','shifts','staff','offers'],electronics:['serials','service','orders','offers'],mobile:['serials','service','shifts','offers']};
 const run=(sql,...a)=>db.prepare(sql).run(...a);
 db.exec('BEGIN');
 for(let i=0;i<96;i++){
  const id=randomUUID(),created=t-(1+(i*i*3+i*7)%330)*DAY,business=names[i%names.length]+' '+(Math.floor(i/names.length)+1),country=['IN','IN','IN','GB','US','AE'][i%6];ids.push(id);
  run('INSERT INTO accounts VALUES(?,?,?,?,?,?)',id,'shop'+(i+1)+'@demo.example',business,country,'demo-only',created);
  const trade=trades[i%trades.length],mode=modes[i%modes.length];
  for(let j=0;j<1+i%3;j++){
   const d=randomUUID(),platform=(i+j)%3===0?'windows':'android',seen=Math.max(created,t-((i+j*4)%23)*DAY-3600000);
   run('INSERT INTO devices VALUES(?,?,?,?,?,?)',id,d,platform,created,seen,i%19===0?1:0);run('INSERT INTO device_versions VALUES(?,?,?,?)',id,d,versions[(i+j)%3],seen);if(!j)first.push(d);
   if(i%8!==5)run('INSERT INTO shop_profiles(account_id,device_id,shop,trade,mode,tools,schema,updated) VALUES(?,?,?,?,?,?,?,?)',id,d,'shop-'+i,trade,mode,JSON.stringify(mode?(kits[trade]||['offers','count']).slice(0,3+i%4):[]),6,seen);
   for(let k=0;k<12;k++)run('INSERT OR IGNORE INTO device_checkins VALUES(?,?,?,?)',id,d,isoDay(Math.max(created,seen-k*DAY*(1+i%3))),platform);
   if(i%19===0&&j===0)run('INSERT INTO admin_device_blocks VALUES(?,?,?,?,?)',id,d,1,'Demo device block',t);
   if(j===0&&i%3!==0){
    const product=products[i%5],item=catalog[product],provider=product==='lifetime_pc'||i%2?'razorpay':'play',status=i%13===0?'pending':i%17===0?'inactive':'active',checkout=randomUUID();
    run('INSERT INTO purchases(checkout_id,account_id,device_id,product,provider,provider_id,status,expiry,verified,created,canceled) VALUES(?,?,?,?,?,?,?,?,?,?,?)',checkout,id,d,product,provider,'demo-'+randomUUID(),status,status==='inactive'?t-(i%25)*DAY:t+(i%38+2)*DAY,t-(i%8)*DAY,created,i%16===0?1:0);
    if(provider==='razorpay'&&status!=='pending')for(let at=created,n=0;at<t&&n<12;at+=item.period==='monthly'?30*DAY:400*DAY,n++){const refunded=(i+n)%31===0?item.amount:0;run('INSERT INTO payments VALUES(?,?,?,?,?,?,?,?,?,?,?)','pay_demo'+i+'_'+n,'razorpay',id,checkout,product,item.amount,refunded,'INR',refunded?'refunded':'captured',at,at);if(item.period==='lifetime')break}
   }
  }
  if(i%15===0)run('INSERT INTO admin_grants(id,account_id,product,created,expiry,reason,issued_by) VALUES(?,?,?,?,?,?,?)',randomUUID(),id,'pro_monthly',t-3*DAY,t+(i%30+3)*DAY,'Demo trial',owner.email);
  if(i%12===0)run('INSERT INTO admin_offline_licences(id,device_id,business,account_id,created,expiry,reason,issued_by,code_hash) VALUES(?,?,?,?,?,?,?,?,?)',randomUUID(),randomUUID(),business,id,t-8*DAY,t+90*DAY,'Demo offline key',owner.email,'demo');
  if(i%7===0)run('INSERT INTO account_tags VALUES(?,?)',id,i%2?'vip':'onboarding');
  if(i%20===1)run('INSERT INTO account_notes VALUES(?,?,?,?,?)',randomUUID(),id,support.email,'Called the owner. Prefers WhatsApp in the evening.',t-2*DAY);
 }
 const asks=[['Printer cuts off the total','bug','high','The last line of the 58 mm bill is missing on my printer.'],['Change my registered email','subscription','normal','We moved to a new email address. Please update it.'],['How do I add GST later?','how_to','normal','I started without GST and now have a GSTIN. What should I do?'],['Payment taken twice','billing','urgent','My bank shows two payments of 149 this month.'],['Please add Hindi','feature','low','My staff would find the app easier in Hindi.'],['Backup restore on new phone','how_to','normal','I bought a new phone. How can I bring my bills over?']];
 asks.forEach(([subject,category,priority,body],i)=>{const a=db.prepare('SELECT id,business FROM accounts WHERE id=?').get(ids[i*5]),at=t-(i*9+2)*3600000,{id}=createTicket(db,a,{subject,category,body,platform:i%2?'windows':'android',appVersion:'1.6.0'},at);run('UPDATE support_tickets SET priority=? WHERE id=?',priority,id);if(i>3){addTicketMessage(db,id,{author:'staff',name:support.name,body:'Thanks for writing. Here is what to try first.'},at+1800000);run('UPDATE support_tickets SET status=?,assigned_to=?,updated=? WHERE id=?',i===5?'resolved':'waiting',support.id,at+1800000,id)}});
 run('INSERT INTO announcements(id,title,body,level,platform,audience,url,starts,ends,active,created,created_by) VALUES(?,?,?,?,?,?,?,?,?,1,?,?)',randomUUID(),'Version 1.6 is ready','Retail and wholesale tools for 22 trades, online order pages and safer sync.','info','all','all','',t-2*DAY,t+12*DAY,t-2*DAY,owner.email);
 run('INSERT INTO promo_codes(id,code,product,days,max_uses,used,expires,note,created,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)',randomUUID(),'NEWSHOP30','pro_monthly',30,200,41,t+60*DAY,'Trade fair handout',t-20*DAY,owner.email);
 for(const name of ['cleanup','reconcile'])run('INSERT INTO job_runs VALUES(?,?,?,1,?)',name,t-2*3600000,t-2*3600000+900,name==='reconcile'?'{"checked":38,"active":35,"pending":2,"inactive":1,"failed":0}':'{"sessions":4}');
 for(let i=0;i<7;i++)run('INSERT INTO admin_audit(actor_id,actor_email,action,target_type,target_id,reason,details,at) VALUES(?,?,?,?,?,?,?,?)',owner.id,owner.email,'demo.seed','account',ids[i],'Synthetic demo data','{}',t-(7-i)*DAY);
 // Synced businesses, online pages, web shops, reported problems, rules, recalls.
 for(let i=0;i<14;i++){const id=ids[i*4],company=randomUUID(),t0=t-(i+1)*9*DAY;run('INSERT INTO sync_companies(id,account_id,name,salt,check_text,created,seq,bytes,records,joined,updated,schema) VALUES(?,?,?,?,?,?,?,?,?,2,?,6)',company,id,names[i*4%names.length]+' '+(Math.floor(i*4/names.length)+1),'demo','demo',t0,4200+i*310,i===3?270*1048576:(2+i)*1048576,3900+i*300,t-i*5*3600000);
  for(let j=0;j<2+i%2;j++)run('INSERT INTO sync_members(id,company_id,device_id,tag,joined,last_seen,schema,version,pulled,pushed) VALUES(?,?,?,?,?,?,?,?,?,?)',randomUUID().slice(0,8),company,j?randomUUID():first[i*4],['','B','C'][j],t0,t-(i*3+j*7)*3600000,i%6===2&&j?5:6,i%6===2&&j?'1.5.0':'1.6.0',4200+i*310-(j?i*70:0),t-(i*3+j*9)*3600000)}
 const code=()=>randomBytes(16).toString('base64url'),blob=()=>randomBytes(400+Math.floor(Math.random()*9000));
 for(let i=0;i<22;i++){const id=ids[(i*5+2)%96],page=code(),kind=['shop','shop','bill','purchase'][i%4];run('INSERT INTO portal_pages(id,account_id,shop,kind,body,created,updated,expires,opens,last_open,stopped,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',page,id,'shop-'+(i*5+2)%96,kind,blob(),t-(i+2)*DAY,t-i*DAY/3,i===9?t-DAY:t+60*DAY,3+i*7%40,t-i*7*3600000,i===5?1:0,i===5?'Reported by a buyer':'');
  if(kind!=='bill')for(let j=0;j<i%3;j++)run('INSERT INTO portal_inbox(id,account_id,shop,source,ref,kind,body,created,state,done,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)',randomUUID(),id,'shop-'+(i*5+2)%96,'page:'+page,code(),kind,blob(),t-j*5*3600000,j?'delivered':'sent',j?1:0,t-j*3600000)}
 [['Main web shop','shopify',214,0],['Spice store','woocommerce',58,2],['New shop','woocommerce',0,9]].forEach(([name,kind,orders,refused],i)=>run('INSERT INTO web_shops(id,account_id,shop,name,kind,secret,public_key,created,last_order,orders,refused) VALUES(?,?,?,?,?,?,?,?,?,?,?)',randomBytes(18).toString('base64url'),ids[i*12],'shop-'+i*12,name,kind,'demo','demo',t-(20-i)*DAY,orders?t-(i+1)*3*3600000:null,orders,refused));
 [['books.differ',0,1],['sync.failed',12,14],['backup.failed',7,3],['print.failed',30,6],['sync.conflict',24,2]].forEach(([code,i,count],k)=>run('INSERT INTO app_problems VALUES(?,?,?,?,?,?,?,?)',ids[i],first[i],code,k%2?'1.5.0':'1.6.0',k%2?'windows':'android',count,t-(9+k)*DAY,t-(k*9+2)*3600000));
 run('INSERT INTO law_rules(id,country,name,value,starts,source,note,created,created_by) VALUES(?,?,?,?,?,?,?,?,?)',randomUUID(),'IN','clothes.limit','300000',isoDay(t+98*DAY),'https://example.com/notification','Made-up example',t-DAY,owner.email);
 run('INSERT INTO recalls(id,product,maker,batches,reason,url,country,created,created_by) VALUES(?,?,?,?,?,?,?,?,?)',randomUUID(),'Demo cough syrup 100 ml','Example Labs','["DX1204","DX1205"]','Made-up example: failed a quality test','','IN',t-3*DAY,owner.email);
 saveToolPlans(db,{pay:'business',points:'pro'},{keep:true,by:owner.email,now:t-20*DAY});
 for(let i=0;i<5;i++)run('INSERT INTO admin_access(actor_id,actor_email,what,target_id,at) VALUES(?,?,?,?,?)',support.id,support.email,i%2?'request':'account',ids[i*3],t-(i*4+1)*3600000);
 db.exec('COMMIT');
 return {password,owner};
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify, createHmac } from 'node:crypto';
import { createBillingServer } from './server.mjs';
import { playEntitlement, razorSubscriptionEntitlement, razorLifetimeEntitlement, verifyWebhook } from './providers.mjs';

test('provider verification requires owned, active, paid, matching product',()=>{
 const now=Date.now(), account='account', product='pro_monthly';
 const play={subscriptionState:'SUBSCRIPTION_STATE_ACTIVE',externalAccountIdentifiers:{obfuscatedExternalAccountId:account},lineItems:[{productId:product,expiryTime:new Date(now+600000).toISOString()}]};
 assert.equal(playEntitlement(play,account,product,now).active,true);
 assert.throws(()=>playEntitlement(play,'other',product,now));
 assert.throws(()=>playEntitlement({...play,testPurchase:{}},account,product,now));
 assert.equal(playEntitlement({...play,subscriptionState:'SUBSCRIPTION_STATE_EXPIRED'},account,product,now).active,false);
 const rz={plan_id:'plan_real',status:'active',paid_count:1,quantity:1,current_end:Math.floor(now/1000)+10};
 assert.equal(razorSubscriptionEntitlement(rz,'plan_real',now).active,true);
 assert.equal(razorSubscriptionEntitlement({...rz,paid_count:0},'plan_real',now).active,false);
 assert.throws(()=>razorSubscriptionEntitlement(rz,'other',now));
 const payLink={reference_id:'ref',currency:'INR',amount:499900,amount_paid:499900,status:'paid'};
 const pay={status:'captured',currency:'INR',amount:499900,amount_refunded:0};
 assert.equal(razorLifetimeEntitlement(payLink,{checkout_id:'ref'},[pay]).active,true);
 assert.equal(razorLifetimeEntitlement(payLink,{checkout_id:'ref'},[{...pay,amount_refunded:1}]).active,false);
 const raw=Buffer.from('{"event":"x"}'),sig=createHmac('sha256','secret').update(raw).digest('hex');
 assert.equal(verifyWebhook(raw,sig,'secret'),true);assert.equal(verifyWebhook(Buffer.from('{}'),sig,'secret'),false);
});

test('account, secure activation, replay protection, encrypted backup transfer, revocation, expiry',async()=>{
 let time=Date.now(), paid=false, razorN=0;
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const mock={mode:'test',hasGoogle:true,hasRazor:true,supported:(p,c)=>c==='IN',
   createCheckout:async()=>({id:'sub_'+ ++razorN,url:'https://rzp.io/i/test'}),
   verifyCheckout:async()=>({active:paid,expiry:time+30*86400000}),cancelCheckout:async()=>({}),
   verifyPlay:async(token,account,product)=>{assert.ok(token);return {active:paid,expiry:time+30*86400000};}};
 const env={RAZORPAY_WEBHOOK_SECRET:'secret'};
 const {server,db}=createBillingServer({privateKey,payments:mock,env,now:()=>time});
 await new Promise((ok,bad)=>{server.once('error',bad);server.listen(0,'127.0.0.1',ok);});
 const base=`http://127.0.0.1:${server.address().port}`;
 async function req(method,path,body,session,headers={}){const raw=Buffer.isBuffer(body);const r=await fetch(base+path,{method,headers:{...(session?{authorization:'Bearer '+session}:{}),...(body?{'content-type':raw?'application/octet-stream':'application/json'}:{}),...headers},...(body?{body:raw?body:JSON.stringify(body)}:{})});return {status:r.status,data:r.headers.get('content-type').includes('json')?await r.json():Buffer.from(await r.arrayBuffer())};}
 const business={email:'test@example.com',password:'password-long-123',business:'Shop',country:'IN',deviceId:'windows-device-123456',platform:'windows'};
 try{
  const reg=await req('POST','/v1/register',business);assert.equal(reg.status,200);assert.equal(reg.data.tier,'free');const s=reg.data.session,a=reg.data.account.id;
  assert.equal((await req('POST','/v1/login',{...business,password:'incorrect-pw'},null)).status,401);
  assert.equal((await req('GET','/v1/me',null,'fake')).status,401);
  const pending=await req('POST','/v1/windows/checkout',{product:'pro_monthly'},s);assert.equal(pending.status,200);
  const again=await req('POST','/v1/windows/checkout',{product:'pro_monthly'},s);assert.equal(again.data.id,pending.data.id);assert.equal(razorN,1);
  assert.equal((await req('GET','/v1/me',null,s)).data.tier,'free');
  assert.equal((await req('POST','/v1/backups',Buffer.alloc(100),s)).status,403);
  const raw=Buffer.from(JSON.stringify({payload:{subscription:{entity:{id:'sub_1'}}}}));
  assert.equal((await req('POST','/webhooks/razorpay',raw,null,{'x-razorpay-signature':'0'.repeat(64)})).status,401);
  paid=true;const signature=createHmac('sha256','secret').update(raw).digest('hex');
  assert.equal((await req('POST','/webhooks/razorpay',raw,null,{'x-razorpay-signature':signature,'x-razorpay-event-id':'event1'})).status,200);
  const current=await req('GET','/v1/me',null,s);assert.equal(current.data.tier,'pro');
  const [payload,sig]=current.data.licence.split('.');assert.equal(verify(null,Buffer.from(payload,'base64url'),publicKey,Buffer.from(sig,'base64url')),true);const licence=JSON.parse(Buffer.from(payload,'base64url'));assert.equal(licence.d,business.deviceId);assert.equal(licence.a,a);assert.equal(Date.parse(licence.e),time+7*86400000);
  assert.equal((await req('POST','/v1/backups',Buffer.alloc(100),s)).status,400);
  const snapshot=Buffer.concat([Buffer.from('SBK1'),Buffer.from([1]),Buffer.alloc(90,7)]);const upload=await req('POST','/v1/backups',snapshot,s);assert.equal(upload.status,201);
  const other=await req('POST','/v1/login',{...business,deviceId:'android-device-123456',platform:'android'});assert.equal(other.status,200);assert.equal(other.data.tier,'pro');
  assert.deepEqual((await req('GET','/v1/backups/'+upload.data.id,null,other.data.session)).data,snapshot);
  assert.equal((await req('POST','/v1/windows/checkout',{product:'business_yearly'},other.data.session)).status,403);
  const third=await req('POST','/v1/login',{...business,deviceId:'third-device-123456',platform:'windows'});assert.equal(third.status,409);
  const outsider=await req('POST','/v1/register',{...business,email:'other@example.com',deviceId:'other-device-123456',platform:'android'});assert.equal(outsider.status,200);
  assert.equal((await req('GET','/v1/backups/'+upload.data.id,null,outsider.data.session)).status,404);
  assert.equal((await req('POST','/v1/play/verify',{product:'pro_yearly',token:'receipt-token-123'},other.data.session)).status,200);
  assert.equal((await req('POST','/v1/play/verify',{product:'pro_yearly',token:'receipt-token-123'},outsider.data.session)).status,409);
  assert.equal((await req('POST','/v1/devices/revoke',{id:'android-device-123456'},s)).status,200);
  assert.equal((await req('GET','/v1/me',null,other.data.session)).status,401);
  paid=false;time+=8*86400000;
  assert.equal((await req('GET','/v1/me',null,s)).data.tier,'free');
  assert.deepEqual((await req('GET','/v1/backups/'+upload.data.id,null,s)).data,snapshot);
  assert.equal((await req('POST','/v1/backups',snapshot,s)).status,403);
 }finally{await new Promise(ok=>server.close(ok));db.close();}
});

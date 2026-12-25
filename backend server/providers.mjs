import { createHmac, createSign, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const catalog = Object.freeze({
  pro_monthly: { tier:'pro', period:'monthly', amount:14900, env:'RAZORPAY_PRO_MONTHLY_PLAN' },
  pro_yearly: { tier:'pro', period:'yearly', amount:149900, env:'RAZORPAY_PRO_YEARLY_PLAN' },
  business_monthly: { tier:'business', period:'monthly', amount:29900, env:'RAZORPAY_BUSINESS_MONTHLY_PLAN' },
  business_yearly: { tier:'business', period:'yearly', amount:299900, env:'RAZORPAY_BUSINESS_YEARLY_PLAN' },
  lifetime_pc: { tier:'pro', period:'lifetime', amount:499900 },
});
export const playProducts = Object.keys(catalog).filter(p => p !== 'lifetime_pc');
export class ProviderError extends Error { constructor(message, status=503){super(message);this.status=status;} }
export function verifyWebhook(raw, signature, secret) {
  if (!secret || !/^[a-f0-9]{64}$/i.test(signature || '')) return false;
  return timingSafeEqual(Buffer.from(signature,'hex'),createHmac('sha256',secret).update(raw).digest());
}
const seconds = (x) => Number.isFinite(Number(x)) ? Number(x)*1000 : 0;
export function playEntitlement(info, accountId, productId, now=Date.now(), allowTest=false) {
  if (!playProducts.includes(productId) || info.externalAccountIdentifiers?.obfuscatedExternalAccountId !== accountId) throw new ProviderError('Purchase is not linked to this business account.',403);
  if (info.testPurchase && !allowTest) throw new ProviderError('Test purchase is not valid in live mode.',403);
  const active = ['SUBSCRIPTION_STATE_ACTIVE','SUBSCRIPTION_STATE_IN_GRACE_PERIOD','SUBSCRIPTION_STATE_CANCELED'].includes(info.subscriptionState);
  const line = (info.lineItems || []).filter(x=>x.productId===productId).sort((a,b)=>Date.parse(b.expiryTime)-Date.parse(a.expiryTime))[0];
  if (!line) throw new ProviderError('Product does not match the verified subscription.',400);
  const expiry=Date.parse(line.expiryTime);
  return { active:active && Number.isFinite(expiry) && expiry>now, expiry:Number.isFinite(expiry)?expiry:0 };
}
export function razorSubscriptionEntitlement(info, planId, now=Date.now(), { refunded=false, disputed=false }={}) {
  if (info.plan_id !== planId || info.quantity !== 1) throw new ProviderError('Payment plan does not match.',400);
  const expiry=seconds(info.current_end);
  const active=['active','cancelled','completed'].includes(info.status) && Number(info.paid_count)>0 && expiry>now && !refunded && !disputed;
  return {active,expiry,canceled:info.status==='cancelled'||info.status==='completed',pending:['created','authenticated','pending'].includes(info.status)||(info.status==='active'&&Number(info.paid_count)===0)};
}
export function razorLifetimeEntitlement(info, row, payments) {
  const valid = info.reference_id===row.checkout_id && info.currency==='INR' && info.amount===catalog.lifetime_pc.amount && info.status==='paid' && info.amount_paid===catalog.lifetime_pc.amount;
  // Do not honor refunded or partially captured links.
  const captured=payments.filter(p=>p.status==='captured' && p.currency==='INR' && Number(p.amount_refunded || 0)===0).reduce((n,p)=>n+Number(p.amount),0);
  return {active:valid && captured===catalog.lifetime_pc.amount,expiry:Date.UTC(2099,11,31),pending:['created','partially_paid'].includes(info.status)};
}
export function providers(env=process.env, fetcher=fetch) {
  const hasRazor = !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_WEBHOOK_SECRET && (env.PAYMENT_MODE==='live'?env.RAZORPAY_KEY_ID.startsWith('rzp_live_'):env.RAZORPAY_KEY_ID.startsWith('rzp_test_')));
  const hasGoogle=!!env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH;
  const api = async (url, options={}) => {
    let r;
    try { r=await fetcher(url,{...options,redirect:'error',signal:AbortSignal.timeout(15000)}); } catch {throw new ProviderError('Payment provider is not reachable. Try again.');}
    if (!r.ok) throw new ProviderError('Payment provider did not accept the request. Check configuration or try again.', r.status===404?404:503);
    return r.json();
  };
  const razor=(resource,method='GET',body)=>{
    if (!hasRazor) throw new ProviderError('Windows payment provider has not been configured.');
    return api('https://api.razorpay.com/v1/'+resource,{method,headers:{authorization:'Basic '+Buffer.from(env.RAZORPAY_KEY_ID+':'+env.RAZORPAY_KEY_SECRET).toString('base64'),'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  };
  let googleAccess,googleUntil=0;
  async function accessToken(){
    if (!hasGoogle) throw new ProviderError('Google Play verification has not been configured.');
    if (googleAccess && googleUntil>Date.now()+60000) return googleAccess;
    const key=JSON.parse(readFileSync(env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH,'utf8'));
    const b=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
    const now=Math.floor(Date.now()/1000);
    const jwt=b({alg:'RS256',typ:'JWT'})+'.'+b({iss:key.client_email,scope:'https://www.googleapis.com/auth/androidpublisher',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600});
    const signature=createSign('RSA-SHA256').update(jwt).sign(key.private_key).toString('base64url');
    const response=await api('https://oauth2.googleapis.com/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:jwt+'.'+signature})});
    googleAccess=response.access_token; googleUntil=Date.now()+Number(response.expires_in)*1000;return googleAccess;
  }
  const supported=(product,country)=>country==='IN' && hasRazor && (product==='lifetime_pc'||!!env[catalog[product]?.env]);
  return {
    hasGoogle, hasRazor, mode:env.PAYMENT_MODE==='live'?'live':'test', supported,
    async createCheckout(product, account, checkoutId){
      if (!supported(product,account.country)) throw new ProviderError('This checkout is not available for your country or plan.');
      if(product==='lifetime_pc') {
        const result=await razor('payment_links','POST',{amount:catalog[product].amount,currency:'INR',accept_partial:false,reference_id:checkoutId,description:'Shop Billing PC lifetime licence',notify:{sms:false,email:false},notes:{account_id:account.id}});
        return {id:result.id,url:result.short_url};
      }
      const planId=env[catalog[product].env];
      const plan=await razor('plans/'+encodeURIComponent(planId));
      if(plan.item?.amount!==catalog[product].amount || plan.item?.currency!=='INR' || plan.interval!==1 || plan.period!==(catalog[product].period==='monthly'?'monthly':'yearly')) throw new ProviderError('Configured Razorpay pricing does not match the plan.');
      const result=await razor('subscriptions','POST',{plan_id:planId,total_count:catalog[product].period==='monthly'?60:5,quantity:1,customer_notify:false,notes:{account_id:account.id,checkout_id:checkoutId}});
      return {id:result.id,url:result.short_url};
    },
    async verifyCheckout(row){
      if(row.product==='lifetime_pc') {
        const info=await razor('payment_links/'+encodeURIComponent(row.provider_id));
        const payments=await Promise.all((info.payments||[]).map(p=>razor('payments/'+encodeURIComponent(p.payment_id))));
        return razorLifetimeEntitlement(info,row,payments);
      }
      const info=await razor('subscriptions/'+encodeURIComponent(row.provider_id));
      let refunded=false, disputed=false;
      if(['active','cancelled','completed'].includes(info.status) && Number(info.paid_count)>0){
        const inv=await razor('invoices?subscription_id='+encodeURIComponent(row.provider_id)+'&count=5');
        const cycleStart=seconds(info.current_start);
        const latest=(inv.items||[]).filter(i=>i.payment_id && (!cycleStart || seconds(i.billing_end)>=cycleStart || seconds(i.paid_at)>=cycleStart)).sort((a,b)=>Number(b.issued_at||b.created_at||0)-Number(a.issued_at||a.created_at||0))[0];
        if(latest?.payment_id){
          const p=await razor('payments/'+encodeURIComponent(latest.payment_id));
          refunded=p.status==='refunded' || (Number(p.amount)>0 && Number(p.amount_refunded||0)>=Number(p.amount));
          disputed=Boolean(p.disputed || p.status==='disputed');
        }
      }
      return razorSubscriptionEntitlement(info,env[catalog[row.product].env],Date.now(),{refunded,disputed});
    },
    async cancelCheckout(row){ if (row.product==='lifetime_pc') {if(row.status!=='pending')throw new ProviderError('Lifetime licence is not recurring.',400);return razor('payment_links/'+encodeURIComponent(row.provider_id)+'/cancel','POST',{});} return razor('subscriptions/'+encodeURIComponent(row.provider_id)+'/cancel','POST',{cancel_at_cycle_end:row.status==='pending'?0:1}); },
    async verifyPlay(token,accountId,product){
      const bearer=await accessToken();
      const packageName=env.GOOGLE_PLAY_PACKAGE || 'com.qarehub.shopbilling';
      const info=await api('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/'+encodeURIComponent(packageName)+'/purchases/subscriptionsv2/tokens/'+encodeURIComponent(token),{headers:{authorization:'Bearer '+bearer}});
      return playEntitlement(info,accountId,product,Date.now(),env.PAYMENT_MODE!=='live');
    },
  };
}


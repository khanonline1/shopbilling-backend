// Shared building blocks. All page text goes through html`...`, which escapes
// every value unless it was itself built with html`...`.
class Safe{constructor(s){this.s=s}toString(){return this.s}}
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const put=v=>v instanceof Safe?v.s:Array.isArray(v)?v.map(put).join(''):v===false||v==null?'':esc(v);
export const html=(parts,...values)=>new Safe(parts.reduce((out,p,i)=>out+p+(i<values.length?put(values[i]):''),''));
export const $=(s,root=document)=>root.querySelector(s);
export const $$=(s,root=document)=>[...root.querySelectorAll(s)];

export const state={user:null,demo:false,names:null};
export const isOwner=()=>state.user?.role==='owner';

export const num=v=>Number(v||0).toLocaleString('en-IN');
export const money=(paise,digits=0)=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:digits}).format((paise||0)/100);
export const compactMoney=paise=>Math.abs(paise)>=10000000?new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',notation:'compact',maximumFractionDigits:1}).format(paise/100):money(paise);
export const date=v=>v?new Date(v).toLocaleDateString(undefined,{day:'2-digit',month:'short',year:'numeric'}):'—';
export const stamp=v=>v?new Date(v).toLocaleString(undefined,{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}):'—';
export function ago(v){if(!v)return 'Never';const s=(Date.now()-v)/1000;for(const [size,unit] of [[86400*30,'month'],[86400,'day'],[3600,'hour'],[60,'minute']])if(s>=size){const n=Math.floor(s/size);return n+' '+unit+(n>1?'s':'')+' ago'}return 'Just now'}
export const bytes=v=>v>1073741824?(v/1073741824).toFixed(1)+' GB':v>1048576?(v/1048576).toFixed(1)+' MB':Math.max(v?1:0,Math.round(v/1024))+' KB';
const words={how_to:'How to',play:'Google Play',razorpay:'Razorpay',android:'Android',windows:'Windows',ios:'iOS',lifetime_pc:'Lifetime PC',offline_pc:'Offline PC',vip:'VIP',web:'Web shop',shop:'Order page',purchase:'Purchase order',bill:'Bill'};
export const pretty=v=>words[v]||String(v||'').replace(/[_.]/g,' ').replace(/^./,c=>c.toUpperCase());
let regions;try{regions=new Intl.DisplayNames(undefined,{type:'region'})}catch{}
export const country=v=>{try{return regions?.of(v)||v}catch{return v}};

const paths={
 overview:'M3 13h8V3H3zm10 8h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z',accounts:'M3 21V8l9-5 9 5v13M9 21v-7h6v7',devices:'M4 5h16v10H4zM2 19h20M9 15v4M15 15v4',subscriptions:'M3 6h18v12H3zM3 10h18M7 15h4',payments:'M6 4h12M6 8h12M14 20 7 13h3a4 4 0 0 0 0-9',
 revenue:'M4 20V10M10 20V4M16 20v-7M21 20H3',tickets:'M4 5h16v11H9l-5 4z',announcements:'M4 10v4h3l8 5V5L7 10zM18 9a4 4 0 0 1 0 6',promos:'M4 4h8l8 8-8 8-8-8zM8 8h.01',grants:'M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7zM9 12l2 2 4-4',offline:'M14 7a4 4 0 1 1-3.5 6L4 19.500V21h3v-2h2v-2h2l1-1.500',licenceEvents:'M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7zM12 8v4M12 16h.01',
 shops:'M4 10V6l1-3h14l1 3v4M4 10a2.700 2.700 0 0 0 5.300 0 2.700 2.700 0 0 0 5.400 0A2.700 2.700 0 0 0 20 10M5 13v8h14v-8M10 21v-5h4v5',tools:'M14.500 6a4 4 0 0 0-5.200 5.200L3.500 17a2.100 2.100 0 0 0 3 3l5.800-5.800A4 4 0 0 0 17.500 9l-2.500 2.500-2.500-2.500z',rules:'M12 3v18M7 21h10M5 7h14M5 7l-3 7a3.200 3.200 0 0 0 6 0zM19 7l-3 7a3.200 3.200 0 0 0 6 0z',recalls:'M9 3h6M10 3v5l-5 9a2.700 2.700 0 0 0 2.400 4h9.200a2.700 2.700 0 0 0 2.400-4l-5-9V3M12 12v3M12 18h.01',sync:'M20 11a8 8 0 0 0-14.500-3.500M5 3v5h5M4 13a8 8 0 0 0 14.500 3.500M19 21v-5h-5',pages:'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',problems:'M12 4 2.500 20h19zM12 10v4M12 17h.01',access:'M2 12s3.500-7 10-7 10 7 10 7-3.500 7-10 7-10-7-10-7zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
 policy:'M4 7h10M18 7h2M4 17h2M10 17h10M14 5v4M8 15v4',settings:'M7 3h10v18H7zM11 18h2',system:'M3 12h4l3-8 4 16 3-8h4',team:'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21a7 7 0 0 1 14 0M17 4a4 4 0 0 1 0 7M19 14a7 7 0 0 1 3 7',audit:'M6 3h9l4 4v14H6zM9 12h7M9 16h7M9 8h3',
 search:'M10.500 17a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13zM20 20l-4.800-4.800',menu:'M4 6h16M4 12h16M4 18h16',close:'M6 6l12 12M18 6 6 18',back:'M15 5l-7 7 7 7',theme:'M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z',refresh:'M20 11a8 8 0 1 0-2 6M20 5v6h-6',user:'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',alert:'M12 4 2.500 20h19zM12 10v4M12 17h.01',info:'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01',check:'M5 12l5 5L19 7',
 sun:'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M4.900 4.900l1.400 1.400M17.700 17.700l1.400 1.400M2 12h2M20 12h2M4.900 19.100l1.400-1.400M17.700 6.300l1.400-1.400',down:'M6 9l6 6 6-6',next:'M9 5l7 7-7 7',up:'M12 19V5M6 11l6-6 6 6',fall:'M12 5v14M6 13l6 6 6-6',plus:'M12 5v14M5 12h14',download:'M12 4v11M7 11l5 5 5-5M5 20h14',eye:'M2 12s3.500-7 10-7 10 7 10 7-3.500 7-10 7-10-7-10-7zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',signout:'M10 4H5v16h5M15 8l4 4-4 4M19 12H9',receipt:'M5 3h14v18l-3.500-2-3.500 2-3.500-2L5 21zM9 8h6M9 12h6',copy:'M9 9h11v11H9zM5 15H4V4h11v1',inbox:'M4 13l3-8h10l3 8v6H4zM4 13h5l1 2h4l1-2h5',android:'M7 3h10v18H7zM11 18h2',ios:'M7 3h10v18H7zM11 18h2',windows:'M4 5h16v10H4zM8 19h8M12 15v4',calendar:'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',cloud:'M7 18a4 4 0 0 1-.500-8A6 6 0 0 1 18 9a4.500 4.500 0 0 1 0 9z',database:'M12 9c4 0 7-1.300 7-3s-3-3-7-3-7 1.300-7 3 3 3 7 3zM5 6v12c0 1.700 3 3 7 3s7-1.300 7-3V6M5 12c0 1.700 3 3 7 3s7-1.300 7-3',edit:'M4 20h4L19 9l-4-4L4 16zM13 7l4 4'};
export const icon=name=>new Safe('<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+(paths[name]||paths.info)+'"/></svg>');

/** Icon tile. tone: good, warning, critical, info or empty for grey. */
export const chip=(name,tone='')=>html`<span class="chip ${tone}">${icon(name)}</span>`;
export const initials=name=>{const w=String(name||'?').replace(/[^\p{L}\p{N} ]/gu,' ').trim().split(/\s+/);return ((w[0]?.[0]||'?')+(w.length>1&&/\p{L}/u.test(w[1][0])?w[1][0]:'')).toUpperCase()};
export const avatar=(name,cls='')=>html`<span class="avatar ${cls}" aria-hidden="true">${initials(name)}</span>`;

const tones={verified:'good',active:'good',enabled:'good',valid:'good',captured:'good',registered:'good',resolved:'good',running:'good',pending:'warn',stale:'warn',waiting:'info',paused:'warn',revoked:'warn',expired:'mute',ended:'mute',stopped:'mute',scheduled:'info',inactive:'mute',blocked:'bad',refunded:'bad',disabled:'bad',retired:'mute',open:'warn',urgent:'bad',high:'warn',normal:'mute',low:'mute',critical:'bad',warning:'warn',info:'info',business:'plan2',pro:'plan1',free:'mute',deleted:'bad'};
// States get a dot; plans, priorities and importance do not.
const plain=new Set(['free','pro','business','normal','low','high','urgent','info','warning','critical']);
export const badge=(value,tone,label)=>html`<span class="badge ${tone||tones[value]||'mute'}${plain.has(value)?'':' state'}">${label||pretty(value)}</span>`;
export const button=(label,act,{id='',cls='',iconName}={})=>html`<button type="button" class="${cls}" data-act="${act}" data-id="${id}">${iconName?icon(iconName):''}${label}</button>`;
export const head=(title,text,actions='')=>html`<header class="page-head"><div><h1>${title}</h1><p>${text}</p></div><div class="actions">${actions}</div></header>`;
export const panel=(title,sub,body,actions='')=>html`<section class="panel"><div class="panel-head"><div><h2>${title}</h2>${sub?html`<p>${sub}</p>`:''}</div><div class="actions">${actions}</div></div>${body}</section>`;
export const empty=(text,name='inbox')=>html`<p class="empty">${icon(name)}<span>${text}</span></p>`;
/** Headline number. href makes the card a link; change is the difference from the period before. */
export const kpi=(label,value,note,{href,iconName,tone='good',change}={})=>{
 const inner=html`<span>${label}</span>${iconName?chip(iconName,tone):''}<strong>${value}${change?html`<em class="change${change<0?' down':''}">${icon(change<0?'fall':'up')}${num(Math.abs(change))}</em>`:''}</strong><small>${note}</small>`;
 return href?html`<a class="kpi" href="${href}">${inner}</a>`:html`<div class="kpi">${inner}</div>`;
};
export const alertBox=(level,title,text='')=>html`<div class="alert ${level}">${chip(level==='good'?'check':level==='info'?'info':'alert',level)}<div><b>${title}</b>${text?html`<span>${text}</span>`:''}</div></div>`;
export const rows=(list,render,none)=>list.length?html`<div class="rows">${list.map(render)}</div>`:html`<p class="nothing">${none}</p>`;

export class ApiError extends Error{constructor(message,status){super(message);this.status=status}}
let onSignedOut=()=>{};export const whenSignedOut=f=>{onSignedOut=f};
const csrf=()=>document.cookie.split(';').map(x=>x.trim()).find(x=>/^(__Host-)?sbcsrf=/.test(x))?.split('=')[1]||'';
export async function api(path,body){
 let res;try{res=await fetch('/api/'+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf()},body:JSON.stringify(body)})}catch{throw new ApiError('Could not reach the admin server. Check that it is running.',0)}
 const data=await res.json().catch(()=>({}));
 if(!res.ok){if(res.status===401&&!path.startsWith('login')&&path!=='me')onSignedOut();throw new ApiError(data.error||'Request failed.',res.status)}
 return data;
}

let timer;
export function toast(message,bad=false){const t=$('#toast');t.textContent=message;t.className=bad?'bad':'';t.hidden=false;clearTimeout(timer);timer=setTimeout(()=>{t.hidden=true},bad?7000:4000)}

export function modal(title,body){$('#dialog-title').textContent=title;$('#dialog-body').innerHTML=put(body);const d=$('#dialog');if(!d.open)d.showModal();return $('#dialog-body')}
export const closeModal=()=>$('#dialog').open&&$('#dialog').close();

export function field({name,label,type='text',value='',hint='',options,required=true,wide=false,rows:lines,...attrs}){
 const extra=Object.entries(attrs).map(([k,v])=>html` ${k}="${v}"`),req=required?html` required`:'';
 const control=options?html`<select name="${name}"${extra}>${options.map(([v,l])=>html`<option value="${v}"${String(v)===String(value)?html` selected`:''}>${l}</option>`)}</select>`
  :type==='textarea'?html`<textarea name="${name}" rows="${lines||3}"${req}${extra}>${value}</textarea>`
  :html`<input name="${name}" type="${type}" value="${value}"${req}${extra}>`;
 return html`<label class="${wide?'wide':''}"><span>${label}${!required&&!options?html`<em> (optional)</em>`:''}</span>${control}${hint?html`<small>${hint}</small>`:''}</label>`;
}
export const reasonField=()=>field({name:'reason',label:'Reason',type:'textarea',rows:2,minlength:5,maxlength:500,wide:true,hint:'Saved in the audit log.'});

/** Opens a form in a dialog. send(values) does the work; done(result) may replace the default close. */
export function formModal({title,notice,fields=[],submit='Save',danger=false,send,done}){
 const body=modal(title,html`<form class="form">${notice?html`<p class="notice wide">${notice}</p>`:''}${fields}<div class="actions end wide"><button type="button" data-close>Cancel</button><button type="submit" class="${danger?'danger solid':'primary'}">${submit}</button></div></form>`);
 bindForm($('form',body),send,result=>{if(done)done(result);else{closeModal();toast('Saved.')}});
}
export function bindForm(form,send,done){
 form.onsubmit=async e=>{e.preventDefault();const b=$('button[type=submit]',form);b.disabled=true;$('.form-error',form)?.remove();
  try{done(await send(Object.fromEntries(new FormData(form))))}
  catch(err){const p=document.createElement('p');p.className='form-error wide';p.setAttribute('role','alert');p.textContent=err.message;b.parentElement.before(p)}
  finally{b.disabled=false}};
}
export function secretModal(title,notice,value,label='Copy'){
 const body=modal(title,html`<p class="notice">${notice}</p><textarea class="code" readonly rows="4">${value}</textarea><div class="actions end"><button type="button" class="primary" data-copy>${label}</button><button type="button" data-close>Done</button></div>`);
 $('[data-copy]',body).onclick=async()=>{try{await navigator.clipboard.writeText(value);toast('Copied. Send it through a private channel.')}catch{$('textarea',body).select();toast('Press Ctrl+C to copy.',true)}};
}
export const go=hash=>{if(location.hash===hash)window.dispatchEvent(new HashChangeEvent('hashchange'));else location.hash=hash};
export const link=(route,filters={})=>'#/'+route+(Object.keys(filters).length?'?'+new URLSearchParams(filters):'');

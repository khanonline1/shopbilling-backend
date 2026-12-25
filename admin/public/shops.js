// What kind of shops there are, which tools belong to which plan, and the limits
// the law sets, each with the day it starts.
import {html,$,$$,api,state,isOwner,num,stamp,badge,button,head,panel,empty,rows,icon,kpi,alertBox,field,reasonField,formModal,toast,closeModal,go,link} from './core.js';
import {bars} from './charts.js';
const reload=()=>go(location.hash),done=m=>()=>{closeModal();toast(m);reload()};
export const tradeName=t=>state.names?.trades[t]||t;
export const modeName=m=>m?state.names?.modes[m]||m:'Simple app';
export const tradesOf=(list,none='—')=>list?list.split(',').map(tradeName).join(', '):none;

export async function shops(){
 const d=await api('shops'),staff=state.user.role!=='analyst',share=(a,b)=>b?Math.round(a/b*100)+'%':'0%';
 return {body:html`${head('Trades and tools','What kind of shops use the apps, how they sell and what they work with.',isOwner()?html`<a class="button primary" href="#/tools">${icon('policy')}Tools in plans</a>`:'')}
 <div class="kpis">${kpi('Shops',num(d.total),'From '+num(d.accounts)+(d.accounts===1?' account':' accounts')+'. One account can have several.',{iconName:'accounts'})}${kpi('With the full set of tools',num(d.advanced),share(d.advanced,d.total)+' chose retail, wholesale or both',{iconName:'check'})}${kpi('Different trades',num(d.trades.length),'Of '+num(Object.keys(state.names?.trades||{}).length)+' the apps know',{iconName:'overview'})}</div>
 <section class="panel flush"><div class="panel-head pad"><div><h2>Trades</h2><p>Simple app: the shop did not choose how it sells.</p></div></div><div class="table-wrap cards-on-phone"><table><thead><tr><th scope="col">Trade</th>${['Shops','Retail','Wholesale','Both','Simple app'].map(x=>html`<th scope="col" class="num">${x}</th>`)}</tr></thead><tbody>${d.trades.length?d.trades.map(t=>html`<tr><td class="first">${staff?html`<a class="strong" href="${link('accounts',{trade:t.trade})}">${t.label}</a>`:html`<b class="strong">${t.label}</b>`}</td>${[['Shops',t.total],['Retail',t.retail],['Wholesale',t.wholesale],['Both',t.both],['Simple app',t.simple]].map(([l,v])=>html`<td class="num" data-label="${l}">${v?num(v):'—'}</td>`)}</tr>`):html`<tr><td class="none" colspan="6">${empty('No shop has reported its trade yet. Apps from version 1.6 do it after sign-in.')}</td></tr>`}</tbody></table></div></section>
 ${panel('Tools in use','Out of '+num(d.advanced)+(d.advanced===1?' shop':' shops')+' with the full set of tools.',bars(d.tools.filter(t=>t.used).map(t=>({label:t.label,value:t.used})),{none:'No shop uses these tools yet.'}))}
 <p class="foot">Shops report only their trade, how they sell and which tools are on. Sales, customers and stock are never sent.</p>`};
}

export async function tools(){
 const d=await api('shops'),list=[...d.tools].sort((a,b)=>a.label.localeCompare(b.label)),start=Object.fromEntries(list.map(t=>[t.tool,t.tier]));
 return {body:html`${head('Tools in plans','Which tools are free and which need a plan. Billing, stock, GST and saved records always stay free.')}
 <p class="notice">A tool that needs a plan can no longer be opened without it. What was entered with it stays in the shop’s books and on its bills.</p>
 <form id="tools"><section class="panel flush"><div class="table-wrap cards-on-phone"><table><thead><tr><th scope="col">Tool</th><th scope="col" class="num">Shops using it</th><th scope="col">Plan</th><th scope="col" class="num">Keep it for free</th></tr></thead><tbody>${list.map(t=>html`<tr><td class="first"><b class="strong">${t.label}</b></td><td class="num" data-label="Shops using it">${num(t.used)}</td><td data-label="Plan"><select name="${t.tool}" aria-label="Plan for ${t.label}">${[['free','Free'],['pro','Pro and Business'],['business','Business only']].map(([v,l])=>html`<option value="${v}"${v===t.tier?html` selected`:''}>${l}</option>`)}</select></td><td class="num" data-label="Keep it for free">${t.keepers?num(t.keepers):'—'}</td></tr>`)}</tbody></table></div></section>
 <section class="panel"><div class="panel-head"><div><h2>Save changes</h2><p id="changes">Nothing changed yet.</p></div></div><div class="form"><label class="check wide"><input type="checkbox" name="keep" checked><span>Shops that use a tool now keep it for free. Shops without an account cannot be recognised.</span></label>${reasonField()}<div class="actions end wide"><button type="submit" class="primary" disabled>Save plans</button></div></div></section></form>`,
 mount(root){
  const f=$('#tools',root),b=$('button[type=submit]',f),changed=()=>$$('select',f).filter(s=>s.value!==start[s.name]);
  $$('select',f).forEach(s=>{s.onchange=()=>{const c=changed();b.disabled=!c.length;$('#changes',f).textContent=c.length?c.map(x=>list.find(t=>t.tool===x.name).label+': '+x.selectedOptions[0].text).join(', '):'Nothing changed yet.'}});
  f.onsubmit=async e=>{e.preventDefault();b.disabled=true;try{await api('tools/save',{plans:Object.fromEntries(changed().map(s=>[s.name,s.value])),keep:f.keep.checked,reason:f.reason.value});toast('Plans saved. Apps follow within an hour.');reload()}catch(err){toast(err.message,true);b.disabled=false}};
 }};
}

// -------------------------------------------------------------- tax and law
// A day is a day everywhere, whatever the time zone of the reader.
const day=v=>new Date(v+'T00:00:00Z').toLocaleDateString(undefined,{day:'2-digit',month:'short',year:'numeric',timeZone:'UTC'});
const inr=v=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2,minimumFractionDigits:0}).format(v/100),pc=v=>Number(v)/100+'%';
const shown=(unit,v)=>unit==='paise'?inr(v):unit==='rate'?pc(v):unit==='rates'?String(v).split(',').map(pc).join(', '):num(v)+' days';
const typed=(unit,v)=>unit==='days'?v:String(v).split(',').map(x=>Number(x)/100).join(', ');
const raw=(unit,v)=>unit==='days'?v.trim():v.split(',').map(x=>{const t=x.trim().replace(/%$/,'');if(!/^\d+(?:\.\d+)?$/.test(t))return '?';const n=Math.round(Number(t)*100);return Number.isFinite(n)?n:'?'}).join(',');
export async function rules(){
 const {rows:all}=await api('rules?size=100'),known=state.names.rules,today=new Date().toISOString().slice(0,10),live=all.filter(r=>r.active&&r.country==='IN');
 const now=n=>live.filter(r=>r.name===n&&r.starts<=today).sort((a,b)=>b.starts.localeCompare(a.starts))[0],next=n=>live.filter(r=>r.name===n&&r.starts>today).sort((a,b)=>a.starts.localeCompare(b.starts))[0];
 const names=Object.keys(known),publish=name=>{const k=known[name];formModal({title:k.label,notice:'Bills dated before the first day keep the old value. '+({paise:'Enter rupees.',rate:'Enter percent.',rates:'Enter percent, with commas between them. The app shows them in this order.',days:'Enter days.'}[k.unit]),fields:[field({name:'value',label:'New value',value:typed(k.unit,now(name)?.value??k.usual),wide:k.unit==='rates'}),field({name:'starts',label:'First day',type:'date',value:today}),field({name:'source',label:'Link to the notification',type:'url',required:false,placeholder:'https://',wide:true}),field({name:'note',label:'Note for your team',required:false,maxlength:300,wide:true}),reasonField()],submit:'Publish',send:v=>api('rules/save',{...v,name,country:'IN',value:raw(k.unit,v.value)}),done:done('Published. Apps follow within an hour.')})};
 return {body:html`${head('Tax and law','Limits the apps use, each from its own day. Change them here when the law changes; no new app is needed.')}
 ${alertBox('warning','Have every change confirmed by a tax adviser','A wrong value reaches every shop. The link to the notification is kept with it.')}
 <section class="panel flush"><div class="table-wrap cards-on-phone"><table><thead><tr><th scope="col">Rule for India</th><th scope="col">Now</th><th scope="col">Next change</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${names.map((n,i)=>{const a=now(n),b=next(n);return html`<tr><td class="first"><b class="strong">${known[n].label}</b></td><td data-label="Now">${shown(known[n].unit,a?.value??known[n].usual)}<small>${a?'since '+day(a.starts):'built into the apps'}</small></td><td data-label="Next change">${b?html`${shown(known[n].unit,b.value)}<small>from ${day(b.starts)}</small>`:'—'}</td><td class="row-actions">${button('Change','change',{id:i})}</td></tr>`})}</tbody></table></div></section>
 ${panel('Published changes','Stopped changes no longer reach the apps.',rows(all,(r,i)=>html`<div><div><b>${known[r.name]?.label||r.name}: ${shown(known[r.name]?.unit,r.value)}</b><small>From ${day(r.starts)}, published ${stamp(r.created)} by ${r.created_by}</small>${r.note?html`<small>${r.note}</small>`:''}${r.source?html`<small><a href="${r.source}" target="_blank" rel="noreferrer noopener">Notification</a></small>`:''}</div>${badge(r.active?'active':'stopped')}${r.active?button('Stop','stop',{id:i,cls:'danger'}):''}</div>`,'Nothing published yet. The apps use the values built into them.'))}`,
 actions:{change:i=>publish(names[+i]),stop:i=>formModal({title:'Stop this change',notice:'The apps go back to the value before it.',fields:[reasonField()],submit:'Stop',danger:true,send:v=>api('rules/stop',{id:all[+i].id,reason:v.reason}),done:done('Change stopped.')})}};
}

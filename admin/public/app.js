// Sign-in, navigation, routing and global search.
import {html,$,$$,api,state,icon,avatar,chip,initials,empty,toast,closeModal,whenSignedOut,bindForm,go,pretty} from './core.js';
import {overview,revenue,list,listNames,announcements,policy,settings,system,team,profile} from './pages.js';
import {accountPage} from './account.js';
import {ticketPage} from './support.js';
import {shops,tools,rules} from './shops.js';

const ALL=['owner','support','analyst'],STAFF=['owner','support'],OWNER=['owner'];
const NAV=[['Business',[['overview','Overview',ALL],['revenue','Revenue',['owner','analyst']],['accounts','Businesses',STAFF],['shops','Trades and tools',ALL],['devices','Devices',STAFF],['subscriptions','Subscriptions',STAFF],['payments','Payments',STAFF]]],['Customers',[['tickets','Support',STAFF],['announcements','Announcements',OWNER],['recalls','Recall notices',OWNER],['promos','Promo codes',OWNER]]],['Online',[['sync','Synced businesses',STAFF],['pages','Online pages',STAFF]]],['Licensing',[['grants','Access grants',OWNER],['offline','Offline licences',OWNER],['licenceEvents','Licence checks',STAFF],['policy','Plan limits',OWNER],['tools','Tools in plans',OWNER]]],['Administration',[['settings','App settings',OWNER],['rules','Tax and law',OWNER],['problems','App problems',STAFF],['system','System health',OWNER],['team','Admin team',OWNER],['audit','Audit log',OWNER],['access','Access log',OWNER]]]];
const PAGES={overview,revenue,announcements,policy,settings,system,team,profile,shops,tools,rules,account:accountPage,ticket:ticketPage,...Object.fromEntries(listNames.map(n=>[n,list]))};
const access=Object.fromEntries([...NAV.flatMap(g=>g[1]).map(([id,,roles])=>[id,roles]),['account',STAFF],['ticket',STAFF],['profile',ALL]]);
let actions={},visit=0,waiting=0,counted=0;
// Icons in index.html are named with data-icon and drawn once here.
$$('[data-icon]').forEach(e=>e.insertAdjacentHTML('afterbegin',String(icon(e.dataset.icon))));

function parse(){const [path,query='']=location.hash.replace(/^#\/?/,'').split('?'),[route='overview',id]=path.split('/');return {route:route||'overview',id:id&&decodeURIComponent(id),params:new URLSearchParams(query)}}
function drawNav(route){const parent={account:'accounts',ticket:'tickets'}[route]||route;$('#nav').innerHTML=String(html`${NAV.map(([group,items])=>{const shown=items.filter(x=>x[2].includes(state.user.role));return shown.length?html`<h2>${group}</h2>${shown.map(([id,label])=>html`<a href="#/${id}"${id===parent?html` aria-current="page"`:''}>${icon(id)}<span>${label}</span>${id==='tickets'&&waiting?html`<b class="count" title="Waiting for a reply">${waiting>99?'99+':waiting}</b>`:''}</a>`)}`:''})}`)}

// Support requests waiting for a reply, shown in the side menu. Checked at most once a minute.
async function countWaiting(route){
 if(!STAFF.includes(state.user.role)||Date.now()-counted<60000&&!/^tickets?$/.test(route))return;counted=Date.now();
 try{const n=(await api('tickets?status=open&size=10')).total;if(n!==waiting&&state.user){waiting=n;drawNav(parse().route)}}catch{}
}

async function render(){
 if(!state.user)return;const at=++visit,ctx=parse(),main=$('#content');closeModal();closeMenus();
 if(!PAGES[ctx.route]||!access[ctx.route]?.includes(state.user.role))return go('#/overview');
 drawNav(ctx.route);countWaiting(ctx.route);const same=main.dataset.route===ctx.route+(ctx.id||'');if(!same){main.innerHTML='<div class="skeleton"><span class="sr" role="status">Loading…</span><i></i><i></i><i></i><i></i><i></i><i></i></div>'}
 main.setAttribute('aria-busy','true');
 try{const page=await PAGES[ctx.route](ctx);if(at!==visit)return;main.innerHTML=String(page.body);actions=page.actions||{};main.dataset.route=ctx.route+(ctx.id||'');document.title=($('h1',main)?.firstChild?.textContent.trim()||'Admin')+' · Shop Billing Admin';page.mount?.(main);if(!same){scrollTo(0,0);main.focus({preventScroll:true})}}
 catch(e){if(at!==visit||!state.user)return;actions={retry:render};main.dataset.route='';main.innerHTML=String(html`<section class="panel">${empty(html`<b>This page could not be loaded.</b> ${e.message}`,'alert')}<div class="actions centre"><button type="button" data-act="retry">${icon('refresh')}Try again</button></div></section>`)}
 finally{main.removeAttribute('aria-busy')}
}

document.addEventListener('click',async e=>{
 if(e.target.closest('[data-close]'))return closeModal();
 const b=e.target.closest('[data-act]');if(b&&actions[b.dataset.act]){b.disabled=true;try{await actions[b.dataset.act](b.dataset.id)}catch(err){toast(err.message,true)}finally{b.disabled=false}}
 if(!e.target.closest('#search-box'))$('#results').hidden=true;
 if(!e.target.closest('#user-menu'))$('#user-menu').open=false;
});
const openSide=on=>{$('#sidebar').classList.toggle('open',on);$('#menu').setAttribute('aria-expanded',String(on))};
const closeMenus=()=>{openSide(false);$('#results').hidden=true;$('#user-menu').open=false};
$('#menu').onclick=e=>{e.stopPropagation();openSide(true)};
$('#scrim').onclick=()=>openSide(false);
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&$('#sidebar').classList.contains('open')){openSide(false);$('#menu').focus()}});

// ----------------------------------------------------------------- search
let wait,asked=0;const box=$('#search'),results=$('#results');
box.oninput=()=>{clearTimeout(wait);const q=box.value.trim();if(q.length<2){results.hidden=true;return}wait=setTimeout(async()=>{const n=++asked;try{const r=await api('search?q='+encodeURIComponent(q));if(n!==asked)return;const group=(name,items)=>items.length?html`<h3>${name}</h3>${items}`:'';
 const body=html`${group('Businesses',r.accounts.map(a=>html`<a href="#/account/${a.id}">${avatar(a.business)}<div><b>${a.business}</b><small>${a.email}</small></div></a>`))}${group('Support requests',r.tickets.map(t=>html`<a href="#/ticket/${t.id}">${chip('tickets')}<div><b>${t.subject}</b><small>#${t.number}, ${{open:'needs a reply',waiting:'waiting for customer',resolved:'resolved'}[t.status]||t.status}</small></div></a>`))}${group('Devices',r.devices.map(d=>html`<a href="#/account/${d.account_id}">${chip(d.platform)}<div><b>${d.business}</b><small>${pretty(d.platform)} ${d.device_id}</small></div></a>`))}`;
 results.innerHTML=String(body)||String(empty('Nothing found for “'+q+'”.','search'));results.hidden=false}catch(e){toast(e.message,true)}},220)};
results.addEventListener('click',e=>{if(e.target.closest('a'))box.value=''});
$('#search-box').onkeydown=e=>{const links=$$('a',results);if(e.key==='Escape'){results.hidden=true;box.focus()}else if(!results.hidden&&(e.key==='ArrowDown'||e.key==='ArrowUp')){e.preventDefault();const i=links.indexOf(document.activeElement)+(e.key==='ArrowDown'?1:-1);(links[i]||box).focus()}else if(e.key==='Enter'&&document.activeElement===box&&links[0]&&!results.hidden)links[0].click()};
document.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'&&!box.closest('[hidden]')){e.preventDefault();box.focus();box.select()}});

// ------------------------------------------------------------------ theme
const applyTheme=t=>{if(t)document.documentElement.dataset.theme=t;else delete document.documentElement.dataset.theme};
try{applyTheme(localStorage.getItem('theme'))}catch{}
$('#theme').onclick=()=>{const dark=document.documentElement.dataset.theme?document.documentElement.dataset.theme==='dark':matchMedia('(prefers-color-scheme: dark)').matches,next=dark?'light':'dark';applyTheme(next);try{localStorage.setItem('theme',next)}catch{}};

// ---------------------------------------------------------------- session
// Sign-in has two steps: password, then the emailed code.
let challenge='',hint='';
function step(sentTo){const code=!!sentTo;$('#signin').hidden=code;$('#verify').hidden=!code;if(!code){challenge='';$('#verify').reset()}$('#login-hint').textContent=code?'Enter the 6 digit code sent to '+sentTo+'. It expires in 10 minutes.':hint;if(code)$('#verify input').focus()}
function showLogin(message=''){state.user=null;visit++;step();closeModal();$('#workspace').hidden=true;$('#login').hidden=false;$('#content').innerHTML='';$('#content').dataset.route='';$('#login-note').textContent=message;$('#signin input').focus()}
function enter(d){state.user=d.user;state.demo=d.demo;$('#login').hidden=true;$('#workspace').hidden=false;$('#demo').hidden=!d.demo;$('#user-name').textContent=d.user.name;$('#user-role').textContent=pretty(d.user.role);$('#user-initials').textContent=initials(d.user.name);counted=waiting=0;$('#search-box').hidden=d.user.role==='analyst';api('names').then(n=>{state.names=n},()=>{state.names={trades:{},modes:{},tools:{},rules:{},problems:{}}}).then(render)}
whenSignedOut(()=>showLogin('Your session ended. Sign in again.'));
const secret=$('#login [name=password]'),show=$('#show-password');
show.onclick=()=>{const on=secret.type==='password';secret.type=on?'text':'password';show.setAttribute('aria-pressed',String(on));show.setAttribute('aria-label',on?'Hide password':'Show password')};
bindForm($('#signin'),v=>api('login',v),d=>{$('#signin').reset();if(secret.type==='text')show.click();challenge=d.challenge;$('#login-note').textContent='';step(d.sentTo)});
bindForm($('#verify'),v=>api('login/verify',{...v,challenge}),d=>{step();enter(d)});
const clearError=()=>{$('#verify .form-error')?.remove();$('#login-note').textContent=''};
$('#resend').onclick=async()=>{clearError();try{await api('login/resend',{challenge});toast('A new code was sent.')}catch(e){$('#login-note').textContent=e.message}};
$('#restart').onclick=()=>{clearError();step();$('#signin input').focus()};
$('#signout').onclick=async()=>{try{await api('logout',{})}catch{}showLogin()};
$('#close-dialog').onclick=closeModal;
window.addEventListener('hashchange',render);
hint=$('#login-hint').textContent;
try{const s=await api('status');if(s.demo)hint='Demo with made-up data. Use the email and password printed in the demo window. The sign-in code is printed there too.';else if(!s.initialized)hint='There is no owner yet. Run Initialize-Owner.cmd on this server first.';$('#login-hint').textContent=hint;try{enter(await api('me'))}catch{showLogin()}}catch(e){showLogin(e.message)}

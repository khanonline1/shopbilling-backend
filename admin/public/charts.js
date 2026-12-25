// Small SVG charts: one series each, hover and keyboard tooltip, table view.
import {html,$} from './core.js';
const NS='http://www.w3.org/2000/svg';
const el=(tag,attrs={},text)=>{const e=document.createElementNS(NS,tag);for(const [k,v] of Object.entries(attrs))e.setAttribute(k,v);if(text!=null)e.textContent=text;return e};
function ticks(max){if(max<=4)return [0,1,2,3,4];const rough=max/4,p=10**Math.floor(Math.log10(rough)),step=[1,2,2.5,5,10].map(m=>m*p).find(s=>s>=rough&&(s%1===0||max>100))||10*p;const out=[];for(let v=0;v<max+step;v+=step)out.push(v);return out}

export const chartBox=(id,label)=>html`<figure class="chart" id="${id}"><div class="plot" tabindex="0" role="img" aria-label="${label}. Use the arrow keys to read values, or open the table below."></div><details><summary>View as table</summary><div class="table-wrap short"></div></details></figure>`;

/** data: [{label,value,detail?}] ; kind: 'columns' | 'line' */
export function drawChart(id,{data,kind='columns',format=String,axis=format,valueName='Value',height=230}){
 const root=document.getElementById(id);if(!root)return;const plot=$('.plot',root);
 $('.table-wrap',root).innerHTML=String(html`<table><thead><tr><th>Period</th><th>${valueName}</th></tr></thead><tbody>${data.map(d=>html`<tr><td>${d.label}</td><td>${format(d.value)}${d.detail?' · '+d.detail:''}</td></tr>`)}</tbody></table>`);
 const render=()=>{
  const width=Math.max(260,plot.clientWidth),scale=ticks(Math.max(0,...data.map(d=>d.value))),top=scale.at(-1),L=Math.max(34,...scale.map(v=>axis(v).length*7+12)),R=8,T=10,B=26,w=width-L-R,h=height-T-B,x=i=>L+w*(i+.5)/data.length,y=v=>T+h-h*Math.max(0,v)/top;
  const svg=el('svg',{width,height,viewBox:`0 0 ${width} ${height}`,'aria-hidden':'true'});
  for(const v of scale){svg.append(el('line',{x1:L,x2:width-R,y1:y(v),y2:y(v),class:v?'grid':'base'}),el('text',{x:L-8,y:y(v)+4,class:'tick end'},axis(v)))}
  const every=Math.max(1,Math.ceil(data.length/Math.floor(w/74)));data.forEach((d,i)=>{if((data.length-1-i)%every===0)svg.append(el('text',{x:x(i),y:height-7,class:'tick '+(i===data.length-1&&every>1?'end-ish':'mid')},d.short||d.label))});
  const cursor=el('line',{y1:T,y2:T+h,class:'cursor',visibility:'hidden'}),marks=[];svg.append(cursor);
  if(kind==='line'){
   const pts=data.map((d,i)=>[x(i),y(d.value)]),path='M'+pts.map(p=>p.join(' ')).join('L');svg.append(el('path',{d:path+`L${x(data.length-1)} ${T+h}L${x(0)} ${T+h}Z`,class:'area'}),el('path',{d:path,class:'line'}));
   const dot=el('circle',{r:4.5,class:'dot',visibility:'hidden'});svg.append(dot);marks.push(dot);
  }else data.forEach((d,i)=>{const slot=w/data.length,bw=Math.max(1.5,Math.min(24,slot-2)),bh=T+h-y(d.value),r=Math.min(4,bw/2,bh);if(bh>0){const l=x(i)-bw/2,t=y(d.value),b=T+h;const bar=el('path',{d:`M${l} ${b}V${t+r}Q${l} ${t} ${l+r} ${t}H${l+bw-r}Q${l+bw} ${t} ${l+bw} ${t+r}V${b}Z`,class:'bar'});svg.append(bar);marks[i]=bar}});
  const tip=document.createElement('div');tip.className='tip';tip.hidden=true;plot.replaceChildren(svg,tip);
  let at=-1;
  const show=i=>{at=Math.max(0,Math.min(data.length-1,i));const d=data[at];cursor.setAttribute('x1',x(at));cursor.setAttribute('x2',x(at));cursor.setAttribute('visibility','visible');
   if(kind==='line'){marks[0].setAttribute('cx',x(at));marks[0].setAttribute('cy',y(d.value));marks[0].setAttribute('visibility','visible')}else marks.forEach((m,j)=>m?.classList.toggle('dim',j!==at));
   tip.innerHTML=String(html`<b>${format(d.value)}</b><span>${d.label}</span>${d.detail?html`<span>${d.detail}</span>`:''}`);tip.hidden=false;tip.style.left=Math.max(0,Math.min(width-tip.offsetWidth,x(at)-tip.offsetWidth/2))+'px';tip.style.top=Math.max(0,y(d.value)-tip.offsetHeight-12)+'px'};
  const hide=()=>{at=-1;tip.hidden=true;cursor.setAttribute('visibility','hidden');marks.forEach(m=>{m?.classList.remove('dim');if(kind==='line')m.setAttribute('visibility','hidden')})};
  plot.onpointermove=e=>show(Math.floor((e.clientX-plot.getBoundingClientRect().left-L)/w*data.length));plot.onpointerleave=hide;plot.onblur=hide;
  plot.onkeydown=e=>{if(e.key==='ArrowRight'||e.key==='ArrowLeft'){e.preventDefault();show(at<0?data.length-1:at+(e.key==='ArrowRight'?1:-1))}else if(e.key==='Escape')hide()};
 };
 render();new ResizeObserver(()=>{if(plot.isConnected&&Math.abs((plot.firstChild?.width?.baseVal.value||0)-plot.clientWidth)>4)render()}).observe(plot);
}

/** Ranked horizontal bars. Values are printed, so no tooltip is needed. */
export function bars(list,{format=v=>v.toLocaleString('en-IN'),none='No records yet.'}={}){
 if(!list.some(r=>r.value))return html`<p class="empty"><span>${none}</span></p>`;const max=Math.max(...list.map(r=>r.value));
 return html`<div class="bars">${list.map(r=>html`<div class="bar-row"><span>${r.label}</span><svg class="hbar" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true"><rect width="100" height="8" class="track"/><rect width="${Math.max(r.value?1:0,r.value/max*100).toFixed(1)}" height="8" class="fill"/></svg><b>${format(r.value)}</b></div>`)}</div>`;
}

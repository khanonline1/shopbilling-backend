// Reads one page of a shop. The part of the link after "#" is the key: it stays
// in this browser, and the server only ever holds what cannot be read without it.
const $ = (id) => document.getElementById(id);
const el = (tag, cls = '', text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const add = (parent, ...children) => { parent.append(...children.filter(Boolean)); return parent; };
const id = location.pathname.split('/').filter(Boolean).pop(), main = $('main'), foot = $('foot'), send = $('send');
const bytesOf = (s) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
const base64 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
const utf8 = (s) => new TextEncoder().encode(s);
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
let secret, page;

async function unlock(body, context) {
  const b = bytesOf(body), plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: utf8(context) }, secret, b.subarray(12));
  return JSON.parse(new TextDecoder().decode(await pipe(new Uint8Array(plain), new DecompressionStream('deflate'))));
}
async function lock(value, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12)), text = await pipe(utf8(JSON.stringify(value)), new CompressionStream('deflate'));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(context) }, secret, text)), out = new Uint8Array(12 + box.length);
  out.set(iv); out.set(box, 12); return base64(out);
}
async function call(path, body) {
  let r; try { r = await fetch('/p/' + id + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); } catch { throw new Error('No connection. Check your internet and try again.'); }
  const answer = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(answer.error || 'Something went wrong. Try again in a minute.');
  return answer;
}

// What was sent from this browser, so the state can be shown again later.
const store = 'shop-page-' + id;
const sent = () => { try { return JSON.parse(localStorage.getItem(store) || '[]'); } catch { return []; } };
const remember = (list) => { try { localStorage.setItem(store, JSON.stringify(list.slice(-20))); } catch { /* private window */ } };
const newRef = () => base64(crypto.getRandomValues(new Uint8Array(18))).replaceAll('+', '-').replaceAll('/', '_');
async function answer(value, sum) {
  // Reuse the reference only for an exact retry after a lost connection; edited payloads get a fresh one.
  const sig = JSON.stringify(value);
  if (!answer.ref || answer.sig !== sig) { answer.ref = newRef(); answer.sig = sig; }
  const ref = answer.ref;
  await call('/answers', { ref, body: await lock(value, 'answer|' + id + '|' + ref) });
  answer.ref = null; answer.sig = null; remember([...sent(), { ref, at: Date.now(), sum }]);
}

const money = (p) => (page.sign || '') + (p / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (v) => { const d = new Date(typeof v === 'string' && v.length === 10 ? v + 'T00:00:00' : v); return isNaN(d) ? String(v) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); };
const field = (label, input) => add(el('label'), el('span', '', label), input);
const box = (tag, attrs = {}) => Object.assign(document.createElement(tag), attrs);
const failed = (text) => { $('sum').textContent = text; $('sum').className = 'bad'; };
const problem = (text) => { const p = el('p', 'card bad', text); p.setAttribute('role', 'alert'); return p; };
const words = { sent: 'Sent, not seen yet', received: 'The shop has it', accepted: 'Accepted', packed: 'Packed', on_the_way: 'On the way', delivered: 'Delivered', declined: 'Not possible' };
const steps = ['sent', 'accepted', 'packed', 'on_the_way', 'delivered'];

async function showSent(into, title) {
  const list = sent(); if (!list.length) return;
  const holder = add(el('section'), el('h2', '', title)); into.prepend(holder);
  let states = [];
  try { states = (await call('/answers?refs=' + list.map((x) => x.ref).join(','))).answers; } catch { /* shown without a state */ }
  for (const x of [...list].reverse().slice(0, 6)) {
    const s = states.find((a) => a.ref === x.ref), card = add(el('div', 'card'), el('b', '', (x.sum || 'Sent') + ' · ' + day(x.at)));
    let reply = {}; if (s?.reply) try { reply = await unlock(s.reply, 'reply|' + id + '|' + x.ref); } catch { /* an older key */ }
    const line = s && s.state !== 'declined' && page.kind === 'shop';
    add(card, !line && el('p', { declined: 'bad', delivered: 'good' }[s?.state] || 'soft', s ? words[s.state] || s.state : 'State not known now'), reply.text && el('p', '', reply.text), reply.bill && el('p', 'soft', 'Bill ' + reply.bill + (reply.total ? ', ' + money(reply.total) : '')));
    if (line) { const at = steps.indexOf(s.state === 'received' ? 'sent' : s.state); card.append(add(el('ol', 'steps'), ...steps.map((v, i) => el('li', i <= at ? 'done' : '', words[v])))); }
    holder.append(card);
  }
}

// ------------------------------------------------------------- order page
function shopPage() {
  $('sub').textContent = 'Prices of ' + day(page.made) + (page.buyer ? ' for ' + page.buyer : '');
  const qty = {}, unit = {}, groups = [...new Set(page.items.map((i) => i.g).filter(Boolean))]; let group = '';
  const stock = (i) => i.s === 0 ? ['Not in stock', 'bad'] : i.s === 1 ? ['Few left', 'warn'] : i.s === 2 ? ['In stock', 'good'] : null, can = (i) => i.s !== 0 || page.pre;
  const price = (i) => unit[i.c] ? i.q || i.p * i.x : i.p, chosen = () => page.items.filter((i) => qty[i.c] > 0);
  const total = () => chosen().reduce((s, i) => s + Math.round(qty[i.c] * price(i)), 0);
  const top = el('div'), list = el('div'), find = box('input', { type: 'search', placeholder: 'Name, brand or group' }), who = box('input', { value: page.buyer || '', autocomplete: 'organization' }), note = box('textarea', { rows: 2, placeholder: 'Ex: Deliver on Monday' });
  if (page.owes) top.append(add(el('div', 'card'), el('b', '', 'Your balance: ' + money(page.owes.due)), page.owes.late > 0 && el('p', 'bad', money(page.owes.late) + ' of it is late'), page.owes.free != null && el('p', 'soft', money(Math.max(0, page.owes.free)) + ' of your credit is free')));
  if (page.note) top.append(el('p', 'card', page.note));
  const number = (i, small) => { const q = box('input', { type: 'number', min: '0', step: 'any', inputMode: 'decimal', placeholder: '0', value: qty[i.c] || '', disabled: !can(i) }); if (small && i.s === 0) { q.classList.add('out'); q.title = 'Not in stock now'; } q.setAttribute('aria-label', 'Quantity of ' + i.n + (small && i.s === 0 ? ' (not in stock)' : '') + (small ? ', ' + [i.z, i.l].filter(Boolean).join(' ') : '')); q.oninput = () => { qty[i.c] = Math.max(0, parseFloat(q.value) || 0); q.closest('.card').classList.toggle('on', qty[i.c] > 0 || (small && page.items.some((x) => x.y === i.y && qty[x.c] > 0))); sum(); }; return q; };
  const single = (i) => {
    const s = stock(i), left = add(el('div'), el('b', '', i.n), el('small', '', [i.b, i.p ? money(i.p) + ' / ' + i.u : 'Ask for the price', i.a ? (i.q ? money(i.q) + ' / ' : '') + i.a + ' of ' + i.x : ''].filter(Boolean).join(' · ')), s && el('small', s[1], (i.p ? ' · ' : '') + s[0])), row = add(el('div', 'row'), left);
    if (i.a) { const u = el('select'); u.setAttribute('aria-label', 'Unit of ' + i.n); u.append(new Option(i.u, ''), new Option(i.a, '1')); u.value = unit[i.c] || ''; u.onchange = () => { unit[i.c] = u.value; sum(); }; row.append(u); }
    row.append(number(i)); return add(el('div', 'card' + (qty[i.c] > 0 ? ' on' : '')), row);
  };
  const style = (all) => {
    const sizes = [...new Set(all.map((i) => i.z || ''))], colours = [...new Set(all.map((i) => i.l || ''))], prices = all.map((i) => i.p).filter(Boolean), low = Math.min(...prices), high = Math.max(...prices), table = el('table');
    table.append(add(el('tr'), el('th'), ...sizes.map((z) => el('th', '', z || 'One size'))));
    for (const l of colours) table.append(add(el('tr'), el('th', '', l), ...sizes.map((z) => { const i = all.find((x) => (x.z || '') === z && (x.l || '') === l); return i ? add(el('td'), number(i, true)) : el('td'); })));
    return add(el('div', 'card' + (all.some((i) => qty[i.c] > 0) ? ' on' : '')), el('b', '', all[0].n), el('small', '', [all[0].b, prices.length ? (low === high ? money(low) : money(low) + ' to ' + money(high)) + ' / ' + all[0].u : ''].filter(Boolean).join(' · ')), add(el('div', 'grid'), table), all.some((i) => i.s === 0) && el('small', 'bad', page.pre ? 'Red: not in stock now, you can still order it.' : 'Grey: not in stock now.'));
  };
  const draw = () => {
    const w = find.value.toLowerCase().split(' ').filter(Boolean), seen = new Set(); list.textContent = ''; let n = 0;
    for (const i of page.items) {
      if ((group && i.g !== group) || !w.every((x) => (i.n + ' ' + (i.g || '') + ' ' + (i.b || '')).toLowerCase().includes(x)) || (i.y && seen.has(i.y))) continue;
      const family = i.y ? page.items.filter((x) => x.y === i.y) : [i]; if (i.y) seen.add(i.y);
      if (++n > 150) { list.append(el('p', 'soft', 'There is more. Search for a name or choose a group.')); break; }
      list.append(family.length > 1 ? style(family) : single(i));
    }
    if (!n) list.append(el('p', 'card soft', 'Nothing found.'));
  };
  const chips = add(el('div', 'chips'), ...['', ...groups].slice(0, 30).map((g) => { const b = el('button', '', g || 'All'); b.type = 'button'; b.setAttribute('aria-pressed', String(!g)); b.onclick = () => { group = g; for (const x of chips.children) x.setAttribute('aria-pressed', String(x === b)); draw(); }; return b; }));
  const sum = () => { const c = chosen(), t = total(); $('sum').className = ''; $('sum').textContent = c.length ? c.length + (c.length === 1 ? ' item' : ' items') + (t ? ', about ' + money(t) : '') + (page.least && t < page.least ? '. The least is ' + money(page.least) : '') : 'Nothing chosen yet'; send.disabled = !c.length || (page.least > 0 && t < page.least); };
  find.oninput = draw; foot.hidden = false; send.textContent = 'Send the order';
  main.replaceChildren(top, field('Find', find), groups.length > 1 ? chips : '', list, field('Your shop or name', who), field('Note', note)); draw(); sum(); showSent(main, 'Your orders');
  send.onclick = async () => {
    if (!who.value.trim()) return who.focus();
    const c = chosen(), text = c.length + (c.length === 1 ? ' item' : ' items') + (total() ? ', ' + money(total()) : ''); send.disabled = true; $('sum').textContent = 'Sending…';
    try { await answer({ kind: 'order', who: who.value.trim().slice(0, 120), note: note.value.trim().slice(0, 500), lines: c.map((i) => ({ c: i.c, q: qty[i.c], u: unit[i.c] ? i.a : i.u, p: Math.round(price(i)) })) }, text); done('Your order was sent', 'You see here how far it is. Keep this link.'); } catch (e) { sum(); failed(e.message); }
  };
}

// -------------------------------------------------------- purchase order
function purchasePage() {
  $('sub').textContent = 'Purchase order ' + page.number + ' of ' + day(page.date) + (page.to ? ' to ' + page.to : '');
  let say = 'yes'; const can = page.lines.map((l) => l.q), date = box('input', { type: 'date', value: page.due || '' }), note = box('textarea', { rows: 2, placeholder: 'Ex: The rest comes next week' }), boxes = [];
  const rows = page.lines.map((l, i) => { const q = box('input', { type: 'number', min: '0', step: 'any', inputMode: 'decimal', value: l.q }); q.setAttribute('aria-label', 'You can send of ' + l.n); q.oninput = () => { can[i] = Math.max(0, parseFloat(q.value) || 0); if (can[i] < l.q) set('part'); }; boxes.push(q); return add(el('div', 'card'), add(el('div', 'row'), add(el('div'), el('b', '', l.n), el('small', '', 'Ordered: ' + l.q + ' ' + l.u + (l.r ? ' at ' + money(l.r) : ''))), q)); });
  const options = [['yes', 'We send everything'], ['part', 'Only a part'], ['no', 'We cannot send it']], choice = add(el('div', 'choice'), ...options.map(([v, t]) => { const b = el('button', '', t); b.type = 'button'; b.onclick = () => set(v); b.dataset.v = v; return b; }));
  const set = (v) => { say = v; for (const b of choice.children) b.setAttribute('aria-pressed', String(b.dataset.v === v)); boxes.forEach((q, i) => { q.disabled = v !== 'part'; if (v === 'yes') { q.value = page.lines[i].q; can[i] = page.lines[i].q; } if (v === 'no') { q.value = 0; can[i] = 0; } }); };
  foot.hidden = false; send.textContent = 'Send the answer'; send.disabled = false; $('sum').textContent = page.total ? 'Total ' + money(page.total) : '';
  main.replaceChildren(...[page.note && el('p', 'card', page.note), el('h2', '', 'Can you send this?'), choice, el('h2', '', 'Goods'), ...rows, field('It arrives on', date), field('Note', note)].filter(Boolean)); set('yes'); showSent(main, 'Your answers');
  send.onclick = async () => {
    send.disabled = true;
    try { await answer({ kind: 'purchase', say, day: say === 'no' ? '' : date.value, note: note.value.trim().slice(0, 500), lines: page.lines.map((l, i) => ({ i: l.i, q: can[i] })) }, { yes: 'You send everything', part: 'You send a part', no: 'You cannot send it' }[say]); done('Your answer was sent', 'The buyer sees it at once.'); } catch (e) { send.disabled = false; failed(e.message); }
  };
}

// ------------------------------------------------------------------ bill
function billPage() {
  $('sub').textContent = (page.title || 'Bill') + ' ' + page.number + ' of ' + day(page.date) + (page.to ? ' for ' + page.to : '');
  const table = el('table'); table.append(add(el('tr'), el('th', '', 'Item'), el('th', 'n', 'Quantity'), el('th', 'n', 'Amount')));
  for (const l of page.lines) table.append(add(el('tr'), add(el('td'), el('span', '', l.n), l.w && el('small', '', ' · ' + l.w)), el('td', 'n', l.q + ' ' + l.u), el('td', 'n', money(l.t))));
  for (const [t, v] of page.sums || []) table.append(add(el('tr'), el('td', 'soft', t), el('td'), el('td', 'n', money(v))));
  table.append(add(el('tr', 'total'), el('td', '', 'Total'), el('td'), el('td', 'n', money(page.total))));
  if (page.tax) table.append(add(el('tr'), el('td', 'soft', 'GST inside'), el('td'), el('td', 'n soft', money(page.tax))));
  const parts = [add(el('div', 'card'), table)];
  const pay = add(el('div', 'card'), el('b', page.due > 0 ? '' : 'good', page.due > 0 ? 'To pay: ' + money(page.due) : 'Paid. Thank you.'), page.due > 0 && page.dueDate && el('p', 'soft', 'Until ' + day(page.dueDate)));
  if (page.due > 0 && page.upi?.pa) {
    const link = el('a', 'pay', 'Pay with UPI'); link.href = 'upi://pay?' + new URLSearchParams({ pa: page.upi.pa, pn: page.shop, am: (page.due / 100).toFixed(2), cu: 'INR', tn: page.number });
    add(pay, link, el('p', 'soft', 'On a computer, pay to the UPI ID ' + page.upi.pa + ' and write ' + page.number + '.'));
  }
  parts.push(pay);
  if (page.steps?.length) parts.push(add(el('div', 'card'), el('b', '', 'Delivery'), add(el('ol', 'steps'), ...page.steps.map((s) => add(el('li', s.at ? 'done' : ''), el('span', '', s.t), s.at && el('small', '', ' · ' + day(s.at)), s.n && el('p', 'soft', s.n))))));
  const note = box('textarea', { rows: 3, maxLength: 500, placeholder: 'Ex: One shirt has the wrong size' }), b = el('button', 'main', 'Send to the shop'); b.type = 'button';
  parts.push(add(el('div', 'card'), el('b', '', 'Something wrong, or a question?'), field('Your message', note), b));
  if (page.phone) { const t = el('a', '', page.phone); t.href = 'tel:' + page.phone.replace(/[^+\d]/g, ''); parts.push(add(el('p', 'soft', 'Phone of the shop: '), t)); }
  main.replaceChildren(...parts); showSent(main, 'Your messages');
  b.onclick = async () => { if (!note.value.trim()) return note.focus(); b.disabled = true; try { await answer({ kind: 'message', text: note.value.trim().slice(0, 500) }, 'Message'); done('Your message was sent', 'The shop answers here or calls you.'); } catch (e) { b.disabled = false; b.before(problem(e.message)); } };
}

function done(title, text) {
  foot.hidden = true; const again = el('button', 'plain', 'Back to the page'); again.type = 'button'; again.onclick = () => { scrollTo(0, 0); start(); };
  main.replaceChildren(add(el('div', 'card'), el('b', 'good', title), el('p', 'soft', text), again)); scrollTo(0, 0); showSent(main, 'What you sent');
}
function stop(text) { $('title').textContent = document.title = 'Not available'; $('sub').textContent = ''; foot.hidden = true; main.replaceChildren(el('p', 'card', text)); }

async function start() {
  if (!globalThis.DecompressionStream || !crypto?.subtle) return stop('This browser is too old for this page. Open the link in an up-to-date Chrome, Edge, Firefox or Safari.');
  const key = location.hash.slice(1); if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return stop('This link is not complete. Ask the shop to send it again, and copy all of it.');
  try {
    secret = await crypto.subtle.importKey('raw', bytesOf(key), 'AES-GCM', false, ['encrypt', 'decrypt']); const d = await call('/data');
    try { page = { ...await unlock(d.body, 'page|' + id), kind: d.kind }; } catch { return stop('This link does not fit the page. Ask the shop to send it again.'); }
    $('title').textContent = document.title = page.shop; ({ shop: shopPage, purchase: purchasePage, bill: billPage })[d.kind]?.();
  } catch (e) { stop(e.message); }
}
start();

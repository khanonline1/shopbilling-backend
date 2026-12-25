// Shows what buyers, suppliers and customers see: three pages with made-up data
// on this computer.   node demo-pages.mjs   Nothing real is read or stored.
import { generateKeyPairSync, randomBytes, webcrypto } from 'node:crypto';
import { createBillingServer } from './server.mjs';

const DAY = 86400000, port = Number(process.env.PORT || 8799), now = Date.now(), day = (n) => new Date(now + n * DAY).toISOString().slice(0, 10);
const { server, db } = createBillingServer({ privateKey: generateKeyPairSync('ed25519').privateKey, env: {} });
db.prepare("INSERT INTO accounts VALUES('demo','demo@example.com','Demo','IN','!',?)").run(now);

async function page(kind, contents) {
  const id = randomBytes(16).toString('base64url'), key = randomBytes(32), iv = randomBytes(12), aes = await webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const text = Buffer.from(await new Response(new Blob([JSON.stringify({ v: 1, shop: 'Hill Traders', phone: '+91 90000 00000', sign: '₹', ...contents })]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const body = Buffer.concat([iv, Buffer.from(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('page|' + id) }, aes, text))]);
  db.prepare('INSERT INTO portal_pages(id,account_id,shop,kind,body,created,updated,expires) VALUES(?,?,?,?,?,?,?,?)').run(id, 'demo', 'demo-shop', kind, body, now, now, now + DAY);
  return `http://localhost:${port}/p/${id}#${key.toString('base64url')}`;
}
const shoe = (y, n, p, sizes, colours) => colours.flatMap((l, a) => sizes.map((z, b) => ({ c: `${y}-${z}-${l}`, n, g: 'Shoes', b: 'Fleet', u: 'Pair', p, y, z, l, s: (a + b) % 4 === 3 ? 0 : (a + b) % 3 === 2 ? 1 : 2 })));
const items = [
  { c: '1', n: 'Garden tea 250 g', g: 'Tea', b: 'Hill', u: 'Pcs', p: 11000, a: 'Carton', x: 40, q: 400000, s: 2 }, { c: '2', n: 'Masala tea 500 g', g: 'Tea', b: 'Hill', u: 'Pcs', p: 23000, a: 'Carton', x: 20, q: 440000, s: 1 },
  { c: '3', n: 'Butter biscuit', g: 'Biscuits', b: 'Crisp', u: 'Pcs', p: 3000, a: 'Carton', x: 60, q: 165000, s: 2 }, { c: '4', n: 'Rock salt', g: 'Spices', u: 'Kg', p: 5500, s: 0 },
  ...shoe('1', 'Runner', 149900, ['6', '7', '8', '9'], ['Black', 'White']),
];
const links = {
  'Order page of a buyer': await page('shop', { made: day(0), buyer: 'Ravi Stores', owes: { due: 1254000, late: 320000, free: 3746000 }, note: 'Delivery on Tuesdays and Fridays.', least: 100000, pre: true, items }),
  'Purchase order for a supplier': await page('purchase', { number: 'PO-26-27/0012', date: day(-1), to: 'Garden Estate', due: day(9), total: 4500000, note: 'Please send with the usual transport.', lines: [{ i: 'a', n: 'Garden tea 250 g', q: 400, u: 'Pcs', r: 9000 }, { i: 'b', n: 'Masala tea 500 g', q: 50, u: 'Pcs', r: 18000 }] }),
  'Bill for a customer': await page('bill', { title: 'Tax invoice', number: 'INV-26-27/0148', date: day(-2), to: 'Asha Roy', dueDate: day(5), total: 924000, tax: 140949, due: 424000, upi: { pa: 'hill@example' }, lines: [{ n: 'Phone X (Black)', q: 1, u: 'Pcs', t: 899900, w: '356789012345678, warranty until ' + day(363) }, { n: 'Cover', q: 1, u: 'Pcs', t: 24100 }], steps: [{ t: 'Ready', at: day(-2) }, { t: 'On the way', at: day(0), n: 'With Ramesh' }, { t: 'Delivered' }] }),
};
server.listen(port, '127.0.0.1', () => { for (const [name, link] of Object.entries(links)) console.log(name + ': ' + link); });

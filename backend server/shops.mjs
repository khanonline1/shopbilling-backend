// What the service knows about a shop, and what its owner decides for all of
// them: trade and way of selling, which tools belong to which plan, tax limits
// with a date, recalled medicine batches and technical problem codes. Bills,
// customers, prices and stock never come here.
const DAY = 86400000;
export const MODES = Object.freeze({ retail: 'Retail (B2C)', wholesale: 'Wholesale (B2B)', both: 'Both' });

// The names are the ones of ShopType and Tool in the apps; a test compares them.
export const TRADES = Object.freeze({
  general: 'General store', grocery: 'Grocery / kirana', clothes: 'Clothing / garments', shoes: 'Footwear', jewellery: 'Jewellery',
  electronics: 'Electronics and appliances', pharmacy: 'Pharmacy', other: 'Custom business', optical: 'Optical / eyewear',
  produce: 'Fruit and vegetables', bakery: 'Bakery', cafe: 'Restaurant / café', dairy: 'Dairy', meat: 'Meat and seafood',
  cosmetics: 'Beauty and cosmetics', books: 'Books and stationery', hardware: 'Hardware and tools', furniture: 'Furniture and home',
  fabric: 'Fabric and textiles', auto: 'Auto parts', sports: 'Sports and toys', florist: 'Flowers and plants', pet: 'Pet supplies',
  wholesale: 'Wholesale / distribution', online: 'Online store', salon: 'Salon and spa', repair: 'Repairs and maintenance',
  freelance: 'Professional services', tailor: 'Tailoring', laundry: 'Laundry and cleaning', mobile: 'Mobile shop', computer: 'Computer and laptop shop',
  electrical: 'Electrical shop', building: 'Building materials and paint', agri: 'Seeds and farm supplies', sweets: 'Sweets and snacks',
  gifts: 'Gifts and toys', kitchenware: 'Utensils and kitchenware', bags: 'Bags and luggage', printing: 'Printing, photo and photocopy',
  gym: 'Gym and fitness', education: 'Coaching and classes'
});
export const TOOLS = Object.freeze({
  orders: 'Orders', field: 'Field sales', shifts: 'Counter shift', batches: 'Batches and expiry', places: 'Places for stock', serials: 'Serial numbers',
  service: 'Repairs and replacements', sizes: 'Sizes and colours', parts: 'Part numbers and vehicles', scale: 'Weighing scale labels',
  recipes: 'Recipes and production', plans: 'Memberships and packages', offers: 'Offers and coupons', points: 'Loyalty points',
  vouchers: 'Gift vouchers', reorder: 'What to order', buying: 'Purchase orders', claims: 'Claims', wanted: 'Wanted by customers', count: 'Stock count',
  delivery: 'Home delivery', orderForm: 'Order form for buyers', online: 'Online orders', eInvoice: 'E-invoices', staff: 'Staff and rights',
  pay: 'Attendance and pay'
});

/** Limits the law sets. Until a rule is published the apps use `usual`. */
export const RULES = Object.freeze({
  'gst.rates': { label: 'GST rates to choose from', unit: 'rates', usual: '0,25,300,500,1800,4000,1200,2800' },
  'clothes.limit': { label: 'Clothes and shoes: up to this price per piece the lower rate counts', unit: 'paise', usual: '250000' },
  'clothes.low': { label: 'Clothes and shoes: lower GST rate', unit: 'rate', usual: '500' },
  'clothes.high': { label: 'Clothes and shoes: higher GST rate', unit: 'rate', usual: '1800' },
  'b2cl.limit': { label: 'Bills to other states without GSTIN are listed one by one above', unit: 'paise', usual: '10000000' },
  'buyer.limit': { label: 'Name and address of the buyer are needed above', unit: 'paise', usual: '5000000' },
  'cash.limit': { label: 'One sale may not be paid in cash from', unit: 'paise', usual: '20000000' },
  'pan.limit': { label: 'PAN of the buyer is asked for above', unit: 'paise', usual: '20000000' },
  'eway.limit': { label: 'An e-way bill is needed above', unit: 'paise', usual: '5000000' },
  'einvoice.days': { label: 'Days to report an e-invoice, where the limit applies', unit: 'days', usual: '30' },
});

/** Technical codes an app may report when its owner allows it. No free text. */
export const PROBLEMS = Object.freeze({
  'sync.failed': 'Sync stopped', 'sync.conflict': 'One record changed on two devices', 'books.differ': 'Books and stock do not agree', 'backup.failed': 'Backup failed',
  'restore.failed': 'Restore failed', 'upgrade.failed': 'Data could not be upgraded', 'print.failed': 'Printing failed', 'page.failed': 'Online page could not be updated', 'app.error': 'Unexpected error',
});

export function initShopSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shop_profiles(account_id TEXT NOT NULL REFERENCES accounts(id), device_id TEXT NOT NULL, shop TEXT NOT NULL, trade TEXT NOT NULL, mode TEXT NOT NULL DEFAULT '', tools TEXT NOT NULL DEFAULT '[]', schema INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, PRIMARY KEY(account_id, device_id, shop));
    CREATE INDEX IF NOT EXISTS shop_profiles_trade ON shop_profiles(trade, mode);
    CREATE TABLE IF NOT EXISTS tool_plans(tool TEXT PRIMARY KEY, tier TEXT NOT NULL CHECK(tier IN ('pro','business')), updated INTEGER NOT NULL, updated_by TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tool_keepers(account_id TEXT NOT NULL REFERENCES accounts(id), tool TEXT NOT NULL, PRIMARY KEY(account_id, tool));
    CREATE TABLE IF NOT EXISTS law_rules(id TEXT PRIMARY KEY, country TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, starts TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, created_by TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS law_rules_one ON law_rules(country, name, starts) WHERE active = 1;
    CREATE TABLE IF NOT EXISTS recalls(id TEXT PRIMARY KEY, product TEXT NOT NULL, maker TEXT NOT NULL DEFAULT '', batches TEXT NOT NULL, reason TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', country TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, created_by TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_problems(account_id TEXT NOT NULL REFERENCES accounts(id), device_id TEXT NOT NULL, code TEXT NOT NULL, version TEXT NOT NULL, platform TEXT NOT NULL, count INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY(account_id, device_id, code, version));
    CREATE INDEX IF NOT EXISTS app_problems_last ON app_problems(last);
    CREATE TABLE IF NOT EXISTS admin_access(id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL, actor_email TEXT NOT NULL, what TEXT NOT NULL, target_id TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS admin_access_target ON admin_access(target_id, at);
    CREATE TABLE IF NOT EXISTS email_codes(account_id TEXT PRIMARY KEY REFERENCES accounts(id), hash TEXT NOT NULL, email TEXT NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS verified_emails(account_id TEXT PRIMARY KEY REFERENCES accounts(id), email TEXT NOT NULL, at INTEGER NOT NULL);
  `);
}

// ---------------------------------------------------------------- profiles

const shopId = /^[A-Za-z0-9_-]{4,64}$/;

/** Replaces what one device reported about its businesses. Null when it is fine. */
export function saveShops(db, a, body, now) {
  const list = body?.shops, schema = body?.schema ?? 0;
  if (!Array.isArray(list) || list.length > 20 || !Number.isInteger(schema) || schema < 0 || schema > 10000) return 'Invalid request.';
  const rows = [];
  for (const s of list) {
    if (!shopId.test(s?.id || '') || !Object.hasOwn(TRADES, s.trade || '') || (s.mode && !Object.hasOwn(MODES, s.mode)) || !Array.isArray(s.tools ?? [])) return 'Invalid request.';
    rows.push([s.id, s.trade, s.mode || '', JSON.stringify([...new Set(s.tools ?? [])].filter((t) => Object.hasOwn(TOOLS, t)).sort())]);
  }
  db.prepare('DELETE FROM shop_profiles WHERE account_id=? AND device_id=?').run(a.id, a.device_id);
  const add = db.prepare('INSERT OR REPLACE INTO shop_profiles(account_id,device_id,shop,trade,mode,tools,schema,updated) VALUES(?,?,?,?,?,?,?,?)');
  for (const [id, trade, mode, tools] of rows) add.run(a.id, a.device_id, id, trade, mode, tools, schema, now);
  return null;
}

/** Every business of an account once, as its newest device reported it. */
export const shopsOf = (db, accountId) => db.prepare(`SELECT shop,trade,mode,tools,schema,MAX(updated) updated,COUNT(*) devices FROM shop_profiles WHERE account_id=? GROUP BY shop ORDER BY updated DESC`)
  .all(accountId).map((s) => ({ ...s, tools: JSON.parse(s.tools) }));

/** One row per business of the whole service, for totals. */
export const ALL_SHOPS = 'SELECT account_id,shop,trade,mode,tools,MAX(updated) updated FROM shop_profiles GROUP BY account_id,shop';

// --------------------------------------------------------------- tool plans

export const toolPlans = (db) => Object.fromEntries(db.prepare('SELECT tool,tier FROM tool_plans').all().map((r) => [r.tool, r.tier]));

/** The tools that need a plan for this account. Shops that had one before stay free. */
export function toolsFor(db, accountId) {
  const plans = toolPlans(db);
  if (accountId) for (const { tool } of db.prepare('SELECT tool FROM tool_keepers WHERE account_id=?').all(accountId)) delete plans[tool];
  return plans;
}

/**
 * Sets the plan of every tool. `keep` lets shops that use a tool now go on with
 * it for free when it moves into a plan. Returns what changed.
 */
export function saveToolPlans(db, next, { keep = true, by, now }) {
  const before = toolPlans(db), changed = {};
  for (const tool of Object.keys(TOOLS)) {
    const tier = next[tool] || 'free', was = before[tool] || 'free';
    if (tier === was) continue;
    changed[tool] = tier;
    if (tier === 'free') db.prepare('DELETE FROM tool_plans WHERE tool=?').run(tool);
    else db.prepare('INSERT INTO tool_plans VALUES(?,?,?,?) ON CONFLICT(tool) DO UPDATE SET tier=excluded.tier,updated=excluded.updated,updated_by=excluded.updated_by').run(tool, tier, now, by);
    if (!keep && was === 'free') db.prepare('DELETE FROM tool_keepers WHERE tool=?').run(tool);
    if (keep && was === 'free') db.prepare(`INSERT OR IGNORE INTO tool_keepers(account_id,tool) SELECT DISTINCT account_id,? FROM shop_profiles WHERE tools LIKE ?`).run(tool, `%"${tool}"%`);
  }
  return changed;
}

// -------------------------------------------------------------------- rules

/** Checks and tidies a value, or returns null. */
export function ruleValue(name, value) {
  const rule = Object.hasOwn(RULES, name) ? RULES[name] : null, text = String(value ?? '').replace(/\s/g, '');
  if (!rule) return null;
  if (rule.unit === 'rates') {
    const parts = text ? text.split(',') : [];
    const rates = parts.map(Number);
    return parts.length && parts.length <= 20 && parts.every((p, i) => /^\d+$/.test(p) && Number.isInteger(rates[i]) && rates[i] >= 0 && rates[i] <= 10000) ? [...new Set(rates)].join(',') : null;
  }
  const n = Number(text), most = { rate: 10000, days: 3650, paise: 1e12 }[rule.unit];
  return /^\d+$/.test(text) && Number.isSafeInteger(n) && n <= most ? String(n) : null;
}
export const rulesFor = (db, country) => db.prepare('SELECT name,value,starts FROM law_rules WHERE active=1 AND country=? ORDER BY name,starts').all(country);

export const recallsFor = (db, country, now) => db.prepare('SELECT id,product,maker,batches,reason,url,created FROM recalls WHERE active=1 AND country=? AND created>? ORDER BY created DESC LIMIT 200')
  .all(country, now - 400 * DAY).map((r) => ({ ...r, batches: JSON.parse(r.batches) }));

// ----------------------------------------------------------------- problems

export function noteProblems(db, a, body, version, now) {
  const items = body?.items;
  if (!Array.isArray(items) || !items.length || items.length > 20 || items.some((x) => !Object.hasOwn(PROBLEMS, x?.code || '') || !Number.isInteger(x.count) || x.count < 1 || x.count > 1000)) return 'Invalid request.';
  const add = db.prepare('INSERT INTO app_problems VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id,device_id,code,version) DO UPDATE SET count=count+excluded.count,last=excluded.last');
  for (const x of items) add.run(a.id, a.device_id, x.code, version, a.platform, x.count, now, now);
  return null;
}

export function eraseShops(db, accountId) {
  for (const table of ['shop_profiles', 'tool_keepers', 'app_problems', 'email_codes', 'verified_emails']) db.prepare(`DELETE FROM ${table} WHERE account_id=?`).run(accountId);
}

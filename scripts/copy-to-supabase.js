// Copies all Baron Sneakers data from one Postgres DB to another.
// Usage: OLD_DATABASE_URL=... NEW_DATABASE_URL=... node scripts/copy-to-supabase.js
// Skips `session` (users simply log in again). Safe to re-run only on an empty target.

const { Pool } = require('pg');

const OLD_URL = process.env.OLD_DATABASE_URL;
const NEW_URL = process.env.NEW_DATABASE_URL;
if (!OLD_URL || !NEW_URL) {
  console.error('Set OLD_DATABASE_URL and NEW_DATABASE_URL env vars.');
  process.exit(1);
}

const oldPool = new Pool({ connectionString: OLD_URL, ssl: { rejectUnauthorized: false } });
const newPool = new Pool({ connectionString: NEW_URL, ssl: { rejectUnauthorized: false } });

// Insert order respects foreign keys. `session` intentionally excluded.
const TABLES = [
  'settings',
  'holidays',
  'wholesale_accounts',
  'products',
  'product_stock',
  'orders',
  'order_items',
  'payments',
  'product_requests',
  'audit_logs',
];

const SERIAL_TABLES = ['products', 'product_stock', 'wholesale_accounts', 'orders', 'order_items', 'payments', 'product_requests', 'audit_logs'];

async function copyTable(name) {
  const { rows: cols } = await oldPool.query(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [name]
  );
  if (!cols.length) { console.log(`-- ${name}: not present in source, skipped`); return 0; }
  const { rows } = await oldPool.query(`SELECT * FROM ${name}`);
  if (!rows.length) { console.log(`-- ${name}: 0 rows`); return 0; }

  const names = cols.map(c => c.column_name);
  const colList = names.map(n => `"${n}"`).join(', ');
  const client = await newPool.connect();
  try {
    await client.query('BEGIN');
    for (const row of rows) {
      const vals = names.map(n => {
        const v = row[n];
        return v !== null && typeof v === 'object' && !(v instanceof Buffer) && !(v instanceof Date) ? JSON.stringify(v) : v;
      });
      await client.query(`INSERT INTO ${name} (${colList}) VALUES (${names.map((_, i) => '$' + (i + 1)).join(',')})`, vals);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  console.log(`OK ${name}: ${rows.length} rows`);
  return rows.length;
}

async function resetSequences() {
  for (const t of SERIAL_TABLES) {
    try {
      await newPool.query(`SELECT setval(pg_get_serial_sequence('${t}','id'), COALESCE((SELECT MAX(id) FROM ${t}),1))`);
    } catch { /* table/column may not exist */ }
  }
}

(async () => {
  let total = 0;
  for (const t of TABLES) total += await copyTable(t);
  await resetSequences();
  console.log(`Done. ${total} rows copied.`);
  await oldPool.end();
  await newPool.end();
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });

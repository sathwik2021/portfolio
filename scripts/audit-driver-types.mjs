// audit-driver-types.mjs — step 6a-2 item 3: audit every PGlite (local test
// driver) vs node-postgres (real Supabase driver) difference the engine can
// see: bigint, timestamps, numeric, jsonb, bool, uuid, text, and the result
// shape (rowCount / rows / keys).
//
// Read-only: identical SELECTs of literals against both drivers. No secrets
// are printed (the connection URL never leaves src/pg.js).
//
// Run: node --env-file=.env.local scripts/audit-driver-types.mjs
import pg from 'pg';

// capture node-postgres STOCK behaviour before src/pg.js overrides it
const stockInt8 = pg.types.getTypeParser(20);
const stockInt8Out = stockInt8('1144869684');
await import('../src/pg.js'); // the ONE conversion point (production driver)
const engineInt8 = pg.types.getTypeParser(20)(String(1144869684));

console.log('=== int8 (bigint) — the conversion point ===');
console.log(`  node-postgres stock parser : ${typeof stockInt8Out} ${stockInt8Out}`);
console.log(`  as configured by src/pg.js: ${typeof engineInt8} ${engineInt8}`);

const { createClient } = await import('../src/pg.js');
const { openTestDb } = await import('../src/db.js');

const real = createClient();
await real.connect();
const lite = await openTestDb();

// identical SQL on both drivers; fixed literals so values are comparable.
// cmp: 'exact' = same type AND same value; 'clock' = same type, values within
// 5 s (now() comes from two DIFFERENT servers — Supabase vs the local wasm
// Postgres — so exact equality is meaningless there).
const CASES = [
  { label: 'int8  repo_id-like',    sql: `SELECT 1144869684::bigint AS v` },
  { label: 'int8  count(*)',        sql: `SELECT count(*) AS v FROM (VALUES (1),(2),(3)) t(x)` },
  { label: 'int8  MAX (precision)', sql: `SELECT 9223372036854775807::bigint AS v` },
  { label: 'int4  integer',         sql: `SELECT 42::int AS v` },
  { label: 'int2  smallint',        sql: `SELECT 7::smallint AS v` },
  { label: 'numeric plain',         sql: `SELECT 12.34::numeric AS v` },
  { label: 'numeric 19 digits',     sql: `SELECT 0.1234567890123456789::numeric AS v` },
  { label: 'text',                  sql: `SELECT 'hello'::text AS v` },
  { label: 'bool',                  sql: `SELECT true::bool AS v` },
  { label: 'jsonb object',          sql: `SELECT '{"a":[1,2],"b":null}'::jsonb AS v` },
  { label: 'jsonb array',           sql: `SELECT '[1,2,3]'::jsonb AS v` },
  { label: 'uuid',                  sql: `SELECT '11111111-2222-3333-4444-555555555555'::uuid AS v` },
  { label: 'timestamptz fixed',     sql: `SELECT '2026-05-06T07:08:09.123+00:00'::timestamptz AS v` },
  { label: 'timestamp (no tz)',     sql: `SELECT '2026-05-06T07:08:09.123'::timestamp AS v` },
  { label: 'date (utc_day type)',   sql: `SELECT '2026-05-06'::date AS v` },
  { label: 'timestamptz now()',     sql: `SELECT now() AS v`, cmp: 'clock' },
];

const show = (v) => {
  if (v === null || v === undefined) return String(v);
  if (v instanceof Date) return `Date(${v.getTime()}) ${v.toISOString()}`;
  if (typeof v === 'object') return `object ${JSON.stringify(v)}`;
  return `${typeof v} ${String(v)}`;
};
const sameValue = (a, b) => {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b) && typeof a === typeof b;
};

console.log('\n=== value + type per SQL (identical query on both drivers) ===');
let diffs = 0;
let checked = 0;
for (const { label, sql, cmp = 'exact' } of CASES) {
  const [pr, lr] = await Promise.all([real.query(sql), lite.query(sql)]);
  const pv = pr.rows[0].v;
  const lv = lr.rows[0].v;
  const typeOk = typeof pv === typeof lv;
  const valOk = cmp === 'clock'
    ? (pv instanceof Date && lv instanceof Date && Math.abs(pv - lv) <= 5000)
    : sameValue(pv, lv);
  checked += 1;
  if (!typeOk || !valOk) diffs += 1;
  const extra = cmp === 'clock' && typeOk && pv instanceof Date && lv instanceof Date
    ? ` (skew ${Math.abs(pv - lv)} ms)` : '';
  console.log(`  ${(!typeOk || !valOk) ? 'DIFF' : 'ok  '} ${label.padEnd(22)} pg=${show(pv)}${extra}`);
  console.log(`             ${' '.repeat(22)} lite=${show(lv)}`);
}

console.log('\n=== result shape ===');
const SHAPE = [
  ['SELECT 2 rows', `SELECT generate_series(1, 2) AS n`],
  ['SELECT 0 rows', `SELECT 1 AS n WHERE false`],
];
for (const [label, sql] of SHAPE) {
  const [pr, lr] = await Promise.all([real.query(sql), lite.query(sql)]);
  const pKeys = Object.keys(pr).sort().join(',');
  const lKeys = Object.keys(lr).sort().join(',');
  const rowCountOk = pr.rowCount === lr.rowCount;
  const rowsOk = pr.rows.length === lr.rows.length;
  checked += 1;
  if (!rowCountOk || !rowsOk) diffs += 1;
  console.log(`  ${rowCountOk && rowsOk ? 'ok  ' : 'DIFF'} ${label.padEnd(14)} rowCount pg=${pr.rowCount} lite=${lr.rowCount} | rows pg=${pr.rows.length} lite=${lr.rows.length}`);
  console.log(`             keys pg  = ${pKeys}`);
  console.log(`             keys lite= ${lKeys}`);
}

// engine columns read by src/ (projects/facts/jobs/sync_runs) — real table on both
console.log('\n=== real engine columns (projects row) ===');
const cols = `SELECT p.repo_id, p.pinned_order, p.publish_state, p.is_private,
                     p.github_created_at, p.topics, c.sort_order
              FROM projects p LEFT JOIN curation c ON c.repo_id = p.repo_id
              ORDER BY p.repo_id LIMIT 1`;
const [pc, lc] = await Promise.all([real.query(cols), lite.query(cols)]);
if (pc.rows.length === 0 || lc.rows.length === 0) {
  console.log('  (no rows to compare)');
} else {
  for (const k of Object.keys(pc.rows[0])) {
    const a = pc.rows[0][k];
    const b = lc.rows[0][k];
    const ok = sameValue(a, b) && typeof a === typeof b;
    checked += 1;
    if (!ok) diffs += 1;
    console.log(`  ${ok ? 'ok  ' : 'DIFF'} ${k.padEnd(20)} pg=${show(a)}`);
    console.log(`             ${' '.repeat(20)} lite=${show(b)}`);
  }
}

console.log(`\nRESULT: ${checked - diffs}/${checked} identical (type + value)${diffs ? `, ${diffs} DIFFERENCES` : ' — NO PGlite-vs-pg differences visible to the engine'}`);
console.log('covered: bigint (incl. MAX_SAFE edge), int2/int4, numeric (19 digits), text, bool, jsonb, uuid,');
console.log('         timestamptz/timestamp/date literals, now() (type + 5 s clock skew), rowCount/rows/keys,');
console.log('         and every column type of a real projects row. Configured in ONE place: src/pg.js.');

await real.end();
await lite.close();
process.exitCode = diffs === 0 ? 0 : 1;

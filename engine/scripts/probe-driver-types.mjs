// probe-driver-types.mjs — OFFLINE (no secrets, no network): what JS type does
// each driver give for the SQL types the engine uses? Used to decide where the
// ONE type-conversion point goes (6a-2 fix #1).
import pg from 'pg';
import { openTestDb } from '../src/db.js';

console.log('--- node-postgres DEFAULT type parsers (before any src/pg.js import) ---');
for (const [oid, name] of [[20, 'int8/bigint'], [21, 'int2'], [23, 'int4'], [1700, 'numeric'],
  [16, 'bool'], [1184, 'timestamptz'], [1082, 'date'], [1114, 'timestamp'], [3802, 'jsonb'], [2950, 'uuid']]) {
  const p = pg.types.getTypeParser(oid);
  let sample;
  try {
    sample = p(name === 'bool' ? 't' : name === 'timestamptz' ? '2026-01-02T03:04:05.123+00:00'
      : name === 'date' ? '2026-01-02' : name === 'timestamp' ? '2026-01-02T03:04:05.123'
      : name === 'numeric' ? '12.34' : name === 'uuid' ? '11111111-2222-3333-4444-555555555555'
      : name === 'jsonb' ? '{"a":1}' : '1144869684');
  } catch (err) { sample = `THROWS ${err.message}`; }
  console.log(`  oid=${String(oid).padEnd(5)} ${name.padEnd(12)} -> ${typeof sample} ${String(sample).slice(0, 45)}`);
}
console.log('  getTypeParser is a function:', typeof pg.types.getTypeParser === 'function',
  '| setTypeParser is a function:', typeof pg.types.setTypeParser === 'function');

console.log('\n--- PGlite (the local test driver) ---');
const db = await openTestDb();
const q = async (label, sql) => {
  const r = await db.query(sql);
  const v = r.rows[0][Object.keys(r.rows[0])[0]];
  console.log(`  ${label.padEnd(34)} -> ${typeof v} ${String(v).slice(0, 45)}`);
};
await q('1144869684::bigint', `SELECT 1144869684::bigint AS v`);
await q('count(*) (int8)', `SELECT count(*) AS v FROM (VALUES (1),(2)) t(x)`);
await q('42::int4', `SELECT 42::int4 AS v`);
await q('12.34::numeric', `SELECT 12.34::numeric AS v`);
await q(`'{"a":1}'::jsonb`, `SELECT '{"a":1}'::jsonb AS v`);
await q('now()::timestamptz', `SELECT now() AS v`);
await q('now()::timestamp', `SELECT now()::timestamp AS v`);
await q('current_date', `SELECT current_date AS v`);
await q('true::bool', `SELECT true AS v`);
await q('gen_random_uuid()', `SELECT gen_random_uuid() AS v`);
const r0 = await db.query(`SELECT 1 AS a, 2 AS b`);
console.log('  result keys:', Object.keys(r0).join(', '), '| rowCount:', r0.rowCount, '| rows len:', r0.rows.length);
console.log('  has exec:', typeof db.exec, '| has query:', typeof db.query);

// does PGlite expose a type-parser API? (this decides how parity is configured)
const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(db));
console.log('  PGlite instance members:', proto.join(', '));
console.log('  PGlite own keys:', Object.keys(db).join(', '));
await db.close();

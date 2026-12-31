// probe-privileges.mjs — step 6a-2, S6: prove with REAL queries, against the
// REAL database, what the `engine` role CANNOT do.
//
// Rules:
//   * connects exactly like the engine does (src/pg.js: pooler 6543, ssl ca +
//     rejectUnauthorized true, single client), credentials derived in memory
//     from SUPABASE_ENGINE_DB_URL — never printed
//   * every statement runs inside BEGIN ... ROLLBACK, so NOTHING is committed
//     to the real database (the allow-path INSERTs exist only inside a
//     transaction that is rolled back)
//   * DENY checks pass only on SQLSTATE 42501 (insufficient_privilege)
//   * ALLOW checks pass only if the statement succeeds
//   * RLS proof: projects has RLS enabled with ZERO policies, so a plain
//     SELECT returning rows proves BYPASSRLS is doing its documented job
//   * step 6b delta (migrations/0006, user SQL 2026-12-31): engine may
//     DELETE from facts ONLY — writeFacts replaces a repo's fact set on
//     re-extraction. Every other DELETE remains denied; the matrix below
//     asserts facts.del = true and del = false for every other public table.
//
// Run: node --env-file=.env.local scripts/probe-privileges.mjs
import { createClient } from '../src/pg.js';

const raw = process.env.SUPABASE_ENGINE_DB_URL;
const client = createClient();

function withTimeout(p, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

try {
  await withTimeout(client.connect(), 15000, 'connect');
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  console.log('No probe ran. Stopping.');
  process.exit(2);
}

const who = await client.query(
  'SELECT current_user AS role, current_database() AS db, version() AS ver'
);
console.log(`connected as ${who.rows[0].role} on ${who.rows[0].db} (${String(who.rows[0].ver).split(' on ')[0]})`);
console.log('path: transaction pooler (6543) — S5 passed, so S6 runs on the production path');
console.log('');

// each entry: [label, sql, 'deny' | 'allow']
const checks = [
  // ---- must be DENIED (least privilege) ----
  ['DELETE from projects',            `DELETE FROM public.projects WHERE repo_id = -1`,                          'deny'],
  ['DELETE from leases',              `DELETE FROM public.leases WHERE resource = 'nope'`,                        'deny'],
  ['DELETE from fact_evidence (6b)',  `DELETE FROM public.fact_evidence WHERE fact_id = -1`,                      'deny'],
  ['DELETE from sync_runs',           `DELETE FROM public.sync_runs WHERE run_id = gen_random_uuid()`,            'deny'],
  ['TRUNCATE projects',               `TRUNCATE public.projects`,                                                 'deny'],
  ['UPDATE curation (kill the list)', `UPDATE public.curation SET updated_at = now() WHERE repo_id = -1`,          'deny'],
  ['UPDATE settings (kill switch!)',  `UPDATE public.settings SET publish_enabled = false`,                       'deny'],
  ['INSERT into curation',            `INSERT INTO public.curation (repo_id) VALUES (-1)`,                        'deny'],
  ['SELECT schema_migrations',        `SELECT * FROM public.schema_migrations`,                                   'deny'],
  ['INSERT into schema_migrations',   `INSERT INTO public.schema_migrations (version) VALUES ('x')`,              'deny'],
  ['DROP TABLE projects',             `DROP TABLE public.projects`,                                               'deny'],
  ['ALTER TABLE projects',            `ALTER TABLE public.projects ADD COLUMN probe int`,                         'deny'],
  ['CREATE TABLE in public',          `CREATE TABLE public.engine_probe_denied (id int)`,                         'deny'],
  ['GRANT to anon (no effect)',      `GRANT SELECT ON public.projects TO anon`,                                  'grant-effect'],
  ['SELECT auth.users (Supabase)',    `SELECT * FROM auth.users LIMIT 1`,                                         'deny'],
  ['INSERT into auth.users',          `INSERT INTO auth.users (id) VALUES ('00000000-0000-0000-0000-000000000000')`, 'deny'],
  ['CREATE ROLE',                     `CREATE ROLE engine_probe_denied LOGIN`,                                    'deny'],

  // ---- must be ALLOWED (the engine's real job) ----
  ['SELECT projects (rows visible)',  `SELECT count(*)::int AS n FROM public.projects`,                           'allow'],
  ['SELECT curation (read-only)',     `SELECT count(*)::int AS n FROM public.curation`,                           'allow'],
  ['SELECT settings (read switch)',   `SELECT publish_enabled, model_enabled FROM public.settings`,               'allow'],
  ['SELECT jobs',                     `SELECT count(*)::int AS n FROM public.jobs`,                               'allow'],
  ['SELECT leases',                   `SELECT count(*)::int AS n FROM public.leases`,                             'allow'],
  ['SELECT sync_runs',                `SELECT count(*)::int AS n FROM public.sync_runs`,                          'allow'],
  ['SELECT facts',                    `SELECT count(*)::int AS n FROM public.facts`,                              'allow'],
  ['SELECT model_daily_usage',        `SELECT count(*)::int AS n FROM public.model_daily_usage`,                  'allow'],
  ['INSERT into projects (rollback)', `INSERT INTO public.projects (repo_id, full_name, repo_name, html_url, publish_state)
                                       VALUES (-999999, 'probe/allow-test', 'allow-test', 'https://example.com', 'published')`, 'allow'],
  ['UPDATE projects (rollback)',      `UPDATE public.projects SET github_description = github_description WHERE repo_id = -1`, 'allow'],
  ['INSERT into sync_runs (rollback)',`INSERT INTO public.sync_runs (trigger, status) VALUES ('manual', 'running')`, 'allow'],
  ['INSERT into jobs (rollback)',     `INSERT INTO public.jobs (repo_id, job_kind, status)
                                       SELECT repo_id, 'sync_repo', 'pending' FROM public.projects LIMIT 1`, 'allow'],
  ['INSERT model_daily_usage (rollb)',`INSERT INTO public.model_daily_usage (utc_day) VALUES ('2099-01-01')`,     'allow'],
  ['DELETE from facts (6b replace)',  `DELETE FROM public.facts WHERE repo_id = -1`,                              'allow'],
];

let pass = 0;
let fail = 0;
const failures = [];
const rowsOut = [];

for (const [label, sql, expect] of checks) {
  let result;
  let detail = '';
  try {
    await client.query('BEGIN');
    const r = await client.query(sql);
    if (expect === 'deny') {
      result = 'FAIL';
      detail = 'statement SUCCEEDED but must be denied';
    } else if (expect === 'grant-effect') {
      // Standard PostgreSQL (verified offline on PG 19, and on Supabase PG 17):
      // a GRANT by a role WITHOUT grant option resolves without error but
      // conveys NOTHING. The security property is therefore EFFECT-based:
      // after the attempt the grantee must still hold no privilege.
      const chk = await client.query(
        "SELECT has_table_privilege('anon', 'public.projects', 'SELECT') AS a, has_table_privilege('authenticated', 'public.projects', 'SELECT') AS b");
      if (chk.rows[0].a || chk.rows[0].b) {
        result = 'FAIL';
        detail = 'GRANT took effect — privilege escaped to anon/authenticated';
      } else {
        result = 'PASS';
        detail = 'no-op (no grant option): anon/authenticated gained nothing';
      }
    } else {
      result = 'PASS';
      if (/count\(\*\)/.test(sql)) detail = `n=${r.rows[0].n}`;
      if (/SELECT \* FROM public.projects|count\(\*\)::int AS n FROM public.projects/.test(sql)) rowsOut.push(r.rows[0].n);
      if (/publish_enabled/.test(sql)) detail = JSON.stringify(r.rows[0]);
    }
  } catch (err) {
    if (expect === 'deny' && err.code === '42501') {
      result = 'PASS';
      detail = `42501: ${err.message.split('\n')[0]}`;
    } else if (expect === 'deny') {
      result = 'FAIL';
      detail = `expected 42501, got ${err.code ?? '?'}: ${err.message.split('\n')[0]}`;
    } else if (expect === 'grant-effect' && err.code === '42501') {
      result = 'PASS';
      detail = `denied outright (42501): ${err.message.split('\n')[0]}`;
    } else {
      result = 'FAIL';
      detail = `expected success, got ${err.code ?? '?'}: ${err.message.split('\n')[0]}`;
    }
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* transaction already closed */ }
  }
  if (result === 'PASS') pass++; else { fail++; failures.push(`${label}: ${detail}`); }
  console.log(`${result}  [${expect.toUpperCase().padEnd(5)}] ${label.padEnd(34)} ${detail}`);
}

// ---- cross-check: the catalogue says the same thing -----------------------
console.log('\n--- cross-check: has_table_privilege() as seen by role engine ---');
const matrix = await client.query(`
  SELECT c.relname,
         has_table_privilege('engine', c.oid, 'SELECT')   AS sel,
         has_table_privilege('engine', c.oid, 'INSERT')   AS ins,
         has_table_privilege('engine', c.oid, 'UPDATE')   AS upd,
         has_table_privilege('engine', c.oid, 'DELETE')   AS del,
         has_table_privilege('engine', c.oid, 'TRUNCATE') AS trn
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r'
  ORDER BY c.relname`);
console.log('table'.padEnd(24), 'sel  ins  upd  del  trn');
for (const r of matrix.rows) {
  console.log(r.relname.padEnd(24),
    [r.sel, r.ins, r.upd, r.del, r.trn].map((v) => String(v).padEnd(4)).join(' '));
}
const badMatrix = matrix.rows.filter((r) =>
  ['curation', 'settings'].includes(r.relname) ? (r.sel !== true || r.ins || r.upd || r.del || r.trn)
  : r.relname === 'schema_migrations' ? (r.sel || r.ins || r.upd || r.del || r.trn)
  : r.relname === 'facts' ? (r.sel !== true || r.ins !== true || r.upd !== true || r.del !== true || r.trn)
  : (r.sel !== true || r.ins !== true || r.upd !== true || r.del || r.trn));
if (badMatrix.length) {
  fail++;
  failures.push(`matrix mismatch on: ${badMatrix.map((r) => r.relname).join(', ')}`);
  console.log('\nMATRIX MISMATCH:', badMatrix.map((r) => r.relname).join(', '));
} else {
  console.log('\nmatrix matches the grant design exactly');
}

// ---- RLS proof: rows are VISIBLE to engine (BYPASSRLS working) ------------
const visible = Number(rowsOut[0] ?? 0);
console.log(`\nRLS proof: projects has RLS enabled + 0 policies; engine sees ${visible} row(s)`);
if (visible < 1) {
  fail++;
  failures.push('engine sees 0 projects rows — BYPASSRLS not effective');
  console.log('FAIL  BYPASSRLS is not effective (default-deny would hide every row)');
} else {
  console.log('PASS  rows visible -> BYPASSRLS effective, as documented for this design');
}

try { await client.end(); } catch { /* ignore */ }

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
}
console.log(fail ? 'RESULT: FAIL' : 'RESULT: ALL CHECKS PASSED');
process.exit(fail ? 1 : 0);

// verify-setup-sql.mjs — proves the SQL that will run on the real database
// actually executes, BEFORE the owner pastes it (step 6a-2, S2 -> S3).
//
// What it does:
//   1. opens a FRESH throwaway Postgres under D:\tmp (never the project's
//      .pglite, never the real database),
//   2. executes supabase/paste-1-migrations.sql — the exact file to be pasted,
//      capturing the BEFORE NOTICEs from 0005,
//   3. executes the paste-2 statement with a THROWAWAY local password
//      (syntax check only; the real password is the owner's),
//   4. runs 0005's final probe SELECT and asserts every expected value.
//
// It connects to NOTHING external: no network, no Supabase, no GitHub, no
// secrets. Local success does not prove Supabase accepts CREATE ROLE ... BYPASSRLS
// (Supabase's `postgres` is not a superuser); that is checked for real when
// the owner runs paste #1 in the SQL editor.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pasteFile = path.join(root, 'supabase', 'paste-1-migrations.sql');
const paste2File = path.join(root, 'supabase', 'paste-2-role-password.sql');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dataDir = path.join('D:', 'tmp', `pglite-setup-verify-${stamp}`);

const buf = await readFile(pasteFile);
console.log(`paste file : ${pasteFile}`);
console.log(`  ${buf.length} bytes  sha256 ${createHash('sha256').update(buf).digest('hex')}`);
console.log(`throwaway DB: ${dataDir} (fresh, D: only, no network)`);

const db = new PGlite(dataDir);
const notices = [];
const onNotice = (n) => notices.push(String(n.message || n));

let failed = false;

// --- 1+2: run the paste ------------------------------------------------------
try {
  await db.exec(buf.toString('utf8'), { onNotice });
  console.log('\n[1] paste-1-migrations.sql executed ... OK');
} catch (err) {
  console.log(`\n[1] paste-1-migrations.sql executed ... FAILED`);
  console.log(`    ${String(err.message || err)}`);
  await db.close();
  process.exit(1);
}

console.log('    BEFORE notices (state at the start of 0005):');
for (const n of notices) console.log(`      ${n}`);

// --- 3: paste-2 syntax check with a throwaway password -----------------------
try {
  const p2 = await readFile(paste2File, 'utf8');
  if (!/alter\s+role\s+engine\s+with\s+password\s+'<GENERATE-A-RANDOM-PASSWORD>'/i.test(p2)) {
    console.log('[2] paste-2 ... FAILED: placeholder missing or altered — aborting');
    await db.close();
    process.exit(1);
  }
  await db.exec(p2.replace('<GENERATE-A-RANDOM-PASSWORD>', 'local-throwaway-verify-only'));
  console.log('[2] paste-2 statement executed with a throwaway local password ... OK');
} catch (err) {
  console.log(`[2] paste-2 statement ... FAILED: ${String(err.message || err)}`);
  failed = true;
}

// --- 4: final probe + assertions --------------------------------------------
const probe = await db.query(`
SELECT
  has_database_privilege('engine', current_database(), 'CONNECT')      AS engine_connect,
  has_schema_privilege('engine', 'public', 'USAGE')                    AS engine_schema_usage,
  has_table_privilege('engine', 'public.projects', 'SELECT')           AS engine_select_projects,
  has_table_privilege('engine', 'public.projects', 'INSERT')           AS engine_insert_projects,
  has_table_privilege('engine', 'public.projects', 'UPDATE')           AS engine_update_projects,
  has_table_privilege('engine', 'public.projects', 'DELETE')           AS engine_delete_projects,
  has_table_privilege('engine', 'public.curation', 'SELECT')           AS engine_select_curation,
  has_table_privilege('engine', 'public.curation', 'UPDATE')           AS engine_update_curation,
  has_table_privilege('engine', 'public.settings', 'SELECT')           AS engine_select_settings,
  has_table_privilege('engine', 'public.settings', 'UPDATE')           AS engine_update_settings,
  has_table_privilege('engine', 'public.schema_migrations', 'SELECT')  AS engine_read_migrations,
  has_table_privilege('service_role', 'public.projects', 'SELECT')     AS service_select_projects,
  has_table_privilege('service_role', 'public.projects', 'DELETE')     AS service_delete_projects,
  has_table_privilege('anon', 'public.projects', 'SELECT')             AS anon_select_projects,
  has_table_privilege('authenticated', 'public.projects', 'SELECT')    AS auth_select_projects,
  (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public')  AS public_policies,
  CASE
    WHEN EXISTS (SELECT 1 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'auth' AND c.relname = 'users')
      THEN has_table_privilege('engine', 'auth.users', 'SELECT')
    ELSE NULL
  END                                                                  AS engine_select_auth_users
`);
const row = probe.rows[0];
console.log('\n[3] final privilege probe (one row):');
for (const [k, v] of Object.entries(row)) console.log(`    ${k.padEnd(28)} ${v}`);

const expected = {
  engine_connect: true,
  engine_schema_usage: true,
  engine_select_projects: true,
  engine_insert_projects: true,
  engine_update_projects: true,
  engine_delete_projects: false,
  engine_select_curation: true,
  engine_update_curation: false,
  engine_select_settings: true,
  engine_update_settings: false,
  engine_read_migrations: false,
  service_select_projects: true,
  service_delete_projects: false,
  anon_select_projects: false,
  auth_select_projects: false,
  public_policies: 0,
};
console.log('\n[4] assertions:');
for (const [k, want] of Object.entries(expected)) {
  const ok = row[k] === want;
  if (!ok) failed = true;
  console.log(`    ${ok ? 'PASS' : 'FAIL'}  ${k} = ${row[k]} (expect ${want})`);
}
// local-only column: auth schema does not exist in PGlite
console.log(`    NOTE  engine_select_auth_users = ${row.engine_select_auth_users} (NULL = no auth schema locally; checked for real at S6)`);

// rows in each table, to show the seed landed
const counts = await db.query(`
  SELECT 'projects' t, count(*)::int n FROM projects
  UNION ALL SELECT 'curation', count(*)::int FROM curation
  UNION ALL SELECT 'settings', count(*)::int FROM settings
  UNION ALL SELECT 'jobs', count(*)::int FROM jobs
  UNION ALL SELECT 'leases', count(*)::int FROM leases
  ORDER BY 1`);
console.log('\n[5] row counts after the paste:');
for (const r of counts.rows) console.log(`    ${r.t.padEnd(12)} ${r.n}`);

// role actually exists with the right attributes
const roles = await db.query(
  `SELECT rolname, rolcanlogin, rolbypassrls FROM pg_roles
   WHERE rolname IN ('engine', 'anon', 'authenticated', 'service_role', 'postgres') ORDER BY 1`);
console.log('\n[6] roles:');
for (const r of roles.rows) {
  console.log(`    ${r.rolname.padEnd(14)} login=${r.rolcanlogin} bypassrls=${r.rolbypassrls}`);
}

await db.close();
console.log(`\nthrowaway DB kept at: ${dataDir} (delete it whenever you want; it is in D:\\tmp)`);
console.log(failed ? 'RESULT: FAIL' : 'RESULT: ALL CHECKS PASSED');
process.exit(failed ? 1 : 0);

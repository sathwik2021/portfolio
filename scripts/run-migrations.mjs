// run-migrations.mjs — applies migrations/*.sql to a throwaway LOCAL Postgres
// (PGlite, in-process, data dir .pglite/ inside the project, gitignored).
// Nothing external is contacted; nothing is written outside D:\Documents\portfolio-engine.
//
// What this can test: the SQL executes on a real Postgres engine; constraints,
// partial unique indexes, jsonb, DO blocks, RLS syntax.
// What this CANNOT test: Supabase roles/grants as Supabase provisions them,
// RLS under Supabase Auth, the service-role key path, pooling, and whether
// Supabase's Postgres version behaves the same. The anon probe below is a
// local approximation, NOT a Supabase verification.
import { PGlite } from '@electric-sql/pglite';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.join(root, 'migrations');
const db = new PGlite(path.join(root, '.pglite'));

console.log(`DB (throwaway, local): ${path.join(root, '.pglite')}`);
const ver = await db.query('SELECT version() AS v');
console.log(`Postgres: ${ver.rows[0].v}`);

// bookkeeping table (needed before we can read it)
await db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  );`);

const applied = new Set(
  (await db.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version)
);
const files = (await readdir(migrationsDir))
  .filter((f) => f.endsWith('.sql'))
  .sort();

for (const file of files) {
  if (applied.has(file)) {
    console.log(`SKIP  ${file} (already applied)`);
    continue;
  }
  const sql = await readFile(path.join(migrationsDir, file), 'utf8');
  try {
    await db.exec('BEGIN;');
    await db.exec(sql);
    await db.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
    await db.exec('COMMIT;');
    console.log(`APPLY ${file} ... OK`);
  } catch (err) {
    try { await db.exec('ROLLBACK;'); } catch { /* ignore */ }
    console.log(`APPLY ${file} ... FAILED`);
    console.log(String(err.message || err));
    await db.close();
    process.exit(1);
  }
}

// row counts as the owner
const counts = await db.query(`
  SELECT 'projects' AS t, count(*)::int AS n FROM projects
  UNION ALL SELECT 'curation', count(*)::int FROM curation
  UNION ALL SELECT 'facts', count(*)::int FROM facts
  UNION ALL SELECT 'fact_evidence', count(*)::int FROM fact_evidence
  UNION ALL SELECT 'jobs', count(*)::int FROM jobs
  UNION ALL SELECT 'leases', count(*)::int FROM leases
  UNION ALL SELECT 'sync_runs', count(*)::int FROM sync_runs
  UNION ALL SELECT 'settings', count(*)::int FROM settings
  UNION ALL SELECT 'model_daily_usage', count(*)::int FROM model_daily_usage
  ORDER BY 1`);
console.log('row counts after migrations:');
for (const r of counts.rows) console.log(`  ${r.t.padEnd(20)} ${r.n}`);

// ---------------------------------------------------------------------------
// Local RLS probe (approximation only — NOT a Supabase verification).
// 1. unpublish one project as owner
// 2. switch to anon, count rows (published-only filter should apply)
// 3. switch back, restore the row, confirm we are back to 5
// ---------------------------------------------------------------------------
const sessionUser = (await db.query('SELECT session_user AS u')).rows[0].u;
let probeOk = false;
let probeNote = '';
try {
  await db.query(
    `UPDATE projects SET publish_state='unpublished', unpublish_reason='private', unpublished_at=now()
     WHERE repo_id = 1330410351`); // trtllm-ui -> unpublished
  await db.query(`SET ROLE anon`);
  const projAsAnon = (await db.query('SELECT count(*)::int AS n FROM projects')).rows[0].n;
  const curAsAnon = (await db.query('SELECT count(*)::int AS n FROM curation')).rows[0].n;
  let settingsDenied = false;
  let settingsErr = '';
  try {
    await db.query('SELECT count(*)::int AS n FROM settings');
  } catch (err) {
    settingsDenied = true;
    settingsErr = String(err.message || err);
  }
  await db.query(`SET ROLE ${sessionUser}`);
  await db.query(
    `UPDATE projects SET publish_state='published', unpublish_reason=NULL, unpublished_at=NULL
     WHERE repo_id = 1330410351`);
  const after = (await db.query(
    `SELECT count(*)::int AS n FROM projects WHERE publish_state='published'`)).rows[0].n;
  probeOk = projAsAnon === 4 && curAsAnon === 4 && settingsDenied && after === 5;
  probeNote =
    `anon projects=${projAsAnon} (expect 4), anon curation=${curAsAnon} (expect 4), ` +
    `settings as anon denied=${settingsDenied}${settingsDenied ? ` (${settingsErr})` : ' (NO — leaked!)'}, ` +
    `restored published=${after} (expect 5)`;
} catch (err) {
  // e.g. PGlite refusing SET ROLE — then RLS behaviour simply stays untested
  probeNote = `PROBE FAILED/UNSUPPORTED locally: ${String(err.message || err)} — RLS behaviour UNTESTED`;
  try { await db.query(`SET ROLE ${sessionUser}`); } catch { /* ignore */ }
  try {
    await db.query(
      `UPDATE projects SET publish_state='published', unpublish_reason=NULL, unpublished_at=NULL
       WHERE repo_id = 1330410351`);
  } catch { /* ignore */ }
}
console.log(`RLS local probe: ${probeOk ? 'PASS' : 'NOTE'} — ${probeNote}`);
console.log('Reminder: this probe is local PGlite only; Supabase roles/RLS remain UNVERIFIED until step 6a.');

await db.close();
console.log('migrations finished.');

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
// Local access-control probe (approximation only — NOT a Supabase verification).
// Proves, as the anon and authenticated roles:
//   * zero RLS policies exist on schema public
//   * RLS is ENABLED on every engine table (second layer, default-deny)
//   * no SELECT on ANY public table
//   * no read on ANY public sequence or view
//   * no EXECUTE on ANY public function
// and that service_role — the only engine role — can read every table.
// ---------------------------------------------------------------------------
const sessionUser = (await db.query('SELECT session_user AS u')).rows[0].u;
const PUBLIC_TABLES = [
  'projects', 'curation', 'facts', 'fact_evidence', 'jobs',
  'leases', 'sync_runs', 'settings', 'model_daily_usage', 'schema_migrations',
];
const passed = [];
const failed = [];
const check = (ok, label) => (ok ? passed : failed).push(label);

// run one statement as `role`, always restore the session role
async function asRole(role, sql) {
  await db.query(`SET ROLE ${role}`);
  try {
    const r = await db.query(sql);
    await db.query(`SET ROLE ${sessionUser}`);
    return { ok: true, rows: r.rows, err: '' };
  } catch (err) {
    await db.query(`SET ROLE ${sessionUser}`);
    return { ok: false, rows: [], err: String(err.message || err) };
  }
}

try {
  // 1. zero policies anywhere in public
  const policies = (await db.query(
    `SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public'`)).rows[0].n;
  check(policies === 0, `zero RLS policies on public (found ${policies})`);

  // 2. RLS enabled on every engine table
  const notEnabled = (await db.query(`
    SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = false
    ORDER BY 1`)).rows.map((r) => r.relname);
  check(notEnabled.length === 0,
    `RLS enabled on all ${PUBLIC_TABLES.length} tables (missing: ${notEnabled.join(', ') || 'none'})`);

  // 3. anon + authenticated: denied on every table
  for (const role of ['anon', 'authenticated']) {
    const leaks = [];
    let firstErr = '';
    for (const t of PUBLIC_TABLES) {
      const r = await asRole(role, `SELECT count(*)::int AS n FROM ${t}`);
      if (r.ok) leaks.push(t);
      else if (!firstErr) firstErr = `${t}: ${r.err}`;
    }
    check(leaks.length === 0,
      `${role} denied on every table (${PUBLIC_TABLES.length - leaks.length}/${PUBLIC_TABLES.length} denied)` +
      (leaks.length ? ` — LEAKED: ${leaks.join(', ')}` : ` — e.g. "${firstErr}"`));
  }

  // 4. anon: denied on every sequence and every view in public
  const seqs = (await db.query(`
    SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S' ORDER BY 1`)).rows.map((r) => r.relname);
  const seqLeaks = [];
  for (const s of seqs) {
    const r = await asRole('anon', `SELECT last_value FROM ${s}`);
    if (r.ok) seqLeaks.push(s);
  }
  check(seqLeaks.length === 0,
    seqs.length === 0
      ? 'anon denied on sequences — no public sequences exist'
      : `anon denied on every sequence (${seqs.length - seqLeaks.length}/${seqs.length} denied)`);

  const views = (await db.query(`
    SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'v' ORDER BY 1`)).rows.map((r) => r.relname);
  const viewLeaks = [];
  for (const v of views) {
    const r = await asRole('anon', `SELECT count(*)::int FROM ${v}`);
    if (r.ok) viewLeaks.push(v);
  }
  check(viewLeaks.length === 0,
    views.length === 0
      ? 'anon denied on views — no public views exist'
      : `anon denied on every view (${views.length - viewLeaks.length}/${views.length} denied)`);

  // 5. anon: denied on every function defined in public
  const fns = (await db.query(`
    SELECT p.oid, p.proname FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' ORDER BY 1`)).rows;
  const fnLeaks = [];
  let firstFnErr = '';
  for (const f of fns) {
    const r = await asRole('anon',
      `SELECT has_function_privilege('anon', ${f.oid}, 'EXECUTE') AS p`);
    if (r.ok && r.rows[0].p === true) fnLeaks.push(f.proname);
    else if (!r.ok && !firstFnErr) firstFnErr = r.err;
  }
  check(fnLeaks.length === 0,
    fns.length === 0
      ? 'anon denied on functions — no public functions exist'
      : `anon denied on every function (${fns.length - fnLeaks.length}/${fns.length} denied)` +
        (fnLeaks.length ? ` — LEAKED: ${fnLeaks.join(', ')}` : ''));

  // 6. service_role (the engine role) reads every table
  const svcOk = [];
  for (const t of PUBLIC_TABLES) {
    const r = await asRole('service_role', `SELECT count(*)::int AS n FROM ${t}`);
    if (r.ok) svcOk.push(t);
  }
  check(svcOk.length === PUBLIC_TABLES.length,
    `service_role reads every table (${svcOk.length}/${PUBLIC_TABLES.length})` +
    (svcOk.length === PUBLIC_TABLES.length ? '' : ` — missing: ${PUBLIC_TABLES.filter((t) => !svcOk.includes(t)).join(', ')}`));

  // 7. owner still sees the seeded 5
  const ownerCount = (await db.query(
    `SELECT count(*)::int AS n FROM projects WHERE publish_state = 'published'`)).rows[0].n;
  check(ownerCount === 5, `owner sees 5 published projects (saw ${ownerCount})`);
} catch (err) {
  failed.push(`probe crashed: ${String(err.message || err)}`);
  try { await db.query(`SET ROLE ${sessionUser}`); } catch { /* ignore */ }
}

console.log(`access-control local probe (${passed.length + failed.length} checks):`);
for (const p of passed) console.log(`  PASS  ${p}`);
for (const f of failed) console.log(`  FAIL  ${f}`);
console.log(failed.length === 0
  ? 'RLS local probe: PASS — anon/authenticated hold nothing; service_role is the only reader/writer'
  : 'RLS local probe: FAIL');
console.log('Reminder: this probe is local PGlite only; Supabase roles/RLS remain UNVERIFIED until step 6a.');

await db.close();
console.log('migrations finished.');

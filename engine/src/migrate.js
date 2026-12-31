// migrate.js — apply pending migrations/*.sql to an open LOCAL PGlite database.
// Single source of truth shared by scripts/run-migrations.mjs and
// scripts/validate-sample.mjs: a fresh checkout has no .pglite (it is
// gitignored), so validate must be able to bring its own database up to date.
// Bookkeeping = schema_migrations (one row per applied file), so a second run
// SKIPs everything. Throws after ROLLBACK if a migration fails.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export async function applyPendingMigrations(db, { dir, log = () => {} }) {
  // bookkeeping table (needed before we can read it)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );`);

  const applied = new Set(
    (await db.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version)
  );
  const files = (await readdir(dir))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const appliedNow = [];
  for (const file of files) {
    if (applied.has(file)) {
      log(`SKIP  ${file} (already applied)`);
      continue;
    }
    const sql = await readFile(path.join(dir, file), 'utf8');
    try {
      await db.exec('BEGIN;');
      await db.exec(sql);
      await db.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      await db.exec('COMMIT;');
      log(`APPLY ${file} ... OK`);
      appliedNow.push(file);
    } catch (err) {
      try { await db.exec('ROLLBACK;'); } catch { /* ignore */ }
      log(`APPLY ${file} ... FAILED`);
      log(String(err.message || err));
      throw err;
    }
  }
  return appliedNow;
}

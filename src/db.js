// db.js — PGlite connection + migration helpers + explicit transactions.
// Tests use in-memory PGlite (nothing written to disk); scripts/run-migrations.mjs
// keeps using the .pglite data dir. PGlite is a single-connection local Postgres
// (WASM); it is NOT Supabase — roles/grants/RLS/pooling stay UNVERIFIED until
// step 6a-2 against the real service.
import { PGlite } from '@electric-sql/pglite';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.join(root, 'migrations');

export async function openMemoryDb() {
  return new PGlite();
}

export async function migrationSqlFiles() {
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const out = [];
  for (const f of files) out.push({ file: f, sql: await readFile(path.join(migrationsDir, f), 'utf8') });
  return out;
}

// Fresh in-memory database with every migration applied (test helper).
export async function openTestDb() {
  const db = await openMemoryDb();
  for (const { sql } of await migrationSqlFiles()) await db.exec(sql);
  // Step 6b: suites opt in (ENGINE_ROLE_TEST=1) to run as the ENGINE ROLE —
  // owner-run tests hid the missing facts DELETE grant until the first real
  // extraction failed with "permission denied for table facts". Migrations
  // above must stay owner (engine cannot CREATE/GRANT); everything after this
  // line runs with exactly the engine's privileges, so any missing grant
  // fails locally instead of on the real database. Fixture writes to the
  // user-managed tables (curation/settings) switch back via asOwner() in the
  // test files — the engine is denied those by design (S6).
  if (process.env.ENGINE_ROLE_TEST === '1') await db.exec('SET ROLE engine');
  return db;
}

// Explicit BEGIN/COMMIT/ROLLBACK — the same pattern scripts/run-migrations.mjs
// already uses against PGlite. Used by runSync so the lease guard, the
// reconcile writes and the publish writes are one atomic unit: if the guard
// fails, EVERYTHING in the run rolls back (a stale worker writes nothing).
//
// Driver note (found 2026-12-30 against the REAL Supabase): PGlite exposes
// exec(sql) but node-postgres exposes only query(sql) — the first real sync
// failed with "db.exec is not a function". BEGIN/COMMIT/ROLLBACK are plain
// statements both drivers accept, so feature-detect instead of assuming.
const execStmt = (db, sql) => (typeof db.exec === 'function' ? db.exec(sql) : db.query(sql));

export async function withTransaction(db, fn) {
  await execStmt(db, 'BEGIN');
  try {
    const result = await fn();
    await execStmt(db, 'COMMIT');
    return result;
  } catch (err) {
    try { await execStmt(db, 'ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

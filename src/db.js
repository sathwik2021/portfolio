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
  return db;
}

// Explicit BEGIN/COMMIT/ROLLBACK — the same pattern scripts/run-migrations.mjs
// already uses against PGlite. Used by runSync so the lease guard, the
// reconcile writes and the publish writes are one atomic unit: if the guard
// fails, EVERYTHING in the run rolls back (a stale worker writes nothing).
export async function withTransaction(db, fn) {
  await db.exec('BEGIN');
  try {
    const result = await fn();
    await db.exec('COMMIT');
    return result;
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

// src/pg.js — the ONLY module that knows how to reach the real Supabase.
//
// Follows Supabase's documented serverless rules (all read 2026-12-29):
//   * shared pooler, TRANSACTION mode, port 6543  -> comes from the URL shape
//     the owner pasted into .env.local (docs: connecting-to-postgres,
//     "A serverless or edge function | Shared pooler, transaction mode")
//   * one pool per warm instance, created lazily ONCE, max 1 connection
//     (docs: "Create the client once at module scope, not per request" /
//     "Set the pool to 1 connection")
//   * prepared statements: NEVER pass `name` to query() — the transaction
//     pooler does not support them (Supabase KB, "Disabling prepared
//     statements", node-postgres: "Omit the name value")
//   * ssl: { ca, rejectUnauthorized: true } — the server is verified against
//     Supabase's root certificate (user decision Q4-B)
//   * no session state across statements (no SET, no advisory locks, no temp
//     tables) — transaction mode does not preserve it
//
// Secrets: the URL is read from .env.local at runtime (node --env-file) and
// is never logged. Every string that reaches the console goes through
// redact() first.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// ---------------------------------------------------------------------------
// THE ONE place database types are converted (user fix, step 6a-2 #1).
//
// node-postgres returns bigint (OID 20) as a STRING by default, while GitHub
// returns ids as JSON numbers. The first real sync therefore recorded
// id_mismatch for all 5 repos (`1144869684 !== "1144869684"`), and the
// pin/unpin Maps were keyed by two different types at once — the two halves
// masked each other, which is why nothing was unpublished (fixing only one
// half would have caused a mass unpublish). Converting at the DRIVER boundary
// means every id the engine sees — projects.repo_id, facts.id, jobs.id,
// count(*), sync_runs.notes — is a number, so no String()/Number() is
// scattered through src/.
//
// Exactness: GitHub repo ids sit far below Number.MAX_SAFE_INTEGER (2^53), so
// Number() is lossless for them; this project stores ids and counts only, and
// numeric columns keep their exact string form (never converted here).
//
// pg.types is process-global: this runs once at import and applies to every
// client this process creates — there is exactly one driver in this repo.
export const INT8_OID = 20;
export const DATE_OID = 1082;

/** bigint -> Number when exactly representable, BigInt otherwise. This is the
 *  SAME rule PGlite's bigint parser uses, so both drivers hand the engine
 *  byte-identical values for every int8 (audit: scripts/audit-driver-types.mjs)
 *  and a full-range bigint stays exact instead of silently rounding. */
export const parseInt8 = (v) => {
  if (v === null || v === undefined) return v;
  const b = BigInt(v);
  return b < Number.MIN_SAFE_INTEGER || b > Number.MAX_SAFE_INTEGER ? b : Number(b);
};

/** date -> UTC midnight, NOT node-postgres's default local midnight. PGlite
 *  parses date-only strings per the ES spec (UTC), and the schema's one date
 *  column is model_daily_usage.utc_day — a UTC calendar day, so a
 *  local-midnight Date would shift the day boundary on any non-UTC host.
 *  (No ±infinity dates exist in this database.) */
export const parseDateUtc = (v) => (v === null || v === undefined ? v : new Date(v));

pg.types.setTypeParser(INT8_OID, parseInt8);
pg.types.setTypeParser(DATE_OID, parseDateUtc);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ROOT_CERT = path.join(root, 'supabase', 'supabase-root.crt');

/** TLS options: Supabase's root CA + full verification. No fallback, no
 *  `rejectUnauthorized:false` anywhere in this repo. */
export function sslOptions() {
  if (!existsSync(ROOT_CERT)) {
    throw new Error(`missing root certificate: ${ROOT_CERT} (download it from Supabase Project Settings > Database)`);
  }
  return { ca: readFileSync(ROOT_CERT), rejectUnauthorized: true };
}

export function engineUrl() {
  const url = process.env.SUPABASE_ENGINE_DB_URL;
  if (!url) throw new Error('SUPABASE_ENGINE_DB_URL is not set — fill .env.local (S4 step 3)');
  return url;
}

/** Non-secret description of the connection URL: the password is reduced to a
 *  boolean and never leaves this function. */
export function urlShape(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { parseable: false };
  }
  return {
    parseable: true,
    scheme: u.protocol.replace(':', ''),
    role: (u.username || '').split('.')[0] || null,
    hasPassword: Boolean(u.password),
    host: u.hostname,
    port: u.port || null,
    database: (u.pathname || '').replace(/^\//, '') || null,
  };
}

/** Remove anything credential-shaped from a string before it is printed. */
export function redact(text, rawUrl) {
  let s = String(text ?? '');
  if (rawUrl) {
    try {
      s = s.split(rawUrl).join('***URL***');
      const pw = new URL(rawUrl).password;
      if (pw && pw.length >= 4) s = s.split(pw).join('***');
    } catch {
      /* unparseable URL: fall through to the generic rule */
    }
  }
  return s.replace(/\/\/[^@\s]+@/g, '//***@');
}

/** One client, e.g. for a test that needs a REAL second connection. */
export function createClient(ssl = sslOptions()) {
  return new pg.Client({ connectionString: engineUrl(), ssl });
}

/** Shared pool for engine code. Lazy singleton: created on first use, never
 *  per request, max 1 connection (Supabase's serverless guidance). */
let pool = null;
export function getPool() {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: engineUrl(),
      ssl: sslOptions(),
      max: 1,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
  }
  return pool;
}

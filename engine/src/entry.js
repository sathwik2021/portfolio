// entry.js — scheduled and manual entry points (deployed in step 7a).
//
//   scheduledEntry — called by the Vercel Schedule every 15 minutes; runs the
//     worker directly (never trigger the schedule by hand). NOT exposed over
//     HTTP and NOT wired to any schedule in 7a.
//   manualEntryHandler — "check now": authorised by a server-side secret
//     read from the environment AT RUNTIME (ENGINE_MANUAL_SECRET). The secret
//     is never echoed, never logged, never part of the frontend bundle.
//
// Step-7a hardening (user decision 2026-12-31):
//   * timing-safe compare: both sides are hashed with SHA-256 first, so
//     timingSafeEqual compares two fixed 32-byte digests — length and content
//     are both hidden, and a missing/undefined secret can never match
//         (!secret || provided !== secret)  ->  constant-time digest compare
//   * cooldown: after authentication, a second manual run inside
//     MANUAL_COOLDOWN_MS of the previous one's START is refused with 429 +
//     Retry-After. Read from sync_runs (engine has SELECT), so it survives
//     instance recycling — an in-memory timer would not. Fail-closed: if the
//     cooldown query itself fails, no sync runs.
//   * auth logging: "allowed"/"denied" + run id only — never the header
//     value, never the secret, never the provided string.
//   * GET is refused (405): this endpoint is server-to-server only. The
//     router may already have set a CORS header on the response, but no
//     OPTIONS handler exists anywhere, so a browser preflight for the
//     required x-engine-secret header always fails — no web page can call it.
import { createHash, timingSafeEqual } from 'node:crypto';
import { runSync } from './sync-run.js';
import { sendJson } from './api/http.js';

/** Cooldown window for the manual endpoint (10 minutes, proposed value the
 *  user may change). Measured from the START of the previous manual run. */
export const MANUAL_COOLDOWN_MS = 10 * 60 * 1000;

/** Constant-time secret check. Both sides are hashed to a fixed 32 bytes
 *  before timingSafeEqual, so compare time does not depend on the provided
 *  value's length or content. Returns false when no expected secret exists. */
export function secretMatches(provided, expected) {
  if (!expected) return false;
  const a = createHash('sha256').update(String(provided ?? '')).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

export async function scheduledEntry({ db, github }) {
  return runSync({ db, github, trigger: 'schedule' });
}

export async function manualEntryHandler(req, res, { db, github, secret = process.env.ENGINE_MANUAL_SECRET } = {}) {
  const provided = req && req.headers ? req.headers['x-engine-secret'] : undefined;

  if (!req || req.method !== 'POST') {
    return sendJson(res, 405, { error: 'method not allowed' });
  }
  if (!secretMatches(provided, secret)) {
    console.log('[manual] denied: bad secret'); // allowed/denied only, no values
    return sendJson(res, 403, { error: 'forbidden' });
  }

  // Cooldown (fail closed: a broken check means NO run, never an unguarded one)
  try {
    const cutoff = new Date(Date.now() - MANUAL_COOLDOWN_MS).toISOString();
    const recent = (await db.query(
      `SELECT count(*)::int AS n FROM sync_runs
        WHERE trigger = 'manual' AND started_at > $1`, [cutoff])).rows[0];
    if (recent && recent.n > 0) {
      console.log('[manual] denied: cooldown');
      res.setHeader('Retry-After', String(Math.ceil(MANUAL_COOLDOWN_MS / 1000)));
      return sendJson(res, 429, { error: 'cooldown' });
    }
  } catch (err) {
    console.error('[manual] cooldown check failed:', String((err && err.message) || err));
    return sendJson(res, 500, { error: 'internal error' });
  }

  try {
    const result = await runSync({ db, github, trigger: 'manual' });
    console.log(`[manual] allowed: run ${result.runId} status=${result.status}`);
    return sendJson(res, 200, { ok: result.ok, runId: result.runId, status: result.status });
  } catch (err) {
    console.error('[manual] error:', String((err && err.message) || err));
    return sendJson(res, 500, { error: 'internal error' });
  }
}

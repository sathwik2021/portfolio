// entry.js — scheduled and manual entry points (wired to Vercel in step 6a-2;
// here they are built and tested locally).
//
//   scheduledEntry — called by the Vercel Schedule every 15 minutes; runs the
//     worker directly (never trigger the schedule by hand).
//   manualEntryHandler — "check now": authorised by a server-side secret
//     read from the environment AT RUNTIME (ENGINE_MANUAL_SECRET). The secret
//     is never echoed, never logged, never part of the frontend bundle.
//     Tests set a throwaway value in-process only; no real secret exists in
//     this session. Hardening (timing-safe compare, cooldown, auth logging)
//     is step 7's scope.
import { runSync } from './sync-run.js';
import { sendJson } from './api/http.js';

export async function scheduledEntry({ db, github }) {
  return runSync({ db, github, trigger: 'schedule' });
}

export async function manualEntryHandler(req, res, { db, github, secret = process.env.ENGINE_MANUAL_SECRET } = {}) {
  const provided = req && req.headers ? req.headers['x-engine-secret'] : undefined;
  if (!secret || !provided || provided !== secret) {
    return sendJson(res, 403, { error: 'forbidden' });
  }
  try {
    const result = await runSync({ db, github, trigger: 'manual' });
    return sendJson(res, 200, { ok: result.ok, runId: result.runId, status: result.status });
  } catch (err) {
    console.error('[manual] error:', String((err && err.message) || err));
    return sendJson(res, 500, { error: 'internal error' });
  }
}

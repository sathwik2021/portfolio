// api/health.js — GET /health returns ONLY status and the last successful
// sync time (security rule, MASTER_PROMPT §5). Nothing else leaks: no counts,
// no errors, no repo names.
//
// "Success" is honest (user fix, step 6a-2 #4): a run that recorded an
// id_mismatch is NOT a quiet success. It is excluded from lastSuccess, so the
// step-7 uptime monitor (which alerts when last success goes stale) fires on
// exactly the anomaly that used to hide behind status='ok'. Shape is unchanged:
// { status, lastSuccess }.
import { setCors, sendJson } from './http.js';

export async function healthHandler(req, res, { db } = {}) {
  setCors(res);
  const urlPath = String(req.url || '').split('?')[0];
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  if (urlPath !== '/health') return sendJson(res, 404, { error: 'not found' });
  try {
    // A run counts only if it finished ok AND recorded no id_mismatch.
    // notes is jsonb: missing path (older/empty notes) -> NULL -> counts as
    // clean (COALESCE); empty array -> counts; any entry -> excluded.
    const r = (await db.query(
      `SELECT max(finished_at) AS last_success
         FROM sync_runs
        WHERE status = 'ok'
          AND COALESCE((notes -> 'privacy' -> 'id_mismatch') = '[]'::jsonb, true)`)).rows[0];
    const lastSuccess = r && r.last_success ? new Date(r.last_success).toISOString() : null;
    return sendJson(res, 200, { status: 'ok', lastSuccess });
  } catch (err) {
    console.error('[health] error:', String((err && err.message) || err));
    return sendJson(res, 500, { error: 'internal error' });
  }
}

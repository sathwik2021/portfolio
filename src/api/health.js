// api/health.js — GET /health returns ONLY status and the last successful
// sync time (security rule, MASTER_PROMPT §5). Nothing else leaks: no counts,
// no errors, no repo names.
import { setCors, sendJson } from './http.js';

export async function healthHandler(req, res, { db } = {}) {
  setCors(res);
  const urlPath = String(req.url || '').split('?')[0];
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  if (urlPath !== '/health') return sendJson(res, 404, { error: 'not found' });
  try {
    const r = (await db.query(
      `SELECT max(finished_at) AS last_success FROM sync_runs WHERE status = 'ok'`)).rows[0];
    const lastSuccess = r && r.last_success ? new Date(r.last_success).toISOString() : null;
    return sendJson(res, 200, { status: 'ok', lastSuccess });
  } catch (err) {
    console.error('[health] error:', String((err && err.message) || err));
    return sendJson(res, 500, { error: 'internal error' });
  }
}

// api/projects.js — GET /v1/projects.
//
// Serves ONLY the stored published payloads (last_valid_payload) of published,
// non-hidden projects — the copy written by the publish transaction after
// validation. Nothing here writes. Per-project validation on read means one
// corrupt stored copy is dropped (and would be recorded by the publisher
// instead) while every other project still serves: one bad project can never
// break the whole response.
import { readStoredProjects, validatePayload } from '../payload.js';
import { setCors, sendJson } from './http.js';

export async function projectsHandler(req, res, { db } = {}) {
  setCors(res); // FIRST line: every response, including errors, gets CORS
  const urlPath = String(req.url || '').split('?')[0];

  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'method not allowed' });
  }
  if (urlPath !== '/v1/projects') {
    return sendJson(res, 404, { error: 'not found' });
  }
  try {
    const { projects, dropped } = await readStoredProjects(db);
    if (dropped.never.length || dropped.invalid.length) {
      // recorded, never fatal: a project with no valid stored version is not served
      console.log(`[v1/projects] dropped: never_valid=${JSON.stringify(dropped.never)} invalid=${JSON.stringify(dropped.invalid)}`);
    }
    const payload = { projects };
    if (!validatePayload(payload)) {
      throw new Error(`assembled payload failed schema: ${validatePayload.errorsText(validatePayload.errors)}`);
    }
    return sendJson(res, 200, payload);
  } catch (err) {
    console.error('[v1/projects] error:', String((err && err.message) || err));
    return sendJson(res, 500, { error: 'internal error' });
  }
}

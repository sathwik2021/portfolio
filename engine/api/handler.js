// api/handler.js — the ONE Vercel serverless entry point for the engine
// project (second project, root directory `engine/`, branch feature/engine,
// region iad1). Step 7a.
//
// Routes (rewrites in engine/vercel.json send these paths here):
//   GET  /v1/projects  -> public, stored published payloads only (CORS *)
//   GET  /health       -> public, { status, lastSuccess } only (CORS *)
//   POST /v1/sync      -> manual "check now": x-engine-secret, constant-time
//                          compare, 10-minute cooldown. The router sets
//                          Access-Control-Allow-Origin on every response, but
//                          there is NO OPTIONS handler: a browser sending a
//                          custom header must preflight, the preflight fails,
//                          so no web page can ever reach this route.
//   GET  /diag         -> TEMPORARY bundle proof (secret-gated). Remove this
//                          route + vercel.json rewrite and redeploy right
//                          after 7a verification (user decision 2026-12-31).
//
// /diag returns ONLY public metadata: CA cert present + byte count, contract
// schema present + its $id, the connection URL's role/port/database (never the
// host, never the URL, never the password), and the Node version.
//
// Database: ONE pg.Client per warm instance (lazy, reconnects after a pooler
// drop) — never a pool here, because withTransaction issues BEGIN/COMMIT on
// one connection and a pool would hand different connections to each query.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, engineUrl, urlShape, ROOT_CERT } from '../src/pg.js';
import { createGitHub } from '../src/github.js';
import { projectsHandler } from '../src/api/projects.js';
import { healthHandler } from '../src/api/health.js';
import { manualEntryHandler, secretMatches } from '../src/entry.js';
import { setCors, sendJson } from '../src/api/http.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_PATH = path.join(root, 'contract', 'v1.projects.schema.json');

// --- lazy per-instance dependencies -----------------------------------------
let dbPromise = null;
function defaultDb() {
  if (!dbPromise) {
    dbPromise = (async () => {
      const client = createClient();
      client.on('error', () => {
        // pooler dropped the connection: forget it, the next request reconnects
        dbPromise = null;
        client.end().catch(() => {});
      });
      await client.connect();
      return client;
    })().catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

let ghClient = null;
function defaultGithub() {
  if (!ghClient) ghClient = createGitHub({ token: process.env.GITHUB_TOKEN });
  return ghClient;
}

const resolve = (v, fallback) => (typeof v === 'function' ? v() : (v !== undefined ? v : fallback()));

// --- TEMPORARY: /diag bundle proof (remove after 7a) ------------------------
function diagHandler(req, res) {
  setCors(res);
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  const provided = req && req.headers ? req.headers['x-engine-secret'] : undefined;
  if (!secretMatches(provided, process.env.ENGINE_MANUAL_SECRET)) {
    console.log('[diag] denied: bad secret'); // allowed/denied only, no values
    return sendJson(res, 403, { error: 'forbidden' });
  }

  const report = {
    caCert: { present: false, bytes: 0 },
    schema: { present: false, id: null },
    db: { set: false },
    node: process.version,
  };
  try {
    report.caCert.present = existsSync(ROOT_CERT);
    if (report.caCert.present) report.caCert.bytes = statSync(ROOT_CERT).size;
  } catch { /* stays false */ }
  try {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
    report.schema.present = true;
    report.schema.id = schema.$id ?? null;
  } catch { /* stays false */ }
  try {
    // role/port/database only — urlShape().host is deliberately NOT copied
    const shape = urlShape(engineUrl());
    report.db = {
      set: shape.parseable === true,
      role: shape.role ?? null,
      port: shape.port ?? null,
      database: shape.database ?? null,
    };
  } catch { /* env var missing -> set:false, message would only name the var */ }

  console.log('[diag] allowed');
  return sendJson(res, 200, report);
}

// --- router -----------------------------------------------------------------
export function createRouter(deps = {}) {
  return async function router(req, res) {
    setCors(res); // FIRST: every response carries CORS, including 404/405/500
    let p = String((req && req.url) || '/').split('?')[0];
    // rewrites may present the destination path; normalise either form
    if (p === '/api/handler' || p.startsWith('/api/handler/')) {
      p = p.slice('/api/handler'.length) || '/';
      req = { ...req, url: p };
    }

    try {
      if (p === '/v1/projects') {
        return await projectsHandler(req, res, { db: await resolve(deps.db, defaultDb) });
      }
      if (p === '/health') {
        return await healthHandler(req, res, { db: await resolve(deps.db, defaultDb) });
      }
      if (p === '/v1/sync') {
        return await manualEntryHandler(req, res, {
          db: await resolve(deps.db, defaultDb),
          github: resolve(deps.github, defaultGithub),
        });
      }
      if (p === '/diag') return diagHandler(req, res);
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      // never leak internals; details go to the function logs only
      console.error('[router] error:', String((err && err.message) || err));
      return sendJson(res, 500, { error: 'internal error' });
    }
  };
}

export default createRouter();

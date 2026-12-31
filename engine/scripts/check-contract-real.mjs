// check-contract-real.mjs — step 6a-2 S9: the REAL /v1/projects response,
// served by the real handler against the REAL Supabase database, validated
// against contract/v1.projects.schema.json — plus GET /health on the real
// database (this is the first time the id_mismatch-excluding query runs on
// real PostgreSQL 17). READ-ONLY: the handler only SELECTs.
//
// Run: node --env-file=.env.local scripts/check-contract-real.mjs
import Ajv from 'ajv';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '../src/pg.js';
import { projectsHandler } from '../src/api/projects.js';
import { healthHandler } from '../src/api/health.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schema = JSON.parse(await readFile(path.join(root, 'contract', 'v1.projects.schema.json'), 'utf8'));
const ajv = new Ajv({ allErrors: true });
const validate = ajv.compile(schema);

const EXPECTED_ORDER = ['nexus', 'manga', 'codex', 'cctv', 'trtllm-ui'];
let failed = 0;
const ok = (cond, label, extra = '') => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failed += 1;
};

function fakeRes() {
  const headers = {};
  return {
    statusCode: 0, headers, body: null,
    setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); },
    end(b) { this.body = b; },
  };
}
async function call(handler, req) {
  const res = fakeRes();
  await handler(req, res, { db });
  return { status: res.statusCode, headers: res.headers, raw: res.body ?? '', json: res.body ? JSON.parse(res.body) : null };
}

const db = createClient();
await db.connect();

try {
  // ---- 1. GET /v1/projects against the real database ---------------------
  console.log('--- [1] GET /v1/projects (real handler, real Supabase, read-only) ---');
  const r = await call(projectsHandler, { method: 'GET', url: '/v1/projects', headers: {} });
  ok(r.status === 200, `HTTP ${r.status}`);
  ok(r.headers['access-control-allow-origin'] === '*', 'ACAO *');
  ok(!('access-control-allow-credentials' in r.headers), 'no credentials header');

  const valid = validate(r.json);
  ok(valid, 'response validates against contract/v1.projects.schema.json',
    valid ? `${r.json.projects.length} projects` : JSON.stringify(validate.errors.slice(0, 3)));
  if (!valid) for (const e of validate.errors) console.log(`      ${e.instancePath} ${e.message}`);

  const ids = r.json.projects.map((p) => p.id);
  ok(JSON.stringify(ids) === JSON.stringify(EXPECTED_ORDER),
    'display order', ids.join(', '));

  const internal = ['repo_id', 'publish_state', 'attempts', 'next_retry_at', 'lease_token',
    'pinned_order', 'publish_enabled', 'evidence'];
  const leaks = internal.filter((k) => JSON.stringify(r.json).includes(`"${k}"`));
  ok(leaks.length === 0, 'no internal engine fields anywhere in the body', leaks.join(',') || 'none');

  console.log('  served projects:');
  for (const p of r.json.projects) {
    console.log(`    ${p.id.padEnd(16)} ${String(p.name).padEnd(22)} cat=${p.category.padEnd(12)} `
      + `years=${String(p.years).padEnd(11)} demo=${p.demoUrl ? 'yes' : 'no '} `
      + `stack=${p.stack.length} featured=${p.featured}`);
  }

  // ---- 2. GET /health on the real database -------------------------------
  console.log('\n--- [2] GET /health (real PostgreSQL 17, id_mismatch-excluding query) ---');
  const h = await call(healthHandler, { method: 'GET', url: '/health', headers: {} });
  ok(h.status === 200, `HTTP ${h.status}`);
  ok(JSON.stringify(Object.keys(h.json).sort()) === JSON.stringify(['lastSuccess', 'status']),
    'shape is exactly [lastSuccess, status] (MASTER_PROMPT §5)');
  ok(h.json.status === 'ok', 'status=ok');
  ok(h.json.lastSuccess !== null && !Number.isNaN(Date.parse(h.json.lastSuccess)), 'lastSuccess parses',
    String(h.json.lastSuccess));

  // which runs the health rule counts, and which it excludes
  const runs = (await db.query(`
    SELECT run_id, status, finished_at,
           COALESCE(jsonb_array_length(notes -> 'privacy' -> 'id_mismatch'), -1) AS mismatches
      FROM sync_runs ORDER BY finished_at`)).rows;
  console.log('  run classification under the new rule:');
  for (const run of runs) {
    const counted = run.status === 'ok' && run.mismatches === 0;
    console.log(`    ${String(run.run_id).slice(0, 8)} status=${run.status.padEnd(7)} `
      + `id_mismatch=${run.mismatches < 0 ? 'absent' : run.mismatches} `
      + `${counted ? 'COUNTED ' : 'EXCLUDED'} (${run.finished_at})`);
  }
  const latestCounted = runs.filter((x) => x.status === 'ok' && x.mismatches === 0).pop();
  ok(latestCounted && new Date(h.json.lastSuccess).getTime() === new Date(latestCounted.finished_at).getTime(),
    'lastSuccess = the newest CLEAN run', latestCounted ? String(latestCounted.run_id).slice(0, 8) : 'none');
  const mismatchRuns = runs.filter((x) => x.mismatches > 0);
  ok(mismatchRuns.length > 0
      && mismatchRuns.every((x) => new Date(h.json.lastSuccess).getTime() !== new Date(x.finished_at).getTime()),
    'lastSuccess never equals any id_mismatch run',
    `${mismatchRuns.length} mismatched run(s) present in the real history`);

  console.log(`\nRESULT: ${failed === 0 ? 'S9 CONTRACT + HEALTH PASS on the real database' : `${failed} CHECK(S) FAILED`}`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  await db.end().catch(() => {});
}

// validate-sample.mjs — proves the contract end to end:
//   1. contract/sample-projects.json validates against the JSON Schema
//   2. a payload INJECTED with internal engine fields is REJECTED
//      (attempts, next_retry_at, lease tokens, kill switch, counters, ...)
//   3. a payload assembled FROM THE DATABASE (seed + fallback rules) validates
//   4. the DB-assembled payload for the five current projects is DEEP-EQUAL to
//      the sample's first five entries -> lossless PROJECTS migration
import Ajv from 'ajv';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { applyPendingMigrations } from '../src/migrate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schema = JSON.parse(await readFile(path.join(root, 'contract', 'v1.projects.schema.json'), 'utf8'));
const sample = JSON.parse(await readFile(path.join(root, 'contract', 'sample-projects.json'), 'utf8'));

const ajv = new Ajv({ allErrors: true });
const validate = ajv.compile(schema);
let failed = false;

// --- 1. sample validates --------------------------------------------------
const sampleOk = validate(sample);
console.log(`[1] sample vs schema: ${sampleOk ? 'PASS' : 'FAIL'}`);
if (!sampleOk) {
  failed = true;
  for (const e of validate.errors) console.log(`    ${e.instancePath} ${e.message}`);
}
console.log(`    sample contains ${sample.projects.length} projects (5 current + 1 FICTIONAL example newly pinned with no curation)`);

// --- 2. internal fields must be rejected ----------------------------------
const dirty = JSON.parse(JSON.stringify(sample));
Object.assign(dirty, {
  kill_switch: false,
  model_requests_today: 12,
  internal_note: 'must not ship',
});
Object.assign(dirty.projects[0], {
  attempts: 3,
  next_retry_at: '2026-12-29T10:00:00Z',
  lease_token: '11111111-2222-3333-4444-555555555555',
  publish_state: 'published',
  unpublish_reason: null,
  repo_id: 1221532936,
  evidence: [{ file: 'app.py', line: 12 }],
});
const dirtyOk = validate(dirty);
const rejected = dirtyOk
  ? []
  : [...new Set(validate.errors.map((e) => e.instancePath || '(root)'))];
console.log(`[2] payload with internal fields: ${dirtyOk ? 'FAIL (leaked!)' : 'PASS (rejected)'}`);
if (dirtyOk) failed = true;
else console.log(`    rejected at: ${rejected.join(', ')}`);
if (dirtyOk === false) {
  const allowed = rejected.length > 0;
  if (!allowed) failed = true;
}

// --- 3. payload assembled from the database validates ---------------------
const db = new PGlite(path.join(root, '.pglite'));
// A fresh checkout has no .pglite (gitignored): bring the schema up to date
// ourselves instead of crashing on "relation does not exist".
{
  const appliedNow = await applyPendingMigrations(db, {
    dir: path.join(root, 'migrations'),
    log: (l) => console.log(`    ${l}`),
  });
  if (appliedNow.length) {
    console.log(`    .pglite was missing/pending — applied ${appliedNow.length} migration(s) before checks 3-4`);
  }
}
const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const slugify = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const deriveYears = (created, pushed) => {
  if (!created) return null;
  const cy = String(created).slice(0, 4);
  if (!pushed) return cy;
  const py = String(pushed).slice(0, 4);
  return cy === py ? cy : `${cy}–${py}`;
};

const rows = (await db.query(`
  SELECT p.repo_id, p.repo_name, p.html_url, p.homepage, p.github_description,
         p.github_created_at, p.github_pushed_at, p.model_prose, p.pinned_order,
         c.slug, c.display_name, c.category, c.tagline, c.years, c.description,
         c.detail, c.stages, c.featured, c.sort_order, c.hidden, c.stack,
         c.demo_url, c.show_repo_link, c.show_demo_link
  FROM projects p
  LEFT JOIN curation c ON c.repo_id = p.repo_id
  WHERE p.publish_state = 'published'
    AND (c.hidden IS NULL OR c.hidden = false)
  ORDER BY (c.sort_order IS NULL)::int,
           COALESCE(c.sort_order, p.pinned_order, 999999), p.repo_id`)).rows;

// evidenced-fact stacks (empty at seed time, but the fallback is exercised)
const factRows = (await db.query(`
  SELECT repo_id, value FROM facts WHERE kind = 'technology' ORDER BY repo_id, value`)).rows;
const factsByRepo = new Map();
for (const f of factRows) {
  if (!factsByRepo.has(f.repo_id)) factsByRepo.set(f.repo_id, []);
  factsByRepo.get(f.repo_id).push(f.value);
}

const dbPayload = {
  projects: rows.map((r) => {
    const repoUrl = r.html_url;                                   // always present
    const curatedDemo = r.demo_url;                               // curated value if present
    const demoUrl = curatedDemo ?? (r.homepage && r.homepage.startsWith('https://') ? r.homepage : null);
    return {
      id: r.slug ?? slugify(r.repo_name),
      name: r.display_name ?? r.repo_name,
      category: r.category ?? 'Other',
      tagline: r.tagline ?? null,
      years: r.years ?? deriveYears(r.github_created_at, r.github_pushed_at),
      featured: r.featured ?? false,
      stages: asJson(r.stages) ?? null,
      description: r.description ?? r.model_prose ?? r.github_description ?? null,
      detail: r.detail ?? null,
      stack: asJson(r.stack) ?? (factsByRepo.get(r.repo_id) ?? []).slice(0, 8),
      repoUrl,
      demoUrl,
      showRepoLink: r.show_repo_link ?? !!repoUrl,
      showDemoLink: r.show_demo_link ?? !!demoUrl,
    };
  }),
};

const dbOk = validate(dbPayload);
console.log(`[3] DB-assembled payload vs schema: ${dbOk ? 'PASS' : 'FAIL'}`);
if (!dbOk) {
  failed = true;
  for (const e of validate.errors) console.log(`    ${e.instancePath} ${e.message}`);
}

// --- 4. seed -> payload equals sample (losslessness) ----------------------
const dbFive = JSON.stringify(dbPayload.projects.slice(0, 5));
const sampleFive = JSON.stringify(sample.projects.slice(0, 5));
const lossless = dbFive === sampleFive;
console.log(`[4] DB payload[0..4] deep-equals sample[0..4]: ${lossless ? 'PASS' : 'FAIL'}`);
if (!lossless) {
  failed = true;
  for (let i = 0; i < 5; i++) {
    const a = JSON.stringify(dbPayload.projects[i]);
    const b = JSON.stringify(sample.projects[i]);
    if (a !== b) {
      console.log(`    entry ${i} differs:`);
      console.log(`      DB     : ${a}`);
      console.log(`      sample : ${b}`);
    }
  }
}

await db.close();
console.log(failed ? 'RESULT: FAIL' : 'RESULT: ALL CHECKS PASSED');
process.exit(failed ? 1 : 0);

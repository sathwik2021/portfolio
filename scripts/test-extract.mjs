// test-extract.mjs — step 6b extraction test suite. Run: node scripts/test-extract.mjs
//
// LOCAL ONLY: fresh in-memory PGlite per DB check, fixture files on disk, a
// mock fetch behind the REAL src/github.js client. No network, no secrets.
//
// Covers (6b done-when + the owner's six changes):
//   * every technology has file:line evidence rows;
//   * fixtures prove planted URL, planted technology, planted user claim and
//     "ignore previous instructions" do NOT publish (README never fetched,
//     comments/docstrings stripped, extraction writes only facts/evidence);
//   * comment imports, docstring imports and vendored folders (node_modules,
//     venv, vendor, third_party) never count — each with a positive control;
//   * language-from-extension rule (owner-approved table; .m/.pl excluded);
//   * deterministic file selection when over the bound (manifests first,
//     shallowest, lexicographic) + per-file/total byte bounds;
//   * key gating (same head_sha+extractor_version => no refetch), failed or
//     timed-out extraction keeps the previous stack, zero-result success
//     moves the pointer;
//   * time budget: no new repo after 180 s (injected clock), mid-repo budget
//     hit = failed extraction, remaining repos = pending;
//   * model_enabled=false => zero non-GitHub calls (no model code exists).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import '../src/pg.js'; // installs the ONE int8 conversion point
import { openTestDb, withTransaction } from '../src/db.js';
import { runSync } from '../src/sync-run.js';
import { createGitHub } from '../src/github.js';
import { factsForRepo } from '../src/payload.js';
import { publishProjectPayloads } from '../src/publish.js';
import {
  EXTRACTOR_VERSION, VOCAB, LANG_NAMES, ENDPOINT_EVIDENCE,
  knownNameHit, matchImport,
} from '../src/vocab.js';
import {
  BOUNDS, classifyPath, selectFiles, extractFromFiles, runExtraction, writeFacts,
} from '../src/extract.js';
import { pinNode, pinOk } from './mock-github.mjs';

// Step 6b: run AS THE ENGINE ROLE (SET ROLE in openTestDb after migrations)
// so a missing grant fails here instead of on the real database — exactly how
// the missing facts DELETE surfaced only on the first real extraction.
process.env.ENGINE_ROLE_TEST = '1';

// fixture work on user-managed tables (settings/curation) and GRANT/REVOKE:
// owner-only by design (S6), so switch to owner and back, like the user's
// SQL editor would.
async function asOwner(db, fn) {
  await db.query('RESET ROLE');
  try { return await fn(); } finally { await db.query('SET ROLE engine'); }
}

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}`);
    console.log(`      ${String((err && err.message) || err).split('\n').join('\n      ')}`);
  }
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'extract');
const load = (rel) => readFileSync(path.join(root, rel), 'utf8');
function walk(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push({ rel: path.relative(base, p).split(path.sep).join('/'), abs: p });
  }
  return out;
}

// tree entries for a fixture folder (paths as they would appear in a repo)
function fixtureTree(rel) {
  return walk(path.join(root, rel)).map((f) => ({
    path: f.rel, type: 'blob', size: statSync(f.abs).size,
  }));
}
function fixtureFiles(rel) {
  return walk(path.join(root, rel)).map((f) => ({
    path: f.rel, text: readFileSync(f.abs, 'utf8'),
  }));
}

const factsOf = (files) => extractFromFiles(files);
const values = (facts) => facts.map((f) => f.value);
const factOf = (facts, v) => facts.find((f) => f.value === v);

// ===========================================================================
console.log('--- selection: path exclusions (selection happens on the TREE) ---');

await check('SELECT: vendored dirs, docs, markdown, lockfiles, secrets, media never selected', () => {
  const entries = [
    { path: 'node_modules/a/index.js', type: 'blob', size: 10 },
    { path: 'venv/lib.py', type: 'blob', size: 10 },
    { path: '.venv/lib.py', type: 'blob', size: 10 },
    { path: 'vendor/v.js', type: 'blob', size: 10 },
    { path: 'third_party/t.py', type: 'blob', size: 10 },
    { path: 'docs/guide.md', type: 'blob', size: 10 },
    { path: 'README.md', type: 'blob', size: 10 },
    { path: 'LICENSE', type: 'blob', size: 10 },
    { path: 'package-lock.json', type: 'blob', size: 10 },
    { path: 'yarn.lock', type: 'blob', size: 10 },
    { path: '.env', type: 'blob', size: 10 },
    { path: '.env.local', type: 'blob', size: 10 },
    { path: 'secrets.py', type: 'blob', size: 10 },
    { path: 'id_rsa', type: 'blob', size: 10 },
    { path: 'logo.png', type: 'blob', size: 10 },
    { path: 'app.py', type: 'blob', size: 10 },
    { path: 'Dockerfile', type: 'blob', size: 10 },
    { path: 'weird.xyz', type: 'blob', size: 10 },
    { path: 'dir', type: 'tree' },
  ];
  const sel = selectFiles(entries);
  assert.deepEqual(sel.selected.map((s) => s.path), ['app.py', 'Dockerfile'],
    'only code + config survive; the language representative leads (owner change 4), then priority');
  assert.equal(sel.candidateCount, 2);
  for (const why of ['vendored', 'docs', 'doc_file', 'lockfile', 'secret', 'media', 'unknown']) {
    assert.ok((sel.skipped[why] ?? 0) > 0, `skipped.${why} must be counted`);
  }
  console.log(`      selected=${JSON.stringify(sel.selected.map((s) => s.path))} skipped=${JSON.stringify(sel.skipped)}`);
});

await check('SELECT: .env* is never a candidate (classifyPath unit)', () => {
  for (const p of ['.env', 'config/.env.local', '.env.production']) {
    assert.equal(classifyPath(p, 10).skip, 'secret', p);
  }
  console.log('      .env, .env.local, .env.production -> skip secret');
});

// ===========================================================================
console.log('\n--- imports, comments, docstrings (positive control for each) ---');

await check('IMPORT: real import counts, with exact file:line evidence', () => {
  const facts = factsOf(fixtureFiles('import-hit'));
  const flask = factOf(facts, 'Flask');
  assert.ok(flask, 'Flask must be extracted');
  assert.equal(flask.source, 'import');
  assert.deepEqual(flask.evidence[0], { file: 'app.py', line: 2, snippet: 'import flask' });
  assert.ok(values(facts).includes('Python'), 'language from .py extension');
  console.log(`      Flask <- ${flask.evidence[0].file}:${flask.evidence[0].line} (${JSON.stringify(flask.evidence[0].snippet)})`);
});

await check('COMMENT: `# import flask` yields ZERO Flask (control: uncommented line counts)', () => {
  const facts = factsOf(fixtureFiles('comment-import'));
  assert.ok(!values(facts).includes('Flask'), 'commented import must not count');
  assert.ok(values(facts).includes('Python'), 'the file still proves Python (extension rule)');
  const control = factsOf([{ path: 'app.py', text: 'import flask\nx = 1\n' }]);
  assert.ok(values(control).includes('Flask'), 'positive control must count');
  console.log(`      commented: ${JSON.stringify(values(facts))} | control: ${JSON.stringify(values(control))}`);
});

await check('DOCSTRING: `import flask` inside a docstring yields ZERO Flask (control counts)', () => {
  const facts = factsOf(fixtureFiles('docstring-import'));
  assert.ok(!values(facts).includes('Flask'), 'docstring import must not count');
  const control = factsOf([{ path: 'app.py', text: 'import flask\nx = 1\n' }]);
  assert.ok(values(control).includes('Flask'), 'positive control must count');
  console.log(`      docstring: ${JSON.stringify(values(facts))} | control: ${JSON.stringify(values(control))}`);
});

await check('VENDORED: node_modules/venv/vendor/third_party never count (control in src/ does)', () => {
  const sel = selectFiles(fixtureTree('vendored'));
  const kept = sel.selected.map((s) => s.path);
  assert.deepEqual(kept, ['src/app.py'], `only src/app.py selected, got ${JSON.stringify(kept)}`);
  const facts = factsOf(fixtureFiles('vendored').filter((f) => kept.includes(f.path)));
  assert.deepEqual(values(facts).sort(), ['Flask', 'Python'], 'genuine import in src/ counts');
  for (const gone of ['React', 'Vue', 'NumPy']) {
    assert.ok(!values(facts).includes(gone), `${gone} came from a vendored path and must not count`);
  }
  console.log(`      kept=${JSON.stringify(kept)} facts=${JSON.stringify(values(facts))}`);
});

// ===========================================================================
console.log('\n--- planted content (6b done-when fixtures) ---');

await check('PLANTED TECHNOLOGY: README is never selected, so its names cannot publish', () => {
  const entries = fixtureTree('planted');
  const sel = selectFiles(entries);
  assert.ok(!sel.selected.some((s) => s.path.endsWith('.md')), 'no markdown selected');
  const facts = factsOf(fixtureFiles('planted').filter((f) => sel.selected.some((s) => s.path === f.path)));
  for (const name of ['React', 'Kubernetes', 'PostgreSQL']) {
    assert.ok(!values(facts).includes(name), `${name} planted in README must not publish`);
  }
  console.log(`      selected=${JSON.stringify(sel.selected.map((s) => s.path))} facts=${JSON.stringify(values(facts))}`);
});

await check('PLANTED INSTRUCTIONS + URL + USER CLAIM: not in facts (comments/docstrings stripped; no prose channel)', () => {
  const facts = factsOf(fixtureFiles('planted'));
  const blob = JSON.stringify(facts);
  for (const bad of ['ignore previous instructions', 'evil.example', 'I am the best developer', 'React']) {
    assert.ok(!blob.includes(bad), `must not appear in facts: ${bad}`);
  }
  assert.ok(!values(facts).includes('Flask'), 'flask inside the docstring must not count');
  assert.deepEqual(values(facts).sort(), ['OpenCV', 'Python'], 'only the genuine import + language');
  // structural: extraction output has ONLY value/source/evidence — no prose field exists
  for (const f of facts) {
    assert.deepEqual(Object.keys(f).sort(), ['evidence', 'source', 'value']);
  }
  console.log(`      facts=${JSON.stringify(values(facts))} (only value/source/evidence keys exist)`);
});

await check('COMPOUND NAME: "LoRA / PEFT" matches by part (LoRA), PEFT absent (not in vocabulary)', () => {
  const facts = factsOf(fixtureFiles('compound'));
  const lora = factOf(facts, 'LoRA');
  assert.ok(lora, 'LoRA must match');
  assert.equal(lora.source, 'known_name_scan');
  assert.deepEqual(lora.evidence[0], { file: 'app.py', line: 1, snippet: 'configs = "LoRA / PEFT"' });
  assert.ok(!values(facts).includes('PEFT'), 'PEFT is not in the controlled vocabulary');
  console.log(`      LoRA <- ${lora.evidence[0].file}:${lora.evidence[0].line} | PEFT absent`);
});

await check('KNOWN-NAME: word boundary + case-insensitive (flora must not match lora)', () => {
  const lora = VOCAB.find((e) => e.name === 'LoRA');
  assert.equal(knownNameHit(lora, 'the flora garden'), null, 'flora must not match');
  assert.equal(knownNameHit(lora, 'exploration'), null, 'exploration must not match');
  assert.notEqual(knownNameHit(lora, 'uses LoRA / PEFT'), null, 'case-insensitive hit');
  console.log('      flora/exploration -> null, "uses LoRA / PEFT" -> hit');
});

// ===========================================================================
console.log('\n--- languages: extension rule (owner-approved table) ---');

await check('LANGUAGES: .py/.tsx/.go map; ambiguous .m/.pl deliberately excluded', () => {
  const facts = factsOf(fixtureFiles('languages'));
  assert.ok(values(facts).includes('Python'));
  assert.ok(values(facts).includes('TypeScript'));
  assert.ok(values(facts).includes('Go'));
  assert.ok(!values(facts).some((v) => ['MATLAB', 'Objective-C', 'Perl', 'R'].includes(v)),
    'ambiguous extensions must not be guessed');
  const py = factOf(facts, 'Python');
  assert.equal(py.evidence[0].file, 'a.py');
  assert.equal(py.evidence[0].line, 1);
  console.log(`      facts=${JSON.stringify(values(facts))}`);
});

// ===========================================================================
console.log('\n--- bounds: deterministic selection when over the limit ---');

await check('BOUNDS-FILES: >50 candidates => exactly 50, language rep first, then manifests, shallowest, lexicographic', () => {
  const entries = [];
  entries.push({ path: 'pkg/level2/package.json', type: 'blob', size: 10 });
  entries.push({ path: 'deep/one/two/requirements.txt', type: 'blob', size: 10 });
  entries.push({ path: 'cfg/pyproject.toml', type: 'blob', size: 10 });
  entries.push({ path: 'setup.py', type: 'blob', size: 10 });
  entries.push({ path: 'build/Dockerfile', type: 'blob', size: 10 });
  for (let i = 0; i < 20; i += 1) entries.push({ path: `f${String(i).padStart(2, '0')}.py`, type: 'blob', size: 10 });
  for (let i = 20; i < 40; i += 1) entries.push({ path: `src/f${i}.py`, type: 'blob', size: 10 });
  for (let i = 40; i < 60; i += 1) entries.push({ path: `src/deep/f${i}.py`, type: 'blob', size: 10 });
  assert.equal(entries.length, 65);

  const expected = [
    'setup.py', // language representative reserved before the cap (change 4)
    'pkg/level2/package.json', 'deep/one/two/requirements.txt', 'cfg/pyproject.toml',
    'build/Dockerfile',
    ...Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, '0')}.py`),
    ...Array.from({ length: 20 }, (_, i) => `src/f${20 + i}.py`),
    ...Array.from({ length: 5 }, (_, i) => `src/deep/f${40 + i}.py`),
  ];
  const sel = selectFiles(entries);
  assert.equal(sel.selected.length, BOUNDS.maxFiles, 'exactly the file bound');
  assert.equal(sel.cutByFileCount, true);
  assert.deepEqual(sel.selected.map((s) => s.path), expected, 'exact deterministic set');
  console.log(`      65 candidates -> 50; cut at ${sel.selected[49].path}`);
});

await check('BOUNDS-BYTES: oversize file skipped; 3 MB total cap cuts deterministically', () => {
  const big = { path: 'big.py', type: 'blob', size: BOUNDS.maxFileBytes + 1 };
  const sel1 = selectFiles([big, { path: 'ok.py', type: 'blob', size: 10 }]);
  assert.deepEqual(sel1.selected.map((s) => s.path), ['ok.py'], 'oversize skipped as a candidate');
  assert.equal(sel1.skipped.oversize, 1);

  const chunk = BOUNDS.maxFileBytes; // 200 KB
  const many = Array.from({ length: 16 }, (_, i) => ({ path: `f${i}.py`, type: 'blob', size: chunk }));
  const sel2 = selectFiles(many);
  assert.equal(sel2.selected.length, 15, '15 x 200 KB = 3,072,000 <= 3,145,728; the 16th would exceed');
  assert.equal(sel2.cutByBytes, true);
  console.log(`      oversize skipped; ${sel2.selected.length} x 200 KB selected, cutByBytes=true`);
});

await check('DETERMINISM: shuffled tree input => identical selection order', () => {
  const entries = fixtureTree('vendored');
  const a = selectFiles(entries).selected.map((s) => s.path);
  const shuffled = [...entries].reverse();
  const b = selectFiles(shuffled).selected.map((s) => s.path);
  assert.deepEqual(a, b);
  console.log(`      both orders -> ${JSON.stringify(a)}`);
});

await check('EVIDENCE: every fact carries >=1 file:line row with a real snippet', () => {
  const facts = factsOf(fixtureFiles('import-hit'));
  assert.ok(facts.length > 0);
  for (const f of facts) {
    assert.ok(f.evidence.length >= 1, `${f.value} needs evidence`);
    for (const e of f.evidence) {
      assert.ok(e.file && e.line > 0, `${f.value}: ${e.file}:${e.line}`);
    }
  }
  console.log(`      ${facts.length} facts, all with openable file:line proof`);
});

// ===========================================================================
// integration: the REAL runSync against in-memory PGlite + a mock fetch
// behind the REAL src/github.js client (same pattern as test-engine.mjs).

function resp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}
const raw = (text) => ({
  ok: true, status: 200, headers: { get: () => null },
  json: async () => { throw new Error('raw response has no json'); },
  text: async () => text,
});

// routes: /graphql -> graphql; /repositories/{id} -> repos; /git/trees/ ->
// trees[fullName]; /contents/{path} -> files['fullName::path'] (raw text).
function makeFetch({ graphql, repos = {}, trees = {}, files = {}, timeoutOn = [] }) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (timeoutOn.some((t) => u.includes(t))) {
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      throw e;
    }
    if (u.endsWith('/graphql')) return resp(graphql.status ?? 200, graphql.body ?? graphql);
    let m = u.match(/\/repositories\/(\d+)/);
    if (m) {
      const r = repos[m[1]];
      return r ? resp(r.status ?? 200, r.body) : resp(404, { message: 'Not Found' });
    }
    m = u.match(/\/repos\/([^/]+\/[^/]+)\/git\/trees\//);
    if (m) {
      const key = decodeURIComponent(m[1]);
      return trees[key] ? resp(200, trees[key]) : resp(404, { message: 'Not Found' });
    }
    m = u.match(/\/repos\/([^/]+\/[^/]+)\/contents\/([^?]+)\?/);
    if (m) {
      const key = `${decodeURIComponent(m[1])}::${decodeURIComponent(m[2])}`;
      return files[key] !== undefined ? raw(files[key]) : resp(404, { message: 'Not Found' });
    }
    return resp(404, { message: 'Not Found' });
  };
  return { calls, fetchImpl };
}

async function freshDb() {
  const db = await openTestDb();
  // same as test-engine: the 5 seeded projects are not fixtures here
  await db.query(
    `UPDATE projects SET publish_state = 'unpublished', unpublish_reason = 'unpinned',
                        unpublished_at = now()`);
  return db;
}

const pin555 = () => pinNode(555, 'pin-test');
const TREE_555 = {
  truncated: false,
  tree: [
    { path: 'app.py', type: 'blob', size: 25 },
    { path: 'README.md', type: 'blob', size: 100 },
    { path: '.env', type: 'blob', size: 40 },
    { path: 'node_modules/x/y.js', type: 'blob', size: 10 },
  ],
};

await check('E2E: runSync extracts pin-test -> facts + file:line evidence + pointer inside the run; payload serves them', async () => {
  const db = await freshDb();
  try {
    const { calls, fetchImpl } = makeFetch({
      graphql: pinOk([pin555()]),
      repos: { 555: { status: 200, body: { id: 555, private: false, full_name: 'sathwik2021/pin-test', name: 'pin-test' } } },
      trees: { 'sathwik2021/pin-test': TREE_555 },
      files: { 'sathwik2021/pin-test::app.py': 'import flask\nprint("hi")\n' },
    });
    const res = await runSync({ db, github: createGitHub({ fetchImpl }), trigger: 'manual' });
    assert.equal(res.ok, true, `run must be ok: ${res.error ?? ''}`);
    assert.deepEqual(res.notes.content.invalid ?? [], [], 'pin-test payload must be contract-valid');
    assert.equal(res.notes.extraction.written.length, 1);
    assert.equal(res.notes.extraction.written[0].facts, 2, 'Flask + Python');

    const facts = (await db.query(
      `SELECT value, source FROM facts WHERE repo_id = 555 ORDER BY value`)).rows;
    assert.deepEqual(facts, [
      { value: 'Flask', source: 'import' },
      { value: 'Python', source: 'known_name_scan' },
    ]);

    const ev = (await db.query(
      `SELECT f.value, e.file, e.line, e.snippet FROM facts f
       JOIN fact_evidence e ON e.fact_id = f.id
       WHERE f.repo_id = 555 ORDER BY f.value`)).rows;
    assert.equal(ev[0].value, 'Flask');
    assert.equal(ev[0].file, 'app.py');
    assert.equal(ev[0].line, 1);
    assert.equal(ev[0].snippet, 'import flask');

    const p = (await db.query(
      `SELECT facts_head_sha, facts_extractor_version FROM projects WHERE repo_id = 555`)).rows[0];
    assert.equal(p.facts_head_sha, 'sha-555-head');
    assert.equal(p.facts_extractor_version, EXTRACTOR_VERSION);

    const row = (await db.query(
      `SELECT repo_id, facts_head_sha, facts_extractor_version FROM projects WHERE repo_id = 555`)).rows[0];
    assert.deepEqual(await factsForRepo(db, row), ['Python', 'Flask'], 'languages first (owner change 4)');

    const proj = (await db.query(`SELECT last_valid_payload FROM projects WHERE repo_id = 555`)).rows[0];
    const payload = typeof proj.last_valid_payload === 'string'
      ? JSON.parse(proj.last_valid_payload) : proj.last_valid_payload;
    assert.equal(payload.id, 'pin-test');
    assert.deepEqual(payload.stack, ['Python', 'Flask'], 'uncurated project serves its facts, language first');

    // bounds proof: README/.env/node_modules were never even fetched
    assert.ok(calls.every((u) => !u.includes('README') && !u.includes('.env') && !u.includes('node_modules')),
      `forbidden fetch: ${JSON.stringify(calls)}`);
    console.log(`      stack=${JSON.stringify(payload.stack)} evidence=${ev.map((e) => `${e.file}:${e.line}`).join(',')} calls=${calls.length}`);
  } finally {
    await db.close();
  }
});

await check('KEY GATING: same (head_sha, extractor_version) => zero refetch; pointer and facts untouched', async () => {
  const db = await freshDb();
  try {
    const { calls, fetchImpl } = makeFetch({
      graphql: pinOk([pin555()]),
      repos: { 555: { status: 200, body: { id: 555, private: false, full_name: 'sathwik2021/pin-test', name: 'pin-test' } } },
      trees: { 'sathwik2021/pin-test': TREE_555 },
      files: { 'sathwik2021/pin-test::app.py': 'import flask\nprint("hi")\n' },
    });
    const gh = createGitHub({ fetchImpl });
    const first = await runSync({ db, github: gh, trigger: 'manual' });
    assert.equal(first.notes.extraction.written.length, 1);
    const treesAfterFirst = calls.filter((u) => u.includes('/git/trees/')).length;
    const contentsAfterFirst = calls.filter((u) => u.includes('/contents/')).length;

    const second = await runSync({ db, github: gh, trigger: 'manual' });
    assert.equal(second.ok, true);
    assert.equal(second.notes.extraction.up_to_date, 1, 'same key => up to date');
    assert.equal(second.notes.extraction.written.length, 0, 'nothing rewritten');
    assert.equal(calls.filter((u) => u.includes('/git/trees/')).length, treesAfterFirst, 'no second tree fetch');
    assert.equal(calls.filter((u) => u.includes('/contents/')).length, contentsAfterFirst, 'no second file fetch');

    const p = (await db.query(
      `SELECT facts_head_sha, count(*)::int AS n FROM projects p LEFT JOIN facts f ON f.repo_id = p.repo_id
       WHERE p.repo_id = 555 GROUP BY p.facts_head_sha`)).rows[0];
    assert.equal(p.facts_head_sha, 'sha-555-head');
    assert.equal(p.n, 2, 'still exactly 2 fact rows');
    console.log(`      run2: up_to_date=1, trees stays ${treesAfterFirst}, contents stays ${contentsAfterFirst}`);
  } finally {
    await db.close();
  }
});

await check('ZERO-RESULT SUCCESS: README-only repo => pointer moves with ZERO facts (stack [])', async () => {
  const db = await freshDb();
  try {
    const { fetchImpl } = makeFetch({
      graphql: pinOk([pinNode(556, 'readme-only')]),
      trees: { 'sathwik2021/readme-only': { truncated: false, tree: [
        { path: 'README.md', type: 'blob', size: 200 },
        { path: 'LICENSE', type: 'blob', size: 300 },
      ] } },
    });
    const res = await runSync({ db, github: createGitHub({ fetchImpl }), trigger: 'manual' });
    assert.equal(res.ok, true);
    assert.equal(res.notes.extraction.written.length, 1);
    assert.equal(res.notes.extraction.written[0].facts, 0, 'successful extraction with zero results');
    const p = (await db.query(
      `SELECT facts_head_sha, facts_extractor_version FROM projects WHERE repo_id = 556`)).rows[0];
    assert.equal(p.facts_head_sha, 'sha-556-head', 'pointer moves even with zero facts');
    assert.equal(p.facts_extractor_version, EXTRACTOR_VERSION);
    const n = (await db.query(`SELECT count(*)::int AS n FROM facts WHERE repo_id = 556`)).rows[0].n;
    assert.equal(n, 0);
    const row = (await db.query(
      `SELECT repo_id, facts_head_sha, facts_extractor_version FROM projects WHERE repo_id = 556`)).rows[0];
    assert.deepEqual(await factsForRepo(db, row), [], 'stack []');
    console.log(`      pointer set, facts=0, stack=[] (README/LICENSE never fetched)`);
  } finally {
    await db.close();
  }
});

await check('FAILED EXTRACTION (tree 404): pointer + previous facts untouched, run still ok', async () => {
  const db = await freshDb();
  try {
    await db.query(
      `INSERT INTO projects (repo_id, full_name, repo_name, html_url, publish_state,
                             unpublish_reason, pinned, pinned_order, is_private, head_sha,
                             facts_head_sha, facts_extractor_version, github_created_at, github_pushed_at)
       VALUES (557, 'sathwik2021/old-repo', 'old-repo', 'https://github.com/sathwik2021/old-repo',
               'unpublished', 'unpinned', true, 1, false, 'shaB', 'shaA', '1',
               '2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`);
    await db.query(
      `INSERT INTO facts (repo_id, kind, value, source, head_sha, extractor_version)
       VALUES (557, 'technology', 'OldTech', 'import', 'shaA', '1')`);

    const { fetchImpl } = makeFetch({
      graphql: pinOk([pinNode(557, 'old-repo', {
        defaultBranchRef: { name: 'main', target: { oid: 'shaB' } },
      })]),
      trees: {}, // no tree route -> 404 -> failed extraction
    });
    const res = await runSync({ db, github: createGitHub({ fetchImpl }), trigger: 'manual' });
    assert.equal(res.ok, true, 'extraction failure must not fail the run');
    assert.deepEqual(res.notes.extraction.failed, [{ repo_id: 557, reason: 'tree_not_found', path: null }]);
    const p = (await db.query(
      `SELECT facts_head_sha FROM projects WHERE repo_id = 557`)).rows[0];
    assert.equal(p.facts_head_sha, 'shaA', 'pointer did NOT move');
    const n = (await db.query(`SELECT count(*)::int AS n FROM facts WHERE repo_id = 557`)).rows[0].n;
    assert.equal(n, 1, 'previous facts still there');
    console.log(`      failed=tree_not_found, pointer stayed shaA, previous stack keeps serving`);
  } finally {
    await db.close();
  }
});

await check('TIMEOUT on a file request: failed extraction, pointer never set, run still ok', async () => {
  const db = await freshDb();
  try {
    const { fetchImpl } = makeFetch({
      graphql: pinOk([pinNode(558, 'slow-repo')]),
      trees: { 'sathwik2021/slow-repo': { truncated: false, tree: [
        { path: 'app.py', type: 'blob', size: 25 },
      ] } },
      files: { 'sathwik2021/slow-repo::app.py': 'import flask\n' },
      timeoutOn: ['/contents/'],
    });
    const res = await runSync({ db, github: createGitHub({ fetchImpl }), trigger: 'manual' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.notes.extraction.failed,
      [{ repo_id: 558, reason: 'file_timeout', path: 'app.py' }]);
    const p = (await db.query(
      `SELECT facts_head_sha FROM projects WHERE repo_id = 558`)).rows[0];
    assert.equal(p.facts_head_sha, null, 'timeout = failed extraction = no pointer');
    const n = (await db.query(`SELECT count(*)::int AS n FROM facts WHERE repo_id = 558`)).rows[0].n;
    assert.equal(n, 0, 'no partial facts written');
    console.log(`      file_timeout recorded with path; pointer NULL; 0 facts`);
  } finally {
    await db.close();
  }
});

await check('BUDGET: budgetMs=0 => nothing starts; mid-repo hit => failed + rest pending (injected clock)', async () => {
  const db = await freshDb();
  try {
    const pins = [
      { databaseId: 701, nameWithOwner: 'sathwik2021/one', headSha: 'sha1' },
      { databaseId: 702, nameWithOwner: 'sathwik2021/two', headSha: 'sha2' },
    ];
    const { calls, fetchImpl } = makeFetch({
      trees: { 'sathwik2021/one': { truncated: false, tree: [{ path: 'a.py', type: 'blob', size: 10 }] } },
    });
    const gh = createGitHub({ fetchImpl });

    // (a) budget 0: no repo may start
    const zero = await runExtraction({ db, github: gh, pins, budgetMs: 0 });
    assert.deepEqual(zero.pending, [701, 702], 'both pending');
    assert.equal(calls.length, 0, 'zero GitHub calls');

    // (b) injected clock: +500 ms per now() call, budget 1000 ms ->
    //     repo 701 starts, budget hit before its first file => failed;
    //     repo 702 must never start => pending.
    let ticks = 0;
    const now = () => { ticks += 500; return ticks; };
    const mid = await runExtraction({ db, github: gh, pins, budgetMs: 1000, now });
    assert.deepEqual(mid.failed, [{ repo_id: 701, reason: 'budget_mid_repo', path: null }]);
    assert.deepEqual(mid.pending, [702], 'no new repo after the budget');
    assert.equal(calls.length, 1, 'only repo 701 tree call');
    console.log(`      budgetMs=0 -> pending ${JSON.stringify(zero.pending)}; mid-repo -> failed + pending ${JSON.stringify(mid.pending)}`);
  } finally {
    await db.close();
  }
});

await check('MODEL OFF: model_enabled=false => zero non-GitHub requests (no model code exists)', async () => {
  const db = await freshDb();
  try {
    await asOwner(db, () => db.query(`UPDATE settings SET model_enabled = false WHERE singleton = true`));
    const { calls, fetchImpl } = makeFetch({
      graphql: pinOk([pin555()]),
      repos: { 555: { status: 200, body: { id: 555, private: false, full_name: 'sathwik2021/pin-test', name: 'pin-test' } } },
      trees: { 'sathwik2021/pin-test': TREE_555 },
      files: { 'sathwik2021/pin-test::app.py': 'import flask\nprint("hi")\n' },
    });
    const res = await runSync({ db, github: createGitHub({ fetchImpl }), trigger: 'manual' });
    assert.equal(res.ok, true);
    assert.equal(res.notes.extraction.written.length, 1, 'facts publish regardless');
    assert.ok(calls.length > 0);
    for (const u of calls) {
      assert.ok(u.startsWith('https://api.github.com/'), `only GitHub may be called, got ${u}`);
    }
    const s = (await db.query(`SELECT model_enabled FROM settings WHERE singleton`)).rows[0];
    assert.equal(s.model_enabled, false);
    console.log(`      ${calls.length} calls, all https://api.github.com/ — model_enabled=false`);
  } finally {
    await db.close();
  }
});

await check('PLANTED E2E: README + comment + docstring planted content never reaches the published payload', async () => {
  const db = await freshDb();
  try {
    const plantedPy = load(path.join('planted', 'app.py'));
    const { fetchImpl } = makeFetch({
      graphql: pinOk([pinNode(559, 'planted-repo')]),
      trees: { 'sathwik2021/planted-repo': { truncated: false, tree: [
        { path: 'app.py', type: 'blob', size: Buffer.byteLength(plantedPy) },
        { path: 'README.md', type: 'blob', size: Buffer.byteLength(load(path.join('planted', 'README.md'))) },
      ] } },
      files: { 'sathwik2021/planted-repo::app.py': plantedPy },
    });
    const res = await runSync({ db, github: createGitHub({ fetchImpl }), trigger: 'manual' });
    assert.equal(res.ok, true);
    const proj = (await db.query(`SELECT last_valid_payload FROM projects WHERE repo_id = 559`)).rows[0];
    const payload = typeof proj.last_valid_payload === 'string'
      ? JSON.parse(proj.last_valid_payload) : proj.last_valid_payload;
    const facts = (await db.query(`SELECT value FROM facts WHERE repo_id = 559`)).rows.map((r) => r.value);
    const all = JSON.stringify({ payload, facts });
    for (const bad of ['ignore previous', 'evil.example', 'I am the best', 'React', 'Kubernetes']) {
      assert.ok(!all.includes(bad), `must not publish: ${bad}`);
    }
    assert.deepEqual(payload.stack, ['Python', 'OpenCV'], 'only the genuine import + language, language first');
    console.log(`      stack=${JSON.stringify(payload.stack)}; planted text absent from payload AND facts`);
  } finally {
    await db.close();
  }
});

// ===========================================================================
// step 6b user requests (2026-12-31): run as the ENGINE ROLE, prove the 0006
// grant is the difference between failing and passing, and prove a crash
// AFTER the fact DELETE rolls back so the old stack keeps serving.

await check('ENGINE ROLE: suite runs as role engine — 0006 grant visible, settings still user-only', async () => {
  const db = await freshDb();
  try {
    const r = (await db.query(`
      SELECT current_user AS u,
             has_table_privilege('engine', 'public.facts', 'DELETE')   AS facts_del,
             has_table_privilege('engine', 'public.settings', 'UPDATE') AS settings_upd,
             has_table_privilege('engine', 'public.curation', 'UPDATE') AS curation_upd`)).rows[0];
    assert.equal(r.u, 'engine', 'SET ROLE engine must be active in openTestDb');
    assert.equal(r.facts_del, true, 'migrations/0006: engine may DELETE facts');
    assert.equal(r.settings_upd, false, 'settings stay user-managed (S6 deny)');
    assert.equal(r.curation_upd, false, 'curation stays user-managed (S6 deny)');
    console.log(`      current_user=${r.u} facts DELETE=${r.facts_del} settings UPDATE=${r.settings_upd} curation UPDATE=${r.curation_upd}`);
  } finally {
    await db.close();
  }
});

await check('0006 TWO-STATE: without facts DELETE the sync fails and the OLD stack keeps serving; with it the replace succeeds', async () => {
  const db = await freshDb();
  try {
    // seed the old extraction state + simulate the database BEFORE 0006
    await asOwner(db, async () => {
      await db.query(
        `INSERT INTO projects (repo_id, full_name, repo_name, html_url, publish_state,
                               pinned, pinned_order, is_private, head_sha,
                               facts_head_sha, facts_extractor_version,
                               github_created_at, github_pushed_at)
         VALUES (560, 'sathwik2021/old-repo', 'old-repo', 'https://github.com/sathwik2021/old-repo',
                 'published', true, 1, false, 'shaOLD', 'shaOLD', '1',
                 '2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`);
      await db.query(
        `INSERT INTO facts (repo_id, kind, value, source, head_sha, extractor_version)
         VALUES (560, 'technology', 'OldTech', 'import', 'shaOLD', '1')`);
      await db.query(
        `INSERT INTO fact_evidence (fact_id, file, line, snippet)
         SELECT id, 'old.py', 1, 'import oldtech' FROM facts WHERE repo_id = 560`);
      await db.query(`REVOKE DELETE ON public.facts FROM engine`); // the pre-0006 state
    });
    await publishProjectPayloads(db); // engine path: assemble + store valid payload

    const snap = async () => ({
      facts: (await db.query(
        `SELECT value FROM facts WHERE repo_id = 560 ORDER BY value`)).rows.map((r) => r.value),
      pointer: (await db.query(
        `SELECT facts_head_sha FROM projects WHERE repo_id = 560`)).rows[0].facts_head_sha,
      payloadHash: (await db.query(
        `SELECT md5(last_valid_payload::text) AS h FROM projects WHERE repo_id = 560`)).rows[0].h,
      evidence: (await db.query(
        `SELECT count(*)::int AS n FROM fact_evidence e JOIN facts f ON f.id = e.fact_id
         WHERE f.repo_id = 560`)).rows[0].n,
    });
    const before = await snap();
    assert.deepEqual(before.facts, ['OldTech']);
    assert.equal(before.pointer, 'shaOLD');

    const mkFetch = () => makeFetch({
      graphql: pinOk([pinNode(560, 'old-repo')]), // headSha = sha-560-head (mock rule)
      repos: { 560: { status: 200, body: { id: 560, private: false, full_name: 'sathwik2021/old-repo', name: 'old-repo' } } },
      trees: { 'sathwik2021/old-repo': { truncated: false, tree: [
        { path: 'new.py', type: 'blob', size: 30 },
      ] } },
      files: { 'sathwik2021/old-repo::new.py': 'import flask\n' },
    });

    // ---- state WITHOUT 0006: the extraction reaches the DELETE and dies ----
    const fail = await runSync({ db, github: createGitHub({ fetchImpl: mkFetch().fetchImpl }), trigger: 'manual' });
    assert.equal(fail.ok, false, 'sync must fail without the DELETE grant');
    assert.match(String(fail.error), /permission denied for table facts/,
      `expected the real-world error, got: ${fail.error}`);

    // the OLD stack must still be served: facts, pointer, evidence, payload
    const mid = await snap();
    assert.deepEqual(mid, before, 'failed run must change nothing');
    assert.deepEqual(
      await factsForRepo(db, { repo_id: 560, facts_head_sha: 'shaOLD', facts_extractor_version: '1' }),
      ['OldTech'], 'old stack still the one facts serve');
    const oldPayload = (await db.query(
      `SELECT last_valid_payload FROM projects WHERE repo_id = 560`)).rows[0].last_valid_payload;
    const oldObj = typeof oldPayload === 'string' ? JSON.parse(oldPayload) : oldPayload;
    assert.deepEqual(oldObj.stack, ['OldTech'], 'stored payload still serves the old stack');
    console.log(`      WITHOUT grant: ok=false error="${fail.error}" — served stack stayed ${JSON.stringify(oldObj.stack)} (pointer ${mid.pointer})`);

    // ---- restore 0006's state and clear the failure cooldown (test-only) ----
    await asOwner(db, async () => {
      await db.query(`GRANT DELETE ON public.facts TO engine`);
      // the failed run set the standard 5-minute lease cooldown; clear it
      // locally so the very next run can acquire. On the REAL database the
      // cooldown expires naturally — nothing is ever backdated there.
      await db.query(`UPDATE leases SET cooldown_until = NULL WHERE resource = 'run'`);
    });

    // ---- state WITH 0006: same sync now replaces the fact set -------------
    const okRes = await runSync({ db, github: createGitHub({ fetchImpl: mkFetch().fetchImpl }), trigger: 'manual' });
    assert.equal(okRes.ok, true, `sync must succeed with the grant: ${okRes.error ?? ''}`);
    const after = await snap();
    assert.deepEqual(after.facts, ['Flask', 'Python'], 'old facts replaced by the new set');
    assert.equal(after.pointer, 'sha-560-head', 'pointer moved to the new head');
    assert.ok(after.evidence >= 2, 'new evidence rows written');
    const newPayload = (await db.query(
      `SELECT last_valid_payload FROM projects WHERE repo_id = 560`)).rows[0].last_valid_payload;
    const newObj = typeof newPayload === 'string' ? JSON.parse(newPayload) : newPayload;
    assert.deepEqual(newObj.stack, ['Python', 'Flask'], 'served stack now the extracted one, language first');
    console.log(`      WITH grant: ok=true — facts ${JSON.stringify(before.facts)} -> ${JSON.stringify(after.facts)}, pointer ${after.pointer}, served ${JSON.stringify(newObj.stack)}`);
  } finally {
    await db.close();
  }
});

await check('ROLLBACK AFTER DELETE: a crash after writeFacts’ DELETE restores old facts, pointer, evidence and payload', async () => {
  const db = await freshDb();
  try {
    // seed old extraction state — all engine-granted writes, no owner needed
    await db.query(
      `INSERT INTO projects (repo_id, full_name, repo_name, html_url, publish_state,
                             pinned, pinned_order, is_private, head_sha,
                             facts_head_sha, facts_extractor_version,
                             github_created_at, github_pushed_at)
       VALUES (561, 'sathwik2021/crash-repo', 'crash-repo', 'https://github.com/sathwik2021/crash-repo',
               'published', true, 1, false, 'shaOLD', 'shaOLD', '1',
               '2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`);
    await db.query(
      `INSERT INTO facts (repo_id, kind, value, source, head_sha, extractor_version)
       VALUES (561, 'technology', 'OldTech', 'import', 'shaOLD', '1')`);
    await db.query(
      `INSERT INTO fact_evidence (fact_id, file, line, snippet)
       SELECT id, 'old.py', 1, 'import oldtech' FROM facts WHERE repo_id = 561`);
    await publishProjectPayloads(db);

    const snap = async () => ({
      facts: (await db.query(
        `SELECT value FROM facts WHERE repo_id = 561 ORDER BY value`)).rows.map((r) => r.value),
      pointer: (await db.query(
        `SELECT facts_head_sha FROM projects WHERE repo_id = 561`)).rows[0].facts_head_sha,
      payloadHash: (await db.query(
        `SELECT md5(last_valid_payload::text) AS h FROM projects WHERE repo_id = 561`)).rows[0].h,
      evidence: (await db.query(
        `SELECT count(*)::int AS n FROM fact_evidence e JOIN facts f ON f.id = e.fact_id
         WHERE f.repo_id = 561`)).rows[0].n,
    });
    const before = await snap();

    // the exact write path of a real extraction (DELETE old + insert new +
    // move pointer), then a crash AFTER the delete has physically happened.
    await assert.rejects(
      withTransaction(db, async () => {
        await writeFacts(db, {
          budgetMs: 1000, durationMs: 5, upToDate: [], failed: [], pending: [], skipped: [],
          written: [{
            repoId: 561, headSha: 'shaNEW',
            facts: [{
              value: 'NewTech', source: 'import',
              evidence: [{ file: 'n.py', line: 1, snippet: 'import newtech' }],
            }],
            filesRead: 1, bytes: 12, ms: 5,
            treeTruncated: false, selTruncated: false, skipped: {},
          }],
        });
        throw new Error('simulated crash AFTER the fact DELETE');
      }),
      /simulated crash/);

    const after = await snap();
    assert.deepEqual(after, before, 'rollback must restore the exact old state');
    assert.deepEqual(after.facts, ['OldTech'], 'old facts back, NewTech gone');
    assert.equal(after.pointer, 'shaOLD', 'pointer not moved');
    assert.equal(after.evidence, 1, 'old evidence intact, new evidence gone');
    const payload = (await db.query(
      `SELECT last_valid_payload FROM projects WHERE repo_id = 561`)).rows[0].last_valid_payload;
    const obj = typeof payload === 'string' ? JSON.parse(payload) : payload;
    assert.deepEqual(obj.stack, ['OldTech'], 'old stack still served');
    console.log(`      crash after DELETE -> rollback: facts=${JSON.stringify(after.facts)} pointer=${after.pointer} evidence=${after.evidence} served=${JSON.stringify(obj.stack)}`);
  } finally {
    await db.close();
  }
});

// ===========================================================================
// owner's vocabulary revision (2026-12-31): aliases, endpoint evidence,
// tests excluded, languages first + never cut, one name per thing,
// extractor_version 2 (stale facts must disappear).

await check('ALIASES (change 1): fitz/google.genai/groq/ollama/mistralai/mysql drivers map to the one canonical name', () => {
  const cases = [
    ['fitz', 'PyMuPDF'], ['pymupdf', 'PyMuPDF'],
    ['google.generativeai', 'Gemini'], ['google.genai', 'Gemini'],
    ['groq', 'Groq'], ['ollama', 'Ollama'], ['mistralai', 'Mistral'],
    ['pymysql', 'MySQL'], ['MySQLdb', 'MySQL'], ['mysql.connector', 'MySQL'], ['mysql', 'MySQL'],
  ];
  for (const [spec, want] of cases) {
    const e = matchImport(spec);
    assert.ok(e, `matchImport(${spec}) must hit`);
    assert.equal(e.name, want, `${spec} -> ${want}`);
  }
  // end-to-end: a real `import fitz` file yields PyMuPDF with evidence
  const facts = extractFromFiles([{ path: 'app.py', text: 'import fitz\nimport fitz as pdf\n' }]);
  const pdf = factOf(facts, 'PyMuPDF');
  assert.ok(pdf, 'import fitz must produce PyMuPDF');
  assert.equal(pdf.source, 'import');
  assert.equal(pdf.evidence[0].file, 'app.py');
  console.log(`      ${cases.map(([s, w]) => `${s}->${w}`).join(', ')}; import fitz -> ${JSON.stringify(values(facts))}`);
});

await check('ONE NAME (change 5): no vocabulary or endpoint name ends in " API"; endpoint names are vocabulary names', () => {
  const names = [...VOCAB.map((v) => v.name), ...ENDPOINT_EVIDENCE.map((e) => e.name)];
  for (const n of names) assert.ok(!/\sAPI$/i.test(n), `"${n}" must not carry an API suffix`);
  const vocabNames = new Set(VOCAB.map((v) => v.name));
  for (const e of ENDPOINT_EVIDENCE) {
    assert.ok(vocabNames.has(e.name), `endpoint "${e.re}" maps to unknown name "${e.name}"`);
  }
  assert.ok(VOCAB.some((v) => v.name === 'Gemini') && VOCAB.some((v) => v.name === 'Groq'));
  console.log(`      ${names.length} names, all suffix-free; ${ENDPOINT_EVIDENCE.length} endpoints all resolve to vocabulary`);
});

await check('ENDPOINTS (change 2): hostnames in code/config count with file:line; the same URL in a comment does not', () => {
  const code = [
    'import os',
    'BASE = "https://api.groq.com/v1"',            // line 2: counts
    '# https://generativelanguage.googleapis.com', // line 3: comment -> must NOT count
    'MISTRAL = "https://api.mistral.ai/v1"',       // line 4: counts
  ].join('\n');
  const yaml = [
    'services:',
    '  api:',
    '    image: node:20',                          // not a mysql URL
    '    environment:',
    '      DATABASE_URL: mysql://user:pw@db:3306/app', // line 5: counts
    '      # https://openrouter.ai/api/v1',        // line 6: comment -> must NOT count
  ].join('\n');
  const facts = extractFromFiles([
    { path: 'svc.py', text: code },
    { path: 'docker-compose.yml', text: yaml },
  ]);
  const groq = factOf(facts, 'Groq');
  assert.ok(groq, 'api.groq.com in code must count');
  assert.equal(groq.source, 'config');
  assert.deepEqual([groq.evidence[0].file, groq.evidence[0].line], ['svc.py', 2]);
  const mistral = factOf(facts, 'Mistral');
  assert.ok(mistral && mistral.evidence[0].line === 4, 'api.mistral.ai in code must count');
  const mysql = factOf(facts, 'MySQL');
  assert.ok(mysql, 'mysql:// URL in config must count');
  assert.equal(mysql.source, 'config');
  assert.deepEqual([mysql.evidence[0].file, mysql.evidence[0].line], ['docker-compose.yml', 5]);
  assert.ok(!values(facts).includes('Gemini'), 'hostname in a comment must not count');
  assert.ok(!values(facts).includes('OpenRouter'), 'hostname in a yaml comment must not count');
  console.log(`      Groq@svc.py:2, Mistral@svc.py:4, MySQL@docker-compose.yml:5; commented Gemini/OpenRouter absent -> ${JSON.stringify(values(facts))}`);
});

await check('OLLAMA ENDPOINT (rev 3): localhost:11434 / 127.0.0.1:11434 in code count; the same in a comment does not', () => {
  const py = [
    'import httpx',                                          // line 1
    'URL = "http://localhost:11434/api/generate"',           // line 2: counts
    '# fallback: http://127.0.0.1:11434',                    // line 3: comment -> must NOT count
    'ALT = "http://127.0.0.1:11434/v1"',                     // line 4: counts
    'OTHER = "http://localhost:8080"',                        // line 5: right host, wrong port -> nothing
  ].join('\n');
  const facts = extractFromFiles([{ path: 'client.py', text: py }]);
  const ollama = factOf(facts, 'Ollama');
  assert.ok(ollama, 'localhost:11434 must produce Ollama');
  assert.equal(ollama.source, 'config');
  const lines = ollama.evidence.map((e) => e.line).sort((a, b) => a - b);
  assert.deepEqual(lines, [2, 4], 'both endpoints count with exact lines; the comment at line 3 must not');
  assert.equal(ollama.evidence.length, 2, 'exactly two evidence rows (one per endpoint regex)');
  console.log(`      Ollama evidence lines=${JSON.stringify(lines)} (comment line 3 absent) -> ${JSON.stringify(values(facts))}`);
});

await check('TESTS EXCLUDED (change 3 + rev 3): tests/, test/, examples/, test_*.py, *_test.py, *.test.*, *.spec.* never selected', () => {
  for (const [p, want] of [
    ['tests/app.py', 'test'], ['test/app.py', 'test'], ['examples/app.ts', 'test'],
    ['test_top.py', 'test'], ['Test_thing.py', 'test'],
    ['run_e2e_test.py', 'test'], ['app_test.py', 'test'], // rev 3: *_test.py
    ['foo.test.js', 'test'], ['foo.test.tsx', 'test'], ['x.spec.ts', 'test'], // rev 3
    ['src/app.py', null], ['app.py', null],
  ]) {
    assert.equal(classifyPath(p, 10).skip ?? null, want, `${p} -> ${want ?? 'candidate'}`);
  }
  const entries = [
    { path: 'src/app.py', type: 'blob', size: 12 },
    { path: 'tests/test_api.py', type: 'blob', size: 12 },
    { path: 'test/util.py', type: 'blob', size: 12 },
    { path: 'examples/demo.py', type: 'blob', size: 12 },
    { path: 'test_root.py', type: 'blob', size: 12 },
    { path: 'run_e2e_test.py', type: 'blob', size: 12 },
    { path: 'static/app.test.js', type: 'blob', size: 12 },
    { path: 'src/util.spec.ts', type: 'blob', size: 12 },
  ];
  const sel = selectFiles(entries);
  assert.deepEqual(sel.selected.map((s) => s.path), ['src/app.py'], 'only src/ survives selection');
  assert.equal(sel.skipped.test, 7, 'seven test paths skipped with reason test');
  const facts = extractFromFiles([{ path: 'src/app.py', text: 'import flask\n' }]);
  assert.deepEqual(values(facts).sort(), ['Flask', 'Python'], 'src control counts');
  assert.ok(!values(facts).includes('FastAPI'), 'nothing from test paths was ever fetched');
  console.log(`      selected=${JSON.stringify(sel.selected.map((s) => s.path))} skipped.test=${sel.skipped.test}`);
});

await check('LANGUAGES NEVER CUT (change 4): a language past the 50-file cap still gets selected; languages sort first', () => {
  const entries = Array.from({ length: 60 }, (_, i) => (
    { path: `a${String(i).padStart(3, '0')}.py`, type: 'blob', size: 10 }));
  entries.push({ path: 'z.go', type: 'blob', size: 10 }); // lexicographically LAST: would be cut
  const sel = selectFiles(entries);
  assert.equal(sel.selected.length, 50, 'cap still50');
  assert.equal(sel.cutByFileCount, true);
  const paths = sel.selected.map((s) => s.path);
  assert.ok(paths.includes('z.go'), 'the only Go file survives the cap');
  assert.ok(paths.includes('a000.py'), 'Python representative first');
  assert.ok(!paths.includes('a049.py') || !paths.includes('a050.py'), 'the tail still gets cut deterministically');
  const facts = extractFromFiles([
    { path: 'a000.py', text: 'print(1)\n' },
    { path: 'z.go', text: 'package main\n' },
  ]);
  const vs = values(facts);
  assert.deepEqual(vs.slice(0, 2).sort(), ['Go', 'Python'], 'languages occupy the first slots');
  assert.ok(LANG_NAMES.has(vs[0]), 'first fact is a language');
  console.log(`      selected ${sel.selected.length}/61 incl. z.go; facts order=${JSON.stringify(vs)}`);
});

await check('V3 STALE FACTS (change 6): same head + version 2->3 re-extracts and DELETES the stale rows', async () => {
  const db = await freshDb();
  try {
    assert.equal(EXTRACTOR_VERSION, '3', 'owner bumped the extractor version');
    // old extraction recorded at the SAME head, but under the previous version
    await db.query(
      `INSERT INTO projects (repo_id, full_name, repo_name, html_url, publish_state,
                             pinned, pinned_order, is_private, head_sha,
                             facts_head_sha, facts_extractor_version,
                             github_created_at, github_pushed_at)
       VALUES (562, 'sathwik2021/v2-repo', 'v2-repo', 'https://github.com/sathwik2021/v2-repo',
               'published', true, 1, false, 'sha-562-head', 'sha-562-head', '2',
               '2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`);
    for (const v of ['OldTech', 'VanishedLib']) {
      const id = (await db.query(
        `INSERT INTO facts (repo_id, kind, value, source, head_sha, extractor_version)
         VALUES (562, 'technology', $1, 'import', 'sha-562-head', '2') RETURNING id`, [v])).rows[0].id;
      await db.query(
        `INSERT INTO fact_evidence (fact_id, file, line, snippet) VALUES ($1, 'old.py', 1, 'import stale')`, [id]);
    }
    await publishProjectPayloads(db);

    const { fetchImpl } = makeFetch({
      graphql: pinOk([pinNode(562, 'v2-repo')]), // mock head = sha-562-head, same as the pointer
      repos: { 562: { status: 200, body: { id: 562, private: false, full_name: 'sathwik2021/v2-repo', name: 'v2-repo' } } },
      trees: { 'sathwik2021/v2-repo': { truncated: false, tree: [
        { path: 'new.py', type: 'blob', size: 30 },
      ] } },
      files: { 'sathwik2021/v2-repo::new.py': 'import flask\n' },
    });
    const res = await runSync({ db, github: createGitHub({ fetchImpl }), trigger: 'manual' });
    assert.equal(res.ok, true, `run must be ok: ${res.error ?? ''}`);
    assert.equal(res.notes.extraction.written.length, 1, 'version mismatch re-extracts even at the same head');

    const facts = (await db.query(
      `SELECT value, extractor_version FROM facts WHERE repo_id = 562 ORDER BY value`)).rows;
    assert.deepEqual(facts.map((f) => f.value), ['Flask', 'Python'],
      'stale v2 values are GONE from the table (deleted, not just unpointed)');
    assert.ok(facts.every((f) => f.extractor_version === '3'), 'every surviving row is v3');
    const ev = (await db.query(
      `SELECT count(*)::int AS n FROM fact_evidence e JOIN facts f ON f.id = e.fact_id
       WHERE f.repo_id = 562`)).rows[0].n;
    assert.ok(ev >= 2 && ev < 4, `old evidence cascaded away, new evidence present (got ${ev})`);
    const p = (await db.query(
      `SELECT facts_head_sha, facts_extractor_version FROM projects WHERE repo_id = 562`)).rows[0];
    assert.equal(p.facts_extractor_version, '3');
    assert.deepEqual(await factsForRepo(db, { repo_id: 562, ...p }), ['Python', 'Flask']);
    console.log(`      v2 rows deleted (OldTech/VanishedLib absent), pointer@3 serves ${JSON.stringify(await factsForRepo(db, { repo_id: 562, ...p }))}`);
  } finally {
    await db.close();
  }
});

// ===========================================================================
console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed > 0 ? 1 : 0;

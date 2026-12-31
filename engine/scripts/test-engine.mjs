// test-engine.mjs — step 6a-1 local test suite. Run: node scripts/test-engine.mjs
//
// Every check runs against a FRESH in-memory PGlite with all migrations
// applied (nothing written to disk) and a MOCKED GitHub behind the real
// src/github.js client (injected fetch). No network, no accounts, no secrets.
//
// Covers:
//   MUST-FIX (a) lease release without DELETE — actual SQL + results printed,
//               success/failure release, stale worker, never-released timeout,
//               and an EXPIRED lease nobody retook => publish must fail;
//   MUST-FIX (b) stale technologies leave the API — payloads before/after;
//   MUST-FIX (c) CORS on every /v1/projects response, GET only, no credentials;
//   user change 1 round 2: facts_head_sha/facts_extractor_version pointer,
//               recorded on every SUCCESSFUL extraction incl. zero results;
//   user change 2 round 2: read serves ONLY stored payloads; kill switch
//               freezes content but privacy unpublish still works;
//   user change 3 round 2: direct checks run whatever the pin-list result,
//               id mismatch => no change + record, all-404 => change nothing + flag;
//   MASTER_PROMPT 6a done-when: rename, unpin, repin, private, empty pin list,
//               API error, two concurrent runs, expired lease, stale worker;
//   per-project validation, /health shape, entry points.
import assert from 'node:assert/strict';
import pg from 'pg';
import '../src/pg.js'; // installs the ONE int8 conversion point (production driver)
import { openTestDb } from '../src/db.js';
import {
  LEASE_SQL, RUN_LEASE, acquireLease, releaseLease, guardLeaseForPublish,
} from '../src/lease.js';
import { publishProjectPayloads } from '../src/publish.js';
import { runSync } from '../src/sync-run.js';
import { applyRunChanges } from '../src/reconcile.js';
import { validatePayload, fetchAssemblyRows } from '../src/payload.js';
import { PIN_QUERY } from '../src/github.js';
import { projectsHandler } from '../src/api/projects.js';
import { healthHandler } from '../src/api/health.js';
import { manualEntryHandler, scheduledEntry, secretMatches, MANUAL_COOLDOWN_MS } from '../src/entry.js';
import { createRouter } from '../api/handler.js';
import {
  createMockGitHub, pinNode, pinOk, pinGraphqlErrors, repoOk, httpError,
  REAL_PIN_SHAPE,
} from './mock-github.mjs';

// Step 6b: run every check AS THE ENGINE ROLE (SET ROLE in openTestDb after
// migrations) so a missing grant fails here instead of on the real database —
// the missing facts DELETE slipped past owner-run tests until the first real
// 6b extraction. curation/settings are USER-managed (S6: engine has SELECT
// only), so fixture writes to them run as owner, like the user's SQL editor.
process.env.ENGINE_ROLE_TEST = '1';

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

const tick = () => new Promise((r) => setTimeout(r, 1));
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function withDb(fn) {
  const db = await openTestDb();
  try {
    // The step-4 seed (0002) adds the 5 real projects as published. They are
    // not fixtures for these tests — unpublish them so every count, direct
    // check and payload assertion sees only what each check seeds itself.
    await db.query(
      `UPDATE projects SET publish_state = 'unpublished', unpublish_reason = 'unpinned',
                          unpublished_at = now()`);
    return await fn(db);
  } finally {
    await db.close();
  }
}

// ---- seeds / queries -------------------------------------------------------

async function seedRepo(db, {
  id, slug = null, name = `repo-${id}`, published = true, reason = 'unpinned',
  order = 1, hidden = false, payload = null, fullName = null, description = null,
  headSha = null, factsHead = null, factsExt = null, withCuration = false,
}) {
  await db.query(
    `INSERT INTO projects
       (repo_id, full_name, repo_name, html_url, github_description, publish_state,
        unpublish_reason, pinned, pinned_order, is_private, last_valid_payload,
        facts_head_sha, facts_extractor_version, head_sha,
        github_created_at, github_pushed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, false, $9::jsonb, $10, $11, $12,
             '2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    [id, fullName ?? `sathwik2021/${name}`, name, `https://github.com/sathwik2021/${name}`,
      description, published ? 'published' : 'unpublished', published ? null : reason,
      order, payload ? JSON.stringify(payload) : null, factsHead, factsExt, headSha]);
  if (slug || withCuration) {
    await asOwner(db, () => db.query( // curation is user-managed, engine: SELECT only
      `INSERT INTO curation (repo_id, slug, sort_order, hidden) VALUES ($1, $2, $3, $4)`,
      [id, slug, order, hidden]));
  }
}

async function seedFacts(db, repoId, headSha, ext, values) {
  for (const v of values) {
    const r = await db.query(
      `INSERT INTO facts (repo_id, kind, value, source, head_sha, extractor_version)
       VALUES ($1, 'technology', $2, 'import', $3, $4) RETURNING id`,
      [repoId, v, headSha, ext]);
    await db.query(
      `INSERT INTO fact_evidence (fact_id, file, line, snippet) VALUES ($1, 'src/app.py', 10, $2)`,
      [r.rows[0].id, `import ${v}`]);
  }
}

const setPointer = (db, id, head, ext) => db.query(
  `UPDATE projects SET facts_head_sha = $2, facts_extractor_version = $3 WHERE repo_id = $1`,
  [id, head, ext]);

const project = async (db, id) => (await db.query(
  `SELECT * FROM projects WHERE repo_id = $1`, [id])).rows[0];

async function getPayload(db, id) {
  const p = await project(db, id);
  if (!p || p.last_valid_payload == null) return null;
  return typeof p.last_valid_payload === 'string'
    ? JSON.parse(p.last_valid_payload) : p.last_valid_payload;
}

// ---- HTTP helpers ----------------------------------------------------------

function fakeRes() {
  const headers = {};
  return {
    statusCode: 0, headers, body: null,
    setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); },
    end(b) { this.body = b; },
  };
}

async function call(handler, req, ctx) {
  const res = fakeRes();
  await handler(req, res, ctx);
  return {
    status: res.statusCode,
    headers: res.headers,
    raw: res.body ?? '',
    json: res.body ? JSON.parse(res.body) : null,
  };
}
const get = (handler, ctx, url = '/v1/projects', method = 'GET') =>
  call(handler, { method, url, headers: {} }, ctx);

const noCredentials = (h) => assert.ok(
  !('access-control-allow-credentials' in h),
  'Access-Control-Allow-Credentials must never be set');

const hasCors = (h) => {
  assert.equal(h['access-control-allow-origin'], '*', 'ACAO * required');
  noCredentials(h);
};

// ===========================================================================
console.log('--- MUST-FIX (a): the actual lease SQL, as executed ---');
console.log('[acquire]\n' + LEASE_SQL.acquire);
console.log('[release]\n' + LEASE_SQL.release);
console.log('[guard]\n' + LEASE_SQL.guard);
console.log('---');

await check('LEASE: acquire holds a row with TTL 360 s (> 300 s CHECK), released_at NULL', () => withDb(async (db) => {
  const lease = await acquireLease(db, { runId: null });
  assert.ok(lease, 'lease must be acquired');
  const ttl = new Date(lease.expires_at).getTime() - new Date(lease.acquired_at).getTime();
  assert.equal(ttl, 360000, `TTL must be exactly 360 s, got ${ttl} ms`);
  assert.equal(lease.released_at, null);
  console.log(`      acquire -> ${JSON.stringify({ ...lease, token: '<uuid>' })}`);
}));

await check('LEASE: SUCCESS release = UPDATE released_at (token match), no cooldown — SQL + row', () => withDb(async (db) => {
  const lease = await acquireLease(db, {});
  const released = await releaseLease(db, { token: lease.token, ok: true });
  assert.ok(released, 'release must update the row');
  assert.ok(released.released_at, 'released_at must be set (no DELETE, no backdating)');
  assert.equal(released.cooldown_until, null, 'success release has no cooldown');
  const rows = (await db.query(`SELECT count(*)::int AS n FROM leases`)).rows[0];
  assert.equal(rows.n, 1, 'the row still exists — release is an UPDATE, never a DELETE');
  console.log(`      release(ok)  -> ${JSON.stringify({ ...released, token: '<uuid>' })}`);
}));

await check('LEASE: FAILURE release = UPDATE released_at + 5 min cooldown — SQL + row', () => withDb(async (db) => {
  const lease = await acquireLease(db, {});
  const released = await releaseLease(db, { token: lease.token, ok: false });
  assert.ok(released.released_at, 'released_at must be set');
  const cd = new Date(released.cooldown_until).getTime() - Date.now();
  assert.ok(cd > 4 * 60000 && cd < 6 * 60000, `cooldown ~5 min, got ${cd} ms`);
  console.log(`      release(fail)-> ${JSON.stringify({ ...released, token: '<uuid>' })}`);
}));

await check('LEASE: released-but-not-retaken lease fails the publish guard (reason released)', () => withDb(async (db) => {
  const lease = await acquireLease(db, {});
  await releaseLease(db, { token: lease.token, ok: true });
  const guard = await guardLeaseForPublish(db, { token: lease.token });
  assert.deepEqual(guard, { ok: false, reason: 'released' });
  console.log(`      guard after release -> ${JSON.stringify(guard)}`);
}));

await check('LEASE: never-released lease TIMES OUT and becomes acquirable (token rotated, CHECK still legal)', () => withDb(async (db) => {
  const first = await acquireLease(db, {});
  // simulate the passage of time LEGALLY: the CHECK
  // (expires_at > acquired_at + 300 s) still holds, nothing is backdated to
  // fake an earlier acquisition — both columns move together into the past.
  await db.query(
    `UPDATE leases SET acquired_at = now() - interval '400 seconds',
                      expires_at  = now() - interval '40 seconds'
     WHERE resource = $1`, [RUN_LEASE]);
  const second = await acquireLease(db, {});
  assert.ok(second, 'expired lease must be acquirable again');
  assert.notEqual(second.token, first.token, 'every acquire rotates the token');
  assert.equal(second.released_at, null);
  console.log(`      timeout reacquire -> token rotated (${first.token.slice(0, 8)}… -> ${second.token.slice(0, 8)}…), released_at NULL`);
}));

await check('LEASE: EXPIRED lease nobody retook => publish MUST FAIL (token still matches, expiry does not)', () => withDb(async (db) => {
  const lease = await acquireLease(db, {});
  await db.query(
    `UPDATE leases SET acquired_at = now() - interval '400 seconds',
                      expires_at  = now() - interval '40 seconds'
     WHERE resource = $1 AND token = $2`, [RUN_LEASE, lease.token]);
  const guard = await guardLeaseForPublish(db, { token: lease.token });
  assert.deepEqual(guard, { ok: false, reason: 'expired' },
    'a matching token on an expired lease must not pass the guard');
  console.log(`      guard on expired lease -> ${JSON.stringify(guard)} (token matched, expiry rejected it)`);
}));

await check('LEASE: released then re-taken by another worker => old token fails the guard (token_mismatch)', () => withDb(async (db) => {
  const first = await acquireLease(db, {});
  await releaseLease(db, { token: first.token, ok: true });
  const second = await acquireLease(db, {});
  assert.ok(second && second.token !== first.token);
  const guard = await guardLeaseForPublish(db, { token: first.token });
  assert.deepEqual(guard, { ok: false, reason: 'token_mismatch' });
  const guardNew = await guardLeaseForPublish(db, { token: second.token });
  assert.equal(guardNew.ok, true, 'the current holder passes');
  console.log(`      stale guard -> ${JSON.stringify(guard)}; current holder -> ok`);
}));

await check('LEASE: cooldown blocks reacquire until it passes (released_at alone is not the gate)', () => withDb(async (db) => {
  const lease = await acquireLease(db, {});
  await releaseLease(db, { token: lease.token, ok: false });
  const blocked = await acquireLease(db, {});
  assert.equal(blocked, null, 'cooldown must block immediate reacquire');
  await db.query(`UPDATE leases SET cooldown_until = now() - interval '1 second' WHERE resource = $1`, [RUN_LEASE]);
  const allowed = await acquireLease(db, {});
  assert.ok(allowed, 'acquire must succeed once the cooldown has passed');
  console.log('      cooldown blocked -> null; after cooldown -> acquired');
}));

// ===========================================================================
console.log('\n--- MUST-FIX (b) + user change 1 (round 2): facts pointer ---');

await check('FACTS: stale technology leaves the API after regeneration — payloads recorded', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedFacts(db, 111, 'shaA', '1', ['React', 'Vue']);
  await setPointer(db, 111, 'shaA', '1');
  await publishProjectPayloads(db);
  const before = await getPayload(db, 111);
  assert.deepEqual(before.stack, ['Vue', 'React'], 'languages first (owner change 4)');

  // regeneration at head B without Vue: new rows + pointer moves (only a
  // SUCCESSFUL extraction moves it)
  await seedFacts(db, 111, 'shaB', '1', ['React']);
  await setPointer(db, 111, 'shaB', '1');
  await publishProjectPayloads(db);
  const after = await getPayload(db, 111);
  assert.deepEqual(after.stack, ['React'], 'removed technology must be gone');
  assert.ok(!after.stack.includes('Vue'));
  console.log(`      before.stack=${JSON.stringify(before.stack)}  ->  after.stack=${JSON.stringify(after.stack)}`);
}));

await check('FACTS: removing ALL technologies gives stack [] (successful zero-result extraction moves the pointer)', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedFacts(db, 111, 'shaA', '1', ['OldLib', 'React']);
  await setPointer(db, 111, 'shaA', '1');
  await publishProjectPayloads(db);
  const before = await getPayload(db, 111);
  assert.deepEqual(before.stack, ['OldLib', 'React']);

  // successful extraction at shaB with ZERO technologies: no fact rows are
  // inserted, but the pointer still moves
  await setPointer(db, 111, 'shaB', '1');
  await publishProjectPayloads(db);
  const after = await getPayload(db, 111);
  assert.deepEqual(after.stack, [], 'all technologies removed => empty stack, not the old list');
  console.log(`      before.stack=${JSON.stringify(before.stack)}  ->  after.stack=${JSON.stringify(after.stack)} (pointer shaB, 0 rows)`);
}));

await check('FACTS: extraction pending or FAILED keeps the previous stack (rows at the new head alone do not feed)', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedFacts(db, 111, 'shaA', '1', ['React', 'Vue']);
  await setPointer(db, 111, 'shaA', '1');
  await publishProjectPayloads(db);
  const before = await getPayload(db, 111);

  // sync moved the project to a new HEAD; a FAILED extraction even inserted
  // rows at shaB — but the pointer (last SUCCESSFUL extraction) stays at shaA
  await db.query(`UPDATE projects SET head_sha = 'shaB' WHERE repo_id = 111`);
  await seedFacts(db, 111, 'shaB', '1', ['React']);
  await publishProjectPayloads(db);
  const after = await getPayload(db, 111);
  assert.deepEqual(after.stack, ['Vue', 'React'], 'previous stack must keep serving (language first)');
  console.log(`      pending/failed: stack stayed ${JSON.stringify(after.stack)} (pointer still shaA)`);
}));

await check('FACTS: curated curation.stack wins regardless of the pointer (curated path unaffected)', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha', withCuration: true });
  await asOwner(db, () => db.query(`UPDATE curation SET stack = '["Curated","Tech"]'::jsonb WHERE repo_id = 111`));
  await seedFacts(db, 111, 'shaA', '1', ['React', 'Vue']);
  await setPointer(db, 111, 'shaA', '1');
  await publishProjectPayloads(db);
  assert.deepEqual((await getPayload(db, 111)).stack, ['Curated', 'Tech']);
  await setPointer(db, 111, 'shaB', '1'); // pointer moves, curated untouched
  await publishProjectPayloads(db);
  assert.deepEqual((await getPayload(db, 111)).stack, ['Curated', 'Tech']);
  console.log('      curated stack stayed ["Curated","Tech"] across pointer moves');
}));

// ===========================================================================
console.log('\n--- user change 2 (round 2): stored-only read + last good version ---');

await check('READ: serves ONLY the stored published payload (direct DB changes never leak without publish)', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedFacts(db, 111, 'shaA', '1', ['React', 'Vue']);
  await setPointer(db, 111, 'shaA', '1');
  await publishProjectPayloads(db);

  // regeneration + curation change WITHOUT a publish: the API must not move
  await seedFacts(db, 111, 'shaB', '1', ['React']);
  await setPointer(db, 111, 'shaB', '1');
  await asOwner(db, () => db.query(`UPDATE curation SET description = 'SNEAKY' WHERE repo_id = 111`));

  const r = await get(projectsHandler, { db });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.projects[0].stack, ['Vue', 'React'], 'stored copy only (language first)');
  assert.ok(!r.raw.includes('SNEAKY'), 'direct curation change must not appear before publish');

  await publishProjectPayloads(db); // now the publish transaction runs
  const r2 = await get(projectsHandler, { db });
  assert.deepEqual(r2.json.projects[0].stack, ['React'], 'publish updates the stored copy');
  assert.ok(r2.raw.includes('SNEAKY'));
  console.log('      GET before publish = stored copy; after publish = new stored copy');
}));

await check('LAST GOOD: invalid new assembly never overwrites the stored payload (drop only if none ever existed)', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha', withCuration: true });
  await seedFacts(db, 111, 'shaA', '1', ['React']);
  await setPointer(db, 111, 'shaA', '1');
  await publishProjectPayloads(db);
  const good = await getPayload(db, 111);
  assert.ok(good);

  // corrupt the source so the NEW assembly fails validation
  await asOwner(db, () => db.query(`UPDATE curation SET stack = '"not-an-array"'::jsonb WHERE repo_id = 111`));
  const res = await publishProjectPayloads(db);
  assert.equal(res.invalid.length, 1, 'the bad project must be reported, not stored');
  assert.equal(res.invalid[0].repo_id, 111);
  const stored = await getPayload(db, 111);
  assert.deepEqual(stored, good, 'last good version kept');
  console.log(`      invalid assembly reported: ${JSON.stringify(res.invalid[0].errors)}; stored copy untouched`);
}));

await check('READ: per-project validation — never-valid and corrupt stored copies drop, the rest serve 200', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' }); // never had a valid payload
  await seedRepo(db, { id: 222, slug: 'beta' });
  await seedRepo(db, { id: 333, slug: 'gamma' });
  await db.query(`UPDATE projects SET last_valid_payload = '{"name":123}'::jsonb WHERE repo_id = 222`);
  const good = {
    id: 'gamma', name: 'Gamma', category: 'Other', tagline: null, years: '2025',
    featured: false, stages: null, description: null, detail: null, stack: [],
    repoUrl: 'https://github.com/sathwik2021/gamma', demoUrl: null,
    showRepoLink: true, showDemoLink: false,
  };
  await db.query(`UPDATE projects SET last_valid_payload = $1::jsonb WHERE repo_id = 333`,
    [JSON.stringify(good)]);

  const r = await get(projectsHandler, { db });
  assert.equal(r.status, 200, 'one bad project must never break the response');
  assert.equal(r.json.projects.length, 1);
  assert.equal(r.json.projects[0].id, 'gamma');
  assert.ok(validatePayload(r.json), 'served payload validates against the contract');
  console.log(`      served ${r.json.projects.length}/3 projects (dropped: never-valid 111, corrupt 222)`);
}));

await check('READ: unpublished projects are never served from their stored copy', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await publishProjectPayloads(db);
  assert.ok(await getPayload(db, 111), 'payload exists');
  await db.query(
    `UPDATE projects SET publish_state = 'unpublished', unpublish_reason = 'private',
                        unpublished_at = now() WHERE repo_id = 111`);
  const r = await get(projectsHandler, { db });
  assert.equal(r.json.projects.length, 0, 'stored copy must not serve for unpublished');
  assert.ok(await getPayload(db, 111), 'the copy itself is kept (for a future repin)');
  console.log('      unpublished: absent from GET, stored copy retained');
}));

// ===========================================================================
console.log('\n--- user change 2 (round 2): kill switch ---');

await check('KILL SWITCH: freezes content — no stored-payload write, no pin-driven refresh', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha', withCuration: true });
  await seedFacts(db, 111, 'shaA', '1', ['React']);
  await setPointer(db, 111, 'shaA', '1');
  await publishProjectPayloads(db);
  const before = await getPayload(db, 111);

  await asOwner(db, async () => { // kill switch + curation are user-managed
    await db.query(`UPDATE settings SET publish_enabled = false`); // kill switch engaged
    await db.query(`UPDATE curation SET description = 'NEW DESC' WHERE repo_id = 111`);
  });

  const mock = createMockGitHub({
    graphql: pinOk([pinNode(111, 'alpha', { description: 'FRESH GITHUB' })]),
    repos: { 111: repoOk(111, { description: 'FRESH REST' }) },
  });
  const res = await runSync({ db, github: mock.github });
  assert.equal(res.ok, true);
  assert.equal(res.notes.kill_switch, true);
  assert.equal(res.notes.content.frozen, true);
  assert.deepEqual(res.notes.content.stored, [], 'nothing written while frozen');

  const after = await getPayload(db, 111);
  assert.deepEqual(after, before, 'stored payload frozen');
  assert.ok(!JSON.stringify(after).includes('NEW DESC'));
  const p = await project(db, 111);
  assert.equal(p.github_description, null, 'pin-driven refresh also frozen');
  console.log('      frozen: stored payload + github_description unchanged despite new data');
}));

await check('KILL SWITCH ON: privacy unpublish (private) STILL works while content is frozen', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  await publishProjectPayloads(db);
  await asOwner(db, () => db.query(`UPDATE settings SET publish_enabled = false`));

  const mock = createMockGitHub({
    graphql: pinOk([pinNode(111, 'alpha')]),
    repos: { 111: repoOk(111), 222: repoOk(222, { private: true }) },
  });
  const res = await runSync({ db, github: mock.github });
  const p222 = await project(db, 222);
  assert.equal(p222.publish_state, 'unpublished', 'privacy must not wait for the kill switch');
  assert.equal(p222.unpublish_reason, 'private');
  assert.equal(res.notes.kill_switch, true);
  assert.equal(res.notes.content.frozen, true);
  assert.equal((await project(db, 111)).publish_state, 'published', 'public repo untouched');
  console.log('      kill switch on: 222 unpublished (private), content frozen, 111 still published');
}));

// ===========================================================================
console.log('\n--- reconcile matrix (MASTER_PROMPT 6a done-when) ---');

await check('RENAME: numeric-id keyed rename updates full_name and keeps the project published', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha', name: 'old-name', fullName: 'sathwik2021/old-name' });
  const mock = createMockGitHub({
    graphql: pinOk([pinNode(111, 'new-name')]),
    repos: { 111: repoOk(111, { full_name: 'sathwik2021/new-name', name: 'new-name' }) },
  });
  const res = await runSync({ db, github: mock.github });
  assert.equal(res.ok, true);
  const p = await project(db, 111);
  assert.equal(p.full_name, 'sathwik2021/new-name');
  assert.equal(p.repo_name, 'new-name');
  assert.equal(p.publish_state, 'published');
  console.log(`      old-name -> new-name (repo_id 111), still published; refreshed=${JSON.stringify(res.notes.pin_state.refreshed)}`);
}));

await check('UNPIN: complete non-empty list without the repo => unpublished (unpinned), curation kept', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha', withCuration: true });
  await seedRepo(db, { id: 222, slug: 'beta' });
  const mock = createMockGitHub({
    graphql: pinOk([pinNode(222, 'beta')]), // complete, non-empty, 111 missing
    repos: { 111: repoOk(111), 222: repoOk(222) },
  });
  const res = await runSync({ db, github: mock.github });
  const p = await project(db, 111);
  assert.equal(p.publish_state, 'unpublished');
  assert.equal(p.unpublish_reason, 'unpinned');
  const cur = (await db.query(`SELECT slug FROM curation WHERE repo_id = 111`)).rows[0];
  assert.equal(cur.slug, 'alpha', 'curation is kept');
  assert.deepEqual(res.notes.pin_state.unpinned, [111]);
  console.log('      111 unpublished (unpinned); curation.slug still "alpha"');
}));

await check('REPIN: restored to published and served again from its kept stored copy', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  await publishProjectPayloads(db);
  assert.equal((await get(projectsHandler, { db })).json.projects.length, 2);

  // run 1: 111 falls off a complete list
  const out = createMockGitHub({
    graphql: pinOk([pinNode(222, 'beta')]),
    repos: { 111: repoOk(111), 222: repoOk(222) },
  });
  await runSync({ db, github: out.github });
  assert.equal((await project(db, 111)).publish_state, 'unpublished');
  assert.equal((await get(projectsHandler, { db })).json.projects.length, 1);

  // run 2: 111 is pinned again
  const back = createMockGitHub({
    graphql: pinOk([pinNode(111, 'alpha'), pinNode(222, 'beta')]),
    repos: { 111: repoOk(111), 222: repoOk(222) },
  });
  const res = await runSync({ db, github: back.github });
  const p = await project(db, 111);
  assert.equal(p.publish_state, 'published');
  assert.equal(p.unpublish_reason, null);
  assert.deepEqual(res.notes.pin_state.restored, [111]);
  const after = await get(projectsHandler, { db });
  assert.equal(after.json.projects.length, 2, 'served again');
  assert.ok(after.json.projects.some((x) => x.id === 'alpha'));
  console.log('      unpinned -> repinned -> published and served again');
}));

await check('PRIVATE: direct check says private => unpublished (private), even while pinned', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  const mock = createMockGitHub({
    graphql: pinOk([pinNode(111, 'alpha'), pinNode(222, 'beta')]),
    repos: { 111: repoOk(111, { private: true }), 222: repoOk(222) },
  });
  const res = await runSync({ db, github: mock.github });
  const p = await project(db, 111);
  assert.equal(p.publish_state, 'unpublished');
  assert.equal(p.unpublish_reason, 'private');
  assert.equal(p.is_private, true);
  assert.ok(res.notes.pin_state.blocked.some((b) => b.repo_id === 111 && b.why === 'privacy_wins'),
    'pin presence must not restore a private repo');
  console.log('      111 unpublished (private) although it is in the pin list');
}));

await check('DELETED: direct 404 => unpublished (deleted) and gone from the API', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  await publishProjectPayloads(db);
  const mock = createMockGitHub({
    graphql: pinOk([pinNode(222, 'beta')]),
    repos: { 222: repoOk(222) }, // 111 -> default 404
  });
  const res = await runSync({ db, github: mock.github });
  const p = await project(db, 111);
  assert.equal(p.publish_state, 'unpublished');
  assert.equal(p.unpublish_reason, 'deleted');
  assert.ok(await getPayload(db, 111), 'stored copy kept');
  assert.equal((await get(projectsHandler, { db })).json.projects.length, 1,
    'but it is not served');
  assert.deepEqual(res.notes.privacy.unpublished, [{ repo_id: 111, reason: 'deleted' }]);
  console.log('      404 -> unpublished (deleted); stored copy kept, not served');
}));

await check('EMPTY PIN LIST: public repos unchanged (recorded); private/404 still unpublished', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  await seedRepo(db, { id: 333, slug: 'gamma' });
  const mock = createMockGitHub({
    graphql: pinOk([], false), // trusted, complete, EMPTY
    repos: { 111: repoOk(111), 222: repoOk(222, { private: true }) }, // 333 -> 404
  });
  const res = await runSync({ db, github: mock.github });
  assert.equal((await project(db, 111)).publish_state, 'published', 'public + missing from empty list: unchanged');
  assert.equal(res.notes.pin_state.missing_skipped, 'empty');
  assert.equal((await project(db, 222)).unpublish_reason, 'private');
  assert.equal((await project(db, 333)).unpublish_reason, 'deleted');
  console.log('      empty list: 111 unchanged (recorded), 222 private + 333 gone still unpublished');
}));

await check('PARTIAL PIN LIST (hasNextPage): missing public repo unchanged, recorded', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  const mock = createMockGitHub({
    graphql: pinOk([pinNode(111, 'alpha')], true), // partial
    repos: { 111: repoOk(111), 222: repoOk(222) },
  });
  const res = await runSync({ db, github: mock.github });
  assert.equal((await project(db, 222)).publish_state, 'published', 'absence in a partial list proves nothing');
  assert.equal(res.notes.pin_state.missing_skipped, 'partial');
  assert.deepEqual(res.notes.pin_state.refreshed, [111], 'present items still refresh');
  console.log('      partial: 222 unchanged (recorded), 111 refreshed');
}));

await check('API ERROR: GraphQL 200 WITH errors = FAILURE, not unpinning; direct checks still ran; privacy ran', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  const mock = createMockGitHub({
    graphql: pinGraphqlErrors(['something went wrong']),
    repos: { 111: repoOk(111), 222: repoOk(222, { private: true }) },
  });
  const res = await runSync({ db, github: mock.github });
  assert.equal(res.status, 'failed', '200+errors is a failed sync');
  assert.match(res.error, /graphql_errors/);
  assert.equal((await project(db, 111)).publish_state, 'published', 'never unpin on a failed list');
  assert.equal(res.notes.pin_state.skipped, 'pin_untrusted');
  const restCalls = mock.calls.filter((c) => c.url.includes('/repositories/'));
  assert.equal(restCalls.length, 2, 'direct checks run WHATEVER the pin-list result');
  assert.equal((await project(db, 222)).unpublish_reason, 'private', 'privacy still enforced');
  console.log(`      failed sync + direct checks ran (${restCalls.length}) + 222 unpublished (private)`);
}));

await check('API ERROR: pin 401/403/429/5xx => no pin-state change, recorded; direct checks ran', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  for (const status of [401, 403, 429, 500]) {
    const mock = createMockGitHub({
      graphql: httpError(status, status === 429 ? { 'retry-after': '60' } : {}),
      repos: { 111: repoOk(111) },
    });
    const res = await runSync({ db, github: mock.github });
    assert.equal(res.status, 'failed', `HTTP ${status} => failed sync`);
    assert.equal(res.error, `pin list failed: http_${status}`);
    const p = await project(db, 111);
    assert.equal(p.publish_state, 'published', `HTTP ${status}: nothing changed`);
    assert.equal(p.github_description, null, `HTTP ${status}: no refresh`);
    assert.equal(mock.calls.filter((c) => c.url.includes('/repositories/111')).length, 1,
      `HTTP ${status}: direct check still ran`);
  }
  console.log('      401/403/429/5xx each: failed sync, no state change, direct check ran');
}));

await check('ID MISMATCH: wrong repo id in the direct-check response => no change for that repo, recorded', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  const mock = createMockGitHub({
    graphql: pinOk([pinNode(111, 'alpha', { description: 'FRESH' })]),
    repos: { 111: repoOk(999999, { private: true }) }, // body.id != 111
  });
  const res = await runSync({ db, github: mock.github });
  const p = await project(db, 111);
  assert.equal(p.publish_state, 'published', 'mismatched response must change nothing');
  assert.equal(p.github_description, null, 'no refresh either');
  assert.deepEqual(res.notes.privacy.id_mismatch, [{ repo_id: 111, returned_id: 999999 }]);
  assert.ok(res.notes.pin_state.blocked.some((b) => b.repo_id === 111 && b.why === 'direct_check_failed'));
  console.log('      id mismatch: 111 untouched, recorded in notes.privacy.id_mismatch');
}));

await check('RETRY: direct 429 records next_retry_at; later run continues from it (no sleeping anywhere)', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  const spec = () => ({
    graphql: pinOk([]),
    repos: { 111: httpError(429, { 'retry-after': '120' }) },
  });
  const m1 = createMockGitHub(spec());
  const r1 = await runSync({ db, github: m1.github });
  assert.equal(r1.notes.privacy.failed[0].status, 429);
  const job = (await db.query(`SELECT status, attempts, next_retry_at FROM jobs WHERE repo_id = 111 AND job_kind = 'sync_repo'`)).rows[0];
  assert.equal(job.status, 'retry_wait');
  assert.equal(job.attempts, 1);
  const wait = new Date(job.next_retry_at).getTime() - Date.now();
  assert.ok(wait > 100000 && wait < 140000, `Retry-After 120 s => ~2 min, got ${wait} ms`);

  const m2 = createMockGitHub(spec());
  await runSync({ db, github: m2.github });
  assert.ok(!m2.calls.some((c) => c.url.includes('/repositories/111')),
    'run before next_retry_at must skip the check');

  await db.query(`UPDATE jobs SET next_retry_at = now() - interval '1 second' WHERE repo_id = 111`);
  const m3 = createMockGitHub(spec());
  await runSync({ db, github: m3.github });
  assert.ok(m3.calls.some((c) => c.url.includes('/repositories/111')),
    'run after next_retry_at must check again');
  console.log('      429 -> next_retry_at +120 s -> skip -> continue after it');
}));

await check('MASS 404: every published repo 404 in one run => change NOTHING and flag it', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  await publishProjectPayloads(db);
  const before = await getPayload(db, 111);
  const mock = createMockGitHub({
    graphql: pinOk([pinNode(111, 'alpha')]),
    repos: {}, // both repos -> 404
  });
  const res = await runSync({ db, github: mock.github });
  assert.equal(res.notes.mass_404, true, 'must be flagged');
  assert.equal(res.notes.changes_skipped, 'mass_404');
  assert.equal((await project(db, 111)).publish_state, 'published', 'no unpublish on mass 404');
  assert.equal((await project(db, 222)).publish_state, 'published');
  assert.deepEqual(await getPayload(db, 111), before, 'content untouched');
  console.log('      both repos stayed published, flag mass_404=true, content untouched');
}));

// ===========================================================================
console.log('\n--- API: CORS (MUST-FIX c), stored-only serving, /health ---');

await check('CORS: ACAO * and NO credentials on 200 / 405 / 404 / 500 — GET only', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await publishProjectPayloads(db);
  const ctx = { db };

  const ok = await get(projectsHandler, ctx);
  assert.equal(ok.status, 200);
  hasCors(ok.headers);

  const post = await call(projectsHandler, { method: 'POST', url: '/v1/projects', headers: {} }, ctx);
  assert.equal(post.status, 405, 'GET only');
  hasCors(post.headers);

  const opt = await call(projectsHandler, { method: 'OPTIONS', url: '/v1/projects', headers: {} }, ctx);
  assert.equal(opt.status, 405, 'no OPTIONS handler needed (simple request, no preflight)');
  hasCors(opt.headers);

  const nf = await get(projectsHandler, ctx, '/nope');
  assert.equal(nf.status, 404);
  hasCors(nf.headers);

  const brokenCtx = { db: { query: async () => { throw new Error('db down'); } } };
  const boom = await get(projectsHandler, brokenCtx);
  assert.equal(boom.status, 500);
  hasCors(boom.headers);

  console.log('      headers: 200/405/405/404/500 all carry ACAO *, none carry credentials');
}));

await check('API: serves only stored payloads of published projects, whole response validates', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  await seedRepo(db, { id: 222, slug: 'beta' });
  await publishProjectPayloads(db);
  const r = await get(projectsHandler, { db });
  assert.equal(r.status, 200);
  assert.equal(r.json.projects.length, 2);
  assert.ok(validatePayload(r.json), 'response validates against the contract');
  assert.ok(r.json.projects.every((p) => p.repoUrl.startsWith('https://')));
  console.log('      2 stored payloads served; contract-valid');
}));

await check('HEALTH: returns ONLY status + last successful sync time', () => withDb(async (db) => {
  const fresh = await get(healthHandler, { db }, '/health');
  assert.equal(fresh.status, 200);
  assert.deepEqual(Object.keys(fresh.json).sort(), ['lastSuccess', 'status']);
  assert.equal(fresh.json.status, 'ok');
  assert.equal(fresh.json.lastSuccess, null, 'no successful run yet');

  const mock = createMockGitHub({ graphql: pinOk([]), repos: {} });
  await runSync({ db, github: mock.github });
  const after = await get(healthHandler, { db }, '/health');
  assert.deepEqual(Object.keys(after.json).sort(), ['lastSuccess', 'status']);
  assert.ok(after.json.lastSuccess && !Number.isNaN(Date.parse(after.json.lastSuccess)));
  console.log(`      keys exactly [status, lastSuccess]; after one ok run: ${after.json.lastSuccess}`);
}));

// ===========================================================================
console.log('\n--- entry points + concurrency ---');

await check('SCHEDULED ENTRY: runs with trigger=schedule; lease released on success (no cooldown)', () => withDb(async (db) => {
  const mock = createMockGitHub({ graphql: pinOk([]), repos: {} });
  const res = await scheduledEntry({ db, github: mock.github });
  assert.equal(res.ok, true);
  const run = (await db.query(`SELECT trigger, status, notes FROM sync_runs`)).rows[0];
  assert.equal(run.trigger, 'schedule');
  assert.equal(run.status, 'ok');
  const lease = (await db.query(`SELECT released_at, cooldown_until FROM leases WHERE resource = 'run'`)).rows[0];
  assert.ok(lease.released_at, 'released after success');
  assert.equal(lease.cooldown_until, null, 'no cooldown on success');
  console.log(`      run=ok, lease released_at set, cooldown NULL; notes.pin=${JSON.stringify(run.notes.pin)}`);
}));

await check('MANUAL ENTRY: wrong/missing secret => 403; correct => run created, secret never echoed', () => withDb(async (db) => {
  const prev = process.env.ENGINE_MANUAL_SECRET;
  process.env.ENGINE_MANUAL_SECRET = 'unit-test-secret-not-real';
  try {
    const mock = createMockGitHub({ graphql: pinOk([]), repos: {} });
    const ctx = { db, github: mock.github };

    const missing = await call(manualEntryHandler, { method: 'POST', url: '/manual', headers: {} }, ctx);
    assert.equal(missing.status, 403);
    const wrong = await call(manualEntryHandler,
      { method: 'POST', url: '/manual', headers: { 'x-engine-secret': 'nope' } }, ctx);
    assert.equal(wrong.status, 403);

    const okRes = await call(manualEntryHandler,
      { method: 'POST', url: '/manual', headers: { 'x-engine-secret': 'unit-test-secret-not-real' } }, ctx);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.ok, true);
    assert.ok(!okRes.raw.includes('unit-test-secret'), 'secret must never be echoed');

    const runs = (await db.query(`SELECT trigger FROM sync_runs`)).rows;
    assert.equal(runs.length, 1, 'only the authorised call ran a sync');
    assert.equal(runs[0].trigger, 'manual');
    console.log('      403/403/200; one manual run; secret absent from the response');
  } finally {
    if (prev === undefined) delete process.env.ENGINE_MANUAL_SECRET;
    else process.env.ENGINE_MANUAL_SECRET = prev;
  }
}));

await check('MANUAL ENTRY HARDENING: GET=>405; cooldown 429 + Retry-After; ageing reopens', () => withDb(async (db) => {
  const prev = process.env.ENGINE_MANUAL_SECRET;
  process.env.ENGINE_MANUAL_SECRET = 'unit-test-secret-not-real';
  try {
    const mock = createMockGitHub({ graphql: pinOk([]), repos: {} });
    const ctx = { db, github: mock.github };
    const H = { 'x-engine-secret': 'unit-test-secret-not-real' };

    const getRes = await call(manualEntryHandler, { method: 'GET', url: '/v1/sync', headers: H }, ctx);
    assert.equal(getRes.status, 405, 'GET must be refused');

    const first = await call(manualEntryHandler, { method: 'POST', url: '/v1/sync', headers: H }, ctx);
    assert.equal(first.status, 200);
    assert.ok(!first.raw.includes('unit-test-secret'), 'secret never echoed');

    const second = await call(manualEntryHandler, { method: 'POST', url: '/v1/sync', headers: H }, ctx);
    assert.equal(second.status, 429, 'a second run inside the cooldown must be refused');
    assert.equal(second.headers['retry-after'], String(Math.ceil(MANUAL_COOLDOWN_MS / 1000)),
      `Retry-After must be ${Math.ceil(MANUAL_COOLDOWN_MS / 1000)} s, got ${second.headers['retry-after']}`);
    const during = (await db.query(
      `SELECT count(*)::int AS n FROM sync_runs WHERE trigger = 'manual'`)).rows[0].n;
    assert.equal(during, 1, 'the refused call must NOT create a run');

    await db.query(
      `UPDATE sync_runs SET started_at = now() - interval '11 minutes' WHERE trigger = 'manual'`);
    const third = await call(manualEntryHandler, { method: 'POST', url: '/v1/sync', headers: H }, ctx);
    assert.equal(third.status, 200, 'past the cooldown a new run must be allowed');
    const after = (await db.query(
      `SELECT count(*)::int AS n FROM sync_runs WHERE trigger = 'manual'`)).rows[0].n;
    assert.equal(after, 2, 'two manual runs in total');
    console.log('      405 (GET); 200 -> 429 + Retry-After (1 run) -> 200 after ageing 11 min');
  } finally {
    if (prev === undefined) delete process.env.ENGINE_MANUAL_SECRET;
    else process.env.ENGINE_MANUAL_SECRET = prev;
  }
}));

await check('MANUAL ENTRY SECRET: SHA-256 + timingSafeEqual — right/wrong/length/absent', () => {
  assert.equal(secretMatches('unit-test-secret-not-real', 'unit-test-secret-not-real'), true);
  assert.equal(secretMatches('short', 'much-longer-secret'), false); // length mismatch: no throw
  assert.equal(secretMatches('much-longer-secret', 'short'), false);
  assert.equal(secretMatches(undefined, 'secret'), false);
  assert.equal(secretMatches('secret', undefined), false);   // absent expected secret never matches
  assert.equal(secretMatches('', 'secret'), false);
  console.log('      6/6: constant-time compare, wrong length never throws, absent secret never matches');
});

await check('ROUTER api/handler.js: /v1/projects + /health public; 404; /v1/sync + /diag secret-gated', () => withDb(async (db) => {
  const prev = process.env.ENGINE_MANUAL_SECRET;
  process.env.ENGINE_MANUAL_SECRET = 'unit-test-secret-not-real';
  try {
    const mock = createMockGitHub({ graphql: pinOk([]), repos: {} });
    const router = createRouter({ db: () => db, github: () => mock.github });
    const r = (method, url, headers = {}) => call(router, { method, url, headers }, {});

    const projects = await r('GET', '/v1/projects');
    assert.equal(projects.status, 200);
    assert.equal(projects.headers['access-control-allow-origin'], '*');
    assert.ok(Array.isArray(projects.json.projects), 'payload served through the router');

    const health = await r('GET', '/health');
    assert.equal(health.status, 200);
    assert.deepEqual(Object.keys(health.json).sort(), ['lastSuccess', 'status']);

    const notFound = await r('GET', '/nope');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.headers['access-control-allow-origin'], '*', 'CORS even on 404');

    const noSecret = await r('POST', '/v1/sync');
    assert.equal(noSecret.status, 403);
    const wrongSecret = await r('POST', '/v1/sync', { 'x-engine-secret': 'nope' });
    assert.equal(wrongSecret.status, 403);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM sync_runs`)).rows[0].n, 0,
      'no sync may run without the secret');

    const diagNo = await r('GET', '/diag');
    assert.equal(diagNo.status, 403);

    const diag = await r('GET', '/diag', { 'x-engine-secret': 'unit-test-secret-not-real' });
    assert.equal(diag.status, 200);
    assert.deepEqual(Object.keys(diag.json).sort(), ['caCert', 'db', 'node', 'schema']);
    assert.equal(diag.json.caCert.present, true, 'certificate file present');
    assert.ok(diag.json.caCert.bytes > 0, 'certificate has bytes');
    assert.equal(diag.json.schema.present, true, 'contract schema present');
    assert.ok(typeof diag.json.schema.id === 'string' && diag.json.schema.id.length > 0, 'schema $id');
    assert.equal(diag.json.db.set, false, 'SUPABASE_ENGINE_DB_URL is intentionally unset in tests');
    assert.ok(!('host' in diag.json.db), 'the DB host is never reported');
    assert.ok(!diag.raw.includes('supabase.com') && !diag.raw.includes('postgresql://'),
      'no URL material anywhere in the /diag body');

    const viaDest = await r('GET', '/api/handler/health'); // rewrite destination form
    assert.equal(viaDest.status, 200);
    console.log('      200/200/404+CORS; 403/403/403 (0 runs); /diag = cert bytes + schema id, no host');
  } finally {
    if (prev === undefined) delete process.env.ENGINE_MANUAL_SECRET;
    else process.env.ENGINE_MANUAL_SECRET = prev;
  }
}));

await check('TWO CONCURRENT RUNS: second run is blocked by the lease and recorded as stopped', () => withDb(async (db) => {
  const gate = deferred();
  const mockA = createMockGitHub({
    graphql: () => gate.promise.then(() => pinOk([pinNode(111, 'alpha')])),
    repos: { 111: repoOk(111) },
  });
  const pA = runSync({ db, github: mockA.github });
  for (let i = 0; i < 500 && !mockA.calls.some((c) => c.url.includes('/graphql')); i++) await tick();
  assert.ok(mockA.calls.some((c) => c.url.includes('/graphql')), 'run A reached the pin fetch');

  const mockB = createMockGitHub({ graphql: pinOk([]), repos: {} });
  const resB = await runSync({ db, github: mockB.github });
  assert.equal(resB.reason, 'lease_held', 'run B must not acquire the lease');
  const stopped = (await db.query(`SELECT status, error FROM sync_runs WHERE status = 'stopped'`)).rows;
  assert.equal(stopped.length, 1);
  assert.match(stopped[0].error, /lease held/);

  gate.resolve();
  const resA = await pA;
  assert.equal(resA.ok, true, 'run A finishes normally');
  const okRuns = (await db.query(`SELECT count(*)::int AS n FROM sync_runs WHERE status = 'ok'`)).rows[0];
  assert.equal(okRuns.n, 1);
  console.log('      A holds lease -> B stopped+recorded -> A completed ok');
}));

await check('STALE WORKER: lease expires mid-run => publish guard fails, ALL of the run rolls back', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  const gate = deferred();
  const mockA = createMockGitHub({
    graphql: () => gate.promise.then(() => pinOk([pinNode(111, 'alpha', { description: 'FRESH THAT MUST NOT LAND' })])),
    repos: { 111: repoOk(111) },
  });
  const pA = runSync({ db, github: mockA.github });
  for (let i = 0; i < 500 && !mockA.calls.some((c) => c.url.includes('/graphql')); i++) await tick();
  assert.ok(mockA.calls.some((c) => c.url.includes('/graphql')), 'run A is mid-flight');

  // the lease expires while A waits; nobody else takes it
  await db.query(
    `UPDATE leases SET acquired_at = now() - interval '400 seconds',
                      expires_at  = now() - interval '40 seconds'
     WHERE resource = 'run'`);
  gate.resolve();

  const resA = await pA;
  assert.equal(resA.ok, false);
  assert.equal(resA.reason, 'lease_guard');
  assert.match(resA.error, /lease guard failed: expired/);

  const p = await project(db, 111);
  assert.equal(p.github_description, null, 'stale worker must write NOTHING (rolled back)');
  const run = (await db.query(`SELECT status, notes, error FROM sync_runs WHERE run_id = $1`, [resA.runId])).rows[0];
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.notes, {}, 'no notes from a rolled-back run');
  const lease = (await db.query(`SELECT released_at, cooldown_until FROM leases WHERE resource = 'run'`)).rows[0];
  assert.ok(lease.released_at, 'failure path still releases');
  assert.ok(lease.cooldown_until, 'failure path sets the cooldown');
  console.log(`      guard=${JSON.stringify({ reason: 'expired' })} -> rollback; error="${run.error}"; failure release with cooldown`);
}));

// ===========================================================================
// 6a-2 additions (user, 2026-12-30): GitHub schema drift + ordering rule.

await check('GITHUB SCHEMA: PIN_QUERY uses today\'s real field names (the OLD names fail here)', () => {
  // Real GitHub rejected these on 2026-12-30 (scripts/diag-pin.mjs):
  //   Field 'homepage' doesn't exist on type 'Repository'
  //   Field 'oid' doesn't exist on type 'Ref'
  //   repositoryTopics requires first/last pagination args
  assert.ok(!/(?<![\w])homepage(?![\w])/.test(PIN_QUERY),
    'bare `homepage` selection must not appear (real GitHub: homepageUrl)');
  assert.ok(!/\bname\s+oid\b/.test(PIN_QUERY),
    'bare `oid` on defaultBranchRef must not appear (real GitHub: target { oid })');
  assert.ok(/homepageUrl/.test(PIN_QUERY), 'homepageUrl must be selected');
  assert.ok(/defaultBranchRef\s*\{\s*name\s+target\s*\{\s*oid\s*\}/.test(PIN_QUERY),
    'defaultBranchRef must select name + target { oid }');
  assert.ok(/repositoryTopics\s*\(\s*first\s*:/.test(PIN_QUERY),
    'repositoryTopics must pass pagination args (first:)');
  console.log('      rejects homepage / name oid / unpaginated repositoryTopics; requires homepageUrl / target { oid } / first:');
});

await check('GITHUB SCHEMA: the REAL captured response parses (headSha from target.oid, homepage from homepageUrl)', async () => {
  const mock = createMockGitHub({ graphql: { status: 200, body: REAL_PIN_SHAPE } });
  const res = await mock.github.pinnedList();
  assert.ok(res.ok,
    `pinnedList must accept the real response: ${res.reason} ${JSON.stringify(res.messages ?? [])}`);
  const real = REAL_PIN_SHAPE.data.user.pinnedItems.nodes[0];
  assert.equal(res.items.length, 5, 'five real pins captured');
  assert.equal(res.items[0].headSha, real.defaultBranchRef.target.oid,
    'headSha must come from target.oid (the old parser yields undefined here)');
  assert.equal(res.items[0].homepage, real.homepageUrl,
    'homepage must come from homepageUrl (the old parser yields undefined here)');
  assert.equal(res.items[0].defaultBranch, real.defaultBranchRef.name);
  assert.ok(Array.isArray(res.items[0].topics), 'topics parsed from repositoryTopics');
  assert.equal(res.hasNextPage, false, 'complete list');
  console.log(`      parsed ${res.items.length} real pins; headSha=${res.items[0].headSha.slice(0, 12)}… from target.oid`);
});

await check('MOCK: pinNode mirrors the REAL GitHub node shape (the mock cannot drift again)', () => {
  const real = REAL_PIN_SHAPE.data.user.pinnedItems.nodes[0];
  const n = pinNode(1, 'x');
  assert.deepEqual(Object.keys(n).sort(), Object.keys(real).sort(), 'node field set');
  assert.deepEqual(Object.keys(n.defaultBranchRef).sort(), Object.keys(real.defaultBranchRef).sort(),
    'defaultBranchRef field set');
  assert.deepEqual(Object.keys(n.repositoryTopics).sort(), Object.keys(real.repositoryTopics).sort(),
    'repositoryTopics field set');
  assert.equal(typeof n.databaseId, 'number');
  assert.equal(n.defaultBranchRef.target.oid, 'sha-1-head');
  console.log(`      field set: ${Object.keys(n).join(', ')}`);
});

await check('ORDER: curated first by sort_order, uncurated follow in pin order (NEW PIN IN SLOT 2)', () => withDb(async (db) => {
  // withDb unpublished the five seeded projects — republish them (they carry
  // the seed curation: sort_order 1..5).
  await db.query(
    `UPDATE projects SET publish_state = 'published', unpublish_reason = NULL, unpublished_at = NULL`);
  const seeded = (await db.query(
    `SELECT c.slug, c.sort_order FROM curation c ORDER BY c.sort_order`)).rows;
  assert.deepEqual(seeded.map((r) => r.slug), ['nexus', 'manga', 'codex', 'cctv', 'trtllm-ui'],
    'seed sort_order assumption');

  // two UNCURATED projects (no curation row at all)
  await seedRepo(db, { id: 9001, name: 'new-pin-slot2', order: 9, description: 'uncurated slot2' });
  await seedRepo(db, { id: 9002, name: 'second-uncurated', order: 10, description: 'uncurated last' });

  // GitHub's real pin list with the NEW repo in slot 2
  const ids = [1201136119, 9001, 1221532936, 1312728617, 1144869684, 1330410351, 9002];
  const mock = createMockGitHub({
    graphql: pinOk([
      pinNode(1201136119, 'mangamaker'),       // pin 1
      pinNode(9001, 'new-pin-slot2'),          // pin 2 <- the NEW pin
      pinNode(1221532936, 'nlp_chatbot_enhanced'),
      pinNode(1312728617, 'codex-council'),
      pinNode(1144869684, 'smart-cctv-tracker'),
      pinNode(1330410351, 'trtllm-ui'),
      pinNode(9002, 'second-uncurated'),
    ]),
    repos: Object.fromEntries(ids.map((id) => [id, repoOk(id)])),
  });
  const res = await runSync({ db, github: mock.github });
  assert.equal(res.ok, true, `sync failed: ${res.error ?? res.reason ?? ''}`);

  // pinned_order is rewritten from the pin list (positions shift by the new pin)
  const orders = Object.fromEntries(
    (await db.query(`SELECT repo_id, pinned_order FROM projects`)).rows
      .map((r) => [r.repo_id, r.pinned_order]));
  assert.equal(orders[9001], 2, 'the new pin takes slot 2');
  assert.equal(orders[1201136119], 1, 'mangamaker shifts to slot 1');
  assert.equal(orders[1221532936], 3, 'nlp shifts to slot 3');
  assert.equal(orders[1312728617], 4, 'codex shifts to slot 4');
  assert.equal(orders[1144869684], 5, 'cctv shifts to slot 5');
  assert.equal(orders[1330410351], 6, 'trtllm shifts to slot 6');
  assert.equal(orders[9002], 7, 'second uncurated takes slot 7');

  // served order: the curated five FIRST in sort_order, then uncurated in pin order.
  // (The old single-COALESCE rule interleaved them: uncurated pin 2 would sort
  // before curated sort_order 3/4/5 — this assertion fails on that rule.)
  const rows = await fetchAssemblyRows(db);
  assert.deepEqual(rows.map((r) => r.repo_id),
    [1221532936, 1201136119, 1312728617, 1144869684, 1330410351, 9001, 9002],
    'curated (sort_order 1..5) first, then uncurated by pin position (slot 2, slot 7)');

  const unpublished = (await db.query(
    `SELECT count(*)::int AS n FROM projects WHERE publish_state = 'unpublished'`)).rows[0].n;
  assert.equal(unpublished, 0, 'nothing unpublished in this scenario');
  console.log('      new pin in slot 2: positions shifted 1..7, display order = curated five, then uncurated (slot2, slot7), 0 unpublished');
}));

// ===========================================================================
// 6a-2 fix #1 + #4 (user, 2026-12-30): ONE database-type conversion point and
// an honest /health.
//
// The bug the first real sync exposed: node-postgres hands the engine a STRING
// for bigint while GitHub returns ids as JSON numbers, so `repoById` recorded
// id_mismatch for all 5 repos — and the pin/unpin Maps were keyed by two
// different types at once (the two halves masked each other, which is why
// nothing was unpublished). Every id below is taken from the DRIVER
// (pg.types.getTypeParser), never hand-written, so these checks fail on the
// old code and keep guarding driver/local parity after the fix.

// Exactly what src/pg.js hands the engine for a bigint column.
const driverInt8 = (v) => pg.types.getTypeParser(20)(String(v));

await check('TYPES: int8 (repo_id) reaches the engine as a Number in BOTH drivers — the single conversion point', () => withDb(async (db) => {
  const fromPg = driverInt8('1144869684');
  const fromLite = (await db.query(`SELECT 1144869684::bigint AS v`)).rows[0].v;
  assert.equal(typeof fromPg, 'number',
    `node-postgres must hand the engine a number for bigint, got ${typeof fromPg} `
    + '(a string makes repoById record id_mismatch for every repo)');
  assert.equal(typeof fromLite, 'number', 'local test DB (PGlite) must agree with the real driver');
  assert.equal(fromPg, fromLite, 'both drivers must produce the identical value');

  // the other types the engine reads must not drift between drivers either
  const lite = (await db.query(`SELECT '{"a":1}'::jsonb AS j, true AS b, 12.34 AS n`)).rows[0];
  assert.deepEqual(pg.types.getTypeParser(3802)('{"a":1}'), lite.j, 'jsonb parses to an object in both');
  assert.equal(pg.types.getTypeParser(16)('t'), lite.b, 'bool is a boolean in both');
  assert.equal(pg.types.getTypeParser(1700)('12.34'), lite.n, 'numeric stays an exact string in both');
  console.log(`      int8: driver=${typeof fromPg}, local=${typeof fromLite} (both number); jsonb/bool/numeric agree`);
}));

await check('TYPES: repoById accepts the id shape the driver produces (round-trip, no id_mismatch)', async () => {
  const shaped = driverInt8('1144869684'); // the id the engine will pass it
  const mock = createMockGitHub({ repos: { 1144869684: repoOk(1144869684) } });
  const res = await mock.github.repoById(shaped);
  assert.equal(res.kind, 'ok',
    `a driver-shaped id must round-trip, got ${res.kind} `
    + `(returnedId=${res.returnedId ?? 'n/a'}, typeof ${typeof shaped}) — number !== string is the 6a-2 bug`);
  assert.equal(res.repo.id, 1144869684);
  console.log(`      repoById(${JSON.stringify(shaped)}) -> ok (typeof ${typeof shaped})`);
});

await check('TYPES: healthy sync with driver-shaped ids — refresh all, block none, unpin none (BOTH bug halves)', () => withDb(async (db) => {
  await seedRepo(db, { id: 111, slug: 'alpha' });
  const mock = createMockGitHub({
    graphql: pinOk([pinNode(111, 'alpha')]),
    repos: { 111: repoOk(111) },
  });
  const pin = await mock.github.pinnedList();
  const repoId = driverInt8(111); // as the driver hands it to the engine
  const result = await mock.github.repoById(repoId);
  const notes = await applyRunChanges({ db, pin, checks: [{ repoId, result }] });

  assert.equal(notes.privacy.id_mismatch.length, 0,
    `a matching id must not be recorded as a mismatch, got ${JSON.stringify(notes.privacy.id_mismatch)}`);
  assert.equal(notes.pin_state.blocked.length, 0,
    `a healthy repo must refresh, got blocked=${JSON.stringify(notes.pin_state.blocked)}`);
  assert.equal(notes.pin_state.unpinned.length, 0,
    'MASK HALF: a repo present in the pin list must never be treated as missing (mass-unpublish guard)');
  assert.deepEqual(notes.pin_state.refreshed, [111]);
  assert.equal(notes.pin_state.created.length, 0);
  console.log(`      id_mismatch=0 blocked=0 unpinned=0 refreshed=[111] (driver id typeof ${typeof repoId})`);
}));

await check('HEALTH: a run that recorded id_mismatch is NOT counted as a successful sync (not a quiet success)', () => withDb(async (db) => {
  await db.query(`
    INSERT INTO sync_runs (trigger, status, started_at, finished_at, notes)
    VALUES ('manual', 'ok',     '2026-01-01T00:00:00Z', '2026-01-01T00:00:05Z', '{}'::jsonb),
           ('manual', 'ok',     '2026-01-02T00:00:00Z', '2026-01-02T00:00:05Z',
            '{"privacy":{"id_mismatch":[{"repo_id":111,"returned_id":999999}]}}'::jsonb),
           ('manual', 'failed', '2026-01-03T00:00:00Z', '2026-01-03T00:00:05Z', '{}'::jsonb)`);
  const h = await get(healthHandler, { db }, '/health');
  assert.equal(h.status, 200);
  assert.deepEqual(Object.keys(h.json).sort(), ['lastSuccess', 'status'],
    'shape unchanged (MASTER_PROMPT §5: status + last successful sync time ONLY)');
  assert.equal(h.json.status, 'ok');
  assert.equal(Date.parse(h.json.lastSuccess), Date.parse('2026-01-01T00:00:05.000Z'),
    `lastSuccess must be the CLEAN run — a later id_mismatch run must not be a quiet success `
    + `(got ${h.json.lastSuccess})`);
  console.log(`      lastSuccess=${h.json.lastSuccess} = the clean run; the later id_mismatch run excluded`);
}));

// ===========================================================================
console.log(`\n${passed}/${passed + failed} passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed === 0 ? 0 : 1);

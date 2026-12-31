// pin-test-phase.mjs — step 6b REAL end-to-end pin test, one phase per run:
//   --phase=pin      user created + pinned public repo `pin-test`
//                    => 6 published; pin-test SIXTH (last) with its stack
//   --phase=private  user made pin-test PRIVATE (kept pinned)
//                    => pin-test LEAVES the API; the five curated unchanged
//   --phase=delete   user DELETED pin-test
//                    => still 5 published; nothing else moves
//
// Safety rails (same as sync-real.mjs):
//   * read-only pin pre-check BEFORE any write: failed/partial => STOP, no
//     run, no lease (exit 2);
//   * phase precondition checked before the run (wrong state => STOP exit 2);
//   * curation + settings fingerprinted before/after — the engine must not
//     write them (exit 1 if they change);
//   * the five curated projects' payload hashes compared before/after: ANY
//     change to them (or an unexpected publish/unpublish) => exit 3, STOP,
//     no second run;
//   * lease released by runSync; final lease row printed; token never printed.
//
// Exit codes: 0 = run ok + phase expectations met
//             1 = run failed / expectation NOT met / fingerprint changed
//             2 = STOP before any write (pre-check or precondition failed)
//             3 = STOP after run: something ELSE changed (no second run)
//
// Run: node --env-file=.env.local scripts/pin-test-phase.mjs --phase=pin
import { createHash } from 'node:crypto';
import { createClient } from '../src/pg.js';
import { createGitHub } from '../src/github.js';
import { runSync } from '../src/sync-run.js';
import { readStoredProjects } from '../src/payload.js';

const PIN_TEST = 'sathwik2021/pin-test';
const CURATED = [
  { id: 1221532936, slug: 'nexus' },
  { id: 1201136119, slug: 'manga' },
  { id: 1312728617, slug: 'codex' },
  { id: 1144869684, slug: 'cctv' },
  { id: 1330410351, slug: 'trtllm-ui' },
];
const EXPECTED_ORDER = ['nexus', 'manga', 'codex', 'cctv', 'trtllm-ui'];

const phaseArg = process.argv.find((a) => a.startsWith('--phase='));
const phase = phaseArg ? phaseArg.slice('--phase='.length) : null;
if (!['pin', 'private', 'delete'].includes(phase)) {
  console.log('USAGE: node --env-file=.env.local scripts/pin-test-phase.mjs --phase=pin|private|delete');
  process.exit(2);
}

const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const stop = (code, msg) => { console.log(`\nSTOP: ${msg}`); process.exit(code); };

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(1);
}

try {
  const token = process.env.GITHUB_TOKEN;
  if (!token) stop(2, 'GITHUB_TOKEN missing — no run attempted');

  const gh = createGitHub({ token });
  console.log(`=== pin-test phase: ${phase} ===`);

  // ---- fingerprints (read-only) --------------------------------------------
  const settingsBefore = (await db.query(
    `SELECT publish_enabled, model_enabled FROM settings WHERE singleton`)).rows[0];
  const curationBefore = hash(JSON.stringify((await db.query(
    `SELECT * FROM curation ORDER BY repo_id`)).rows));
  console.log(`settings: publish_enabled=${settingsBefore.publish_enabled} model_enabled=${settingsBefore.model_enabled}`);
  console.log(`curation fingerprint before: ${curationBefore}`);

  const payloadHashes = async () => {
    const rows = (await db.query(
      `SELECT repo_id, md5(last_valid_payload::text) AS h FROM projects WHERE repo_id = ANY($1::bigint[])`,
      [CURATED.map((c) => c.id)])).rows;
    return new Map(rows.map((r) => [Number(r.repo_id), r.h]));
  };
  const hashesBefore = await payloadHashes();

  const idsBefore = (await readStoredProjects(db)).projects.map((p) => p.id);
  console.log(`/v1/projects before: ${JSON.stringify(idsBefore)}`);

  // ---- read-only pin pre-check --------------------------------------------
  const pre = await gh.pinnedList();
  if (!pre.ok || pre.hasNextPage) {
    stop(2, `pin fetch ${pre.ok ? 'PARTIAL' : 'FAILED'} (reason=${pre.reason ?? '?'} status=${pre.status ?? '?'} hasNextPage=${pre.hasNextPage ?? '?'}) — no run, no lease, nothing written`);
  }
  const pins = pre.items;
  console.log(`pre-check: ${pins.length} pins, hasNextPage=false`);
  pins.forEach((p, i) => console.log(`  ${i + 1}. id=${p.databaseId} ${p.nameWithOwner} head=${p.headSha.slice(0, 8)}`));

  const pinTestPin = pins.find((p) => p.nameWithOwner === PIN_TEST);
  const knownIds = new Set(CURATED.map((c) => c.id));
  const unknown = pins.filter((p) => !knownIds.has(p.databaseId) && p.nameWithOwner !== PIN_TEST);

  // ---- phase preconditions (all read-only; wrong state = STOP, exit 2) ----
  if (phase === 'pin') {
    if (!pinTestPin) stop(2, `${PIN_TEST} is NOT in the pin list — create + pin it first, then re-run --phase=pin`);
    if (unknown.length) stop(2, `unexpected extra pins: ${JSON.stringify(unknown.map((u) => u.nameWithOwner))} — the sixth-project expectation would be wrong`);
    if (pins.length !== 6) stop(2, `expected exactly 6 pins, got ${pins.length}`);
    console.log('precondition (pin): pin-test pinned, exactly 6 pins — OK');
  } else if (phase === 'private') {
    let pinTestId = pinTestPin?.databaseId ?? null;
    if (!pinTestId) {
      const row = (await db.query(
        `SELECT repo_id FROM projects WHERE repo_name = 'pin-test'`)).rows[0];
      pinTestId = row ? Number(row.repo_id) : null;
    }
    if (!pinTestId) stop(2, 'pin-test not in pins and no project row — was phase=pin run first?');
    const chk = await gh.repoById(pinTestId);
    if (chk.kind !== 'not_found') {
      stop(2, `pin-test (id=${pinTestId}) still visible to the public-only PAT (kind=${chk.kind}) — make it PRIVATE first, keep it pinned`);
    }
    console.log(`precondition (private): pin-test id=${pinTestId} -> REST 404 (hidden as private) — OK`);
    console.log(`  note: still in pinnedItems? ${pinTestPin ? 'YES (GitHub kept the pin)' : 'NO (GitHub dropped it from the list)'} — a public-only token cannot observe pinned privacy; the engine must remove it either way`);
  } else { // delete
    if (pinTestPin) stop(2, `${PIN_TEST} is STILL in the pin list — delete the repo first, then re-run --phase=delete`);
    const row = (await db.query(
      `SELECT repo_id, publish_state FROM projects WHERE repo_name = 'pin-test'`)).rows[0];
    if (row) {
      const chk = await gh.repoById(Number(row.repo_id));
      if (chk.kind !== 'not_found') stop(2, `pin-test (id=${row.repo_id}) still answers ${chk.kind} — the repo still exists, delete it first`);
    }
    console.log('precondition (delete): pin-test absent from pins and REST 404 — OK');
  }

  // ---- the real run --------------------------------------------------------
  console.log('\n--- runSync (trigger=manual, real GitHub, real Supabase) ---');
  const res = await runSync({ db, github: gh, trigger: 'manual' });
  console.log(`ok=${res.ok} status=${res.status ?? res.reason ?? '?'} error=${res.error ?? 'null'}`);
  if (res.notes) {
    console.log(`notes: pin=${JSON.stringify(res.notes.pin)} privacy=${JSON.stringify(res.notes.privacy)}`);
    console.log(`       pin_state=${JSON.stringify(res.notes.pin_state)}`);
    console.log(`       content: stored=${JSON.stringify(res.notes.content?.stored ?? [])} invalid=${JSON.stringify(res.notes.content?.invalid ?? [])} frozen=${res.notes.content?.frozen}`);
    console.log(`       extraction=${JSON.stringify(res.notes.extraction ?? null)}`);
    if (res.notes.mass_404) console.log('       MASS_404 FLAG SET');
  }
  if (!res.ok) stop(1, 'run failed — do not run again until diagnosed');

  // ---- after-state ---------------------------------------------------------
  const idsAfter = (await readStoredProjects(db)).projects.map((p) => p.id);
  console.log(`\n/v1/projects after:  ${JSON.stringify(idsAfter)}`);
  const states = (await db.query(`
    SELECT p.repo_id, p.repo_name, p.publish_state, p.unpublish_reason, p.pinned_order, c.slug, c.sort_order,
           md5(p.last_valid_payload::text) AS payload_hash
    FROM projects p LEFT JOIN curation c ON c.repo_id = p.repo_id
    ORDER BY (c.sort_order IS NULL)::int,
             COALESCE(c.sort_order, p.pinned_order, 999999), p.repo_id`)).rows;
  states.forEach((s, i) => console.log(
    `  ${i + 1}. ${(s.slug ?? s.repo_name).padEnd(16)} state=${s.publish_state} pin_order=${s.pinned_order} sort=${s.sort_order ?? 'NULL'} payload=${s.payload_hash ?? 'null'}`));
  const published = states.filter((s) => s.publish_state === 'published').length;

  const hashesAfter = await payloadHashes();
  const curatedChanged = CURATED.filter((c) => hashesBefore.get(c.id) !== hashesAfter.get(c.id));
  const settingsAfter = (await db.query(
    `SELECT publish_enabled, model_enabled FROM settings WHERE singleton`)).rows[0];
  const curationAfter = hash(JSON.stringify((await db.query(
    `SELECT * FROM curation ORDER BY repo_id`)).rows));
  const lease = (await db.query(
    `SELECT released_at, cooldown_until FROM leases WHERE resource = 'run'`)).rows[0];

  const problems = [];
  if (curatedChanged.length) problems.push(`curated payload changed: ${JSON.stringify(curatedChanged.map((c) => c.slug))}`);
  if (curationAfter !== curationBefore) problems.push('curation table changed');
  if (settingsAfter.publish_enabled !== settingsBefore.publish_enabled
      || settingsAfter.model_enabled !== settingsBefore.model_enabled) problems.push('settings changed');
  if (!lease?.released_at) problems.push('lease NOT released');
  if (res.notes?.mass_404) problems.push('mass_404 flag set');
  const pinTestState = states.find((s) => s.repo_name === 'pin-test');

  if (phase === 'pin') {
    if (published !== 6) problems.push(`expected 6 published, got ${published}`);
    if (idsAfter.length !== 6) problems.push(`expected 6 served projects, got ${idsAfter.length}`);
    const expectOrder = [...EXPECTED_ORDER, 'pin-test'];
    if (JSON.stringify(idsAfter) !== JSON.stringify(expectOrder)) {
      problems.push(`order wrong: got ${JSON.stringify(idsAfter)}, want ${JSON.stringify(expectOrder)} (pin-test SIXTH)`);
    }
    const pinPayload = states.find((s) => s.repo_name === 'pin-test');
    const pt = (await db.query(
      `SELECT last_valid_payload FROM projects WHERE repo_name = 'pin-test'`)).rows[0];
    const payload = pt && typeof pt.last_valid_payload === 'string' ? JSON.parse(pt.last_valid_payload) : (pt?.last_valid_payload ?? null);
    if (!payload) problems.push('pin-test has no stored payload');
    else {
      console.log(`\npin-test payload: id=${payload.id} stack=${JSON.stringify(payload.stack)} tagline=${JSON.stringify(payload.tagline)} detail=${JSON.stringify(payload.detail)}`);
      if (!payload.stack.includes('Flask') || !payload.stack.includes('Python')) {
        problems.push(`pin-test stack must contain Flask + Python, got ${JSON.stringify(payload.stack)}`);
      }
    }
    const x = res.notes?.extraction;
    if (!x || !(x.written ?? []).some((w) => Number(w.repo_id) === Number(pinTestState?.repo_id))) {
      problems.push('extraction did not write facts for pin-test');
    }
    if (x && x.up_to_date !== 5) {
      problems.push(`key gating: expected the five curated repos up_to_date=5, got ${x.up_to_date}`);
    }
    console.log(`pin-test published at position: ${idsAfter.indexOf('pin-test') + 1} of ${idsAfter.length}`);
  } else if (phase === 'private') {
    if (pinTestState && pinTestState.publish_state === 'published') problems.push('pin-test is STILL published');
    if (idsAfter.includes('pin-test')) problems.push('pin-test still served by /v1/projects');
    if (published !== 5) problems.push(`expected 5 published, got ${published}`);
    const expectIds = EXPECTED_ORDER;
    if (JSON.stringify(idsAfter) !== JSON.stringify(expectIds)) {
      problems.push(`the five must be unchanged in order: got ${JSON.stringify(idsAfter)}`);
    }
    const why = res.notes?.privacy?.unpublished?.find((u) => Number(u.repo_id) === Number(pinTestState?.repo_id))
      ?? res.notes?.pin_state?.unpinned ?? null;
    console.log(`pin-test left the API; recorded path: ${JSON.stringify(why)}; publish_state=${pinTestState?.publish_state ?? 'row-absent'} unpublish_reason=${pinTestState?.unpublish_reason ?? 'n/a'}`);
  } else { // delete
    if (pinTestState && pinTestState.publish_state === 'published') problems.push('pin-test republished');
    if (idsAfter.includes('pin-test')) problems.push('pin-test served by /v1/projects');
    if (published !== 5) problems.push(`expected 5 published, got ${published}`);
    if (JSON.stringify(idsAfter) !== JSON.stringify(EXPECTED_ORDER)) {
      problems.push(`the five must be unchanged: got ${JSON.stringify(idsAfter)}`);
    }
    console.log('delete phase: five published, pin-test gone, nothing else moved');
  }

  console.log(`\ncuration unchanged: ${curationAfter === curationBefore}   settings unchanged: ${settingsAfter.publish_enabled === settingsBefore.publish_enabled && settingsAfter.model_enabled === settingsBefore.model_enabled}`);
  console.log(`lease: released_at=${lease?.released_at ?? '(no row)'} cooldown=${lease?.cooldown_until ?? 'null'}`);

  if (problems.length) {
    const unexpected = curatedChanged.length > 0 || curationAfter !== curationBefore
      || (published !== 5 && published !== 6);
    console.log(`\nRESULT: EXPECTATION FAILED — ${problems.join('; ')}`);
    console.log(unexpected
      ? 'SOMETHING ELSE CHANGED — STOP, do not run another phase'
      : 'STOP — fix before re-running this phase');
    process.exitCode = unexpected ? 3 : 1;
  } else {
    console.log(`\nRESULT: PHASE ${phase.toUpperCase()} OK — expectations met, nothing else changed, lease released`);
    process.exitCode = 0;
  }
} catch (err) {
  console.log(`UNEXPECTED ERROR: ${String(err.message || err)}`);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}

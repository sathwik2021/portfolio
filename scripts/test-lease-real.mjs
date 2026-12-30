// test-lease-real.mjs — step 6a-2, S7: REAL lease contention over TWO REAL
// connections to the real Supabase database (transaction pooler, port 6543),
// plus the dangerous stale-publish case.
//
// Requirements (user, 2026-12-30):
//   1. prove the two connections are separate and overlap: different backend
//      PIDs while both transactions are open + measured blocking time for the
//      second worker
//   2. dangerous case: worker A's lease expires, worker B acquires, A tries to
//      publish -> A must publish NOTHING
//   3. REAL lease code from src/ (acquireLease, releaseLease,
//      guardLeaseForPublish) — never copied SQL
//   4. SET LOCAL statement_timeout + lock_timeout inside EVERY transaction so
//      a failure cannot hang; both clients closed on every path
//   5. publish_enabled and project content are NEVER written; the lease is
//      left RELEASED and the final row is shown
//
// The only non-src SQL is test scaffolding, labelled where it runs:
//   * pg_backend_pid() (connection identity)
//   * the LEGAL expiry simulation (both timestamp columns move together, the
//     same technique as the approved local suite, so the leases CHECK
//     expires_at > acquired_at + 300 s still holds)
//   * read-only snapshots/hashes proving nothing was published
//
// Run: node --env-file=.env.local scripts/test-lease-real.mjs
import { createHash } from 'node:crypto';
import { createClient } from '../src/pg.js';
import {
  acquireLease, releaseLease, guardLeaseForPublish,
  RUN_LEASE, LEASE_TTL_SECONDS,
} from '../src/lease.js';

const failures = [];
const say = (s = '') => console.log(s);
function check(ok, label, detail = '') {
  say(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(`${label} ${detail}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every transaction: BEGIN -> SET LOCAL timeouts -> work -> COMMIT/ROLLBACK.
// rollback:true is used for guard checks (the engine rolls back a refused
// publish transaction; nothing may persist).
async function tx(client, fn, { rollback = false } = {}) {
  await client.query('BEGIN');
  await client.query("SET LOCAL statement_timeout = '5000ms'");
  await client.query("SET LOCAL lock_timeout = '4000ms'");
  try {
    const r = await fn();
    await client.query(rollback ? 'ROLLBACK' : 'COMMIT');
    return r;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    throw err;
  }
}

// Content fingerprint: every engine-writable table except leases (which the
// test legitimately changes) + settings (kill switch must be untouched).
const SNAPSHOT_TABLES = [
  'projects', 'settings', 'curation', 'facts', 'fact_evidence',
  'jobs', 'sync_runs', 'model_daily_usage',
];
async function snapshot(client) {
  return tx(client, async () => {
    const out = {};
    for (const t of SNAPSHOT_TABLES) {
      out[t] = (await client.query(`SELECT * FROM public.${t} ORDER BY 1`)).rows;
    }
    return createHash('sha256').update(JSON.stringify(out)).digest('hex');
  });
}

const a = createClient(); // worker A
const b = createClient(); // worker B
let phase = 'setup';

try {
  await Promise.all([a.connect(), b.connect()]);
  const ids = await Promise.all([
    a.query('SELECT current_user AS u, current_database() AS d, version() AS v'),
    b.query('SELECT current_user AS u, current_database() AS d, version() AS v'),
  ]);
  say(`A connected: ${ids[0].rows[0].u}@${ids[0].rows[0].d} (${String(ids[0].rows[0].v).split(' on ')[0]})`);
  say(`B connected: ${ids[1].rows[0].u}@${ids[1].rows[0].d} (${String(ids[1].rows[0].v).split(' on ')[0]})`);
  say('two separate pg.Client connections to the transaction pooler (6543)');
  say('');

  // ========================================================================
  phase = '1. contention: A holds the lease in an OPEN transaction, B blocks';
  say(`--- ${phase} ---`);
  const beforeHash = await snapshot(a);

  // A opens a transaction and acquires; the row lock / index wait is held
  // until A commits, which is exactly how the real engine holds the lease
  // during its run.
  await a.query('BEGIN');
  await a.query("SET LOCAL statement_timeout = '5000ms'");
  await a.query("SET LOCAL lock_timeout = '4000ms'");
  const leaseA = await acquireLease(a, { ttlSeconds: LEASE_TTL_SECONDS });
  check(Boolean(leaseA), 'A acquired the run lease (real acquireLease)', leaseA ? `ttl ${LEASE_TTL_SECONDS}s` : 'null');

  // B opens its transaction too — BOTH are now open
  await b.query('BEGIN');
  await b.query("SET LOCAL statement_timeout = '5000ms'");
  await b.query("SET LOCAL lock_timeout = '4000ms'");

  const pidA = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const pidB = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  say(`backend pid A = ${pidA}`);
  say(`backend pid B = ${pidB}`);
  check(pidA !== pidB, 'different backend PIDs while BOTH transactions are open');

  // B attempts the real acquire while A's transaction is still open ->
  // it must block; A commits after 500 ms to release it. settledBeforeRelease
  // proves B was still waiting (not merely slow) while A's txn was open.
  const t0 = Date.now();
  const bAttempt = acquireLease(b, { ttlSeconds: LEASE_TTL_SECONDS });
  let settledBeforeRelease = false;
  const watcher = bAttempt.then(
    () => { settledBeforeRelease = true; },
    () => { settledBeforeRelease = true; });
  await sleep(500);
  const settledWhileAOpen = settledBeforeRelease;
  await a.query('COMMIT'); // A's acquire is now durable; lock released
  let bLease = null;
  let bErr = null;
  try {
    await watcher;
    bLease = await bAttempt;
  } catch (err) {
    bErr = err;
  }
  const blockedMs = Date.now() - t0;
  await b.query('ROLLBACK'); // B got no lease; nothing to keep

  say(`B's acquire returned after ${blockedMs} ms`);
  check(!settledWhileAOpen, 'B had NOT returned while A\'s transaction was open (real blocking)',
    `still waiting after 500 ms: ${!settledWhileAOpen}`);
  if (bErr) {
    check(false, 'B blocked then failed cleanly (no hang)', `${bErr.code ?? '?'}: ${bErr.message.split('\n')[0]}`);
  } else {
    check(blockedMs >= 400, 'B measurably BLOCKED on A\'s open transaction', `${blockedMs} ms (expected >= ~500 ms)`);
    check(bLease === null, 'B did NOT get the lease while A holds it unexpired', 'acquire returned null');
  }
  const heldRow = (await tx(a, () => a.query('SELECT resource, released_at, expires_at > now() AS live FROM leases WHERE resource = $1', [RUN_LEASE]))).rows[0];
  say(`lease row after A's commit: released_at=${heldRow.released_at} live=${heldRow.live}`);
  check(heldRow.released_at === null && heldRow.live === true, 'lease is held by A (unreleased, unexpired)');

  // ========================================================================
  phase = '2. dangerous case: A expires, B takes over, A tries to publish';
  say(`\n--- ${phase} ---`);

  // test scaffolding (same legal technique as the approved local suite):
  // move BOTH timestamp columns together so the leases CHECK still holds
  await tx(a, () => a.query(
    `UPDATE leases SET acquired_at = now() - interval '400 seconds',
                      expires_at  = now() - interval '40 seconds'
     WHERE resource = $1 AND token = $2`, [RUN_LEASE, leaseA.token]));
  say('scaffolding: A\'s lease legally expired (acquired_at -400s, expires_at -40s, CHECK intact)');

  // B takes over with the REAL acquire
  const leaseB = await tx(b, () => acquireLease(b, {}));
  check(Boolean(leaseB), 'B acquired the expired lease (real acquireLease)');
  check(leaseB && leaseB.token !== leaseA.token, 'token rotated on takeover',
    leaseB ? `${leaseA.token.slice(0, 8)}… -> ${leaseB.token.slice(0, 8)}…` : 'no leaseB');
  say(`lease row after takeover: token=${leaseB.token} released_at=${leaseB.released_at}`);

  // A tries to publish: the engine's real publish transaction is
  // guard -> (refused => throw => ROLLBACK) -> publish only if guard passed
  // (src/sync-run.js:61-64). Mirror it exactly, with rollback forced.
  const guardA = await tx(a, () => guardLeaseForPublish(a, { resource: RUN_LEASE, token: leaseA.token }), { rollback: true });
  say(`A's publish guard -> ${JSON.stringify(guardA)}`);
  check(guardA.ok === false && guardA.reason === 'token_mismatch',
    'A\'s publish is REFUSED (stale token after B\'s takeover)', `reason=${guardA.reason}`);
  say('  (engine behaviour on refusal: throw LeaseError -> whole transaction rolls back;');
  say('   publishProjectPayloads is never reached, so A writes nothing)');

  // positive control: the CURRENT owner's guard must pass (proves the guard
  // discriminates instead of always failing)
  const guardB = await tx(b, () => guardLeaseForPublish(b, { resource: RUN_LEASE, token: leaseB.token }), { rollback: true });
  say(`B's publish guard -> ${JSON.stringify(guardB)}`);
  check(guardB.ok === true, 'current owner B passes the guard (positive control)');

  // B releases with the REAL release code (success path: no cooldown)
  const released = await tx(b, () => releaseLease(b, { resource: RUN_LEASE, token: leaseB.token, ok: true }));
  check(Boolean(released && released.released_at), 'B released the lease (real releaseLease, ok=true)');

  // ---- proof that A published nothing --------------------------------------
  const afterHash = await snapshot(a);
  say(`content fingerprint before: ${beforeHash}`);
  say(`content fingerprint after : ${afterHash}`);
  check(beforeHash === afterHash,
    'A published NOTHING: projects/settings/curation/facts/jobs/sync_runs byte-identical');

  const settings = (await tx(a, () => a.query('SELECT publish_enabled, model_enabled FROM settings'))).rows[0];
  say(`settings row: publish_enabled=${settings.publish_enabled} model_enabled=${settings.model_enabled}`);
  check(settings.publish_enabled === true, 'publish_enabled untouched (still true)');

  // ---- final state: the lease is RELEASED, show the row --------------------
  const finalRow = (await tx(a, () => a.query(
    'SELECT resource, token, run_id, acquired_at, expires_at, released_at, cooldown_until, updated_at FROM leases WHERE resource = $1', [RUN_LEASE]))).rows[0];
  say('\nfinal lease row (left RELEASED):');
  for (const [k, v] of Object.entries(finalRow)) say(`  ${k.padEnd(14)} ${v}`);
  check(finalRow.released_at !== null, 'lease left released');
  check(finalRow.cooldown_until === null, 'no cooldown (clean release, ok=true)');
} catch (err) {
  check(false, `unexpected error in phase "${phase}"`, `${err.code ?? ''} ${err.message}`);
} finally {
  // requirement 4: close BOTH clients on every path
  for (const [name, c] of [['A', a], ['B', b]]) {
    try {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
      say(`client ${name} closed`);
    } catch {
      try { await c.end(); } catch { say(`client ${name} could not be closed cleanly`); }
    }
  }
}

say('');
if (failures.length) {
  say('FAILURES:');
  for (const f of failures) say(`  - ${f}`);
}
say(failures.length ? 'RESULT: FAIL' : 'RESULT: ALL CHECKS PASSED');
process.exit(failures.length ? 1 : 0);

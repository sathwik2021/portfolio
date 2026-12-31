// sync-run.js — one scheduled or manual run, end to end.
//
//   1. record the run (sync_runs), acquire the 'run' lease — a second
//      concurrent run is blocked and recorded, nothing else happens;
//   2. I/O phase OUTSIDE the transaction: pin list + one direct REST check
//      per published repo (direct checks run whatever the pin-list result)
//      + deterministic extraction (step 6b) from the TRUSTED pin list only:
//      key-gated on (head_sha, extractor_version), time-budgeted (no new
//      repo after 180 s), every GitHub request timed out; a failed or
//      timed-out extraction changes nothing (previous stack keeps serving);
//   3. ONE transaction: lease guard (token + not expired + not released,
//      row locked FOR UPDATE) -> reconcile writes -> facts/evidence/pointer
//      (successful extractions only) -> content publish.
//      If the guard fails, EVERYTHING rolls back: a stale worker writes
//      nothing;
//   4. record the outcome (status/notes) and release the lease — success and
//      failure both release via UPDATE released_at (never DELETE, never
//      backdated); failure also sets a cooldown.
//
// No sleeping anywhere: 429/5xx only compute next_retry_at for a later run.
import { withTransaction } from './db.js';
import {
  RUN_LEASE, acquireLease, releaseLease, guardLeaseForPublish,
} from './lease.js';
import { applyRunChanges } from './reconcile.js';
import { runExtraction, writeFacts } from './extract.js';

export class LeaseError extends Error {}

export async function runSync({ db, github, trigger = 'schedule' }) {
  const runId = (await db.query(
    `INSERT INTO sync_runs (trigger, status) VALUES ($1, 'running') RETURNING run_id`,
    [trigger])).rows[0].run_id;

  const lease = await acquireLease(db, { resource: RUN_LEASE, runId });
  if (!lease) {
    await db.query(
      `UPDATE sync_runs SET status = 'stopped', finished_at = now(), error = $2 WHERE run_id = $1`,
      [runId, 'blocked: run lease held by another run']);
    return { ok: false, reason: 'lease_held', runId };
  }

  let releaseOk = true;
  try {
    // ---- I/O phase (outside the transaction; the guard below is what makes
    // stale writes impossible, wasted API calls are harmless).
    const published = (await db.query(
      `SELECT repo_id FROM projects WHERE publish_state = 'published' ORDER BY repo_id`)).rows;

    const pin = await github.pinnedList();

    const checks = [];
    for (const p of published) {
      const job = (await db.query(
        `SELECT status, next_retry_at FROM jobs WHERE repo_id = $1 AND job_kind = 'sync_repo'`,
        [p.repo_id])).rows[0];
      if (job && job.status === 'retry_wait' && job.next_retry_at && new Date(job.next_retry_at) > new Date()) {
        checks.push({ repoId: p.repo_id, result: { kind: 'skipped_retry' } }); // continue from next_retry_at
        continue;
      }
      checks.push({ repoId: p.repo_id, result: await github.repoById(p.repo_id) });
    }

    // ---- extraction (step 6b): trusted pin list only, key-gated, budgeted.
    // I/O happens here (outside the transaction, like every other fetch);
    // the WRITES happen below inside the lease-guarded transaction.
    let extraction = null;
    if (pin.ok && pin.items.length > 0) {
      extraction = await runExtraction({ db, github, pins: pin.items });
    }

    // ---- atomic state change
    let notes;
    await withTransaction(db, async () => {
      const guard = await guardLeaseForPublish(db, { resource: RUN_LEASE, token: lease.token });
      if (!guard.ok) throw new LeaseError(`lease guard failed: ${guard.reason}`);
      // facts/evidence/pointer are written BEFORE content publish (same
      // transaction), so the payload assembled below serves the new stack.
      notes = await applyRunChanges({
        db, pin, checks,
        beforePublish: async () => (extraction
          ? await writeFacts(db, extraction)
          : { skipped: pin.ok ? 'empty_pin_list' : 'pin_untrusted' }),
      });
    });

    const publishedCount = (await db.query(
      `SELECT count(*)::int AS n FROM projects WHERE publish_state = 'published'`)).rows[0].n;
    const status = pin.ok ? 'ok' : 'failed'; // a failed pin list is a failed sync (recorded), privacy still ran
    const error = pin.ok ? null : `pin list failed: ${pin.reason}`;
    await db.query(
      `UPDATE sync_runs
       SET status = $2, stop_reason = $3, finished_at = now(),
           repos_seen = $4, repos_published = $5, error = $6, notes = $7::jsonb
       WHERE run_id = $1`,
      [runId, status, pin.ok ? null : 'error', pin.ok ? pin.items.length : 0,
        publishedCount, error, JSON.stringify(notes)]);

    return {
      ok: pin.ok, status, error, notes, runId,
      reposSeen: pin.ok ? pin.items.length : 0,
      reposPublished: publishedCount,
    };
  } catch (err) {
    releaseOk = false;
    const msg = String((err && err.message) || err);
    await db.query(
      `UPDATE sync_runs SET status = 'failed', stop_reason = 'error', finished_at = now(), error = $2 WHERE run_id = $1`,
      [runId, msg]);
    return {
      ok: false, status: 'failed', error: msg, runId,
      reason: err instanceof LeaseError ? 'lease_guard' : 'error',
    };
  } finally {
    await releaseLease(db, { resource: RUN_LEASE, token: lease.token, ok: releaseOk });
  }
}

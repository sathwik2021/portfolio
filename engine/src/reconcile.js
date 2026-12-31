// reconcile.js — every state change a sync run may make. Runs INSIDE the
// runSync transaction, after the lease guard has passed. Returns notes that
// land in sync_runs.notes.
//
// Decision table (user changes, rounds 1+2):
//   * direct checks of published repos run WHATEVER the pin-list result,
//     including GraphQL errors; id mismatch => no change for that repo + record;
//   * if EVERY published repo returns 404 in one run => change NOTHING and
//     flag it (mass_404) — a mass 404 is treated as an anomaly, not a mass
//     deletion;
//   * privacy unpublish (private / 404) works even with the kill switch ON;
//   * pin-state changes (refresh / rename / unpin / repin / create) need a
//     TRUSTED pin list (200, empty errors) AND the kill switch OFF;
//   * missing-from-list unpublish ('unpinned') only when the list is complete
//     and non-empty (empty or partial list => recorded, no unpin);
//   * content (last_valid_payload) is written only with the kill switch OFF;
//   * a failed direct check (401/403/429/5xx/network) changes nothing for that
//     repo and records a sync_repo retry job with next_retry_at (no sleeping).
import { publishProjectPayloads } from './publish.js';

const UPSERT_RETRY_JOB = `INSERT INTO jobs (repo_id, job_kind, status, attempts, max_attempts, next_retry_at, last_error, last_attempt_at)
VALUES ($1, 'sync_repo', 'retry_wait', 1, 3, $2::timestamptz, $3, now())
ON CONFLICT (repo_id) WHERE job_kind = 'sync_repo'
DO UPDATE SET status          = 'retry_wait',
              attempts        = jobs.attempts + 1,
              next_retry_at   = EXCLUDED.next_retry_at,
              last_error      = EXCLUDED.last_error,
              last_attempt_at = now(),
              updated_at      = now()`;

const CLEAR_RETRY_JOB = `UPDATE jobs
SET status = 'succeeded', next_retry_at = NULL, last_error = NULL,
    last_attempt_at = now(), updated_at = now()
WHERE repo_id = $1 AND job_kind = 'sync_repo' AND status <> 'succeeded'`;

const INSERT_PINNED = `INSERT INTO projects
  (repo_id, full_name, repo_name, html_url, homepage, github_description,
   default_branch, head_sha, topics, is_private, pinned, pinned_order,
   publish_state, github_created_at, github_pushed_at, last_seen_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, false, true, $10,
        'published', $11, $12, now())
ON CONFLICT (repo_id) DO UPDATE SET
  pinned = true, pinned_order = EXCLUDED.pinned_order, updated_at = now()
RETURNING repo_id`;

const REFRESH_PINNED = `UPDATE projects SET
  full_name          = $2,
  repo_name          = $3,
  html_url           = $4,
  homepage           = $5,
  github_description = $6,
  default_branch     = $7,
  head_sha           = COALESCE($8, head_sha),
  topics             = $9::jsonb,
  is_private         = false,
  pinned             = true,
  pinned_order       = $10,
  last_seen_at       = now(),
  updated_at         = now()
WHERE repo_id = $1`;

const UNPUBLISH = `UPDATE projects SET
  publish_state    = 'unpublished',
  unpublish_reason = $2,
  unpublished_at   = now(),
  is_private       = COALESCE($3, is_private),
  updated_at       = now()
WHERE repo_id = $1 AND publish_state = 'published'
RETURNING repo_id`;

const RESTORE = `UPDATE projects SET
  publish_state    = 'published',
  unpublish_reason = NULL,
  unpublished_at   = NULL,
  updated_at       = now()
WHERE repo_id = $1 AND publish_state = 'unpublished'
RETURNING repo_id`;

async function unpublish(db, repoId, reason, isPrivate) {
  const r = await db.query(UNPUBLISH, [repoId, reason, isPrivate]);
  return r.rows.length > 0;
}

export async function applyRunChanges({ db, pin, checks, beforePublish = null }) {
  const settings = (await db.query(`SELECT publish_enabled FROM settings WHERE singleton`)).rows[0];
  const killSwitch = settings ? settings.publish_enabled === false : false;
  const checkByRepo = new Map(checks.map((c) => [c.repoId, c.result]));

  const notes = {
    kill_switch: killSwitch,
    mass_404: false,
    changes_skipped: null,
    pin: pin.ok
      ? { ok: true, count: pin.items.length, has_next_page: pin.hasNextPage }
      : { ok: false, reason: pin.reason, status: pin.status ?? null },
    privacy: { checked: checks.length, unpublished: [], id_mismatch: [], failed: [], skipped_retry: [] },
    pin_state: { skipped: null, missing_skipped: null, created: [], refreshed: [], restored: [], unpinned: [], blocked: [] },
    content: { frozen: killSwitch, stored: [], invalid: [] },
  };

  // ---- mass-404 guard: every published repo says 404 => anomaly, no changes.
  const definitive404 = checks.filter((c) => c.result.kind === 'not_found');
  if (checks.length > 0 && definitive404.length === checks.length) {
    notes.mass_404 = true;
    notes.changes_skipped = 'mass_404';
    return notes;
  }

  // ---- privacy pass: ALWAYS runs, whatever the pin-list result.
  const privacyUnpublished = new Set();
  for (const { repoId, result } of checks) {
    if (result.kind === 'not_found') {
      if (await unpublish(db, repoId, 'deleted', null)) {
        notes.privacy.unpublished.push({ repo_id: repoId, reason: 'deleted' });
        privacyUnpublished.add(repoId);
      }
    } else if (result.kind === 'ok' && result.repo.private) {
      if (await unpublish(db, repoId, 'private', true)) {
        notes.privacy.unpublished.push({ repo_id: repoId, reason: 'private' });
        privacyUnpublished.add(repoId);
      }
    } else if (result.kind === 'ok') {
      await db.query(`UPDATE projects SET is_private = false, updated_at = now() WHERE repo_id = $1 AND is_private = true`, [repoId]);
      await db.query(CLEAR_RETRY_JOB, [repoId]);
    } else if (result.kind === 'id_mismatch') {
      // Verify the returned repo id matches; mismatch => change nothing for
      // that repo, record it.
      notes.privacy.id_mismatch.push({ repo_id: repoId, returned_id: result.returnedId });
    } else if (result.kind === 'http_error') {
      notes.privacy.failed.push({ repo_id: repoId, status: result.status });
      const secs = result.retryAfterSeconds ?? 900; // Retry-After only ever computes a future time
      const nextAt = new Date(Date.now() + secs * 1000).toISOString();
      await db.query(UPSERT_RETRY_JOB, [repoId, nextAt, `direct check HTTP ${result.status}`]);
    } else if (result.kind === 'skipped_retry') {
      notes.privacy.skipped_retry.push(repoId);
    }
  }

  // ---- pin-state phase: needs a trusted list AND the kill switch OFF.
  if (killSwitch) {
    notes.pin_state.skipped = 'kill_switch';
  } else if (!pin.ok) {
    notes.pin_state.skipped = 'pin_untrusted';
  } else {
    const items = pin.items;
    const publishedNow = new Map(
      (await db.query(`SELECT repo_id FROM projects WHERE publish_state = 'published'`)).rows.map((r) => [r.repo_id, r]));
    const pinIds = new Set(items.map((i) => i.databaseId));

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (privacyUnpublished.has(it.databaseId)) {
        notes.pin_state.blocked.push({ repo_id: it.databaseId, why: 'privacy_wins' });
        continue;
      }
      const wasPublished = publishedNow.has(it.databaseId);
      if (wasPublished) {
        const cr = checkByRepo.get(it.databaseId);
        const okPublic = cr && cr.kind === 'ok' && !cr.repo.private;
        if (!okPublic) {
          // failed / mismatched / skipped direct check => no change for this repo
          notes.pin_state.blocked.push({ repo_id: it.databaseId, why: 'direct_check_failed' });
          continue;
        }
      }
      const existing = (await db.query(`SELECT repo_id, publish_state FROM projects WHERE repo_id = $1`, [it.databaseId])).rows[0];
      if (!existing) {
        await db.query(INSERT_PINNED, [
          it.databaseId, it.nameWithOwner, it.name, it.url, it.homepage, it.description,
          it.defaultBranch, it.headSha, JSON.stringify(it.topics), i + 1,
          it.createdAt, it.pushedAt]);
        notes.pin_state.created.push(it.databaseId);
      } else {
        await db.query(REFRESH_PINNED, [
          it.databaseId, it.nameWithOwner, it.name, it.url, it.homepage, it.description,
          it.defaultBranch, it.headSha, JSON.stringify(it.topics), i + 1]);
        notes.pin_state.refreshed.push(it.databaseId);
        if (existing.publish_state === 'unpublished') {
          await db.query(RESTORE, [it.databaseId]);
          notes.pin_state.restored.push(it.databaseId);
        }
      }
    }

    // Missing from a COMPLETE non-empty list = genuinely unpinned. An empty or
    // partial list proves nothing about absence: recorded, no unpin.
    if (!pin.hasNextPage && items.length > 0) {
      for (const repoId of publishedNow.keys()) {
        if (pinIds.has(repoId)) continue;
        const cr = checkByRepo.get(repoId);
        if (!(cr && cr.kind === 'ok' && !cr.repo.private)) {
          notes.pin_state.blocked.push({ repo_id: repoId, why: 'direct_check_failed' });
          continue;
        }
        if (await unpublish(db, repoId, 'unpinned', null)) notes.pin_state.unpinned.push(repoId);
      }
    } else {
      notes.pin_state.missing_skipped = items.length === 0 ? 'empty' : 'partial';
    }
  }

  // ---- facts/evidence/pointer (step 6b): written BEFORE content publish so
  // the assembled payload sees the NEW extraction. Hook is injected by
  // runSync; without it (older call sites/tests) nothing changes.
  if (typeof beforePublish === 'function') {
    notes.extraction = await beforePublish();
  }

  // ---- content phase: only with the kill switch OFF. Validation happens in
  // publishProjectPayloads; an invalid assembly never overwrites the stored
  // last good version.
  if (!killSwitch) {
    const res = await publishProjectPayloads(db);
    notes.content.stored = res.stored;
    notes.content.invalid = res.invalid;
  }

  return notes;
}

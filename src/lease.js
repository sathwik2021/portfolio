// lease.js — DB lease lock: random token, TTL strictly longer than the 300 s
// function limit, cooldown, explicit release (NO DELETE, NO backdating).
//
// Release is an UPDATE of released_at — service_role has no DELETE grant and
// the leases CHECK (expires_at > acquired_at + interval '300 seconds') forbids
// expressing an expiry as "expires_at = now()". acquired_at is NEVER rewritten;
// a held lease simply times out (expires_at <= now()) and becomes acquirable.
//
// The publish transaction locks the row (FOR UPDATE) and requires:
//   matching token AND not expired (expires_at > now()) AND not released.
// Every acquire rotates the token, so a stale worker can never pass the guard
// after someone else released or retook the lease.

export const RUN_LEASE = 'run';
export const LEASE_TTL_SECONDS = 360;              // > 300 s function limit
export const FAILURE_COOLDOWN_MINUTES = 5;

// Kept as exported constants so tests can print the EXACT SQL (MUST-FIX (a)).
export const LEASE_SQL = {
  acquire: `INSERT INTO leases (resource, token, run_id, acquired_at, expires_at)
VALUES ($1, gen_random_uuid(), $2, now(), now() + ($3::text || ' seconds')::interval)
ON CONFLICT (resource) DO UPDATE SET
  token          = gen_random_uuid(),
  run_id         = excluded.run_id,
  acquired_at    = now(),
  expires_at     = now() + ($3::text || ' seconds')::interval,
  cooldown_until = NULL,
  released_at    = NULL,
  updated_at     = now()
WHERE (leases.released_at IS NOT NULL OR leases.expires_at <= now())
  AND (leases.cooldown_until IS NULL OR leases.cooldown_until <= now())
RETURNING resource, token, acquired_at, expires_at, released_at, cooldown_until`,

  release: `UPDATE leases
SET released_at    = now(),
    cooldown_until = CASE WHEN $3::boolean THEN NULL ELSE now() + interval '${FAILURE_COOLDOWN_MINUTES} minutes' END,
    updated_at     = now()
WHERE resource = $1 AND token = $2
RETURNING resource, token, released_at, cooldown_until`,

  guard: `SELECT token, expires_at, released_at
FROM leases
WHERE resource = $1
FOR UPDATE`,
};

// Returns the acquired lease row, or null when someone else holds it.
export async function acquireLease(db, { resource = RUN_LEASE, runId = null, ttlSeconds = LEASE_TTL_SECONDS } = {}) {
  const r = await db.query(LEASE_SQL.acquire, [resource, runId, ttlSeconds]);
  return r.rows[0] ?? null;
}

// Release path for BOTH success (ok=true, no cooldown) and failure
// (ok=false, cooldown). Requires the token to match: a stale holder cannot
// release a lease it no longer owns (0 rows updated = no-op).
export async function releaseLease(db, { resource = RUN_LEASE, token, ok = true } = {}) {
  const r = await db.query(LEASE_SQL.release, [resource, token, !!ok]);
  return r.rows[0] ?? null;
}

// Called INSIDE the publish transaction. FOR UPDATE locks the row so a
// concurrent acquire/release cannot interleave between the check and the write.
export async function guardLeaseForPublish(db, { resource = RUN_LEASE, token } = {}) {
  const r = await db.query(LEASE_SQL.guard, [resource]);
  const row = r.rows[0];
  if (!row) return { ok: false, reason: 'missing' };
  if (row.token !== token) return { ok: false, reason: 'token_mismatch' };
  if (row.released_at) return { ok: false, reason: 'released' };
  const expires = new Date(row.expires_at).getTime();
  if (!(expires > Date.now())) return { ok: false, reason: 'expired' };
  return { ok: true, expiresAt: row.expires_at };
}

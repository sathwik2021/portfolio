-- 0004_step6a.sql — step 6a-1 (local). Added as a new migration because the
-- local .pglite already recorded 0001-0003 as applied; editing 0001 would be
-- silently skipped there. No real database exists yet.
--
-- 1) Last good version (user change 1): ONLY the publish transaction writes
--    last_valid_payload, AFTER validating the assembled project against the
--    contract. GET /v1/projects serves this stored copy for published projects
--    only. An invalid new assembly never overwrites it; a project that never
--    had a valid payload is simply not served.
-- 2) Facts pointer (user change 1 of round 2): facts_head_sha /
--    facts_extractor_version record the LAST SUCCESSFUL extraction — updated
--    even when the extraction yields zero technologies. The API serves facts
--    for that pair ONLY; a pending or failed extraction leaves the pointer
--    untouched, so the previous stack keeps serving. Replaces "most recently
--    created fact set".
-- 3) Lease release without backdating (user change 3 of round 1): explicit
--    released_at column. Release = UPDATE released_at (token must match).
--    The publish transaction locks the lease row (FOR UPDATE) and requires
--    matching token AND not expired AND not released. acquired_at is never
--    rewritten to satisfy the CHECK.
-- 4) sync_runs.notes (user change 4 of round 1): run-level records — empty or
--    partial pin list, GraphQL errors, HTTP failures, mass-404 flag, kill
--    switch state, per-project validation drops.

ALTER TABLE projects ADD COLUMN last_valid_payload     jsonb;   -- last contract-valid per-project payload (NULL = never validated)
ALTER TABLE projects ADD COLUMN last_valid_payload_at   timestamptz;
ALTER TABLE projects ADD COLUMN facts_head_sha          text;    -- head_sha of last SUCCESSFUL extraction (NULL = never extracted)
ALTER TABLE projects ADD COLUMN facts_extractor_version text;    -- extractor_version of last SUCCESSFUL extraction

ALTER TABLE leases ADD COLUMN released_at timestamptz;          -- NULL = held; set = released

ALTER TABLE sync_runs ADD COLUMN notes jsonb NOT NULL DEFAULT '{}'::jsonb;

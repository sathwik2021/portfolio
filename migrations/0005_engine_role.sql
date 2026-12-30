-- 0005_engine_role.sql — dedicated least-privilege database role (step 6a-2).
--
-- Runs as `postgres` in the Supabase SQL editor, and locally against the
-- throwaway PGlite. The SAME file runs in both places, so what is verified
-- locally is exactly what executes on the real database.
--
-- WHY BYPASSRLS (documented, not improvised):
--   RLS is ENABLED on every engine table with ZERO policies — the step-4
--   decision that anon and authenticated get nothing. A role without
--   BYPASSRLS would therefore read zero rows and insert nothing, because
--   default-deny applies to every non-owner, non-bypass role. Supabase
--   documents the bypass pattern for system-level access:
--     https://supabase.com/docs/guides/database/postgres/row-level-security
--     (read 2026-12-29): "You can also create new Postgres Roles which can
--     bypass Row Level Security using the 'bypass RLS' privilege:
--     alter role role_name with bypassrls ... Never share login credentials
--     for any Postgres Role with this privilege."
--   The real protection is therefore the GRANT matrix below, proved by
--   scripts/probe-privileges.mjs with real queries against the real database.
--
-- NO PASSWORD IN THIS FILE. The owner sets the role password separately in
-- supabase/paste-2-role-password.sql and keeps it in .env.local; the agent
-- never sees it.

-- ---------------------------------------------------------------------------
-- 1. the role (created only if missing; Supabase has no role named `engine`)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'engine') THEN
    CREATE ROLE engine LOGIN BYPASSRLS;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. probe BEFORE this file's changes (RAISE NOTICE -> SQL editor log)
--    Supabase gives every NEW public table all privileges to anon,
--    authenticated and service_role (docs, row-level-security, 2026-12-25:
--    "a new table in public starts with every privilege already granted to all
--    three roles", including DELETE). 0003 already revoked anon/authenticated
--    but could only ADD SELECT/INSERT/UPDATE to service_role — grants cannot
--    take DELETE away — so service_role still shows delete=true here, which is
--    exactly what step 4 of this file fixes. The scratch table is created and
--    dropped inside this block.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r text;
BEGIN
  EXECUTE 'CREATE TABLE public._priv_probe (id int)';
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'engine'] LOOP
    RAISE NOTICE 'BEFORE %: select=% insert=% update=% delete=% truncate=%',
      r,
      has_table_privilege(r, 'public._priv_probe', 'SELECT'),
      has_table_privilege(r, 'public._priv_probe', 'INSERT'),
      has_table_privilege(r, 'public._priv_probe', 'UPDATE'),
      has_table_privilege(r, 'public._priv_probe', 'DELETE'),
      has_table_privilege(r, 'public._priv_probe', 'TRUNCATE');
  END LOOP;
  EXECUTE 'DROP TABLE public._priv_probe';
END
$$;

-- ---------------------------------------------------------------------------
-- 3. the engine role: the ONLY role the engine ever logs in as.
--    SELECT-only on curation (MASTER_PROMPT 4: the engine never overwrites
--    curation) and on settings (the kill switch is human-only).
--    Nothing on schema_migrations (the engine does not manage migrations).
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO engine;

GRANT SELECT ON public.curation, public.settings TO engine;

GRANT SELECT, INSERT, UPDATE ON
  public.projects,
  public.jobs,
  public.leases,
  public.sync_runs,
  public.facts,
  public.fact_evidence,
  public.model_daily_usage
TO engine;

-- identity sequences (facts.id, jobs.id) + any future one
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO engine;

-- tables/sequences created by LATER migrations as postgres inherit these
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO engine;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO engine;

-- ---------------------------------------------------------------------------
-- 4. reduce the Supabase default roles on OUR tables (Q3, user 2026-12-29):
--    service_role keeps SELECT/INSERT/UPDATE only — no DELETE/TRUNCATE — and
--    anon/authenticated keep nothing. Nothing in this engine uses PostgREST,
--    so service_role is retained only as a documented Supabase-shaped
--    fallback with the minimum useful grant set.
-- ---------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES     IN SCHEMA public FROM service_role;
REVOKE ALL ON ALL SEQUENCES  IN SCHEMA public FROM service_role;
REVOKE ALL ON ALL FUNCTIONS  IN SCHEMA public FROM service_role;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES    IN SCHEMA public TO service_role;
GRANT USAGE,  SELECT        ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES    TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,  SELECT        ON SEQUENCES  TO service_role;

REVOKE ALL ON ALL TABLES     IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES  IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS  IN SCHEMA public FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. final state as one result row — the owner pastes this grid back.
--    Expected: engine_* true where it must work, FALSE where it must not,
--    service_select_projects = true, service_delete_projects = false,
--    anon/auth select = false, public_policies = 0.
-- ---------------------------------------------------------------------------
SELECT
  has_database_privilege('engine', current_database(), 'CONNECT')      AS engine_connect,
  has_schema_privilege('engine', 'public', 'USAGE')                    AS engine_schema_usage,
  has_table_privilege('engine', 'public.projects', 'SELECT')           AS engine_select_projects,
  has_table_privilege('engine', 'public.projects', 'INSERT')           AS engine_insert_projects,
  has_table_privilege('engine', 'public.projects', 'UPDATE')           AS engine_update_projects,
  has_table_privilege('engine', 'public.projects', 'DELETE')           AS engine_delete_projects,
  has_table_privilege('engine', 'public.curation', 'SELECT')           AS engine_select_curation,
  has_table_privilege('engine', 'public.curation', 'UPDATE')           AS engine_update_curation,
  has_table_privilege('engine', 'public.settings', 'SELECT')           AS engine_select_settings,
  has_table_privilege('engine', 'public.settings', 'UPDATE')           AS engine_update_settings,
  has_table_privilege('engine', 'public.schema_migrations', 'SELECT')  AS engine_read_migrations,
  has_table_privilege('service_role', 'public.projects', 'SELECT')     AS service_select_projects,
  has_table_privilege('service_role', 'public.projects', 'DELETE')     AS service_delete_projects,
  has_table_privilege('anon', 'public.projects', 'SELECT')             AS anon_select_projects,
  has_table_privilege('authenticated', 'public.projects', 'SELECT')    AS auth_select_projects,
  (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public')  AS public_policies,
  CASE
    WHEN EXISTS (SELECT 1 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'auth' AND c.relname = 'users')
      THEN has_table_privilege('engine', 'auth.users', 'SELECT')
    ELSE NULL  -- auth schema does not exist in the local throwaway DB
  END                                                                  AS engine_select_auth_users;

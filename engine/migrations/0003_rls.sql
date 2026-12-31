-- 0003_rls.sql — roles and row level security (MASTER_PROMPT section 5).
--
-- Policy (user decision, 2026-12-29): anon and authenticated get NOTHING —
-- no policies, no grants on any table, view, function or sequence. RLS stays
-- ENABLED on every table as a second layer: with zero policies, RLS is
-- default-deny for anyone who ever gains a grant. Only the server-side engine
-- role (service_role) reads and writes.
--
-- HONESTY NOTE: this file is executed by the local throwaway Postgres (PGlite)
-- to prove the SQL runs, that anon is denied on every object, and that
-- service_role works. It CANNOT reproduce Supabase: Supabase provisions its own
-- roles/grants/default privileges; RLS under Supabase Auth, the service-role
-- KEY path, pooling and Supabase's Postgres version remain UNVERIFIED until
-- step 6a. See STATUS.md and VERIFIED.md.

-- Roles: create only if missing (Supabase already has anon/authenticated/
-- service_role; PGlite has none). Roles existing is harmless: they hold no
-- privileges after the REVOKEs below.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END
$$;

-- RLS ON for every engine table. No CREATE POLICY anywhere in this project:
-- zero policies = default-deny for every non-bypass role.
ALTER TABLE projects           ENABLE ROW LEVEL SECURITY;
ALTER TABLE curation           ENABLE ROW LEVEL SECURITY;
ALTER TABLE facts              ENABLE ROW LEVEL SECURITY;
ALTER TABLE fact_evidence      ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs               ENABLE ROW LEVEL SECURITY;
ALTER TABLE leases             ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_runs          ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings           ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_daily_usage  ENABLE ROW LEVEL SECURITY;
ALTER TABLE schema_migrations  ENABLE ROW LEVEL SECURITY;

-- Strip anon and authenticated of every privilege they could hold, now and on
-- future objects created by this role (ALL TABLES includes views).
REVOKE ALL ON ALL TABLES     IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES  IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS  IN SCHEMA public FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
-- Note: if Supabase's own default privileges were set by a different role,
-- these ALTER DEFAULT PRIVILEGES only cancel this role's defaults; RLS with
-- zero policies still returns zero rows for anon either way (defence in depth).

-- The engine role: the ONLY reader and writer. No DELETE — history is kept.
GRANT SELECT, INSERT, UPDATE ON ALL TABLES    IN SCHEMA public TO service_role;
GRANT USAGE,  SELECT        ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES    TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,  SELECT        ON SEQUENCES  TO service_role;

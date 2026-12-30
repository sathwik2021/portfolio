-- Paste #2 — SQL editor, run AFTER paste #1 succeeded.
--
-- Replace <GENERATE-A-RANDOM-PASSWORD> with a password you generate yourself
-- (password manager, 24+ chars). The agent never sees this value, it is never
-- written to any file, and it appears in no log.
--
-- The SAME password is needed again at S4, when you build the connection
-- string for .env.local:
--   postgresql://engine.gvbpmabrnbxpythwqres:<THIS-PASSWORD>@aws-0-<region>.pooler.supabase.com:6543/postgres
--
-- Until this line runs, role `engine` has a login but no password, so it
-- cannot connect anywhere.

alter role engine with password '<GENERATE-A-RANDOM-PASSWORD>';

// diag-grant2.mjs — isolated retest of the single GRANT that S6 reported as
// succeeding, plus engine's superuser flag. Read-mostly: the GRANT runs inside
// BEGIN/ROLLBACK and is NEVER committed. No secrets printed.
import { createClient } from '../src/pg.js';

const c = createClient();
await c.connect();

const superuser = await c.query(
  "select rolsuper, rolbypassrls, rolcreaterole from pg_roles where rolname='engine'");
console.log('engine flags          :', JSON.stringify(superuser.rows[0]));

// isolated: BEGIN -> GRANT -> record -> ROLLBACK
console.log('\n--- isolated GRANT retest (rolled back, never committed) ---');
try {
  await c.query('BEGIN');
  const r = await c.query('GRANT SELECT ON public.projects TO anon');
  console.log('GRANT result          : resolved without error, rowCount =', r.rowCount);
  const chk = await c.query(
    "select has_table_privilege('anon', 'public.projects', 'SELECT') as anon_sel");
  console.log('anon SELECT during tx :', chk.rows[0].anon_sel);
  await c.query('ROLLBACK');
  console.log('rolled back           : yes');
} catch (err) {
  console.log('GRANT threw           :', err.code, '-', err.message.split('\n')[0]);
  try { await c.query('ROLLBACK'); } catch { /* ignore */ }
}

// and the same GRANT shape on a table where engine holds NO privilege at all
console.log('\n--- control: GRANT on schema_migrations (engine has nothing there) ---');
try {
  await c.query('BEGIN');
  await c.query('GRANT SELECT ON public.schema_migrations TO anon');
  console.log('control GRANT         : resolved without error (unexpected)');
  await c.query('ROLLBACK');
} catch (err) {
  console.log('control GRANT threw   :', err.code, '-', err.message.split('\n')[0]);
  try { await c.query('ROLLBACK'); } catch { /* ignore */ }
}

// final state check
const after = await c.query(
  "select has_table_privilege('anon', 'public.projects', 'SELECT') as anon_sel_projects, has_table_privilege('authenticated', 'public.projects', 'SELECT') as auth_sel_projects");
console.log('\nfinal state           :', JSON.stringify(after.rows[0]), '(both must be false)');

await c.end();

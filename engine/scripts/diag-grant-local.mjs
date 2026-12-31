// diag-grant-local.mjs — OFFLINE control: does standard PostgreSQL behave the
// same way (GRANT resolves without error but applies nothing) when the role
// holds the privilege WITHOUT grant option? Fresh throwaway PGlite under D:\tmp,
// no network, no real database, no secrets.
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const dataDir = path.join('D:', 'tmp', `pglite-grant-diag-${Date.now()}`);
const db = new PGlite(dataDir);

await db.exec(`
  CREATE TABLE public.t (id int);
  CREATE ROLE engine LOGIN;
  CREATE ROLE anon LOGIN;
  GRANT SELECT, INSERT, UPDATE ON public.t TO engine;   -- no grant option
`);

// as engine: try to grant SELECT on t to anon
let outcome;
try {
  await db.query('SET ROLE engine');
  await db.query('GRANT SELECT ON public.t TO anon');
  outcome = 'resolved without error';
} catch (err) {
  outcome = `threw ${err.code}: ${err.message.split('\n')[0]}`;
} finally {
  await db.query('RESET ROLE');
}
console.log('local PG, engine GRANT t -> anon :', outcome);

const acl = await db.query(
  `select relacl::text as acl from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and c.relname='t'`);
console.log('local ACL after                  :', acl.rows[0].acl);

const priv = await db.query(
  `select has_table_privilege('anon','public.t','SELECT') as anon_sel`);
console.log('local anon SELECT now            :', priv.rows[0].anon_sel);
console.log('local PG version                 :', (await db.query('select version() v')).rows[0].v.split(' on ')[0]);

await db.close();
console.log(`throwaway DB: ${dataDir} (in D:\\tmp, delete when done)`);

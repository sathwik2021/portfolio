// diag-grant.mjs — read-only diagnosis of the S6 "GRANT to anon succeeded" finding.
// Prints no secrets. Makes NO write statements.
import { createClient } from '../src/pg.js';

const c = createClient();
await c.connect();

const owner = await c.query(
  "select tableowner from pg_tables where schemaname='public' and tablename='projects'");
console.log('projects owner        :', owner.rows[0].tableowner);

const mem = await c.query(
  "select r.rolname from pg_roles r where pg_has_role('engine', r.oid, 'member')");
console.log('engine member of      :', mem.rows.map((x) => x.rolname).join(', ') || '(none)');

const acl = await c.query(
  "select relacl::text as acl from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname='projects'");
console.log('projects ACL          :', acl.rows[0].acl);

const grantor = await c.query(
  `select has_table_privilege('engine', 'public.projects', 'SELECT') as sel,
          has_table_privilege('engine', 'public.projects', 'INSERT') as ins`);
console.log('engine table privs    :', JSON.stringify(grantor.rows[0]));

// does anon actually now hold SELECT on projects (did the GRANT stick)?
const anonSel = await c.query(
  "select has_table_privilege('anon', 'public.projects', 'SELECT') as anon_sel");
console.log('anon SELECT on projects (now, after rollback):', anonSel.rows[0].anon_sel);

// who can grant? try the catalogue view of grant options
const grantOpt = await c.query(
  `select privilege_type, is_grantable from information_schema.table_privileges
   where table_schema='public' and table_name='projects'
     and grantor in (select rolname from pg_roles where rolname in ('engine','postgres'))`);
console.log('grantable rows        :', JSON.stringify(grantOpt.rows));

await c.end();

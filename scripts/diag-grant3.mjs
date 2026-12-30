// diag-grant3.mjs — ground truth for the silent-GRANT anomaly.
// Inside ONE transaction: GRANT, then read pg_class.relacl directly.
// Rolled back, never committed. No secrets.
import { createClient } from '../src/pg.js';

const c = createClient();
await c.connect();

console.log('--- event triggers visible to engine ---');
try {
  const et = await c.query(
    'select evtname, evtevent, evtenabled from pg_event_trigger order by 1');
  for (const r of et.rows) console.log(`  ${r.evtname} (${r.evtevent}, enabled=${r.evtenabled})`);
  if (!et.rows.length) console.log('  (none)');
} catch (err) {
  console.log('  cannot read:', err.code, err.message.split('\n')[0]);
}

console.log('\n--- ACL before / during / after GRANT ---');
const before = await c.query(
  `select relacl::text as acl from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and c.relname='projects'`);
console.log('before :', before.rows[0].acl);

await c.query('BEGIN');
await c.query('GRANT SELECT ON public.projects TO anon');
const during = await c.query(
  `select relacl::text as acl from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and c.relname='projects'`);
console.log('during :', during.rows[0].acl);
const priv = await c.query(
  "select has_table_privilege('anon','public.projects','SELECT') as anon_sel");
console.log('has_table_privilege(anon, SELECT) during tx:', priv.rows[0].anon_sel);
await c.query('ROLLBACK');

const after = await c.query(
  `select relacl::text as acl from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and c.relname='projects'`);
console.log('after  :', after.rows[0].acl);

console.log('\n--- same test on a table engine fully owns nothing of but holds arw: curation ---');
await c.query('BEGIN');
try {
  await c.query('GRANT SELECT ON public.curation TO authenticated');
  const d = await c.query(
    `select relacl::text as acl from pg_class c join pg_namespace n on n.oid=c.relnamespace
     where n.nspname='public' and c.relname='curation'`);
  console.log('curation ACL during tx:', d.rows[0].acl);
} catch (err) {
  console.log('curation GRANT threw:', err.code, err.message.split('\n')[0]);
}
await c.query('ROLLBACK');

const final = await c.query(
  `select has_table_privilege('anon','public.projects','SELECT') a,
          has_table_privilege('authenticated','public.curation','SELECT') b`);
console.log('\nfinal state (must be false/false):', JSON.stringify(final.rows[0]));

await c.end();

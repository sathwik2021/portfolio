// diag-idtype.mjs — read-only: why did every direct check record id_mismatch
// when returned_id === repo_id? Check the JS types at both ends.
import { createClient } from '../src/pg.js';
import { createGitHub } from '../src/github.js';

const db = createClient();
await db.connect();

const r = await db.query('SELECT repo_id FROM projects ORDER BY repo_id LIMIT 1');
const v = r.rows[0].repo_id;
console.log('typeof repo_id from pg :', typeof v, '| value:', v, '| String(v):', String(v));

const gh = createGitHub({ token: process.env.GITHUB_TOKEN });
const asNumber = await gh.repoById(Number(v));
const asString = await gh.repoById(String(v));
console.log('repoById(Number)       :', asNumber.kind, asNumber.kind === 'ok' ? `id=${asNumber.repo.id}` : JSON.stringify(asNumber));
console.log('repoById(String)       :', asString.kind, asString.kind === 'ok' ? `id=${asString.repo.id}` : JSON.stringify(asString));

// what the sync actually passes (p.repo_id straight from the same query shape)
const published = (await db.query(
  `SELECT repo_id FROM projects WHERE publish_state = 'published' ORDER BY repo_id`)).rows;
console.log('typeof in the sync query:', published.map((p) => typeof p.repo_id).join(','));

await db.end();

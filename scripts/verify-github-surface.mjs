// verify-github-surface.mjs — step 6a-2 item 2: verify EVERY GitHub field and
// endpoint used in src/ with read-only real calls (GET/POST only, no writes,
// token never printed).
//
// Surface covered:
//   1. GraphQL POST /graphql  — PIN_QUERY via pinnedList()  (verified earlier
//      by scripts/capture-pin-fixture.mjs: accepted, 5 nodes, saved to
//      scripts/fixtures/pinned-real.json; re-run here for one combined report)
//   2. REST GET /repositories/{id} — repoById() happy path (a real pinned repo)
//   3. REST GET /repositories/{id} — repoById() 404 path (nonexistent id)
//
// Not verifiable read-only (reported honestly): Retry-After parsing on 429.
import { PIN_QUERY } from '../src/github.js';

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.log('GITHUB_TOKEN missing');
  process.exitCode = 2;
} else {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'portfolio-engine',
    'X-GitHub-Api-Version': '2022-11-28',
    Authorization: `Bearer ${token}`,
  };

  // ---- 1. GraphQL: which fields does the REAL response contain? -----------
  const g = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: PIN_QUERY, variables: { login: 'sathwik2021' } }),
  });
  const gb = await g.json();
  const gqlErrors = Array.isArray(gb.errors) ? gb.errors : [];
  const nodes = gb?.data?.user?.pinnedItems?.nodes ?? [];
  console.log('--- 1. GraphQL POST /graphql (pinnedList / PIN_QUERY) ---');
  console.log(`  HTTP ${g.status}, errors=${gqlErrors.length}, nodes=${nodes.length}, hasNextPage=${gb?.data?.user?.pinnedItems?.pageInfo?.hasNextPage}`);
  if (gqlErrors.length) console.log('  ERRORS:', JSON.stringify(gqlErrors.map((e) => e.message)));
  const nodeFields = nodes[0] ? Object.keys(nodes[0]) : [];
  const usedGql = ['databaseId', 'nameWithOwner', 'name', 'url', 'homepageUrl', 'description',
    'defaultBranchRef', 'createdAt', 'pushedAt', 'repositoryTopics'];
  for (const f of usedGql) {
    console.log(`  ${nodeFields.includes(f) ? 'OK  ' : 'MISS'} ${f}`);
  }
  const dbr = nodes[0]?.defaultBranchRef ?? {};
  console.log(`  ${'name' in dbr ? 'OK  ' : 'MISS'} defaultBranchRef.name`);
  console.log(`  ${dbr.target && 'oid' in dbr.target ? 'OK  ' : 'MISS'} defaultBranchRef.target.oid`);
  const rt = nodes[0]?.repositoryTopics ?? {};
  console.log(`  ${Array.isArray(rt.nodes) ? 'OK  ' : 'MISS'} repositoryTopics.nodes[] (topic.name read per node)`);
  console.log(`  ${gb?.data?.user?.pinnedItems?.pageInfo ? 'OK  ' : 'MISS'} pageInfo.hasNextPage`);

  // ---- 2. REST happy path --------------------------------------------------
  const REST_FIELDS = ['id', 'private', 'full_name', 'name', 'html_url', 'homepage',
    'description', 'default_branch', 'created_at', 'pushed_at', 'topics'];
  const r = await fetch('https://api.github.com/repositories/1201136119', { headers });
  const rb = await r.json();
  console.log('\n--- 2. REST GET /repositories/1201136119 (repoById happy path) ---');
  console.log(`  HTTP ${r.status}`);
  for (const f of REST_FIELDS) {
    const present = Object.prototype.hasOwnProperty.call(rb, f);
    const v = rb[f];
    console.log(`  ${present ? 'OK  ' : 'MISS'} ${f} = ${Array.isArray(v) ? `[${v.length}]` : JSON.stringify(v)?.slice(0, 60)}`);
  }
  console.log(`  body.id === requested id: ${rb.id === 1201136119}`);
  console.log(`  Retry-After header readable: ${r.headers.get('retry-after') === null ? 'present-but-null-or-absent (header object works)' : r.headers.get('retry-after')}`);

  // ---- 3. REST 404 path ----------------------------------------------------
  const nf = await fetch('https://api.github.com/repositories/999999999999', { headers });
  console.log('\n--- 3. REST GET /repositories/999999999999 (repoById 404 path) ---');
  console.log(`  HTTP ${nf.status} -> maps to kind 'not_found' (404 => deleted/private, per src/github.js)`);

  const allOk = gqlErrors.length === 0 && nodes.length === 5
    && usedGql.every((f) => nodeFields.includes(f))
    && dbr.target && 'oid' in dbr.target && Array.isArray(rt.nodes)
    && r.status === 200 && rb.id === 1201136119
    && REST_FIELDS.every((f) => Object.prototype.hasOwnProperty.call(rb, f))
    && nf.status === 404;
  console.log(`\nRESULT: ${allOk ? 'ALL GITHUB FIELDS/ENDPOINTS VERIFIED' : 'SOME CHECK FAILED'}`);
  process.exitCode = allOk ? 0 : 1;
}

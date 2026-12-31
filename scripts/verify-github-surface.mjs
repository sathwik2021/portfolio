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
//   4. REST GET /repos/{repo}/git/trees/{sha}?recursive=1 — gitTree() (6b)
//   5. REST GET /repos/{repo}/contents/{path}?ref={sha} raw — fileText() (6b)
//      4 and 5 run through the REAL src/github.js client (same code the
//      engine runs), read-only, one tree + one file.
//
// Not verifiable read-only (reported honestly): Retry-After parsing on 429.
import { PIN_QUERY, createGitHub } from '../src/github.js';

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

  // ---- 4 + 5. step 6b: file access, through the REAL client code ---------
  const gh = createGitHub({ token });
  const repo = nodes[0]?.nameWithOwner ?? null;
  const headOid = dbr.target?.oid ?? null;
  let treeOk = false;
  let fileOk = false;
  if (repo && headOid) {
    const tree = await gh.gitTree(repo, headOid);
    console.log(`\n--- 4. gitTree() -> GET /repos/${repo}/git/trees/${String(headOid).slice(0, 8)}…?recursive=1 ---`);
    console.log(`  ok=${tree.ok} entries=${tree.entries?.length ?? 0} truncated=${JSON.stringify(tree.truncated)}`);
    for (const e of (tree.entries ?? []).slice(0, 3)) {
      console.log(`    ${e.path} (type=${e.type}, size=${e.size})`);
    }
    const sample = (tree.entries ?? []).find((e) => /\.(py|js|ts|mjs)$/.test(e.path)) ?? (tree.entries ?? [])[0];
    if (tree.ok && sample) {
      const f = await gh.fileText(repo, sample.path, headOid);
      console.log(`\n--- 5. fileText() -> GET /repos/${repo}/contents/${sample.path}?ref=… (raw) ---`);
      console.log(`  ok=${f.ok} bytes=${f.text?.length ?? 0} firstLine=${JSON.stringify((f.text ?? '').split('\n')[0].slice(0, 80))}`);
      fileOk = !!f.ok && typeof f.text === 'string' && f.text.length > 0;
      console.log(`  file arrives as TEXT data (never executed): ${fileOk}`);
    } else {
      console.log('\n--- 5. fileText: SKIPPED (no tree or no entries) ---');
    }
    treeOk = !!tree.ok && (tree.entries?.length ?? 0) > 0 && typeof tree.truncated === 'boolean';
  } else {
    console.log('\n--- 4/5. gitTree/fileText: SKIPPED (no repo or head oid from section 1) ---');
  }

  const allOk = gqlErrors.length === 0 && nodes.length === 5
    && usedGql.every((f) => nodeFields.includes(f))
    && dbr.target && 'oid' in dbr.target && Array.isArray(rt.nodes)
    && r.status === 200 && rb.id === 1201136119
    && REST_FIELDS.every((f) => Object.prototype.hasOwnProperty.call(rb, f))
    && nf.status === 404
    && treeOk && fileOk;
  console.log(`\nRESULT: ${allOk ? 'ALL GITHUB FIELDS/ENDPOINTS VERIFIED' : 'SOME CHECK FAILED'}`);
  process.exitCode = allOk ? 0 : 1;
}

// capture-pin-fixture.mjs — captures ONE real GitHub GraphQL response for
// PIN_QUERY and saves it as scripts/fixtures/pinned-real.json.
//
// Provenance rules (user, 2026-12-30):
//   * public repository fields ONLY — the response body of a query over
//     public repositories contains no token, no headers, no private data;
//     the Authorization header is never part of the saved file
//   * this file is the SHAPE SOURCE for scripts/mock-github.mjs, so the mock
//     cannot drift from GitHub's real schema again
//
// Run: node --env-file=.env.local scripts/capture-pin-fixture.mjs
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { PIN_QUERY } from '../src/github.js';

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.log('GITHUB_TOKEN missing — nothing captured');
  process.exitCode = 2;
} else {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'portfolio-engine',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: PIN_QUERY, variables: { login: 'sathwik2021' } }),
  });
  const body = await res.json();
  if (Array.isArray(body.errors) && body.errors.length) {
    console.log('REJECTED by GitHub:', JSON.stringify(body.errors.map((e) => e.message)));
    process.exitCode = 2;
  } else if (res.status !== 200) {
    console.log('HTTP', res.status);
    process.exitCode = 2;
  } else {
    const nodes = body?.data?.user?.pinnedItems?.nodes ?? [];
    const outDir = path.join('scripts', 'fixtures');
    await mkdir(outDir, { recursive: true });
    const file = path.join(outDir, 'pinned-real.json');
    await writeFile(file, JSON.stringify(body, null, 2) + '\n', 'utf8');
    console.log(`captured ${nodes.length} real pin nodes -> ${file}`);
    console.log('fields per node:', Object.keys(nodes[0] ?? {}).join(', '));
    console.log('defaultBranchRef fields:', Object.keys(nodes[0]?.defaultBranchRef ?? {}).join(', '));
    console.log('saved content: response body only (public fields; no token, no headers)');
    process.exitCode = 0;
  }
}

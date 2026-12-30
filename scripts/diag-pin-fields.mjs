// diag-pin-fields.mjs — read-only schema probe: which field names does
// GitHub's GraphQL API accept TODAY for the two rejected fields?
// Candidate fields are combined in one query: every invalid field appears in
// the errors array, every field absent from errors exists. No token printed.
import { createGitHub } from '../src/github.js';

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.log('GITHUB_TOKEN missing — cannot probe');
  process.exitCode = 2;
} else {
  const PROBE = `query {
    repository(owner: "octocat", name: "Hello-World") {
      databaseId
      nameWithOwner
      homepage
      homepageUrl
      url
      defaultBranchRef { name oid target { oid } }
    }
  }`;
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'portfolio-engine',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: PROBE }),
  });
  const body = await res.json();
  console.log('http status:', res.status);
  if (Array.isArray(body.errors) && body.errors.length) {
    console.log('rejected fields (do NOT exist):');
    for (const e of body.errors) console.log('  -', e.message);
  } else {
    console.log('no field errors -> all candidates exist');
  }
  if (body.data?.repository) {
    const r = body.data.repository;
    console.log('accepted fields returned values:', JSON.stringify({
      databaseId: r.databaseId,
      nameWithOwner: r.nameWithOwner,
      homepage: r.homepage ?? null,
      homepageUrl: r.homepageUrl ?? null,
      url: r.url,
      defaultBranch: r.defaultBranchRef?.name ?? null,
      oid_via_ref: r.defaultBranchRef?.oid ?? null,
      oid_via_target: r.defaultBranchRef?.target?.oid ?? null,
    }));
  }
  process.exitCode = 0;
}

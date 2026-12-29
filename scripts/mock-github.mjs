// mock-github.mjs — a fake GitHub behind the SAME fetch interface the real
// client uses (src/github.js), so tests exercise the real request/parsing
// code. Every call is recorded in `calls` so tests can assert WHICH requests
// ran (e.g. "direct checks ran despite GraphQL errors", "no second check
// while next_retry_at is in the future").
//
// spec = {
//   graphql: { status, body, headers } | async fn      // required for runs
//   repos:   { [repoId]: { status, body, headers } | async fn }  // default 404
// }
import { createGitHub } from '../src/github.js';

function makeResp(entry) {
  const status = entry.status ?? 200;
  const headers = {};
  for (const [k, v] of Object.entries(entry.headers || {})) headers[String(k).toLowerCase()] = String(v);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => headers[String(n).toLowerCase()] ?? null },
    json: async () => entry.body ?? {},
  };
}

export function createMockGitHub(spec = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ method: opts.method || 'GET', url: u });

    let entry;
    if (u.includes('/graphql')) {
      if (!spec.graphql) throw new Error('mock-github: no graphql spec configured');
      entry = spec.graphql;
    } else {
      const m = u.match(/\/repositories\/(\d+)/);
      entry = m && spec.repos ? spec.repos[m[1]] : undefined;
      if (entry === undefined) entry = { status: 404, body: { message: 'Not Found' } };
    }
    if (typeof entry === 'function') entry = await entry({ url: u, method: opts.method || 'GET', calls });
    return makeResp(entry);
  };
  return { calls, fetchImpl, github: createGitHub({ fetchImpl }) };
}

// ---- builders -------------------------------------------------------------

export const pinNode = (databaseId, name, extra = {}) => ({
  databaseId,
  nameWithOwner: `sathwik2021/${name}`,
  name,
  url: `https://github.com/sathwik2021/${name}`,
  homepage: null,
  description: null,
  defaultBranchRef: { name: 'main', oid: `sha-${databaseId}-head` },
  createdAt: '2025-01-01T00:00:00Z',
  pushedAt: '2026-01-01T00:00:00Z',
  repositoryTopics: { nodes: [] },
  ...extra,
});

export const pinOk = (nodes, hasNextPage = false) => ({
  status: 200,
  body: { data: { user: { pinnedItems: { nodes, pageInfo: { hasNextPage } } } } },
});

// 200 WITH an errors array = failure (never an unpin), even with data present.
export const pinGraphqlErrors = (messages = ['boom']) => ({
  status: 200,
  body: {
    data: { user: { pinnedItems: { nodes: [], pageInfo: { hasNextPage: false } } } },
    errors: messages.map((m) => ({ message: m })),
  },
});

export const repoOk = (id, extra = {}) => ({
  status: 200,
  body: {
    id,
    private: false,
    full_name: `sathwik2021/repo-${id}`,
    name: `repo-${id}`,
    html_url: `https://github.com/sathwik2021/repo-${id}`,
    homepage: null,
    description: null,
    default_branch: 'main',
    created_at: '2025-01-01T00:00:00Z',
    pushed_at: '2026-01-01T00:00:00Z',
    topics: [],
    ...extra,
  },
});

export const httpError = (status, headers = {}) => ({ status, body: { message: 'error' }, headers });

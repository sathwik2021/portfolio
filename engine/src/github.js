// github.js — GitHub client: GraphQL pin list + REST per-repo check + (6b)
// read-only git tree and raw file contents, with an INJECTED fetch so tests
// run against a mock. No sleeping anywhere: 429/5xx only produce a recorded
// reason + retryAfterSeconds. Every request carries a timeout (step 6b).
//
// Trust rules (user change 4, round 1):
//   * the pin list is trusted only on HTTP 200 with an EMPTY errors array —
//     a 200 containing errors is a FAILURE, never an unpin;
//   * 401 / 403 / 429 / 5xx / network errors change nothing by themselves;
//   * direct per-repo checks run WHATEVER the pin-list result (privacy beats
//     availability) and the returned repo id must match the expected one —
//     on mismatch nothing changes for that repo, and it is recorded.
//
// NOTE (recorded, not hidden): the REST check uses /repositories/{id}. With a
// public-only PAT a repo that turned private returns 404 (GitHub hides private
// repos as 404), so 404 is recorded as reason 'deleted' even when the real
// cause may be privacy — the project is unpublished either way.

// Schema verified against the REAL GitHub API on 2026-12-30 (step 6a-2):
// Repository.homepage and Ref.oid no longer exist, and repositoryTopics is a
// connection that requires pagination args. The mock must mirror a captured
// real response (scripts/fixtures/pinned-real.json) so this cannot drift.
export const PIN_QUERY = `query($login: String!) {
  user(login: $login) {
    pinnedItems(first: 100, types: [REPOSITORY]) {
      nodes {
        ... on Repository {
          databaseId
          nameWithOwner
          name
          url
          homepageUrl
          description
          defaultBranchRef { name target { oid } }
          createdAt
          pushedAt
          repositoryTopics(first: 20) { nodes { topic { name } } }
        }
      }
      pageInfo { hasNextPage }
    }
  }
}`;

function parseRetryAfter(res) {
  const v = res?.headers?.get?.('retry-after');
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export function createGitHub({
  fetchImpl = globalThis.fetch,
  token = null,
  login = 'sathwik2021',
  apiBase = 'https://api.github.com',
  graphqlUrl = 'https://api.github.com/graphql',
  requestTimeoutMs = 20_000, // step 6b: EVERY GitHub request gets a timeout
} = {}) {
  const baseHeaders = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'portfolio-engine',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  // AbortSignal.timeout on EVERY request (pin list, direct checks, tree,
  // contents) — a FRESH signal per request, created at call time. An abort
  // surfaces as a TimeoutError -> recorded as 'timeout' (same trust handling
  // as a network error: changes nothing by itself).
  // requestTimeoutMs = null/0 disables (tests inject their own fetch).
  const sig = () => (requestTimeoutMs > 0 ? AbortSignal.timeout(requestTimeoutMs) : undefined);
  const isTimeout = (err) => err?.name === 'TimeoutError' || err?.name === 'AbortError';

  // -> { ok:true, items, hasNextPage } | { ok:false, reason, status?, retryAfterSeconds? }
  async function pinnedList() {
    let res;
    try {
      res = await fetchImpl(graphqlUrl, {
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: PIN_QUERY, variables: { login } }),
        signal: sig(),
      });
    } catch (err) {
      return { ok: false, reason: isTimeout(err) ? 'timeout' : 'network_error' };
    }
    if (!res.ok) return { ok: false, reason: `http_${res.status}`, status: res.status, retryAfterSeconds: parseRetryAfter(res) };
    let body;
    try { body = await res.json(); } catch { return { ok: false, reason: 'bad_json', status: res.status }; }
    // 200 WITH errors = failure, never an unpin (even if data is present).
    if (Array.isArray(body?.errors) && body.errors.length > 0) {
      return { ok: false, reason: 'graphql_errors', messages: body.errors.map((e) => e.message) };
    }
    const pinned = body?.data?.user?.pinnedItems;
    if (!pinned || !Array.isArray(pinned.nodes)) return { ok: false, reason: 'bad_shape' };
    const items = pinned.nodes
      .filter((n) => n && typeof n.databaseId === 'number')
      .map((n) => ({
        databaseId: n.databaseId,
        nameWithOwner: n.nameWithOwner,
        name: n.name,
        url: n.url,
        homepage: n.homepageUrl ?? null,
        description: n.description ?? null,
        defaultBranch: n.defaultBranchRef?.name ?? null,
        headSha: n.defaultBranchRef?.target?.oid ?? null,
        createdAt: n.createdAt ?? null,
        pushedAt: n.pushedAt ?? null,
        topics: (n.repositoryTopics?.nodes ?? []).map((t) => t?.topic?.name).filter(Boolean),
      }));
    return { ok: true, items, hasNextPage: !!pinned?.pageInfo?.hasNextPage };
  }

  // -> { kind:'ok', repo } | { kind:'not_found' } | { kind:'id_mismatch', returnedId }
  //    | { kind:'http_error', status, retryAfterSeconds? }
  async function repoById(repoId) {
    let res;
    try {
      res = await fetchImpl(`${apiBase}/repositories/${repoId}`, { headers: baseHeaders, signal: sig() });
    } catch (err) {
      return isTimeout(err)
        ? { kind: 'http_error', status: 0, timeout: true }
        : { kind: 'http_error', status: 0 };
    }
    if (res.status === 404) return { kind: 'not_found' };
    if (!res.ok) return { kind: 'http_error', status: res.status, retryAfterSeconds: parseRetryAfter(res) };
    let body;
    try { body = await res.json(); } catch { return { kind: 'http_error', status: res.status }; }
    if (body.id !== repoId) return { kind: 'id_mismatch', returnedId: body.id };
    return {
      kind: 'ok',
      repo: {
        id: body.id,
        private: !!body.private,
        fullName: body.full_name ?? null,
        name: body.name ?? null,
        htmlUrl: body.html_url ?? null,
        homepage: body.homepage ?? null,
        description: body.description ?? null,
        defaultBranch: body.default_branch ?? null,
        createdAt: body.created_at ?? null,
        pushedAt: body.pushed_at ?? null,
        topics: Array.isArray(body.topics) ? body.topics : [],
      },
    };
  }

  // ---- step 6b: read-only file access, files as DATA -----------------------
  // GET /repos/{fullName}/git/trees/{ref}?recursive=1  (one call per repo)
  // -> { ok:true, entries:[{path,size}], truncated } | { ok:false, reason, status? }
  async function gitTree(fullName, ref) {
    const repoPart = String(fullName).split('/').map(encodeURIComponent).join('/');
    let res;
    try {
      res = await fetchImpl(
        `${apiBase}/repos/${repoPart}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
        { headers: baseHeaders, signal: sig() });
    } catch (err) {
      return { ok: false, reason: isTimeout(err) ? 'timeout' : 'network_error' };
    }
    if (res.status === 404) return { ok: false, reason: 'not_found', status: 404 };
    if (!res.ok) return { ok: false, reason: `http_${res.status}`, status: res.status, retryAfterSeconds: parseRetryAfter(res) };
    let body;
    try { body = await res.json(); } catch { return { ok: false, reason: 'bad_json', status: res.status }; }
    if (!body || !Array.isArray(body.tree)) return { ok: false, reason: 'bad_shape', status: res.status };
    const entries = body.tree
      .filter((t) => t && t.type === 'blob' && typeof t.path === 'string')
      .map((t) => ({ path: t.path, type: 'blob', size: Number.isFinite(t.size) ? t.size : 0 }));
    return { ok: true, entries, truncated: !!body.truncated };
  }

  // GET /repos/{fullName}/contents/{path}?ref={ref} as RAW text
  // (Accept: application/vnd.github.raw+json) — returned as a string, never
  // executed, never parsed by GitHub beyond bytes.
  // -> { ok:true, text } | { ok:false, reason, status? }
  async function fileText(fullName, path, ref) {
    const repoPart = String(fullName).split('/').map(encodeURIComponent).join('/');
    const pathPart = String(path).split('/').map(encodeURIComponent).join('/');
    let res;
    try {
      res = await fetchImpl(
        `${apiBase}/repos/${repoPart}/contents/${pathPart}?ref=${encodeURIComponent(ref)}`,
        { headers: { ...baseHeaders, Accept: 'application/vnd.github.raw+json' }, signal: sig() });
    } catch (err) {
      return { ok: false, reason: isTimeout(err) ? 'timeout' : 'network_error' };
    }
    if (res.status === 404) return { ok: false, reason: 'not_found', status: 404 };
    if (!res.ok) return { ok: false, reason: `http_${res.status}`, status: res.status, retryAfterSeconds: parseRetryAfter(res) };
    let text;
    try { text = await res.text(); } catch { return { ok: false, reason: 'bad_body', status: res.status }; }
    return { ok: true, text };
  }

  return { pinnedList, repoById, gitTree, fileText };
}

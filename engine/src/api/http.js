// http.js — tiny helpers shared by the HTTP handlers.
//
// CORS (MUST-FIX c): Access-Control-Allow-Origin: * is set FIRST, before any
// routing or error handling, so EVERY response carries it — 200, 404, 405, 500.
// Access-Control-Allow-Credentials is NEVER set, and no cookie/auth header is
// ever accepted or echoed: GET only, no credentials. The frontend's request is
// a Fetch-spec simple request (GET + Accept) => no OPTIONS preflight => no
// OPTIONS handler (same reasoning as the step-5 mock, recorded here).

export function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
}

export function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

// smoke-direct.mjs — step 6a-2, one-off diagnostic (direct endpoint).
//
// Purpose: distinguish "wrong password" from "pooler does not accept the
// password" by dialling the SAME credentials against the DIRECT endpoint.
//
// Rules (owner, 2026-12-30):
//   * ONE connection attempt, stop on failure, no retry loop
//   * host db.<project-ref>.supabase.co port 5432, user `engine` (NO
//     project-ref suffix — that suffix is a pooler-only convention)
//   * same password as SUPABASE_ENGINE_DB_URL, extracted in memory;
//     .env.local is never edited, the password is never printed
//   * same CA verification ({ ca, rejectUnauthorized: true })
//   * no password changes anywhere
import { readFileSync } from 'node:fs';
import { ROOT_CERT, redact } from '../src/pg.js';

const raw = process.env.SUPABASE_ENGINE_DB_URL;
if (!raw) {
  console.log('FAIL: SUPABASE_ENGINE_DB_URL is not set');
  process.exit(1);
}

// --- extract credentials in memory, then GUARD before dialling --------------
let src;
try {
  src = new URL(raw);
} catch {
  console.log('FAIL: source URL does not parse — no attempt made');
  process.exit(1);
}
const user = 'engine';
const password = src.password; // in memory only, never printed
const host = 'db.gvbpmabrnbxpythwqres.supabase.co';
const port = 5432;
const database = 'postgres';

// abort unless the preconditions the owner specified hold
if (user !== 'engine') {
  console.log(`FAIL: user is "${user}", expected "engine" — no attempt made`);
  process.exit(1);
}
if (typeof password !== 'string' || password.length !== 32) {
  console.log(`FAIL: password is ${typeof password} of length ${
    typeof password === 'string' ? password.length : '(n/a)'
  }, expected string of length 32 — no attempt made`);
  process.exit(1);
}

// print ONLY user, host, port, password length — never the password,
// never the config object
console.log('--- pre-flight (only allowed fields) ---');
console.log(`user           : ${user}`);
console.log(`host           : ${host}`);
console.log(`port           : ${port}`);
console.log(`database       : ${database}`);
console.log(`password length: ${password.length}`);

// --- ONE attempt ------------------------------------------------------------
const pg = (await import('pg')).default;
const client = new pg.Client({
  host,
  port,
  user,
  password,
  database,
  ssl: { ca: readFileSync(ROOT_CERT), rejectUnauthorized: true },
});

console.log('\n--- connect (one attempt) ---');
let timer;
try {
  await Promise.race([
    client.connect(),
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('connect timed out after 15000 ms')), 15000);
    }),
  ]);
} catch (err) {
  clearTimeout(timer);
  console.log('CONNECT ... FAILED (single attempt — stopping, no retry)');
  console.log(`  message: ${redact(err.message, raw)}`);
  console.log(`  code   : ${err.code ?? '(none)'}`);
  if (err.code === '28P01') {
    console.log('  read   : the DIRECT endpoint rejects this password too ->');
    console.log('           not a pooler issue; server-side password differs');
    console.log('           from .env.local (how the SQL was applied).');
  } else if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|timeout/i.test(`${err.message} ${err.code ?? ''}`)) {
    console.log('  read   : NETWORK-level failure, not authentication.');
    console.log('           Consistent with Supabase Free direct = IPv6-only');
    console.log('           (this machine may have no IPv6 route). The');
    console.log('           password was never evaluated -> inconclusive.');
  } else {
    console.log('  read   : neither auth nor plain network error — see code.');
  }
  process.exit(2);
}
clearTimeout(timer);

try {
  const r = await client.query(
    'SELECT current_user AS role, current_database() AS db, version() AS ver'
  );
  const sock = client.ssl ?? client.connection?.stream;
  console.log('CONNECT ... OK');
  console.log(`  role     : ${r.rows[0].role}`);
  console.log(`  database : ${r.rows[0].db}`);
  console.log(`  server   : ${String(r.rows[0].ver).split(' on ')[0]}`);
  console.log(`  tls      : ${sock && typeof sock.getProtocol === 'function' ? `${sock.getProtocol()} authorized=${sock.authorized}` : 'details unavailable'}`);
  console.log('\nRESULT: direct endpoint ACCEPTS the password -> the mismatch, if any,');
  console.log('        is specific to the transaction pooler (6543).');
  process.exit(0);
} catch (err) {
  console.log(`FAIL after connect: ${redact(err.message, raw)}`);
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}

// diag-pin.mjs — read-only: print GitHub's own error messages for the failed
// pin fetch (GitHub error messages never contain the token), then exit cleanly
// via exitCode (no process.exit inside try/finally — that crashed the process
// on Windows with a libuv assertion).
import { createGitHub } from '../src/github.js';

const gh = createGitHub({ token: process.env.GITHUB_TOKEN || null });
console.log('token loaded from env:', Boolean(process.env.GITHUB_TOKEN),
  '(length not printed:', process.env.GITHUB_TOKEN ? 'present' : 'MISSING', ')');
const pins = await gh.pinnedList();
console.log('result:', JSON.stringify(pins, null, 2));

process.exitCode = pins.ok ? 0 : 2;

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../../scripts/wh-browser.cjs', import.meta.url));

// A provider whose pages depend on the browser that opens them.
const PROVIDER = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const tabs = {};
const long = 'word '.repeat(60);
const page = (backend, url) => {
  const blood = backend === 'bloodbrowser';
  if (url.endsWith('/blocked') && blood) return { text: 'Forbidden', status: 403 };
  if (url.endsWith('/login')) return { text: 'Sign in', authGate: 'LOGIN_REQUIRED' };
  if (url.endsWith('/long')) return { text: 'line\\n'.repeat(10000) };
  return { text: long };
};
const tools = {
  observe: a => {
    if (a.browser_backend === 'bloodbrowser' && process.env.NO_BLOOD) throw Error('blood-browser is not installed');
    const id = a.browser_backend; tabs[id] = {}; return { browser_backend: id, browser_profile: 'default', active_tab: id, tabs: [{}] };
  },
  execute: a => {
    const [action] = a.actions;
    if (action.op === 'tab_close') { appendFileSync(process.env.LOG, 'closed ' + a.tab + '\\n'); return { outcome: 'completed' }; }
    if (action.url.endsWith('/broken')) return { outcome: 'failed', steps: [{ status: 'failed', error: 'net::ERR_FAILED' }], final_state: {} };
    tabs[a.tab] = { url: action.url, ...page(a.tab, action.url) };
    return { outcome: 'completed', final_state: { active_tab: a.tab, origin: action.url, browser_profile: 'default', tabs: [{}], snapshot: '- line\\n'.repeat(action.url.endsWith('/long') ? 10000 : 1) } };
  },
  inspect: a => {
    const { url, text, status = 200, authGate = null } = tabs[a.tab];
    if (a.kind === 'health') return { result: { authGate } };
    if (a.kind === 'network') return { result: { requests: [{ resourceType: 'Document', url, status }] } };
    return { result: { result: { url, title: 'T', text } } };
  }
};
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  if (method === 'tools/call') {
    try { result = { content: [], structuredContent: tools[params.name](params.arguments) }; }
    catch (error) { result = { isError: true, content: [{ type: 'text', text: error.message }] }; }
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
process.on('SIGTERM', () => process.exit(0));
`;

async function withCli(t, extraEnv = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wh-open-'));
  await mkdir(path.join(root, 'browser-fast'));
  await writeFile(path.join(root, 'browser-fast', 'server.mjs'), PROVIDER);
  const log = path.join(root, 'log');
  await writeFile(log, '');
  const env = { PATH: process.env.PATH, HOME: root, WH_PROVIDERS: root, XDG_RUNTIME_DIR: root, LOG: log, ...extraEnv };
  const run = (...args) => execute(process.execPath, [cli, ...args], { env, timeout: 20000 });
  t.after(async () => { await run('fast', 'stop').catch(() => {}); await rm(root, { recursive: true, force: true }); });
  return { json: async (...args) => JSON.parse((await run(...args)).stdout), run, log: () => readFile(log, 'utf8') };
}

test('open returns the page snapshot, cuts long ones and reports a failed navigation', async t => {
  const { json, run } = await withCli(t);
  const opened = await json('open', 'https://x.test/');
  assert.equal(opened.backend, 'patchright');
  assert.equal(opened.active_tab, 'patchright');
  assert.equal(opened.snapshot, '- line\n');
  assert.equal('truncated' in opened, false);
  const long = await json('open', 'https://x.test/long');
  assert.ok(long.snapshot.length <= 20000 && long.snapshot.endsWith('- line'));
  assert.match(long.truncated, /of 70000 characters; run: wh-browser fast observe/);
  await assert.rejects(run('open', 'https://x.test/broken'), error => error.code === 1 && /could not open .*ERR_FAILED/.test(error.stderr));
});

test('read uses Blood Browser and falls back only when the page needs it', async t => {
  const { json, run, log } = await withCli(t);
  const plain = await json('read', 'https://x.test/');
  assert.equal(plain.backend, 'bloodbrowser');
  assert.equal('fallback_reason' in plain, false);
  assert.equal(await log(), '');

  const blocked = await json('read', 'https://x.test/blocked');
  assert.equal(blocked.backend, 'patchright');
  assert.match(blocked.fallback_reason, /HTTP 403/);
  assert.equal('problem' in blocked, false);
  assert.equal(await log(), 'closed bloodbrowser\n'); // No abandoned tab.

  const login = await json('read', 'https://x.test/login');
  assert.equal(login.backend, 'patchright');
  assert.equal(login.problem, 'the page needs a login');
  assert.match((await json('read', 'https://x.test/long')).truncated, /document\.body\.innerText/);
  await assert.rejects(run('read', 'https://x.test/broken'), /ERR_FAILED/);
  await assert.rejects(run('read', 'not-a-url'), /usage: wh-browser read/);
});

test('read works where Blood Browser is not installed', async t => {
  const { json } = await withCli(t, { NO_BLOOD: '1' });
  const page = await json('read', 'https://x.test/');
  assert.equal(page.backend, 'patchright');
  assert.match(page.fallback_reason, /not installed/);
});

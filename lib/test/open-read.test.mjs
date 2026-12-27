import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  if (url.endsWith('/login')) return { text: 'Sign in', authGate: 'LOGIN_REQUIRED' };
  if (url.endsWith('/huge')) return { text: 'line\\n'.repeat(40000) };
  if (url.endsWith('/long')) return { text: 'line\\n'.repeat(10000) };
  if (url.endsWith('/growing')) return { grow: [long, long + 'more', long + 'more text'] };
  return { text: long };
};
const tools = {
  observe: a => {
    appendFileSync(process.env.LOG, 'opened ' + (a.scope ?? 'snapshot') + '\\n');
    const id = a.browser_backend; tabs[id] = {}; return { browser_backend: id, browser_profile: 'default', active_tab: id, tabs: [{}] };
  },
  execute: a => {
    const [action] = a.actions;
    if (action.op === 'tab_close') { appendFileSync(process.env.LOG, 'closed ' + a.tab + '\\n'); return { outcome: 'completed' }; }
    if (action.url.endsWith('/broken')) return { outcome: 'failed', steps: [{ status: 'failed', error: 'net::ERR_FAILED' }], final_state: {} };
    tabs[a.tab] = { url: action.url, ...page(a.tab, action.url) };
    appendFileSync(process.env.LOG, 'state ' + a.final_state + '\\n');
    if (a.final_state === 'none') return { outcome: 'completed' };
    return { outcome: 'completed', final_state: { active_tab: a.tab, origin: action.url, browser_profile: 'default', tabs: [{}], snapshot: '- line\\n'.repeat(action.url.endsWith('/long') ? 10000 : 1) } };
  },
  inspect: a => {
    const { url, status = 200, authGate = null, grow } = tabs[a.tab];
    if (a.kind === 'health') return { result: { authGate } };
    if (a.kind === 'network') return { result: { requests: [{ resourceType: 'Document', url, status }] } };
    const text = !grow ? tabs[a.tab].text : grow.length > 1 ? grow.shift() : grow[0];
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

// Pages by URL, with and without page scripts.
const BLOOD = `#!/usr/bin/env node
const args = process.argv.slice(2);
const url = args.at(-1);
const scripts = !args.includes('--no-js');
require('node:fs').appendFileSync(process.env.LOG, scripts ? 'direct+scripts\\n' : 'direct\\n');
const long = 'word '.repeat(300);
const pages = {
  app: { content: scripts ? 'app '.repeat(50) : 'You need to enable JavaScript to run this app.' },
  empty: { content: '' },
  nothing: { content: null, url: undefined },
  blocked: { content: long, status: 403 },
  human: { content: long, title: 'Just a moment...' },
  login: { content: long, url: 'https://x.test/login' },
  missing: { content: '', status: 404 },
  long: { content: 'line\\n'.repeat(10000) },
  links: { content: args.includes('--no-links') ? long : long + '[a](https://a.test)' },
};
const name = new URL(url).pathname.slice(1);
if (name === 'broken') { console.error('dns_failed'); process.exit(4); }
console.log(JSON.stringify({ url, title: 'T', status: 200, content: long, ...pages[name] }));
`;

async function withCli(t, extraEnv = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wh-open-'));
  await mkdir(path.join(root, 'browser-fast'));
  await writeFile(path.join(root, 'browser-fast', 'server.mjs'), PROVIDER);
  await copyFile(new URL('../../providers/browser-fast/find-blood-browser.mjs', import.meta.url), path.join(root, 'browser-fast', 'find-blood-browser.mjs'));
  const blood = path.join(root, 'blood-browser');
  await writeFile(blood, BLOOD);
  await chmod(blood, 0o755);
  const log = path.join(root, 'log');
  await writeFile(log, '');
  const env = { PATH: process.env.PATH, HOME: root, WH_PROVIDERS: root, XDG_RUNTIME_DIR: root, LOG: log, BLOOD_BROWSER_BIN: blood, ...extraEnv };
  const run = (...args) => execute(process.execPath, [cli, ...args], { env, timeout: 20000 });
  t.after(async () => { await run('fast', 'stop').catch(() => {}); await rm(root, { recursive: true, force: true }); });
  return { json: async (...args) => JSON.parse((await run(...args)).stdout), run, log: async () => { const text = await readFile(log, 'utf8'); await writeFile(log, ''); return text.split('\n').filter(Boolean); } };
}

test('open returns the page snapshot, cuts long ones and reports a failed navigation', async t => {
  const { json, run, log } = await withCli(t);
  const opened = await json('open', 'https://x.test/');
  assert.equal(opened.backend, 'patchright');
  assert.equal(opened.active_tab, 'patchright');
  assert.equal(opened.snapshot, '- line\n');
  assert.equal('truncated' in opened, false);
  assert.deepEqual(await log(), ['opened none', 'state interactive']); // The blank page is never read.
  const long = await json('open', 'https://x.test/long');
  assert.ok(long.snapshot.length <= 20000 && long.snapshot.endsWith('- line'));
  assert.match(long.truncated, /of 70000 characters; run: wh-browser fast observe .*"area":"page"/);
  await assert.rejects(run('open', 'https://x.test/broken'), error => error.code === 1 && /could not open .*ERR_FAILED/.test(error.stderr));
});

test('read opens no tab and runs page scripts only when it must', async t => {
  const { json, run, log } = await withCli(t);
  const plain = await json('read', 'https://x.test/');
  assert.equal(plain.backend, 'bloodbrowser');
  assert.equal('fallback_reason' in plain, false);
  assert.equal('active_tab' in plain, false);
  assert.deepEqual(await log(), ['direct']);

  assert.match((await json('read', 'https://x.test/app')).text, /^app app/);
  assert.deepEqual(await log(), ['direct', 'direct+scripts']);

  const missing = await json('read', 'https://x.test/missing');
  assert.equal(missing.status, 404);
  assert.deepEqual(await log(), ['direct']); // Another browser would not find it either.

  const long = await json('read', 'https://x.test/long');
  assert.ok(long.text.length <= 20000);
  assert.match(long.truncated, /add --full/);
  assert.equal((await json('read', '--full', 'https://x.test/long')).text.length, 49999);
  assert.doesNotMatch((await json('read', 'https://x.test/links')).text, /a\.test/);
  assert.match((await json('read', '--links', 'https://x.test/links')).text, /a\.test/);
  await assert.rejects(run('read', 'not-a-url'), /usage: wh-browser read/);
  await assert.rejects(run('read', '--nope', 'https://x.test/'), /usage: wh-browser read/);
});

test('read falls back to the default browser, says why and closes its tab', async t => {
  const { json, run, log } = await withCli(t);
  for (const [name, reason, direct] of [['blocked', /HTTP 403/, 1], ['human', /human check/, 1], ['nothing', /empty/, 2], ['empty', /empty/, 2]]) {
    const page = await json('read', `https://x.test/${name}`);
    assert.equal(page.backend, 'patchright');
    assert.match(page.fallback_reason, reason);
    assert.equal('problem' in page, false);
    const lines = await log();
    // A block is not tried again with scripts, and no snapshot is taken only to be dropped.
    assert.equal(lines.filter(line => line.startsWith('direct')).length, direct);
    assert.ok(lines.includes('state none'));
    assert.equal(lines.at(-1), 'closed patchright');
  }
  // The tab stays open so that the user can sign in there.
  const login = await json('read', 'https://x.test/login');
  assert.equal(login.problem, 'the page needs a login');
  assert.equal(login.active_tab, 'patchright');
  assert.equal((await log()).at(-1), 'state none');

  await assert.rejects(run('read', 'https://x.test/broken'), /ERR_FAILED/);
  assert.equal((await log()).at(-1), 'closed patchright');
  // A named profile or --browser goes straight to the real browser.
  await json('read', 'work', 'https://x.test/');
  await json('read', '--browser', 'https://x.test/');
  assert.equal((await log()).some(line => line.startsWith('direct')), false);
});

test('read waits until the page stops adding text', async t => {
  const { json } = await withCli(t);
  assert.match((await json('read', '--browser', 'https://x.test/growing')).text, /more text$/);
});

test('read works where Blood Browser is not installed', async t => {
  const { json } = await withCli(t, { BLOOD_BROWSER_BIN: '/nonexistent' });
  const page = await json('read', 'https://x.test/');
  assert.equal(page.backend, 'patchright');
  assert.match(page.fallback_reason, /not found/);
});

test('a reply larger than a pipe buffer arrives whole', async t => {
  const { json } = await withCli(t);
  await json('open', 'https://x.test/huge');
  const reply = await json('fast', 'inspect', JSON.stringify({ tab: 'patchright', kind: 'eval', expression: '1' }));
  assert.equal(reply.result.result.text.length, 200000);
});

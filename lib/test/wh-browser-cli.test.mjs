import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../../scripts/wh-browser.cjs', import.meta.url));
const fastServer = fileURLToPath(new URL('../../providers/browser-fast/server.mjs', import.meta.url));

test('standalone WH Browser discovers tools and schemas without a bridge or adapter connection', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wh-browser-cli-'));
  const home = path.join(root, 'home');
  await mkdir(home);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MCP|BRIDGE|WH)_/.test(key)));
  Object.assign(env, { HOME: home, XDG_RUNTIME_DIR: root, WH_BROWSER_IDLE_MS: '10000' });
  const run = (...args) => execute(process.execPath, [cli, ...args], { env, timeout: 20000 });
  try {
    assert.match((await run('status')).stdout, /fast: stopped/);
    assert.match((await run('fast', 'tools')).stdout, /observe\(/);
    assert.match((await run('status')).stdout, /fast: running/);
    const schema = JSON.parse((await run('fast', 'schema', 'observe')).stdout);
    assert.equal(schema.name, 'observe');
    assert.ok(schema.inputSchema.properties.browser_target);
    await run('fast', 'stop');
    assert.match((await run('status')).stdout, /fast: stopped/);
  } finally {
    // This runtime directory owns only the daemon created by this test.
    await run('fast', 'stop').catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('wh-browser daily emits actionable hints on stderr only without corrupting stdout JSON', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wh-browser-daily-hints-'));
  const fakeBrowse = path.join(root, 'fake-browse');
  await writeFile(fakeBrowse, [
    '#!/usr/bin/env node',
    'const [cmd, _flag, raw] = process.argv.slice(2);',
    'const args = raw ? JSON.parse(raw) : {};',
    'if (cmd === "snapshot") {',
    '  process.stdout.write("(the page has nothing to show)\\n");',
    '  process.exit(0);',
    '}',
    'if (cmd === "eval") {',
    '  process.stdout.write(JSON.stringify({ name: "ReferenceError", message: "grecaptcha is not defined" }) + "\\n");',
    '  process.exit(0);',
    '}',
    'if (cmd === "execute") {',
    '  process.stderr.write("TypeError: Cannot read properties of undefined (reading \'navigate\')\\n");',
    '  process.exit(1);',
    '}',
    'process.exit(0);'
  ].join('\n'));
  await chmod(fakeBrowse, 0o755);

  const env = { ...process.env, WH_BROWSE_BIN: fakeBrowse };
  const run = (...args) => execute(process.execPath, [cli, ...args], { env, timeout: 10000 });
  try {
    const snap = await run('daily', 'snapshot', '{"tab":1}');
    assert.equal(snap.stdout.trim(), '(the page has nothing to show)');
    assert.match(snap.stderr, /\[hint\].*within.*body.*aria/);

    const ev = await run('daily', 'eval', '{"tab":1,"expression":"grecaptcha"}');
    assert.deepEqual(JSON.parse(ev.stdout), { name: 'ReferenceError', message: 'grecaptcha is not defined' });
    assert.match(ev.stderr, /\[hint\].*"world":"main"/);

    const evMain = await run('daily', 'eval', '{"tab":1,"expression":"grecaptcha","world":"main"}');
    assert.deepEqual(JSON.parse(evMain.stdout), { name: 'ReferenceError', message: 'grecaptcha is not defined' });
    assert.equal(evMain.stderr, '');

    await assert.rejects(
      run('daily', 'execute', '{"code":"async ({browse}) => browse.navigate()"}'),
      err => {
        assert.equal(err.code, 1);
        assert.equal(err.stdout, '');
        assert.match(err.stderr, /TypeError/);
        assert.match(err.stderr, /\[hint\].*async function body/);
        return true;
      }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('multiple browser-fast stdio servers share one wh-browser daemon lazily without colliding', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wh-browser-shared-daemon-'));
  const home = path.join(root, 'home');
  await mkdir(home);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MCP|BRIDGE|WH)_/.test(key)));
  Object.assign(env, { HOME: home, XDG_RUNTIME_DIR: root, WH_BROWSER_IDLE_MS: '15000', MCP_BROWSER_DEFAULT_TARGET: 'linux' });
  const runCli = (...args) => execute(process.execPath, [cli, ...args], { env, timeout: 15000 });

  function startStdioClient() {
    const child = spawn(process.execPath, [fastServer], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let nextId = 0;
    const pending = new Map();
    child.stdout.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('{')) continue;
        const msg = JSON.parse(line);
        if (msg.id != null && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });
    const req = (method, params) => new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 15000);
      pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    return {
      async init() {
        await req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'shared-test', version: '1' } });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      },
      req,
      async stop() {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('close', resolve));
      }
    };
  }

  const c1 = startStdioClient();
  const c2 = startStdioClient();
  try {
    await Promise.all([c1.init(), c2.init()]);
    // Lazy startup: tools/list must NOT spawn the shared daemon yet.
    const [l1, l2] = await Promise.all([c1.req('tools/list', {}), c2.req('tools/list', {})]);
    assert.deepEqual(l1.result.tools.map(t => t.name), ['observe', 'execute', 'inspect', 'watch']);
    assert.deepEqual(l2.result.tools.map(t => t.name), ['observe', 'execute', 'inspect', 'watch']);
    assert.match((await runCli('status')).stdout, /fast: stopped/);

    // Concurrent tools/call from both stdio servers wakes ONE shared daemon cleanly.
    const [r1, r2] = await Promise.all([
      c1.req('tools/call', { name: 'inspect', arguments: { tab: 'MISSING', kind: 'unknown' } }),
      c2.req('tools/call', { name: 'inspect', arguments: { tab: 'MISSING', kind: 'unknown' } })
    ]);
    assert.equal(r1.result.isError, true);
    assert.equal(r2.result.isError, true);
    assert.match(r1.result.content[0].text, /unsupported inspect kind/);
    assert.match(r2.result.content[0].text, /unsupported inspect kind/);
    assert.match((await runCli('status')).stdout, /fast: running/);
  } finally {
    await Promise.all([c1.stop(), c2.stop()]);
    await runCli('fast', 'stop').catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

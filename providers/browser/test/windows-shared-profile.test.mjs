import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN_PATCHRIGHT = path.resolve(DIR, '..', 'windows-patchright.cjs');
const WIN_CLOAKBROWSER = path.resolve(DIR, '..', 'windows-cloakbrowser.cjs');

// Minimal RFC 6455 WebSocket + HTTP /json/version mock CDP server script that handles Browser.close.
const MOCK_CDP_SERVER_JS = `
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export async function startMockBrowser(profileDir, backend, { delayMs = 0, hang = false, pidFile } = {}) {
  if (pidFile) fs.writeFileSync(pidFile, String(process.pid), 'utf8');
  if (hang) {
    const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32', windowsHide: true });
    fs.writeFileSync(pidFile + '.child', String(descendant.pid));
    // Keep the event loop alive until terminated to test startup timeout cleanup.
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));

  const wsPath = '/devtools/browser/' + backend + '-' + process.pid;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        Browser: 'Mock/' + backend,
        webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + wsPath
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\\r\\n' +
      'Upgrade: websocket\\r\\n' +
      'Connection: Upgrade\\r\\n' +
      'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n'
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', buf => {
      // Decode short masked client text frame and close on Browser.close.
      if (buf.length < 6) return;
      const len = buf[1] & 0x7f;
      if (len >= 126) return;
      const mask = buf.subarray(2, 6);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = buf[6 + i] ^ mask[i % 4];
      try {
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg.method === 'Browser.close') {
          const reply = Buffer.from(JSON.stringify({ id: msg.id, result: {} }));
          const frame = Buffer.concat([Buffer.from([0x81, reply.length]), reply]);
          socket.write(frame);
          setTimeout(() => {
            for (const s of sockets) s.destroy();
            server.close(() => process.exit(0));
          }, 20);
        }
      } catch {}
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), port + '\\n' + wsPath + '\\n', 'utf8');
  fs.writeFileSync(path.join(profileDir, 'state-' + backend + '.txt'), 'persisted:' + backend, 'utf8');
  return {
    server,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
`;

async function setupMockRuntimes(root) {
  const prRuntime = path.join(root, 'pr-runtime');
  const cbRuntime = path.join(root, 'cb-runtime');
  await fs.mkdir(path.join(prRuntime, 'node_modules', 'patchright'), { recursive: true });
  await fs.mkdir(path.join(cbRuntime, 'node_modules', 'cloakbrowser', 'dist'), { recursive: true });

  await fs.writeFile(path.join(root, 'mock-cdp.mjs'), MOCK_CDP_SERVER_JS);

  // Mock patchright package
  await fs.writeFile(
    path.join(prRuntime, 'node_modules', 'patchright', 'package.json'),
    JSON.stringify({ name: 'patchright', version: '1.66.0', type: 'module' })
  );
  await fs.writeFile(
    path.join(prRuntime, 'node_modules', 'patchright', 'index.mjs'),
    `
import { EventEmitter } from 'node:events';
import { startMockBrowser } from ${JSON.stringify(pathToFileURL(path.join(root, 'mock-cdp.mjs')).href)};
export const chromium = {
  async launchPersistentContext(profileDir, opts) {
    const mockCfg = opts.proxy?.server?.startsWith('mock://') ? JSON.parse(decodeURIComponent(opts.proxy.server.slice(7))) : {};
    const running = await startMockBrowser(profileDir, 'patchright', mockCfg);
    const ctx = new EventEmitter();
    ctx.close = async () => { await running.close(); ctx.emit('close'); };
    return ctx;
  }
};
`
  );

  // Mock cloakbrowser binary script + package
  const fakeCbBin = path.join(cbRuntime, 'fake-cloak.mjs');
  await fs.writeFile(
    fakeCbBin,
    `#!/usr/bin/env node
import { startMockBrowser } from ${JSON.stringify(pathToFileURL(path.join(root, 'mock-cdp.mjs')).href)};
const dirArg = process.argv.find(a => a.startsWith('--user-data-dir='));
const profileDir = dirArg.slice('--user-data-dir='.length);
const proxyArg = process.argv.find(a => a.startsWith('--proxy-server=mock://'));
const mockCfg = proxyArg ? JSON.parse(decodeURIComponent(proxyArg.slice('--proxy-server=mock://'.length))) : {};
await startMockBrowser(profileDir, 'cloakbrowser', mockCfg);
`,
    { mode: 0o755 }
  );
  await fs.writeFile(
    path.join(cbRuntime, 'node_modules', 'cloakbrowser', 'package.json'),
    JSON.stringify({ name: 'cloakbrowser', version: '0.7.3', type: 'module' })
  );
  await fs.writeFile(
    path.join(cbRuntime, 'node_modules', 'cloakbrowser', 'dist', 'playwright.js'),
    `
export async function buildLaunchOptions(opts = {}) {
  return {
    executablePath: process.execPath,
    args: [${JSON.stringify(fakeCbBin)}, ...(opts.args || [])],
    ...(opts.proxy ? { proxy: typeof opts.proxy === 'string' ? { server: opts.proxy } : opts.proxy } : {}),
    env: process.env
  };
}
`
  );
  await fs.writeFile(
    path.join(cbRuntime, 'node_modules', 'cloakbrowser', 'dist', 'profile-seed.js'),
    `export function persistentSeedArgs() { return []; }\n`
  );

  return { prRuntime, cbRuntime };
}

async function runHelper(script, runtimeDir, profileDir, timeoutMs = 10000, options = {}) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [script, runtimeDir, profileDir, String(timeoutMs), JSON.stringify(options)],
    { timeout: timeoutMs + 10000 }
  );
  return JSON.parse(stdout);
}

test('Windows shared-profile helpers enforce conflict, serialize concurrent races, and swap cleanly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-win-helper-'));
  const profileDir = path.join(root, 'profiles', 'dot');
  const { prRuntime, cbRuntime } = await setupMockRuntimes(root);

  t.after(async () => {
    await runHelper(WIN_PATCHRIGHT, prRuntime, profileDir, 5000, { closeOnly: true }).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });

  // 1. Concurrent Patchright + CloakBrowser launch on the same profile must serialize cleanly.
  const delayProxy = 'mock://' + encodeURIComponent(JSON.stringify({ delayMs: 250 }));
  const [rPr, rCb] = await Promise.allSettled([
    runHelper(WIN_PATCHRIGHT, prRuntime, profileDir, 10000, { proxy: delayProxy }),
    runHelper(WIN_CLOAKBROWSER, cbRuntime, profileDir, 10000, { proxy: delayProxy })
  ]);
  const fulfilled = [rPr, rCb].filter(r => r.status === 'fulfilled');
  const rejected = [rPr, rCb].filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'exactly one concurrent backend launch must win the profile lock');
  assert.equal(rejected.length, 1, 'the competing backend launch must fail closed with conflict');
  assert.match(rejected[0].reason.stderr || rejected[0].reason.message, /WINDOWS_PROFILE_BACKEND_CONFLICT/);

  const winner = fulfilled[0].value;
  const marker1 = JSON.parse(await fs.readFile(path.join(profileDir, '.wh-browser-session.json'), 'utf8'));
  assert.equal(marker1.backend, winner.backend);
  assert.equal(marker1.port, winner.port);

  // 2. Re-invoking the winning backend reuses without relaunching.
  const winnerScript = winner.backend === 'patchright' ? WIN_PATCHRIGHT : WIN_CLOAKBROWSER;
  const winnerRuntime = winner.backend === 'patchright' ? prRuntime : cbRuntime;
  const reused = await runHelper(winnerScript, winnerRuntime, profileDir, 10000);
  assert.equal(reused.launched, false);
  assert.equal(reused.port, winner.port);

  // 3. Explicit swap to the other backend closes the first, starts the second, and keeps profile state.
  const otherBackend = winner.backend === 'patchright' ? 'cloakbrowser' : 'patchright';
  const otherScript = otherBackend === 'patchright' ? WIN_PATCHRIGHT : WIN_CLOAKBROWSER;
  const otherRuntime = otherBackend === 'patchright' ? prRuntime : cbRuntime;

  const swapped = await runHelper(otherScript, otherRuntime, profileDir, 10000, { swap: true });
  assert.equal(swapped.launched, true);
  assert.equal(swapped.backend, otherBackend);
  assert.notEqual(swapped.port, winner.port);

  const marker2 = JSON.parse(await fs.readFile(path.join(profileDir, '.wh-browser-session.json'), 'utf8'));
  assert.equal(marker2.backend, otherBackend);
  assert.equal(marker2.port, swapped.port);

  // Both backends wrote into the exact same shared profileDir.
  assert.equal(await fs.readFile(path.join(profileDir, 'state-patchright.txt'), 'utf8'), 'persisted:patchright');
  assert.equal(await fs.readFile(path.join(profileDir, 'state-cloakbrowser.txt'), 'utf8'), 'persisted:cloakbrowser');

  // 4. closeOnly shuts down cleanly and removes the session marker.
  const closed = await runHelper(WIN_PATCHRIGHT, prRuntime, profileDir, 5000, { closeOnly: true });
  assert.equal(closed.closed, true);
  assert.equal(closed.previousBackend, otherBackend);
  await assert.rejects(fs.access(path.join(profileDir, '.wh-browser-session.json')));
  await assert.rejects(fs.access(path.join(profileDir, '.wh-profile.lock')));
});

for (const helper of [WIN_PATCHRIGHT, WIN_CLOAKBROWSER]) {
  test(`${path.basename(helper)} terminates a hanging worker and descendant on startup timeout`, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-win-timeout-'));
    const profileDir = path.join(root, 'profiles', 'hung');
    const pidFile = path.join(root, 'worker.pid');
    const { prRuntime, cbRuntime } = await setupMockRuntimes(root);

    t.after(async () => {
      for (const file of [pidFile, pidFile + '.child']) {
        try {
          const pid = Number(await fs.readFile(file, 'utf8'));
          if (pid > 0) process.kill(pid, 'SIGKILL');
        } catch {}
      }
      await fs.rm(root, { recursive: true, force: true });
    });

    const hangProxy = 'mock://' + encodeURIComponent(JSON.stringify({ hang: true, pidFile }));
    await assert.rejects(
      runHelper(helper, helper === WIN_PATCHRIGHT ? prRuntime : cbRuntime, profileDir, 1000, { proxy: hangProxy }),
      error => /did not publish a healthy DevToolsActivePort/.test(error.stderr || error.message)
    );

    const workerPid = Number(await fs.readFile(pidFile, 'utf8'));
    assert.ok(Number.isInteger(workerPid) && workerPid > 0);
    // Worker must already be terminated — never left orphaned after timeout.
    assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' });
    const descendant = Number(await fs.readFile(pidFile + '.child', 'utf8'));
    assert.throws(() => process.kill(descendant, 0), { code: 'ESRCH' });
    await assert.rejects(fs.access(path.join(profileDir, '.wh-browser-session.json')));
    await assert.rejects(fs.access(path.join(profileDir, '.wh-profile.lock')));
  });

  test(`${path.basename(helper)} preserves an old lock held by a live process`, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-lock-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const lock = path.join(root, '.wh-profile.lock');
    await fs.mkdir(lock);
    const owner = path.join(lock, 'owner.json');
    const metadata = JSON.stringify({ pid: process.pid, startedAt: Date.now() - 180000 });
    await fs.writeFile(owner, metadata);
    await assert.rejects(execFileAsync(process.execPath,
      [helper, root, root, '1000', '{"closeOnly":true}'], { timeout: 1000 }),
      error => error.killed);
    assert.equal(await fs.readFile(owner, 'utf8'), metadata);
  });
}

test('swap validates both backend profiles before calling the Windows launcher', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-swap-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = path.join(root, '.config', 'mcp-dev-bridge');
  await fs.mkdir(config, { recursive: true });
  await fs.mkdir(path.join(root, 'browser'));
  await fs.mkdir(path.join(root, 'browser-fast'));
  await fs.copyFile(path.resolve(DIR, '../../browser-fast/browser-backend-config.mjs'),
    path.join(root, 'browser-fast/browser-backend-config.mjs'));
  await fs.writeFile(path.join(root, 'browser/windows-chrome-runtime.mjs'),
    'export function ensureWindowsChrome() { throw new Error("launcher called"); }');
  for (const backend of ['patchright', 'cloakbrowser']) {
    for (const [profile, expected] of [
      [{ proxy: {} }, /proxy.server is required/],
      [null, /must be an object/],
      [{}, /launcher called/]
    ]) {
      await fs.writeFile(path.join(config, 'browser-fast.json'), JSON.stringify({
        version: 2, linux: { browser: 'chrome' }, [backend]: { profiles: { dot: profile } }
      }));
      await assert.rejects(execFileAsync(process.execPath,
        [path.resolve(DIR, '../../../scripts/wh-browser.cjs'), 'swap', 'dot', backend],
        { env: { ...process.env, HOME: root, USERPROFILE: root, WH_PROVIDERS: root } }),
        error => expected.test(error.stderr));
    }
  }
});

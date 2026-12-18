import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { acquireLinuxProfileLock } from '../../browser-fast/profile-session.mjs';
import { ManagedCloakBrowserRuntime, closeLinuxProfile, readCloakBrowserEndpoint } from '../../browser-fast/cloakbrowser-runtime.mjs';
import { ManagedPatchrightRuntime } from '../../browser-fast/patchright-runtime.mjs';
import { exportLinuxCookiesOffline, handoffProfile } from '../session-handoff.mjs';
import { isWindowsInteropError, readWindowsProfileEndpoint } from '../windows-chrome-runtime.mjs';

const execFileAsync = promisify(execFile);
const DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN_PAGE_WATCH = path.resolve(DIR, '..', '..', 'browser-fast', 'windows-page-watch.cjs');
const WIN_HANDOFF = path.resolve(DIR, '..', 'windows-handoff.cjs');

// Lightweight RFC 6455 WebSocket + HTTP CDP mock server supporting /json/version, /json/list,
// Browser.close, Storage.getCookies, Network.setCookie, Target.*, Page.*, and Runtime.evaluate.
async function startMockCdpServer(profileDir, { initialCookies = [], initialUrl = 'https://example.test/page', title = 'Mock Page', evalImpl } = {}) {
  const cookies = [...initialCookies];
  const pages = [{ id: 'TAB-1', url: initialUrl, title, active: true }];
  const wsBrowserPath = '/devtools/browser/mock';
  const sockets = new Set();

  const sendFrame = (socket, obj) => {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, payload.length]);
    } else {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    }
    socket.write(Buffer.concat([header, payload]));
  };

  let closed = false;
  const server = http.createServer((req, res) => {
    const port = server.address().port;
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        Browser: 'Mock/159',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}${wsBrowserPath}`
      }));
      return;
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(pages.map(p => ({
        id: p.id,
        type: 'page',
        title: p.title,
        url: p.url,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${p.id}`
      }))));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const closeAll = async () => {
    if (closed) return;
    closed = true;
    for (const s of sockets) s.destroy();
    await new Promise(resolve => server.close(resolve));
  };

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const need = offset + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        let payload = buf.subarray(offset + (masked ? 4 : 0), need);
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        }
        buf = buf.subarray(need);
        if (opcode === 8) {
          socket.end();
          return;
        }
        if (opcode !== 1) continue;
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
        const reply = result => sendFrame(socket, { id: msg.id, result });
        const { method, params = {} } = msg;
        if (method === 'Browser.close') {
          reply({});
          setTimeout(() => { void closeAll(); }, 10);
        } else if (method === 'Storage.getCookies') {
          reply({ cookies });
        } else if (method === 'Network.enable' || method === 'Page.enable') {
          reply({});
        } else if (method === 'Network.setCookie') {
          cookies.push(params);
          reply({ success: true });
        } else if (method === 'Target.getTargets') {
          reply({ targetInfos: pages.map(p => ({ targetId: p.id, type: 'page', url: p.url, title: p.title })) });
        } else if (method === 'Target.createTarget') {
          const id = `TAB-${pages.length + 1}`;
          pages.push({ id, url: params.url || 'about:blank', title: '', active: false });
          reply({ targetId: id });
        } else if (method === 'Target.closeTarget') {
          const index = pages.findIndex(p => p.id === params.targetId);
          if (index >= 0) pages.splice(index, 1);
          reply({ success: index >= 0 });
        } else if (method === 'Target.attachToTarget') {
          reply({ sessionId: params.targetId });
        } else if (method === 'Page.navigate') {
          const page = pages.find(p => p.id === msg.sessionId);
          if (page) page.url = params.url;
          reply({ frameId: 'F-1' });
        } else if (method === 'Page.getFrameTree') {
          reply({ frameTree: { frame: { id: 'F-1', url: pages[0]?.url || 'about:blank' } } });
        } else if (method === 'Page.createIsolatedWorld') {
          reply({ executionContextId: 42 });
        } else if (method === 'Runtime.evaluate') {
          if (evalImpl) {
            Promise.resolve(evalImpl(params)).then(r => reply(r));
          } else {
            reply({ result: { type: 'object', value: { active: true, title: pages[0]?.title || '' } } });
          }
        } else {
          reply({});
        }
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const browserUrl = `http://127.0.0.1:${port}`;
  const wsEndpoint = `ws://127.0.0.1:${port}${wsBrowserPath}`;
  if (profileDir) {
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(path.join(profileDir, 'DevToolsActivePort'), `${port}\n${wsBrowserPath}\n`, 'utf8');
  }
  return { port, browserUrl, wsEndpoint, cookies, pages, close: closeAll };
}

test('Linux Patchright and CloakBrowser share one profile root, reject conflicts, and swap cleanly', async t => {
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-linux-shared-'));
  const liveServers = [];
  t.after(async () => {
    for (const s of liveServers) await s.close().catch(() => {});
    await fs.rm(stateRoot, { recursive: true, force: true });
  });

  const makeMockContext = async (userDataDir) => {
    const srv = await startMockCdpServer(userDataDir);
    liveServers.push(srv);
    const ctx = new EventEmitter();
    let connected = true;
    ctx.browser = () => ({ isConnected: () => connected });
    ctx.pages = () => [];
    ctx.close = async () => {
      connected = false;
      await srv.close();
      ctx.emit('close');
    };
    return ctx;
  };

  const prRuntime = new ManagedPatchrightRuntime({
    stateRoot,
    launch: async (userDataDir) => makeMockContext(userDataDir),
    humanizeContext: () => {}
  });
  const cbRuntime = new ManagedCloakBrowserRuntime({
    stateRoot,
    launch: async ({ userDataDir }) => makeMockContext(userDataDir)
  });

  // 1. Launch Patchright on shared profile "work"
  const rPr = await prRuntime.ensure({
    browser: 'patchright',
    managed: true,
    profileName: 'work',
    profile: { headless: true, humanize: false, channel: 'chrome' }
  });
  assert.equal(rPr.userDataDir, path.join(stateRoot, 'profiles', 'work'));

  // 2. Starting CloakBrowser on the same open profile fails closed with LINUX_PROFILE_BACKEND_CONFLICT
  await assert.rejects(
    cbRuntime.ensure({
      browser: 'cloakbrowser',
      managed: true,
      profileName: 'work',
      profile: { headless: true, humanize: false }
    }),
    error => error?.code === 'LINUX_PROFILE_BACKEND_CONFLICT'
  );

  // 3. Explicit closeLinuxProfile shuts down Patchright cleanly via CDP and removes marker
  const closed = await closeLinuxProfile('work', { stateRoot });
  assert.equal(closed.closed, true);
  assert.equal(closed.previousBackend, 'patchright');

  // 4. Now CloakBrowser starts cleanly on the exact same profile directory
  const rCb = await cbRuntime.ensure({
    browser: 'cloakbrowser',
    managed: true,
    profileName: 'work',
    profile: { headless: true, humanize: false }
  });
  assert.equal(rCb.userDataDir, rPr.userDataDir);
  assert.notEqual(rCb.port, rPr.port);

  await prRuntime.close();
  await cbRuntime.close();
});

test('windows-page-watch.cjs executes inventory, health, and watch over loopback CDP', async t => {
  const srv = await startMockCdpServer(null, {
    initialUrl: 'https://chatgpt.com/dots/demo',
    title: 'Dot',
    evalImpl: (params) => {
      const expr = params.expression || '';
      if (expr.includes('document.hasFocus')) {
        return { result: { type: 'object', value: { active: true, title: 'Dot' } } };
      }
      if (expr.includes('authGate')) {
        return { result: { type: 'object', value: { url: 'https://chatgpt.com/dots/demo', title: 'Dot', authGate: null, ready: true } } };
      }
      if (expr.includes('observeDocumentFn') || expr.includes('MutationObserver')) {
        return { result: { type: 'object', value: { matched: true, timed_out: false, data: 'wake-1', truncated: false } } };
      }
      if (expr.includes('throw_probe')) {
        return { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: secret-expr-detail' } } };
      }
      if (expr.includes('board_eval')) {
        return { result: { type: 'object', value: { state: 'READY', size: expr.length } } };
      }
      return { result: { type: 'object', value: {} } };
    }
  });
  t.after(() => srv.close());

  const runProbe = async (mode, payload = {}) => {
    const { stdout } = await execFileAsync(process.execPath, [WIN_PAGE_WATCH, mode, srv.browserUrl, JSON.stringify(payload)], { timeout: 10000 });
    return JSON.parse(stdout);
  };

  const inv = await runProbe('inventory');
  assert.equal(inv.ok, true);
  assert.equal(inv.result.tabs.length, 1);
  assert.equal(inv.result.tabs[0].targetId, 'TAB-1');
  assert.equal(inv.result.tabs[0].active, true);
  assert.equal(inv.result.tabs[0].title, 'Dot');

  const health = await runProbe('health', { tab: 'TAB-1' });
  assert.equal(health.ok, true);
  assert.equal(health.result.ready, true);
  assert.equal(health.result.authGate, null);

  const missing = await runProbe('health', { tab: 'NO-SUCH-TAB' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'BROWSER_FAST_TAB_NOT_FOUND');

  const matched = await runProbe('watch', {
    tab: 'TAB-1',
    options: { selector: 'html[data-wake]', state: 'attached', extract_attr: 'data-wake', max_bytes: 256, timeout_ms: 2000 }
  });
  assert.equal(matched.ok, true);
  assert.deepEqual(matched.result, { matched: true, timed_out: false, data: 'wake-1', truncated: false });

  const urlMatch = await runProbe('watch', {
    tab: 'TAB-1',
    options: { url: '/dots/demo', timeout_ms: 2000 }
  });
  assert.equal(urlMatch.ok, true);
  assert.deepEqual(urlMatch.result, { matched: true, timed_out: false });

  // Direct CDP eval via stdin handles large (>32 KiB) expressions without argv overflow or focus requirement.
  const runStdinProbe = (mode, payload) => new Promise((resolve, reject) => {
    const proc = execFile(process.execPath, [WIN_PAGE_WATCH, mode, srv.browserUrl, '-'], { timeout: 10000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(JSON.parse(stdout));
    });
    proc.stdin.end(JSON.stringify(payload) + '\n');
  });
  const largeExpr = '/* board_eval ' + 'x'.repeat(36000) + ' */';
  const ev = await runStdinProbe('eval', { tab: 'TAB-1', expression: largeExpr });
  assert.equal(ev.ok, true);
  assert.equal(ev.result.origin, 'https://chatgpt.com/dots/demo');
  assert.equal(ev.result.result.state, 'READY');
  assert.equal(ev.result.result.size, largeExpr.length);

  const evErr = await runStdinProbe('eval', { tab: 'TAB-1', expression: 'throw_probe()' });
  assert.equal(evErr.ok, false);
  assert.equal(evErr.code, 'BROWSER_FAST_INSPECT_FAILED');
  assert.equal(evErr.message.includes('secret-expr-detail'), false);

  const evMissing = await runStdinProbe('eval', { tab: 'NO-SUCH-TAB', expression: '1+1' });
  assert.equal(evMissing.ok, false);
  assert.equal(evMissing.code, 'BROWSER_FAST_TAB_NOT_FOUND');

  // WSL interop failure during Windows endpoint probe surfaces WINDOWS_INTEROP_FAILED instead of looking like a missing tab.
  assert.equal(isWindowsInteropError('UtilAcceptVsock:281: accept4 failed 110'), true);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-interop-'));
  const localAppData = path.join(root, 'AppData', 'Local');
  const prof = path.join(localAppData, 'mcp-dev-bridge', 'cloakbrowser', 'profiles', 'dot2');
  await fs.mkdir(prof, { recursive: true });
  await fs.writeFile(path.join(prof, 'DevToolsActivePort'), '61234\n/devtools/browser/abc\n', 'utf8');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(
    readWindowsProfileEndpoint({
      profile: 'dot2',
      backend: 'patchright',
      processRunner: async (cmd, args) => {
        if (cmd.endsWith('cmd.exe') && args.includes('%LOCALAPPDATA%')) return { code: 0, stdout: 'C:\\Users\\Hamza\\AppData\\Local', stderr: '' };
        if (cmd.endsWith('cmd.exe') && args.includes('node')) return { code: 0, stdout: 'C:\\Program Files\\nodejs\\node.exe', stderr: '' };
        if (cmd === 'wslpath' && args[1] === 'C:\\Users\\Hamza\\AppData\\Local') return { code: 0, stdout: localAppData, stderr: '' };
        if (cmd === 'wslpath') return { code: 0, stdout: '/mnt/c/Program Files/nodejs/node.exe', stderr: '' };
        return { code: 1, stdout: '', stderr: '<3>WSL (123) ERROR: UtilAcceptVsock:281: accept4 failed 110' };
      }
    }),
    error => error?.code === 'WINDOWS_INTEROP_FAILED'
  );
});

test('exportLinuxCookiesOffline decrypts Chromium v24 v10 cookies and handoffProfile transfers both directions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-handoff-test-'));
  const linuxStateRoot = path.join(root, 'linux-state');
  const linuxProfileDir = path.join(linuxStateRoot, 'profiles', 'dot');
  const winLocalAppData = path.join(root, 'win-home', 'AppData', 'Local');
  const winProfileDir = path.join(winLocalAppData, 'mcp-dev-bridge', 'cloakbrowser', 'profiles', 'dot');
  await fs.mkdir(path.join(linuxProfileDir, 'Default'), { recursive: true });
  await fs.mkdir(winLocalAppData, { recursive: true });
  await fs.writeFile(path.join(linuxProfileDir, '.cloakbrowser-seed'), '54321', 'utf8');

  // Create a genuine Chromium v24 SQLite Cookies DB with AES-128-CBC v10 + SHA-256 host-hash prefix.
  const dbPath = path.join(linuxProfileDir, 'Default', 'Cookies');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE meta (key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
    INSERT INTO meta (key, value) VALUES ('version', '24');
    CREATE TABLE cookies (
      host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
      path TEXT, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, expires_utc INTEGER
    );
  `);
  const key = crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
  const iv = Buffer.alloc(16, 0x20);
  const hostHash = crypto.createHash('sha256').update('.chatgpt.com').digest();
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const enc = Buffer.concat([
    Buffer.from('v10', 'ascii'),
    cipher.update(Buffer.concat([hostHash, Buffer.from('tok-secret-123', 'utf8')])),
    cipher.final()
  ]);
  db.prepare(`
    INSERT INTO cookies (host_key, name, value, encrypted_value, path, is_secure, is_httponly, samesite, expires_utc)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('.chatgpt.com', '__Secure-session', '', enc, '/', 1, 1, 1, 13457552567000000n);
  db.close();

  const winServer = await startMockCdpServer(winProfileDir, {
    initialUrl: 'https://chatgpt.com/dots/test',
    evalImpl: (params) => {
      if ((params.expression || '').includes('localStorage.length')) {
        return { result: { type: 'object', value: { origin: 'https://chatgpt.com', items: { theme: 'dark' } } } };
      }
      return { result: { type: 'boolean', value: true } };
    }
  });
  const linuxServer = await startMockCdpServer(null, {
    initialUrl: 'about:blank',
    evalImpl: () => ({ result: { type: 'boolean', value: true } })
  });

  t.after(async () => {
    await winServer.close().catch(() => {});
    await linuxServer.close().catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });

  // 1. Direct offline decryption check
  const exported = await exportLinuxCookiesOffline(linuxProfileDir);
  assert.equal(exported.source, 'offline-sqlite');
  assert.equal(exported.cookies.length, 1);
  assert.equal(exported.cookies[0].name, '__Secure-session');
  assert.equal(exported.cookies[0].value, 'tok-secret-123');
  assert.equal(exported.cookies[0].sameSite, 'Lax');
  assert.equal(exported.cookies[0].httpOnly, true);
  assert.equal(exported.cookies[0].secure, true);

  // Mock Windows processRunner that delegates windows-handoff.cjs directly to current Node!
  let launches = false;
  let closes = 0;
  const mockWinProcess = async (cmd, args, opts = {}) => {
    if (cmd.endsWith('cmd.exe') && args.includes('%LOCALAPPDATA%')) return { code: 0, stdout: 'C:\\Users\\Hamza\\AppData\\Local', stderr: '' };
    if (cmd.endsWith('cmd.exe') && args.includes('node')) return { code: 0, stdout: 'C:\\Program Files\\nodejs\\node.exe', stderr: '' };
    if (cmd === 'wslpath' && args[1] === 'C:\\Users\\Hamza\\AppData\\Local') return { code: 0, stdout: winLocalAppData, stderr: '' };
    if (cmd === 'wslpath') return { code: 0, stdout: process.execPath, stderr: '' };
    const helper = args[0] || '';
    if (helper.endsWith('windows-patchright.cjs') || helper.endsWith('windows-cloakbrowser.cjs')) {
      if (JSON.parse(args[4]).closeOnly) {
        closes++;
        throw new Error('injected cleanup failure');
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          port: winServer.port,
          browserUrl: winServer.browserUrl,
          wsEndpoint: winServer.wsEndpoint,
          profileDir: winProfileDir,
          backend: helper.endsWith('windows-patchright.cjs') ? 'patchright' : 'cloakbrowser',
          launched: launches
        }),
        stderr: ''
      };
    }
    if (helper.endsWith('windows-handoff.cjs')) {
      // Run real windows-handoff.cjs with stdin piped
      const child = await new Promise((resolve, reject) => {
        const proc = execFile(process.execPath, [WIN_HANDOFF, ...args.slice(1)], { timeout: 10000 }, (err, stdout, stderr) => {
          if (err) reject(err);
          else resolve({ code: 0, stdout: stdout.trim(), stderr: stderr.trim() });
        });
        if (opts.input !== undefined) proc.stdin.end(opts.input);
        else proc.stdin.end();
      });
      return child;
    }
    if (args[0] === '-e') {
      // Health probe from readWindowsProfileEndpoint
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected mockWinProcess call: ${cmd} ${args.join(' ')}`);
  };

  // 2. Linux (offline SQLite) -> Windows (live mock CDP via real windows-handoff.cjs)
  const toWin = await handoffProfile({
    profile: 'dot',
    to: 'windows',
    backend: 'patchright',
    url: 'https://chatgpt.com/dots/test',
    linuxStateRoot,
    processRunner: mockWinProcess
  });
  assert.equal(toWin.ok, true);
  assert.equal(toWin.exportSource, 'offline-sqlite');
  assert.equal(toWin.cookiesInjected, 1);
  assert.equal(toWin.seedCopied, true);
  assert.equal(await fs.readFile(path.join(winProfileDir, '.cloakbrowser-seed'), 'utf8'), '54321');
  assert.equal(winServer.cookies.some(c => c.name === '__Secure-session' && c.value === 'tok-secret-123'), true);

  // 3. Windows (live mock CDP via real windows-handoff.cjs) -> Linux (live mock CDP)
  const toLinux = await handoffProfile({
    profile: 'dot',
    to: 'linux',
    backend: 'patchright',
    linuxStateRoot,
    processRunner: mockWinProcess,
    startLinuxDestination: async () => {
      await fs.writeFile(
        path.join(linuxProfileDir, 'DevToolsActivePort'),
        `${linuxServer.port}\n/devtools/browser/mock\n`,
        'utf8'
      );
    }
  });
  assert.equal(toLinux.ok, true);
  assert.equal(toLinux.exportSource, 'windows-live-cdp');
  assert.equal(toLinux.cookiesInjected, 1);
  assert.equal(toLinux.localStorageOrigins, 1);
  assert.equal(linuxServer.cookies.some(c => c.name === '__Secure-session' && c.value === 'tok-secret-123'), true);

  assert.notEqual(toWin.activeTab, 'TAB-1');
  assert.notEqual(toLinux.activeTab, 'TAB-1');
  assert.equal(linuxServer.pages[0].url, 'about:blank');

  await fs.rm(path.join(winProfileDir, 'DevToolsActivePort'));
  const options = { profile: 'dot', to: 'linux', linuxStateRoot,
    processRunner: mockWinProcess, startLinuxDestination: async () => {} };
  const reused = await handoffProfile(options);
  assert.equal(reused.sourceClosed, false);
  assert.equal(closes, 0);
  launches = true;
  await assert.rejects(handoffProfile(options), /injected cleanup failure/);
  assert.equal(closes, 1);
});

test('a live Linux lock survives an expired age threshold', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-old-lock-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lock = path.join(root, '.wh-profile.lock');
  await fs.mkdir(lock);
  const file = path.join(lock, 'owner.json');
  const owner = JSON.stringify({ pid: process.pid, startedAt: Date.now() - 300000 });
  await fs.writeFile(file, owner);
  let now = Date.now();
  t.mock.method(Date, 'now', () => (now += 7000));
  await assert.rejects(acquireLinuxProfileLock(root, 'patchright'), { code: 'LINUX_PROFILE_LOCK_TIMEOUT' });
  assert.equal(await fs.readFile(file, 'utf8'), owner);
});

test('stale CDP identity cannot close another browser on a reused port', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-stale-port-'));
  const server = await startMockCdpServer(null);
  t.after(async () => {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(root, 'DevToolsActivePort'), server.port + '\n/devtools/browser/old\n');
  assert.equal(await readCloakBrowserEndpoint(root), null);
  for (const backend of ['patchright', 'cloakbrowser']) {
    const { stdout } = await execFileAsync(process.execPath, [
      path.resolve(DIR, '..', 'windows-' + backend + '.cjs'), root, root, '1000', '{"closeOnly":true}'
    ]);
    assert.equal(JSON.parse(stdout).closed, false);
  }
  assert.equal((await fetch(server.browserUrl + '/json/version')).ok, true);
});

test('CloakBrowser first use adopts legacy Patchright data before launch', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-legacy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const legacy = path.join(root, 'mcp-dev-bridge/patchright/profiles/work');
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, 'sentinel'), 'existing');
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import { ManagedCloakBrowserRuntime } from './cloakbrowser-runtime.mjs';
    import fs from 'node:fs/promises';
    const runtime = new ManagedCloakBrowserRuntime({launch: async ({userDataDir}) => {
      console.log(await fs.readFile(userDataDir + '/sentinel', 'utf8'));
      throw new Error('stop before launch');
    }});
    await runtime.ensure({browser:'cloakbrowser', managed:true, profileName:'work', profile:{}}).catch(() => {});
  `], { cwd: path.resolve(DIR, '../../browser-fast'), env: { ...process.env, XDG_STATE_HOME: root } });
  assert.equal(stdout.trim(), 'existing');
  assert.equal(await fs.readFile(path.join(root, 'mcp-dev-bridge/cloakbrowser/profiles/work/sentinel'), 'utf8'), 'existing');
});

test('invalid Linux destination fails before Windows handoff starts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-preflight-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = path.join(root, '.config/mcp-dev-bridge');
  await fs.mkdir(config, { recursive: true });
  await fs.mkdir(path.join(root, 'browser'));
  await fs.symlink(path.resolve(DIR, '../../browser-fast'), path.join(root, 'browser-fast'));
  await fs.writeFile(path.join(root, 'browser/session-handoff.mjs'),
    'export function handoffProfile(){ throw Error("source touched") }');
  await fs.writeFile(path.join(config, 'browser-fast.json'), JSON.stringify({
    version: 2, linux: { browser: 'chrome' }, patchright: { profiles: { work: { proxy: {} } } }
  }));
  await assert.rejects(execFileAsync(process.execPath, [
    path.resolve(DIR, '../../../scripts/wh-browser.cjs'), 'handoff', 'work', 'linux', '--backend', 'patchright', '--close-source'
  ], { env: { ...process.env, HOME: root, WH_PROVIDERS: root } }), /proxy.server is required/);
});

test('a pinned Windows endpoint reuses one helper, recovers its loss and cancels cleanly', {timeout:15000}, async t => {
  const { AgentBrowserRunner } = await import('../../browser-fast/server.mjs');
  const srv = await startMockCdpServer(null, {
    initialUrl:'https://example.org', title:'example',
    evalImpl: () => ({result:{type:'object',value:{ready:true}}})
  });
  const runner = new AgentBrowserRunner();
  t.after(async () => { await runner.close(); await srv.close(); });
  const selection = {browserBackend:'chrome',browserProfile:'test'};
  runner.windowsEndpoints.set(JSON.stringify(Object.values(selection)), {
    browserUrl:srv.browserUrl, nodeExecutable:process.execPath, windowsPageWatchHelper:WIN_PAGE_WATCH
  });
  const probe = (mode,signal) => runner.windowsReadOnlyProbe(selection,mode,{tab:'TAB-1',expression:'true'},signal);
  assert.equal((await probe('health')).ready,true);
  const child = runner.idleProbe?.child;
  assert.ok(child?.pid);
  assert.equal((await probe('eval')).result.ready,true);
  assert.equal(runner.idleProbe.child,child);
  await new Promise(resolve => { child.once('close',resolve); child.kill(); });
  assert.equal((await probe('health')).ready,true);
  assert.notEqual(runner.idleProbe.child,child);
  const abort = new AbortController();
  const pending = probe('health',abort.signal);
  abort.abort();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal((await probe('health')).ready,true);
});

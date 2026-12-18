const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const PATCHRIGHT_VERSION = '1.66.0';
const IGNORE_DEFAULT_ARGS = ['--enable-automation', '--enable-unsafe-swiftshader'];
const SESSION_MARKER = '.wh-browser-session.json';
const PROFILE_LOCK_DIR = '.wh-profile.lock';
const SWAP_CLOSE_TIMEOUT_MS = 10000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function acquireProfileLock(profileDir, backend, waitMs) {
  const lockDir = path.join(profileDir, PROFILE_LOCK_DIR);
  const ownerFile = path.join(lockDir, 'owner.json');
  const deadline = Date.now() + Math.max(waitMs, 30000);

  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      const owner = { pid: process.pid, backend, startedAt: Date.now() };
      try {
        fs.writeFileSync(ownerFile, JSON.stringify(owner) + '\n', 'utf8');
      } catch (error) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        throw error;
      }
      return () => {
        try {
          const current = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
          if (current?.pid && current.pid !== process.pid) return;
        } catch {}
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const info = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
        // Package installation can outlast the waiter's deadline.
        stale = !pidAlive(info?.pid);
      } catch {
        try {
          const stat = fs.statSync(lockDir);
          if (Date.now() - stat.mtimeMs > 2000) stale = true;
        } catch {
          continue;
        }
      }
      if (stale) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
        continue;
      }
      await sleep(50);
    }
  }
  throw new Error(`WINDOWS_PROFILE_LOCK_TIMEOUT: timed out waiting for profile lock on ${profileDir}`);
}

function readEndpoint(activePortFile) {
  try {
    const [rawPort, websocketPath] = fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/);
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !(websocketPath || '').startsWith('/devtools/browser/')) return null;
    return {
      port,
      browserUrl: `http://127.0.0.1:${port}`,
      wsEndpoint: `ws://127.0.0.1:${port}${websocketPath}`
    };
  } catch {
    return null;
  }
}

function probe(endpoint) {
  return new Promise(resolve => {
    const request = http.get(`${endpoint.browserUrl}/json/version`, { timeout: 750 }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => {
        if (response.statusCode !== 200) return resolve(null);
        try {
          const value = JSON.parse(body);
          resolve(value.webSocketDebuggerUrl === endpoint.wsEndpoint ? value : null);
        } catch {
          resolve(null);
        }
      });
    });
    request.once('timeout', () => { request.destroy(); resolve(null); });
    request.once('error', () => resolve(null));
  });
}

async function currentEndpoint(activePortFile) {
  const endpoint = readEndpoint(activePortFile);
  if (!endpoint) return null;
  const version = await probe(endpoint);
  return version ? { ...endpoint, version } : null;
}

function readSessionMarker(profileDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(profileDir, SESSION_MARKER), 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return null;
}

function writeSessionMarker(profileDir, marker) {
  const file = path.join(profileDir, SESSION_MARKER);
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(marker, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function removeSessionMarker(profileDir) {
  try { fs.rmSync(path.join(profileDir, SESSION_MARKER), { force: true }); } catch {}
}

function sendBrowserClose(wsEndpoint) {
  return new Promise(resolve => {
    if (typeof WebSocket !== 'function') return resolve(false);
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(ok);
    };
    const ws = new WebSocket(wsEndpoint);
    const timer = setTimeout(() => done(false), 3000);
    ws.addEventListener('open', () => {
      try {
        ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      } catch {
        done(false);
      }
    });
    ws.addEventListener('message', () => done(true));
    ws.addEventListener('close', () => done(true));
    ws.addEventListener('error', () => done(false));
  });
}

async function closeRunningBrowser(profileDir, activePortFile, existing) {
  await sendBrowserClose(existing.wsEndpoint);
  const deadline = Date.now() + SWAP_CLOSE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const stillUp = await probe(existing);
    if (!stillUp) {
      await sleep(400);
      try { fs.rmSync(activePortFile, { force: true }); } catch {}
      removeSessionMarker(profileDir);
      return;
    }
    await sleep(150);
  }
  throw new Error(`WINDOWS_PROFILE_CLOSE_TIMEOUT: previous browser on ${profileDir} (port ${existing.port}) did not close within ${SWAP_CLOSE_TIMEOUT_MS}ms`);
}

async function terminateChild(child, exited) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    // Terminating the parent first prevents taskkill from finding detached descendants.
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', timeout: 5000, windowsHide: true
      });
    } catch (error) {
      if (pidAlive(child.pid)) {
        child.kill('SIGKILL');
        await exited;
        throw error;
      }
    }
  } else {
    // Both launchers create a detached process group.
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  await exited;
}

function buildLaunchOptions(options = {}) {
  const {
    headless = false,
    channel,
    executablePath,
    proxy,
    locale,
    timezone,
    extensions,
    stealthArgs = true
  } = options;

  const args = [];
  if (stealthArgs !== false) {
    args.push('--disable-blink-features=AutomationControlled');
    args.push('--ignore-gpu-blocklist');
    if (!headless) args.push('--start-maximized');
  }
  if (locale) args.push(`--lang=${locale}`);
  if (Array.isArray(extensions) && extensions.length > 0) {
    const joined = extensions.map(ext => path.resolve(ext)).join(',');
    args.push(`--load-extension=${joined}`, `--disable-extensions-except=${joined}`);
  }
  args.push(
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check'
  );

  return {
    headless,
    viewport: null,
    ignoreDefaultArgs: [...IGNORE_DEFAULT_ARGS],
    ...(executablePath ? { executablePath } : { channel: channel ?? 'chrome' }),
    ...(proxy === undefined ? {} : { proxy: typeof proxy === 'string' ? { server: proxy } : proxy }),
    ...(timezone ? { env: { ...process.env, TZ: timezone } } : {}),
    args
  };
}

function ensurePatchrightPackage(runtimeDir) {
  const pkgFile = path.join(runtimeDir, 'node_modules', 'patchright', 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    if (pkg.version === PATCHRIGHT_VERSION) return;
  } catch {}
  fs.mkdirSync(runtimeDir, { recursive: true });
  const npmCmd = process.env.ComSpec || 'cmd.exe';
  execFileSync(npmCmd, [
    '/d', '/c', 'npm', 'install', '--no-save', '--ignore-scripts', '--prefix', runtimeDir, `patchright@${PATCHRIGHT_VERSION}`
  ], {
    cwd: runtimeDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180000
  });
}

async function serveMode(runtimeDir, profileDir, rawOptionsJson, errFile, readyFile) {
  const options = rawOptionsJson ? JSON.parse(rawOptionsJson) : {};
  let context;
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void context?.close().catch(() => {}).finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  try {
    const entry = path.join(runtimeDir, 'node_modules', 'patchright', 'index.mjs');
    const { chromium } = await import(pathToFileURL(entry).href);
    const launchOptions = buildLaunchOptions(options);
    context = await chromium.launchPersistentContext(profileDir, launchOptions);
    if (shuttingDown) {
      await context.close().catch(() => {});
      process.exit(0);
    }
    const tmpReady = `${readyFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmpReady, JSON.stringify({ pid: process.pid }) + '\n', 'utf8');
    fs.renameSync(tmpReady, readyFile);
    context.on('close', () => {
      const marker = readSessionMarker(profileDir);
      if (marker?.hostPid === process.pid) removeSessionMarker(profileDir);
      process.exit(0);
    });
  } catch (error) {
    try {
      fs.writeFileSync(errFile, `${error instanceof Error ? error.message : String(error)}\n`, 'utf8');
    } catch {}
    process.exit(1);
  }
}

async function main() {
  if (process.argv[2] === '--serve') {
    const [, , , runtimeDir, profileDir, rawOptionsJson, errFile, readyFile] = process.argv;
    await serveMode(runtimeDir, profileDir, rawOptionsJson, errFile, readyFile);
    return;
  }

  const [runtimeDir, profileDir, rawTimeoutMs, rawOptionsJson] = process.argv.slice(2);
  const timeoutMs = Number(rawTimeoutMs || 30000);
  const options = rawOptionsJson ? JSON.parse(rawOptionsJson) : {};
  const activePortFile = path.join(profileDir, 'DevToolsActivePort');

  if (!runtimeDir || !path.isAbsolute(runtimeDir)) throw new Error('runtime directory must be an absolute path');
  if (!profileDir || !path.isAbsolute(profileDir)) throw new Error('profile directory must be an absolute path');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 180000) throw new Error('invalid startup timeout');

  fs.mkdirSync(profileDir, { recursive: true });
  const releaseLock = await acquireProfileLock(profileDir, 'patchright', timeoutMs);

  try {
    const existing = await currentEndpoint(activePortFile);
    if (existing) {
      const marker = readSessionMarker(profileDir);
      const owner = marker?.port === existing.port ? marker.backend : 'unknown';
      if (options.closeOnly === true) {
        if (options.expectedEndpoint && existing.wsEndpoint !== options.expectedEndpoint) {
          throw new Error('Windows profile owner changed before close');
        }
        await closeRunningBrowser(profileDir, activePortFile, existing);
        return { profileDir, closed: true, previousBackend: owner };
      }
      if (owner === 'patchright') {
        return {
          port: existing.port,
          browserUrl: existing.browserUrl,
          wsEndpoint: existing.wsEndpoint,
          profileDir,
          backend: 'patchright',
          launched: false
        };
      }
      if (options.swap === true) {
        await closeRunningBrowser(profileDir, activePortFile, existing);
      } else {
        throw new Error(
          `WINDOWS_PROFILE_BACKEND_CONFLICT: Windows profile ${path.basename(profileDir)} is currently open in ${owner} (port ${existing.port}); close it or pass --swap to switch cleanly to patchright`
        );
      }
    } else if (options.closeOnly === true) {
      removeSessionMarker(profileDir);
      return { profileDir, closed: false, previousBackend: null };
    }

    try { fs.rmSync(activePortFile, { force: true }); } catch {}
    removeSessionMarker(profileDir);
    ensurePatchrightPackage(runtimeDir);

    const errFile = path.join(profileDir, `.wh-patchright-err.${process.pid}.txt`);
    const readyFile = path.join(profileDir, `.wh-patchright-ready.${process.pid}.json`);
    try { fs.rmSync(errFile, { force: true }); } catch {}
    try { fs.rmSync(readyFile, { force: true }); } catch {}

    const child = spawn(process.execPath, [
      __filename,
      '--serve',
      runtimeDir,
      profileDir,
      JSON.stringify({ ...options, swap: undefined, closeOnly: undefined }),
      errFile,
      readyFile
    ], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });

    let childExited = false;
    let exitInfo = '';
    const exited = new Promise(resolve => {
      child.once('exit', (code, signal) => {
        childExited = true;
        exitInfo = `code=${code ?? 'null'}, signal=${signal ?? 'null'}`;
        resolve();
      });
    });

    const deadline = Date.now() + timeoutMs;
    let launched = false;
    try {
      while (Date.now() < deadline) {
        if (fs.existsSync(errFile)) {
          const message = fs.readFileSync(errFile, 'utf8').trim();
          throw new Error(`Windows Patchright failed to start: ${message || 'unknown launch error'}`);
        }
        if (childExited) {
          throw new Error(`Windows Patchright worker exited before becoming ready (${exitInfo})`);
        }
        if (fs.existsSync(readyFile)) {
          let ready = null;
          try { ready = JSON.parse(fs.readFileSync(readyFile, 'utf8')); } catch {}
          if (ready?.pid === child.pid) {
            const endpoint = await currentEndpoint(activePortFile);
            if (endpoint && !childExited) {
              writeSessionMarker(profileDir, {
                backend: 'patchright',
                port: endpoint.port,
                wsEndpoint: endpoint.wsEndpoint,
                hostPid: child.pid,
                startedAt: new Date().toISOString()
              });
              launched = true;
              child.unref();
              return {
                port: endpoint.port,
                browserUrl: endpoint.browserUrl,
                wsEndpoint: endpoint.wsEndpoint,
                profileDir,
                backend: 'patchright',
                launched: true
              };
            }
          }
        }
        await sleep(100);
      }
      throw new Error(`Windows Patchright did not publish a healthy DevToolsActivePort within ${timeoutMs}ms`);
    } finally {
      try { fs.rmSync(errFile, { force: true }); } catch {}
      try { fs.rmSync(readyFile, { force: true }); } catch {}
      if (!launched) {
        await terminateChild(child, exited);
        const stray = await currentEndpoint(activePortFile);
        if (stray) {
          await closeRunningBrowser(profileDir, activePortFile, stray).catch(() => {});
        } else {
          try { fs.rmSync(activePortFile, { force: true }); } catch {}
          removeSessionMarker(profileDir);
        }
      }
    }
  } finally {
    releaseLock();
  }
}

if (process.argv[2] === '--serve') {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
} else {
  main().then(
    result => process.stdout.write(JSON.stringify(result)),
    error => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  );
}

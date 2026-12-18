const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const [runtimeDir, profileDir, rawTimeoutMs, rawOptionsJson] = process.argv.slice(2);
const timeoutMs = Number(rawTimeoutMs || 30000);
const options = rawOptionsJson ? JSON.parse(rawOptionsJson) : {};
const activePortFile = path.join(profileDir, 'DevToolsActivePort');
const CLOAKBROWSER_VERSION = '0.7.3';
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

async function acquireProfileLock(backend, waitMs) {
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

function readEndpoint() {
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

async function currentEndpoint() {
  const endpoint = readEndpoint();
  if (!endpoint) return null;
  const version = await probe(endpoint);
  return version ? { ...endpoint, version } : null;
}

function readSessionMarker() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(profileDir, SESSION_MARKER), 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return null;
}

function writeSessionMarker(marker) {
  const file = path.join(profileDir, SESSION_MARKER);
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(marker, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function removeSessionMarker() {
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

async function closeRunningBrowser(existing) {
  await sendBrowserClose(existing.wsEndpoint);
  const deadline = Date.now() + SWAP_CLOSE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const stillUp = await probe(existing);
    if (!stillUp) {
      await sleep(400);
      try { fs.rmSync(activePortFile, { force: true }); } catch {}
      removeSessionMarker();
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

function ensureCloakBrowserPackage() {
  const pkgFile = path.join(runtimeDir, 'node_modules', 'cloakbrowser', 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    if (pkg.version === CLOAKBROWSER_VERSION) return;
  } catch {}
  fs.mkdirSync(runtimeDir, { recursive: true });
  const npmCmd = process.env.ComSpec || 'cmd.exe';
  execFileSync(npmCmd, ['/d', '/c', 'npm', 'install', '--no-save', '--prefix', runtimeDir, `cloakbrowser@${CLOAKBROWSER_VERSION}`], {
    cwd: runtimeDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180000
  });
}

async function main() {
  if (!runtimeDir || !path.isAbsolute(runtimeDir)) throw new Error('runtime directory must be an absolute path');
  if (!profileDir || !path.isAbsolute(profileDir)) throw new Error('profile directory must be an absolute path');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 180000) throw new Error('invalid startup timeout');

  fs.mkdirSync(profileDir, { recursive: true });
  const releaseLock = await acquireProfileLock('cloakbrowser', timeoutMs);

  try {
    const existing = await currentEndpoint();
    if (existing) {
      const marker = readSessionMarker();
      const owner = marker?.port === existing.port ? marker.backend : (marker === null ? 'cloakbrowser' : 'unknown');
      if (options.closeOnly === true) {
        await closeRunningBrowser(existing);
        return { profileDir, closed: true, previousBackend: owner };
      }
      if (owner === 'cloakbrowser') {
        return {
          port: existing.port,
          browserUrl: existing.browserUrl,
          wsEndpoint: existing.wsEndpoint,
          profileDir,
          backend: 'cloakbrowser',
          launched: false
        };
      }
      if (options.swap === true) {
        await closeRunningBrowser(existing);
      } else {
        throw new Error(
          `WINDOWS_PROFILE_BACKEND_CONFLICT: Windows profile ${path.basename(profileDir)} is currently open in ${owner} (port ${existing.port}); close it or pass --swap to switch cleanly to cloakbrowser`
        );
      }
    } else if (options.closeOnly === true) {
      removeSessionMarker();
      return { profileDir, closed: false, previousBackend: null };
    }

    try { fs.rmSync(activePortFile, { force: true }); } catch {}
    removeSessionMarker();
    ensureCloakBrowserPackage();

    const distDir = path.join(runtimeDir, 'node_modules', 'cloakbrowser', 'dist');
    const { buildLaunchOptions } = await import(pathToFileURL(path.join(distDir, 'playwright.js')).href);
    const { persistentSeedArgs } = await import(pathToFileURL(path.join(distDir, 'profile-seed.js')).href);

    const launchOpts = await buildLaunchOptions({
      headless: options.headless ?? false,
      ...(options.proxy === undefined ? {} : { proxy: options.proxy }),
      ...(options.geoip === undefined ? {} : { geoip: options.geoip }),
      ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      ...(options.extensions === undefined ? {} : { extensionPaths: options.extensions }),
      args: [
        ...(options.fingerprint === undefined ? [] : [`--fingerprint=${options.fingerprint}`]),
        ...(options.platform === undefined ? [] : [`--fingerprint-platform=${options.platform}`]),
        '--test-type'
      ]
    });

    const seedArgs = persistentSeedArgs(profileDir, launchOpts.args);
    const proxyArgs = launchOpts.proxy?.server && !launchOpts.args.some(a => a.startsWith('--proxy-server='))
      ? [`--proxy-server=${launchOpts.proxy.server}`, ...(launchOpts.proxy.bypass ? [`--proxy-bypass-list=${launchOpts.proxy.bypass}`] : [])]
      : [];

    const finalArgs = [
      ...launchOpts.args,
      ...seedArgs,
      ...proxyArgs,
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank'
    ];

    const child = spawn(launchOpts.executablePath, finalArgs, {
      detached: true,
      stdio: 'ignore',
      env: launchOpts.env || process.env,
      windowsHide: options.headless === true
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
        if (childExited) {
          throw new Error(`Windows CloakBrowser exited before publishing DevToolsActivePort (${exitInfo})`);
        }
        const endpoint = await currentEndpoint();
        if (endpoint && !childExited) {
          writeSessionMarker({
            backend: 'cloakbrowser',
            port: endpoint.port,
            wsEndpoint: endpoint.wsEndpoint,
            pid: child.pid,
            startedAt: new Date().toISOString()
          });
          launched = true;
          child.unref();
          return {
            port: endpoint.port,
            browserUrl: endpoint.browserUrl,
            wsEndpoint: endpoint.wsEndpoint,
            profileDir,
            backend: 'cloakbrowser',
            launched: true,
            executable: launchOpts.executablePath
          };
        }
        await sleep(100);
      }

      throw new Error(`Windows CloakBrowser did not publish a healthy DevToolsActivePort within ${timeoutMs}ms`);
    } finally {
      if (!launched) {
        await terminateChild(child, exited);
        const stray = await currentEndpoint();
        if (stray) {
          await closeRunningBrowser(stray).catch(() => {});
        } else {
          try { fs.rmSync(activePortFile, { force: true }); } catch {}
          removeSessionMarker();
        }
      }
    }
  } finally {
    releaseLock();
  }
}

main().then(
  result => process.stdout.write(JSON.stringify(result)),
  error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
);

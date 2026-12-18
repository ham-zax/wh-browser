import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const STATE_BASE = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
export const DEFAULT_CLOAKBROWSER_STATE_ROOT = path.join(STATE_BASE, 'mcp-dev-bridge', 'cloakbrowser');
export const LEGACY_PATCHRIGHT_STATE_ROOT = path.join(STATE_BASE, 'mcp-dev-bridge', 'patchright');

async function exists(dir) {
  try {
    await fs.lstat(dir);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Run before any writer creates the shared directory, including seed copies.
export async function adoptLegacyProfile(stateRoot, profileName, readEndpoint) {
  if (stateRoot !== DEFAULT_CLOAKBROWSER_STATE_ROOT) return;
  const root = path.join(stateRoot, 'profiles');
  const dest = path.resolve(root, profileName);
  if (path.dirname(dest) !== path.resolve(root)) throw new Error('Invalid Linux profile name');
  const legacy = path.join(LEGACY_PATCHRIGHT_STATE_ROOT, 'profiles', profileName);
  if (await exists(dest) || !await exists(legacy)) return;
  if (await readEndpoint(legacy, { allowMissing: true })) {
    throw new Error(`Legacy Patchright profile ${profileName} is running; close it before switching`);
  }
  await fs.mkdir(root, { recursive: true });
  await fs.rename(legacy, dest);
}

export const SESSION_MARKER = '.wh-browser-session.json';
export const PROFILE_LOCK_DIR = '.wh-profile.lock';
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

export async function acquireLinuxProfileLock(profileDir, backend, waitMs = 30000) {
  const lockDir = path.join(profileDir, PROFILE_LOCK_DIR);
  const ownerFile = path.join(lockDir, 'owner.json');
  const deadline = Date.now() + Math.max(waitMs, 30000);

  while (Date.now() < deadline) {
    try {
      await fs.mkdir(lockDir);
      const owner = { pid: process.pid, backend, startedAt: Date.now() };
      try {
        await fs.writeFile(ownerFile, JSON.stringify(owner) + '\n', { encoding: 'utf8', mode: 0o600 });
      } catch (error) {
        await fs.rm(lockDir, { recursive: true, force: true });
        throw error;
      }
      return async () => {
        try {
          const current = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
          if (current?.pid && current.pid !== process.pid) return;
        } catch {}
        await fs.rm(lockDir, { recursive: true, force: true }).catch(() => {});
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const info = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
        stale = !pidAlive(info?.pid);
      } catch {
        try {
          const stat = await fs.stat(lockDir);
          if (Date.now() - stat.mtimeMs > 2000) stale = true;
        } catch {
          continue;
        }
      }
      if (stale) {
        await fs.rm(lockDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      await sleep(50);
    }
  }
  const err = new Error(`LINUX_PROFILE_LOCK_TIMEOUT: timed out waiting for profile lock on ${profileDir}`);
  err.code = 'LINUX_PROFILE_LOCK_TIMEOUT';
  throw err;
}

export async function readSessionMarker(profileDir) {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(profileDir, SESSION_MARKER), 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return null;
}

export async function writeSessionMarker(profileDir, marker) {
  const file = path.join(profileDir, SESSION_MARKER);
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmp, JSON.stringify(marker, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function removeSessionMarker(profileDir) {
  await fs.rm(path.join(profileDir, SESSION_MARKER), { force: true }).catch(() => {});
}

export function sendCdpBrowserClose(wsEndpoint) {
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

async function probeEndpoint(browserUrl) {
  try {
    const response = await fetch(`${browserUrl}/json/version`, { signal: AbortSignal.timeout(750) });
    if (!response.ok) return false;
    const version = await response.json();
    return typeof version.webSocketDebuggerUrl === 'string';
  } catch {
    return false;
  }
}

export async function closeLinuxProfileByEndpoint(profileDir, endpoint, { timeoutMs = SWAP_CLOSE_TIMEOUT_MS } = {}) {
  if (!endpoint?.wsEndpoint || !endpoint?.browserUrl) return false;
  await sendCdpBrowserClose(endpoint.wsEndpoint);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeEndpoint(endpoint.browserUrl))) {
      await sleep(400);
      await fs.rm(path.join(profileDir, 'DevToolsActivePort'), { force: true }).catch(() => {});
      await removeSessionMarker(profileDir);
      return true;
    }
    await sleep(150);
  }
  const err = new Error(`LINUX_PROFILE_CLOSE_TIMEOUT: browser on ${profileDir} (port ${endpoint.port}) did not close within ${timeoutMs}ms`);
  err.code = 'LINUX_PROFILE_CLOSE_TIMEOUT';
  throw err;
}

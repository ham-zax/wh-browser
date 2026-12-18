import fs from 'node:fs/promises';
import path from 'node:path';
import { launchPersistentContext } from 'cloakbrowser';
import {
  acquireLinuxProfileLock,
  adoptLegacyProfile,
  DEFAULT_CLOAKBROWSER_STATE_ROOT,
  closeLinuxProfileByEndpoint,
  readSessionMarker,
  removeSessionMarker,
  writeSessionMarker
} from './profile-session.mjs';

const STARTUP_TIMEOUT_MS = 30000;
export { DEFAULT_CLOAKBROWSER_STATE_ROOT };

function runtimeError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

export async function readCloakBrowserEndpoint(userDataDir, { allowMissing = false } = {}) {
  let text;
  try {
    text = await fs.readFile(path.join(userDataDir, 'DevToolsActivePort'), 'utf8');
  } catch (error) {
    if (allowMissing && error?.code === 'ENOENT') return null;
    throw error;
  }
  const [rawPort, wsPath] = text.trim().split(/\r?\n/);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof wsPath !== 'string' || wsPath.length === 0) {
    if (allowMissing) return null;
    throw runtimeError('CLOAKBROWSER_DEVTOOLS_ENDPOINT_INVALID', `invalid DevToolsActivePort in ${userDataDir}`);
  }
  const browserUrl = `http://127.0.0.1:${port}`;
  try {
    const response = await fetch(`${browserUrl}/json/version`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return null;
    const version = await response.json();
    if (!wsPath.startsWith('/devtools/browser/') || version.webSocketDebuggerUrl !== `ws://127.0.0.1:${port}${wsPath}`) return null;
    return { port, cdp: String(port), browserUrl, wsEndpoint: version.webSocketDebuggerUrl };
  } catch {
    return null;
  }
}

async function waitForEndpoint(userDataDir) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const endpoint = await readCloakBrowserEndpoint(userDataDir, { allowMissing: true });
    if (endpoint) return endpoint;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw runtimeError('CLOAKBROWSER_START_TIMEOUT', `CloakBrowser did not expose DevToolsActivePort within ${STARTUP_TIMEOUT_MS}ms`);
}

function pageUrl(page) {
  try {
    return page.url();
  } catch {
    return undefined;
  }
}

function runtimeHealthy(runtime) {
  if (!runtime?.context) return false;
  try {
    return runtime.context.browser()?.isConnected() === true;
  } catch {
    return false;
  }
}

export class ManagedCloakBrowserRuntime {
  constructor({ stateRoot = DEFAULT_CLOAKBROWSER_STATE_ROOT, launch = launchPersistentContext } = {}) {
    this.stateRoot = stateRoot;
    this.launch = launch;
    this.runtimes = new Map();
    this.launches = new Map();
    this.closed = false;
  }

  async ensure(backend) {
    if (this.closed) {
      throw runtimeError('CLOAKBROWSER_RUNTIME_CLOSED', 'managed CloakBrowser runtime is shut down');
    }
    if (backend?.browser !== 'cloakbrowser' || backend?.managed !== true) {
      throw runtimeError('CLOAKBROWSER_BACKEND_INVALID', 'managed CloakBrowser backend configuration is required');
    }

    const profileName = backend.profileName;
    const key = JSON.stringify([profileName, backend.profile]);
    const existing = this.runtimes.get(profileName);
    if (existing?.key === key && runtimeHealthy(existing)) return existing;

    const inFlight = this.launches.get(profileName);
    if (inFlight) {
      const runtime = await inFlight;
      if (runtime?.key === key && runtimeHealthy(runtime)) return runtime;
      return await this.ensure(backend);
    }

    const launchPromise = (async () => {
      const current = this.runtimes.get(profileName);
      if (current?.key === key && runtimeHealthy(current)) return current;
      if (current) await this.closeProfile(profileName);

      const profilesRoot = path.resolve(this.stateRoot, 'profiles');
      const userDataDir = path.resolve(profilesRoot, profileName);
      if (path.dirname(userDataDir) !== profilesRoot) {
        throw runtimeError('CLOAKBROWSER_PROFILE_INVALID', `managed CloakBrowser profile must resolve beneath ${profilesRoot}`);
      }
      await adoptLegacyProfile(this.stateRoot, profileName, readCloakBrowserEndpoint);
      await fs.mkdir(userDataDir, { recursive: true });

      const releaseLock = await acquireLinuxProfileLock(userDataDir, 'cloakbrowser', STARTUP_TIMEOUT_MS);
      let context;
      let ownsMarker = false;
      try {
        const live = await readCloakBrowserEndpoint(userDataDir, { allowMissing: true });
        if (live) {
          const marker = await readSessionMarker(userDataDir);
          const owner = marker?.port === live.port ? marker.backend : null;
          if (owner && owner !== 'cloakbrowser') {
            throw runtimeError(
              'LINUX_PROFILE_BACKEND_CONFLICT',
              `Linux profile ${profileName} is currently open in ${owner} (port ${live.port}); close it or run \`wh-browser swap --linux ${profileName} cloakbrowser\``
            );
          }
          throw runtimeError(
            'CLOAKBROWSER_PROFILE_IN_USE',
            `managed CloakBrowser profile ${profileName} already has a live DevTools endpoint at ${live.browserUrl}`
          );
        }
        await fs.rm(path.join(userDataDir, 'DevToolsActivePort'), { force: true });
        ownsMarker = true;
        await removeSessionMarker(userDataDir);

        // The seed is omitted by default: CloakBrowser then keeps one per profile
        // in <userDataDir>/.cloakbrowser-seed, so the identity survives restarts.
        const { fingerprint, platform, extensions, ...options } = backend.profile;
        context = await this.launch({
          userDataDir,
          ...options,
          ...(extensions === undefined ? {} : { extensionPaths: extensions }),
          args: [
            ...(fingerprint === undefined ? [] : [`--fingerprint=${fingerprint}`]),
            ...(platform === undefined ? [] : [`--fingerprint-platform=${platform}`]),
            '--class=google-chrome',
            '--test-type',
            '--remote-debugging-port=0',
            '--remote-debugging-address=127.0.0.1'
          ]
        });
        if (this.closed) {
          await context.close().catch(() => {});
          throw runtimeError('CLOAKBROWSER_RUNTIME_CLOSED', 'managed CloakBrowser runtime is shut down');
        }
        const endpoint = await waitForEndpoint(userDataDir);
        if (this.closed) {
          await context.close().catch(() => {});
          throw runtimeError('CLOAKBROWSER_RUNTIME_CLOSED', 'managed CloakBrowser runtime is shut down');
        }
        await writeSessionMarker(userDataDir, {
          backend: 'cloakbrowser',
          port: endpoint.port,
          wsEndpoint: endpoint.wsEndpoint,
          pid: process.pid,
          startedAt: new Date().toISOString()
        });
        const runtime = {
          key,
          profileName,
          userDataDir,
          context,
          ...endpoint
        };
        this.runtimes.set(profileName, runtime);
        context.on('close', () => {
          if (this.runtimes.get(profileName) === runtime) {
            this.runtimes.delete(profileName);
            void removeSessionMarker(userDataDir);
          }
        });
        return runtime;
      } catch (error) {
        try { await context?.close(); } catch {}
        if (ownsMarker) await removeSessionMarker(userDataDir);
        throw error?.code
          ? error
          : runtimeError('CLOAKBROWSER_START_FAILED', `could not start managed CloakBrowser profile ${profileName}`, error);
      } finally {
        await releaseLock();
      }
    })();

    this.launches.set(profileName, launchPromise);
    try {
      return await launchPromise;
    } finally {
      if (this.launches.get(profileName) === launchPromise) this.launches.delete(profileName);
    }
  }

  async targetIdForPage(runtime, page) {
    const session = await runtime.context.newCDPSession(page);
    try {
      const info = await session.send('Target.getTargetInfo');
      const targetId = info?.targetInfo?.targetId;
      if (typeof targetId !== 'string' || targetId.length === 0) {
        throw runtimeError('CLOAKBROWSER_TARGET_INVALID', 'CloakBrowser page did not expose a CDP target id');
      }
      return targetId;
    } finally {
      await session.detach().catch(() => {});
    }
  }

  async listTargets(profileName) {
    const runtime = this.runtimes.get(profileName);
    if (!runtimeHealthy(runtime)) throw runtimeError('CLOAKBROWSER_RUNTIME_UNAVAILABLE', `managed CloakBrowser profile ${profileName} is not active`);
    const targets = [];
    for (const page of runtime.context.pages()) {
      targets.push({ targetId: await this.targetIdForPage(runtime, page), url: pageUrl(page), page });
    }
    return targets;
  }

  async newTarget(profileName) {
    const runtime = this.runtimes.get(profileName);
    if (!runtimeHealthy(runtime)) throw runtimeError('CLOAKBROWSER_RUNTIME_UNAVAILABLE', `managed CloakBrowser profile ${profileName} is not active`);
    const page = await runtime.context.newPage();
    return { targetId: await this.targetIdForPage(runtime, page), page };
  }

  async pageForTarget(profileName, targetId) {
    const runtime = this.runtimes.get(profileName);
    if (!runtimeHealthy(runtime)) throw runtimeError('CLOAKBROWSER_RUNTIME_UNAVAILABLE', `managed CloakBrowser profile ${profileName} is not active`);
    for (const page of runtime.context.pages()) {
      if (await this.targetIdForPage(runtime, page) === targetId) return page;
    }
    throw runtimeError('CLOAKBROWSER_TARGET_NOT_FOUND', `CloakBrowser page not found for target ${targetId} in profile ${profileName}`);
  }

  async closeProfile(profileName) {
    const runtime = this.runtimes.get(profileName);
    this.runtimes.delete(profileName);
    if (!runtime?.context) return;
    try { await runtime.context.close(); } catch {}
    if (runtime.userDataDir) await removeSessionMarker(runtime.userDataDir);
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(this.launches.values());
    const profileNames = [...this.runtimes.keys()];
    await Promise.all(profileNames.map(profileName => this.closeProfile(profileName)));
  }
}

export async function closeLinuxProfile(profileName, { stateRoot = DEFAULT_CLOAKBROWSER_STATE_ROOT } = {}) {
  const profilesRoot = path.resolve(stateRoot, 'profiles');
  const userDataDir = path.resolve(profilesRoot, profileName);
  if (path.dirname(userDataDir) !== profilesRoot) {
    throw runtimeError('CLOAKBROWSER_PROFILE_INVALID', `managed profile must resolve beneath ${profilesRoot}`);
  }
  const live = await readCloakBrowserEndpoint(userDataDir, { allowMissing: true });
  if (!live) {
    await removeSessionMarker(userDataDir);
    return { profileDir: userDataDir, closed: false, previousBackend: null };
  }
  const marker = await readSessionMarker(userDataDir);
  const previousBackend = marker?.port === live.port ? marker.backend : 'unknown';
  await closeLinuxProfileByEndpoint(userDataDir, live);
  return { profileDir: userDataDir, closed: true, previousBackend };
}

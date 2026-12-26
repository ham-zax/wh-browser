import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'patchright';
import { patchContext, resolveConfig } from 'cloakbrowser/human';
import {
  DEFAULT_CLOAKBROWSER_STATE_ROOT,
  readCloakBrowserEndpoint
} from './cloakbrowser-runtime.mjs';
import {
  acquireLinuxProfileLock,
  adoptLegacyProfile,
  readSessionMarker,
  removeSessionMarker,
  writeSessionMarker
} from './profile-session.mjs';
import {
  correlatePagesWithTargets,
  findPageByTargetId,
  findPageForBrowserTarget,
  readBrowserLevelTargets
} from './target-info.mjs';

const STARTUP_TIMEOUT_MS = 30000;
const TARGET_INVENTORY_TIMEOUT_MS = 3000;
const TARGET_ATTACH_TIMEOUT_MS = 3000;
export const DEFAULT_PATCHRIGHT_STATE_ROOT = DEFAULT_CLOAKBROWSER_STATE_ROOT;
export { LEGACY_PATCHRIGHT_STATE_ROOT } from './profile-session.mjs';

export const PATCHRIGHT_IGNORE_DEFAULT_ARGS = ['--enable-automation', '--enable-unsafe-swiftshader'];

function runtimeError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

export async function readPatchrightEndpoint(userDataDir, options) {
  return readCloakBrowserEndpoint(userDataDir, options);
}

export async function waitForEndpoint(userDataDir, { signal } = {}) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const endpoint = await readPatchrightEndpoint(userDataDir, { allowMissing: true });
    if (endpoint) return endpoint;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw runtimeError('PATCHRIGHT_START_TIMEOUT', `Patchright did not expose DevToolsActivePort within ${STARTUP_TIMEOUT_MS}ms`);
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

export function buildPatchrightLaunchOptions(profile = {}) {
  const {
    headless = false,
    channel,
    executablePath,
    proxy,
    locale,
    timezone,
    extensions,
    stealthArgs = true
  } = profile;

  const args = [];
  if (stealthArgs !== false) {
    args.push('--disable-blink-features=AutomationControlled');
    if (!headless || process.platform === 'win32') {
      args.push('--ignore-gpu-blocklist');
    }
    if (!headless) {
      args.push('--start-maximized');
    }
  }
  if (locale) {
    args.push(`--lang=${locale}`);
  }
  if (Array.isArray(extensions) && extensions.length > 0) {
    const joined = extensions.map(ext => path.resolve(ext)).join(',');
    args.push(`--load-extension=${joined}`, `--disable-extensions-except=${joined}`);
  }
  args.push(
    '--class=google-chrome',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1'
  );

  return {
    headless,
    viewport: null,
    ignoreDefaultArgs: [...PATCHRIGHT_IGNORE_DEFAULT_ARGS],
    ...(executablePath ? { executablePath } : { channel: channel ?? 'chrome' }),
    ...(proxy === undefined ? {} : { proxy: typeof proxy === 'string' ? { server: proxy } : proxy }),
    ...(timezone ? { env: { ...process.env, TZ: timezone } } : {}),
    args
  };
}

function defaultHumanizeContext(context, { humanPreset = 'default' } = {}) {
  patchContext(context, resolveConfig(humanPreset));
}

export class ManagedPatchrightRuntime {
  constructor({
    browser = 'patchright',
    label = 'Patchright',
    stateRoot = DEFAULT_PATCHRIGHT_STATE_ROOT,
    launch = (userDataDir, options) => chromium.launchPersistentContext(userDataDir, options),
    humanizeContext = defaultHumanizeContext,
    fetchImpl = fetch,
    targetInventoryTimeoutMs = TARGET_INVENTORY_TIMEOUT_MS,
    targetAttachTimeoutMs = TARGET_ATTACH_TIMEOUT_MS
  } = {}) {
    this.browser = browser;
    this.label = label;
    this.stateRoot = stateRoot;
    this.launch = launch;
    this.humanizeContext = humanizeContext;
    this.fetchImpl = fetchImpl;
    this.targetInventoryTimeoutMs = targetInventoryTimeoutMs;
    this.targetAttachTimeoutMs = targetAttachTimeoutMs;
    this.runtimes = new Map();
    this.launches = new Map();
    this.closed = false;
  }

  code(suffix) {
    return `${this.browser.toUpperCase()}_${suffix}`;
  }

  async ensure(backend) {
    if (this.closed) {
      throw runtimeError(this.code('RUNTIME_CLOSED'), `managed ${this.label} runtime is shut down`);
    }
    if (backend?.browser !== this.browser || backend?.managed !== true) {
      throw runtimeError(this.code('BACKEND_INVALID'), `managed ${this.label} backend configuration is required`);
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
        throw runtimeError(this.code('PROFILE_INVALID'), `managed ${this.label} profile must resolve beneath ${profilesRoot}`);
      }

      await adoptLegacyProfile(this.stateRoot, profileName, readCloakBrowserEndpoint);
      await fs.mkdir(userDataDir, { recursive: true });

      const releaseLock = await acquireLinuxProfileLock(userDataDir, this.browser, STARTUP_TIMEOUT_MS);
      let context;
      let ownsMarker = false;
      try {
        const live = await readPatchrightEndpoint(userDataDir, { allowMissing: true });
        if (live) {
          const marker = await readSessionMarker(userDataDir);
          const owner = marker?.port === live.port ? marker.backend : null;
          if (owner && owner !== this.browser) {
            throw runtimeError(
              'LINUX_PROFILE_BACKEND_CONFLICT',
              `Linux profile ${profileName} is currently open in ${owner} (port ${live.port}); close it or run \`wh-browser swap --linux ${profileName} ${this.browser}\``
            );
          }
          throw runtimeError(
            this.code('PROFILE_IN_USE'),
            `managed ${this.label} profile ${profileName} already has a live DevTools endpoint at ${live.browserUrl}`
          );
        }
        await fs.rm(path.join(userDataDir, 'DevToolsActivePort'), { force: true });
        ownsMarker = true;
        await removeSessionMarker(userDataDir);

        const profile = backend.profile ?? {};
        const launchOptions = buildPatchrightLaunchOptions(profile);
        context = await this.launch(userDataDir, launchOptions);
        if (this.closed) {
          await context.close().catch(() => {});
          throw runtimeError(this.code('RUNTIME_CLOSED'), `managed ${this.label} runtime is shut down`);
        }
        if (profile.humanize !== false) {
          await this.humanizeContext(context, { humanPreset: profile.humanPreset ?? 'default' });
        }
        const endpoint = await waitForEndpoint(userDataDir);
        if (this.closed) {
          await context.close().catch(() => {});
          throw runtimeError(this.code('RUNTIME_CLOSED'), `managed ${this.label} runtime is shut down`);
        }
        await writeSessionMarker(userDataDir, {
          backend: this.browser,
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
          : runtimeError(this.code('START_FAILED'), `could not start managed ${this.label} profile ${profileName}`, error);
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

  // Bounded browser-level inventory (/json/list). Returns null when the
  // runtime has no HTTP endpoint or the read fails, so callers can fall back
  // to bounded parallel identification instead of failing outright.
  async browserLevelTargets(runtime) {
    if (!runtime?.browserUrl) return null;
    try {
      return await readBrowserLevelTargets(runtime.browserUrl, {
        fetchImpl: this.fetchImpl,
        timeoutMs: this.targetInventoryTimeoutMs
      });
    } catch {
      return null;
    }
  }

  async targetIdForPage(runtime, page) {
    const operation = (async () => {
      const session = await runtime.context.newCDPSession(page);
      try {
        const info = await session.send('Target.getTargetInfo', {}, { timeout: this.targetAttachTimeoutMs });
        const targetId = info?.targetInfo?.targetId;
        if (typeof targetId !== 'string' || targetId.length === 0) {
          throw runtimeError(this.code('TARGET_INVALID'), `${this.label} page did not expose a CDP target id`);
        }
        return targetId;
      } finally {
        await session.detach().catch(() => {});
      }
    })();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(runtimeError(
        this.code('TARGET_TIMEOUT'),
        `${this.label} target lookup timed out after ${this.targetAttachTimeoutMs}ms`
      )), this.targetAttachTimeoutMs);
    });
    try {
      return await Promise.race([operation, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async listTargets(profileName) {
    const runtime = this.runtimes.get(profileName);
    if (!runtimeHealthy(runtime)) throw runtimeError(this.code('RUNTIME_UNAVAILABLE'), `managed ${this.label} profile ${profileName} is not active`);
    const pages = runtime.context.pages();
    const browserTargets = await this.browserLevelTargets(runtime);
    if (browserTargets) {
      // Durable id/url/title come from the browser, never from a renderer.
      // A hung peer is listed like any other tab and cannot delay its
      // siblings; `page` is an optional hint for reporting focus.
      const correlated = correlatePagesWithTargets(browserTargets, pages);
      return browserTargets.map(target => ({
        targetId: target.targetId,
        url: target.url,
        title: target.title,
        page: correlated.get(target.targetId)
      }));
    }
    // Fallback for runtimes without a browser-level endpoint: identify pages
    // in parallel with a per-page bound. A page that cannot identify itself
    // in time is omitted here rather than suppressing healthy peers; the
    // browser-level path above remains authoritative for real runtimes.
    const identified = await Promise.all(pages.map(async page => {
      try {
        return { targetId: await this.targetIdForPage(runtime, page), url: pageUrl(page), page };
      } catch {
        return null;
      }
    }));
    return identified.filter(Boolean);
  }

  async newTarget(profileName) {
    const runtime = this.runtimes.get(profileName);
    if (!runtimeHealthy(runtime)) throw runtimeError(this.code('RUNTIME_UNAVAILABLE'), `managed ${this.label} profile ${profileName} is not active`);
    const page = await runtime.context.newPage();
    return { targetId: await this.targetIdForPage(runtime, page), page };
  }

  async pageForTarget(profileName, targetId) {
    const runtime = this.runtimes.get(profileName);
    if (!runtimeHealthy(runtime)) throw runtimeError(this.code('RUNTIME_UNAVAILABLE'), `managed ${this.label} profile ${profileName} is not active`);
    const pages = runtime.context.pages();
    const notFound = () => runtimeError(
      this.code('TARGET_NOT_FOUND'),
      `${this.label} page not found for target ${targetId} in profile ${profileName}`
    );
    const timedOutError = () => runtimeError(
      this.code('TARGET_TIMEOUT'),
      `${this.label} target ${targetId} in profile ${profileName} could not be identified within ${this.targetAttachTimeoutMs}ms`
    );
    const identify = page => this.targetIdForPage(runtime, page);
    const browserTargets = await this.browserLevelTargets(runtime);
    if (browserTargets) {
      const hit = browserTargets.find(target => target.targetId === targetId);
      // A saved target absent from the browser-level inventory is stale.
      // Fail specifically without attaching to any renderer.
      if (!hit) throw notFound();
      const { page, timedOut } = await findPageForBrowserTarget(
        pages, hit, identify,
        { timeoutMs: this.targetAttachTimeoutMs }
      );
      if (page) return page;
      throw timedOut ? timedOutError() : notFound();
    }
    const { page, timedOut } = await findPageByTargetId(pages, targetId, identify, {
      timeoutMs: this.targetAttachTimeoutMs
    });
    if (page) return page;
    // Without browser-level proof of absence, a hung candidate means the
    // target cannot be proven stale, so report the timeout instead.
    throw timedOut ? timedOutError() : notFound();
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

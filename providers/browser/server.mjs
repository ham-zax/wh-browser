import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { createStdioErrorReporter } from '../../lib/stdio-diagnostics.mjs';
import {
  OWNER_BROWSER_ENV_KEYS,
  defaultBrowserTarget,
  loadOwnerBrowserEnv,
  resolveLinuxBrowserBackend
} from '../browser-fast/browser-backend-config.mjs';
import { DEFAULT_CLOAKBROWSER_STATE_ROOT, readCloakBrowserEndpoint } from '../browser-fast/cloakbrowser-runtime.mjs';
import { DEFAULT_PATCHRIGHT_STATE_ROOT, readPatchrightEndpoint } from '../browser-fast/patchright-runtime.mjs';
import { readSessionMarker } from '../browser-fast/profile-session.mjs';
import { ensureWindowsChrome } from './windows-chrome-runtime.mjs';

export const CHROME_DEVTOOLS_MCP_VERSION = '1.14.0';
export const BROWSER_TARGET_FIELD = 'browser_target';
export const BROWSER_BACKEND_FIELD = 'browser_backend';
export const BROWSER_PROFILE_FIELD = 'browser_profile';

const STATE_BASE = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
const DEFAULT_LINUX_CHROME_PROFILES_ROOT = path.join(STATE_BASE, 'mcp-dev-bridge', 'chrome-profiles');

const OS_TEMP_PATH_FIELDS = new Set([
  'filePath',
  'requestFilePath',
  'responseFilePath',
  'outputDirPath'
]);
const OS_TEMP_PATH_GUIDANCE = 'In this deployment, explicit paths must be inside the selected target\'s OS temporary directory.';
const WINDOWS_PATH_FORM = /^(?:[A-Za-z]:[\\/]|\\\\)/u;
const POSIX_PATH_FORM = /^\//u;

// Reject a path that cannot work for the selected target before any browser work starts.
// The check is syntactic: resolving the real Windows temp directory needs a cmd.exe round
// trip on every call, and chrome-devtools-mcp rejects the mismatch with a message that
// names neither the target nor the field.
function pathFormRejection(target, field, value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (target === 'windows' && POSIX_PATH_FORM.test(value)) {
    return `${field} must be a Windows path when browser_target is windows, for example C:\\Users\\<user>\\AppData\\Local\\Temp\\shot.png`;
  }
  if (target === 'linux' && WINDOWS_PATH_FORM.test(value)) {
    return `${field} must be a POSIX path when browser_target is linux, for example /tmp/shot.png`;
  }
  return null;
}

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_CHROME_DEVTOOLS_SHIM = path.join(DIR, 'node_modules', '.bin', 'chrome-devtools-mcp');
const CHROME_DEVTOOLS_FLAGS = [
  '--no-usage-statistics',
  '--no-performance-crux'
];
const BASE_CHROME_ARGS = [
  '-y',
  `chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`,
  ...CHROME_DEVTOOLS_FLAGS
];

function resolveLocalDevtoolsBin() {
  if (!existsSync(LOCAL_CHROME_DEVTOOLS_SHIM)) return null;
  try {
    return realpathSync(LOCAL_CHROME_DEVTOOLS_SHIM);
  } catch {
    return LOCAL_CHROME_DEVTOOLS_SHIM;
  }
}

function resolveLinuxDevtoolsLaunch(env = process.env) {
  if (typeof env.MCP_BROWSER_DEVTOOLS_BIN === 'string' && env.MCP_BROWSER_DEVTOOLS_BIN.trim() !== '') {
    return {
      command: process.execPath,
      args: [env.MCP_BROWSER_DEVTOOLS_BIN.trim(), ...CHROME_DEVTOOLS_FLAGS]
    };
  }
  const localBin = env.MCP_BROWSER_DEVTOOLS_USE_NPX === '1' ? null : resolveLocalDevtoolsBin();
  if (localBin) {
    return {
      command: process.execPath,
      args: [localBin, ...CHROME_DEVTOOLS_FLAGS]
    };
  }
  return {
    command: 'npx',
    args: [...BASE_CHROME_ARGS]
  };
}

// The upstream server answers tools/list from its own catalog and connects over
// CDP only when a tool runs. This loopback URL has no listener, so a discovery
// child never attaches to a browser and never starts one.
const SCHEMA_ONLY_BROWSER_URL = 'http://127.0.0.1:9';

function browserError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function managedBrowserDown(error) {
  return error?.code === 'LINUX_BROWSER_NOT_RUNNING';
}

function linuxBrowserEnv(env = process.env) {
  const values = {};
  for (const key of ['XDG_RUNTIME_DIR', 'WAYLAND_DISPLAY', 'DISPLAY', 'PULSE_SERVER', 'GALLIUM_DRIVER']) {
    if (env[key] !== undefined) values[key] = env[key];
  }
  return values;
}

export function childConfig(target, env = process.env, extraArgs = [], { browserUrl, userDataDir } = {}) {
  if (!Array.isArray(extraArgs) || extraArgs.some(value => typeof value !== 'string')) throw new TypeError('extraArgs must be a string array');
  if (target === 'linux') {
    if (browserUrl !== undefined && userDataDir !== undefined) {
      throw browserError('LINUX_BROWSER_CONFIG_INVALID', 'browserUrl and userDataDir are mutually exclusive');
    }
    const launch = resolveLinuxDevtoolsLaunch(env);
    return {
      command: launch.command,
      args: [
        ...launch.args,
        ...(browserUrl === undefined ? [] : ['--browserUrl', browserUrl]),
        ...(userDataDir === undefined ? [] : ['--userDataDir', userDataDir]),
        ...extraArgs
      ],
      env: linuxBrowserEnv(env),
      stderr: 'inherit'
    };
  }
  if (target === 'windows') {
    if (typeof browserUrl !== 'string' || browserUrl.length === 0) {
      throw browserError('WINDOWS_BROWSER_URL_REQUIRED', 'dedicated Windows MCP Chrome endpoint is required');
    }
    return {
      command: '/mnt/c/Windows/System32/cmd.exe',
      args: [
        '/d',
        '/c',
        'npx',
        '-y',
        `chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`,
        '--browserUrl', browserUrl,
        '--no-usage-statistics',
        '--no-performance-crux',
        ...extraArgs
      ],
      cwd: '/mnt/c',
      stderr: 'inherit'
    };
  }
  throw browserError('INVALID_BROWSER_TARGET', `expected windows or linux, got ${String(target)}`);
}

function browserProfileName(value) {
  if (value === undefined) return undefined;
  const validName = new RegExp('^[A-Za-z0-9._-]+$');
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 64
    || value === '.'
    || value === '..'
    || !validName.test(value)
  ) {
    throw browserError('INVALID_ARGUMENT', 'browser_profile must be 1-64 characters using only letters, numbers, dot, underscore, or hyphen, and cannot be . or ..');
  }
  return value;
}

async function resolveCloakBrowserEndpoint(profileName) {
  const profilesRoot = path.resolve(DEFAULT_CLOAKBROWSER_STATE_ROOT, 'profiles');
  const userDataDir = path.resolve(profilesRoot, profileName);
  if (path.dirname(userDataDir) !== profilesRoot) {
    throw browserError('INVALID_ARGUMENT', `invalid CloakBrowser profile: ${profileName}`);
  }
  const endpoint = await readCloakBrowserEndpoint(userDataDir, { allowMissing: true });
  if (!endpoint) {
    throw browserError(
      'LINUX_BROWSER_NOT_RUNNING',
      `managed CloakBrowser profile ${profileName} is not active; start it once through browser-fast with browser_target "linux", browser_backend "cloakbrowser" and browser_profile "${profileName}", then retry browser-devtools with the same selectors`
    );
  }
  const marker = await readSessionMarker(userDataDir);
  if (marker?.port === endpoint.port && marker.backend && marker.backend !== 'cloakbrowser') {
    throw browserError(
      'LINUX_PROFILE_BACKEND_CONFLICT',
      `managed Linux profile ${profileName} is currently open in ${marker.backend} (port ${endpoint.port}); use browser_backend "${marker.backend}" or swap first`
    );
  }
  return endpoint;
}

async function resolvePatchrightEndpoint(profileName) {
  const profilesRoot = path.resolve(DEFAULT_PATCHRIGHT_STATE_ROOT, 'profiles');
  const userDataDir = path.resolve(profilesRoot, profileName);
  if (path.dirname(userDataDir) !== profilesRoot) {
    throw browserError('INVALID_ARGUMENT', `invalid Patchright profile: ${profileName}`);
  }
  const endpoint = await readPatchrightEndpoint(userDataDir, { allowMissing: true });
  if (!endpoint) {
    throw browserError(
      'LINUX_BROWSER_NOT_RUNNING',
      `managed Patchright profile ${profileName} is not active; start it once through browser-fast with browser_target "linux", browser_backend "patchright" and browser_profile "${profileName}", then retry browser-devtools with the same selectors`
    );
  }
  const marker = await readSessionMarker(userDataDir);
  if (marker?.port === endpoint.port && marker.backend && marker.backend !== 'patchright') {
    throw browserError(
      'LINUX_PROFILE_BACKEND_CONFLICT',
      `managed Linux profile ${profileName} is currently open in ${marker.backend} (port ${endpoint.port}); use browser_backend "${marker.backend}" or swap first`
    );
  }
  return endpoint;
}

export function addBrowserTarget(tool, { defaultTarget } = {}) {
  const inputSchema = tool.inputSchema ?? { type: 'object' };
  if (inputSchema.type !== undefined && inputSchema.type !== 'object') {
    throw browserError('UNSUPPORTED_TOOL_SCHEMA', `${tool.name} does not use an object input schema`);
  }
  for (const field of [BROWSER_TARGET_FIELD, BROWSER_BACKEND_FIELD, BROWSER_PROFILE_FIELD]) {
    if (Object.prototype.hasOwnProperty.call(inputSchema.properties ?? {}, field)) {
      throw browserError('TOOL_SCHEMA_COLLISION', `${tool.name} already defines ${field}`);
    }
  }
  const properties = Object.fromEntries(
    Object.entries(inputSchema.properties ?? {}).map(([name, property]) => [
      name,
      OS_TEMP_PATH_FIELDS.has(name)
        ? {
            ...property,
            description: [property.description, OS_TEMP_PATH_GUIDANCE].filter(Boolean).join(' ')
          }
        : property
    ])
  );
  const targetDescription = defaultTarget
    ? `Browser locality. Omit for this host's default (currently "${defaultTarget}").`
    : 'Browser locality. Omit for the host default (configured via MCP_BROWSER_DEFAULT_TARGET / owner gui.env, or windows on WSL / linux elsewhere).';
  return {
    ...tool,
    inputSchema: {
      ...inputSchema,
      type: 'object',
      properties: {
        ...properties,
        [BROWSER_TARGET_FIELD]: {
          type: 'string',
          enum: ['windows', 'linux'],
          description: targetDescription
        },
        [BROWSER_BACKEND_FIELD]: {
          type: 'string',
          enum: ['chrome', 'patchright', 'cloakbrowser'],
          description: 'Select Chrome, Patchright, or CloakBrowser. Omit for the host default.'
        },
        [BROWSER_PROFILE_FIELD]: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional named persistent profile. On Linux, browser_backend must be explicit when this field is set (chrome and patchright auto-create named profiles; cloakbrowser uses pre-defined profiles).'
        }
      }
    }
  };
}

export class ChromeChild {
  constructor({ target, transport, client }) {
    this.target = target;
    this.transport = transport;
    this.client = client;
    this.closed = false;
    this.peerClosed = false;
  }

  static async start({ target, env = process.env, config, signal, windowsChromeEnsure = ensureWindowsChrome } = {}) {
    if (signal?.aborted) throw browserError('BROWSER_CHILD_START_FAILED', `${target} Chrome DevTools MCP startup aborted`);
    let resolvedConfig = config;
    if (!resolvedConfig) {
      if (target === 'windows') {
        const chrome = await windowsChromeEnsure();
        resolvedConfig = childConfig(target, env, [], { browserUrl: chrome.browserUrl });
      } else {
        resolvedConfig = childConfig(target, env);
      }
    }
    const transport = new StdioClientTransport(resolvedConfig);
    const client = new Client({ name: `mcp-dev-bridge-browser-${target}`, version: '0.1.0' });
    const child = new ChromeChild({ target, transport, client });
    client.onclose = () => { child.peerClosed = true; };
    const onAbort = () => { void transport.close().catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      signal?.throwIfAborted();
      await client.connect(transport);
      return child;
    } catch (error) {
      child.closed = true;
      try { await transport.close(); } catch { /* failed startup may already be closed */ }
      throw browserError('BROWSER_CHILD_START_FAILED', `failed to start ${target} Chrome DevTools MCP`, error);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  get alive() {
    return !this.closed && !this.peerClosed && this.transport.pid !== null;
  }

  async listTools() {
    if (!this.alive) throw browserError('BROWSER_CHILD_CLOSED', `${this.target} browser child is not running`);
    return this.client.listTools();
  }

  async callTool(name, args = {}) {
    if (!this.alive) throw browserError('BROWSER_CHILD_CLOSED', `${this.target} browser child is not running`);
    return this.client.callTool({ name, arguments: args });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.client.close();
    } catch {
      try { await this.transport.close(); } catch { /* already closed */ }
    }
  }
}

export class BrowserRouter {
  constructor({
    childFactory,
    env = process.env,
    linuxBackendResolve = resolveLinuxBrowserBackend,
    cloakbrowserEndpointResolve = resolveCloakBrowserEndpoint,
    patchrightEndpointResolve = resolvePatchrightEndpoint,
    windowsChromeEnsure = ensureWindowsChrome,
    linuxChromeProfilesRoot = DEFAULT_LINUX_CHROME_PROFILES_ROOT,
    // Resolved once so an invalid MCP_BROWSER_DEFAULT_TARGET fails at startup.
    defaultTarget = defaultBrowserTarget({ env })
  } = {}) {
    if (childFactory !== undefined && typeof childFactory !== 'function') {
      throw new TypeError('childFactory must be a function');
    }
    this.shutdownController = new AbortController();
    this.childFactory = childFactory
      ?? ((target, config) => ChromeChild.start({ target, config, windowsChromeEnsure: this.windowsChromeEnsure, signal: this.shutdownController.signal }));
    this.env = env;
    this.defaultTarget = defaultTarget;
    this.linuxBackendResolve = linuxBackendResolve;
    this.cloakbrowserEndpointResolve = cloakbrowserEndpointResolve;
    this.patchrightEndpointResolve = patchrightEndpointResolve;
    this.windowsChromeEnsure = windowsChromeEnsure;
    this.linuxChromeProfilesRoot = linuxChromeProfilesRoot;
    this.children = new Map();
    this.childIdentities = new Map();
    this.starts = new Map();
    this.ephemeralStarts = new Set();
    this.ephemeralChildren = new Set();
    this.toolsPromise = null;
    this.closed = false;
  }

  async child(target, { key = target, config, identity = key } = {}) {
    if (this.closed) throw browserError('BROWSER_ROUTER_CLOSED', 'browser router is shut down');
    const existing = this.children.get(key);
    if (existing?.alive && this.childIdentities.get(key) === identity) return existing;
    if (existing) {
      this.children.delete(key);
      this.childIdentities.delete(key);
      await existing.close().catch(() => {});
      if (this.closed) throw browserError('BROWSER_ROUTER_CLOSED', 'browser router is shut down');
    }

    let starting = this.starts.get(key);
    if (!starting) {
      starting = Promise.resolve().then(() => {
        if (this.closed) throw browserError('BROWSER_ROUTER_CLOSED', 'browser router is shut down');
        return this.childFactory(target, config);
      }).then(async child => {
        if (this.closed) {
          await child.close().catch(() => {});
          throw browserError('BROWSER_ROUTER_CLOSED', 'browser router is shut down');
        }
        this.children.set(key, child);
        this.childIdentities.set(key, identity);
        return child;
      }).finally(() => {
        this.starts.delete(key);
      });
      this.starts.set(key, starting);
    }
    return starting;
  }

  async linuxRoute(browserBackend, browserProfile) {
    const profile = browserProfileName(browserProfile);
    if (profile !== undefined && browserBackend === undefined) {
      throw browserError(
        'INVALID_ARGUMENT',
        'browser_profile requires an explicit browser_backend for Linux: pass browser_backend: "chrome", browser_backend: "patchright" (auto-create named profiles), or browser_backend: "cloakbrowser" (uses profiles defined in ~/.config/mcp-dev-bridge/browser-fast.json)'
      );
    }

    const selected = await this.linuxBackendResolve({ browser: browserBackend, profile });
    if (selected.browser === 'cloakbrowser' && selected.cdp !== undefined) {
      // V1 external CDP endpoint (e.g. the headless server's persistent Chromium): attach, never launch.
      const browserUrl = `http://127.0.0.1:${selected.cdp}`;
      return {
        key: `linux:cdp:${selected.cdp}`,
        identity: browserUrl,
        config: childConfig('linux', this.env, [], { browserUrl })
      };
    }
    if (selected.browser === 'cloakbrowser') {
      const endpoint = await this.cloakbrowserEndpointResolve(selected.profileName);
      return {
        key: `linux:cloakbrowser:${selected.profileName}`,
        identity: endpoint.browserUrl,
        config: childConfig('linux', this.env, [], { browserUrl: endpoint.browserUrl })
      };
    }
    if (selected.browser === 'patchright') {
      const endpoint = await this.patchrightEndpointResolve(selected.profileName);
      return {
        key: `linux:patchright:${selected.profileName}`,
        identity: endpoint.browserUrl,
        config: childConfig('linux', this.env, [], { browserUrl: endpoint.browserUrl })
      };
    }
    if (selected.browser !== 'chrome') {
      throw browserError('UNSUPPORTED_BROWSER_BACKEND', `unsupported Linux browser backend: ${String(selected.browser)}`);
    }
    if (selected.profileName === undefined) {
      return { key: 'linux:chrome:default', config: childConfig('linux', this.env) };
    }

    const profilesRoot = path.resolve(this.linuxChromeProfilesRoot);
    const userDataDir = path.resolve(profilesRoot, selected.profileName);
    if (path.dirname(userDataDir) !== profilesRoot) {
      throw browserError('INVALID_ARGUMENT', `invalid Chrome profile: ${selected.profileName}`);
    }
    return {
      key: `linux:chrome:${selected.profileName}`,
      config: childConfig('linux', this.env, [], { userDataDir })
    };
  }

  async listTools() {
    if (!this.toolsPromise) {
      this.toolsPromise = (async () => {
        // Resolve the same route a default call uses. A bare child would be keyed
        // 'linux' while a default call is keyed 'linux:chrome:default', so the two
        // would stay separate children and the first call would pay a second start.
        // A browser that is not running must not take the whole surface down, so
        // discovery falls back to a child that attaches to no browser.
        let route;
        try {
          route = await this.linuxRoute(undefined, undefined);
        } catch (error) {
          if (!managedBrowserDown(error)) throw error;
          return await this.discoverToolsWithoutBrowser();
        }
        const child = await this.child('linux', route);
        const { tools } = await child.listTools();
        return tools.map(tool => addBrowserTarget(tool, { defaultTarget: this.defaultTarget }));
      })().catch(error => {
        this.toolsPromise = null;
        throw error;
      });
    }
    return this.toolsPromise;
  }

  // Schemas come from the upstream catalog, not from a page, so this path needs
  // no live endpoint. The child is closed after use: it must never serve a call.
  async discoverToolsWithoutBrowser() {
    if (this.closed) throw browserError('BROWSER_ROUTER_CLOSED', 'browser router is shut down');
    const config = childConfig('linux', this.env, [], { browserUrl: SCHEMA_ONLY_BROWSER_URL });
    const starting = Promise.resolve().then(() => this.childFactory('linux', config));
    this.ephemeralStarts.add(starting);
    let child;
    try {
      child = await starting;
    } finally {
      this.ephemeralStarts.delete(starting);
    }
    if (this.closed) {
      await child.close().catch(() => {});
      throw browserError('BROWSER_ROUTER_CLOSED', 'browser router is shut down');
    }
    this.ephemeralChildren.add(child);
    try {
      const { tools } = await child.listTools();
      return tools.map(tool => addBrowserTarget(tool, { defaultTarget: this.defaultTarget }));
    } finally {
      this.ephemeralChildren.delete(child);
      await child.close().catch(() => {});
    }
  }

  async windowsRoute(browserBackend, browserProfile) {
    const profile = browserProfileName(browserProfile);
    if (browserBackend !== undefined && !['chrome', 'patchright', 'cloakbrowser'].includes(browserBackend)) {
      throw browserError('INVALID_ARGUMENT', 'browser_backend must be chrome, patchright, or cloakbrowser');
    }
    if (browserBackend === undefined && profile === undefined) {
      return { key: 'windows' };
    }
    const backend = browserBackend ?? 'chrome';
    const chrome = await this.windowsChromeEnsure({ backend, profile });
    return {
      key: `windows:${backend}:${profile ?? 'default'}`,
      identity: chrome.browserUrl,
      config: childConfig('windows', this.env, [], { browserUrl: chrome.browserUrl })
    };
  }

  async call({ tool, arguments: args = {} } = {}) {
    if (typeof tool !== 'string' || tool.length === 0) throw new TypeError('tool is required');
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('tool arguments must be an object');

    const upstreamArgs = { ...args };
    const target = upstreamArgs[BROWSER_TARGET_FIELD] ?? this.defaultTarget;
    const browserBackend = upstreamArgs[BROWSER_BACKEND_FIELD];
    const browserProfile = upstreamArgs[BROWSER_PROFILE_FIELD];
    delete upstreamArgs[BROWSER_TARGET_FIELD];
    delete upstreamArgs[BROWSER_BACKEND_FIELD];
    delete upstreamArgs[BROWSER_PROFILE_FIELD];
    if (target !== 'windows' && target !== 'linux') {
      throw browserError('INVALID_BROWSER_TARGET', `expected windows or linux, got ${String(target)}`);
    }
    for (const field of OS_TEMP_PATH_FIELDS) {
      if (!Object.hasOwn(upstreamArgs, field)) continue;
      const rejection = pathFormRejection(target, field, upstreamArgs[field]);
      if (rejection) throw browserError('INVALID_ARGUMENT', rejection);
    }

    const route = target === 'linux'
      ? await this.linuxRoute(browserBackend, browserProfile)
      : await this.windowsRoute(browserBackend, browserProfile);
    const child = await this.child(target, route);
    return child.callTool(tool, upstreamArgs);
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    this.shutdownController.abort();
    const pending = await Promise.allSettled([...this.starts.values(), ...this.ephemeralStarts]);
    const children = new Set([...this.children.values(), ...this.ephemeralChildren]);
    for (const result of pending) if (result.status === 'fulfilled') children.add(result.value);
    await Promise.allSettled([...children].map(child => child.close()));
    this.children.clear();
    this.ephemeralChildren.clear();
    this.childIdentities.clear();
  }
}

export function createBrowserFacadeServer({ router } = {}) {
  if (!router || typeof router.listTools !== 'function' || typeof router.call !== 'function') {
    throw new TypeError('router with listTools() and call() is required');
  }
  const resolvedDefaultTarget = router.defaultTarget ?? defaultBrowserTarget();
  const mcp = new McpServer(
    { name: 'browser', version: '0.1.0' },
    {
      instructions: `One resource-local DevTools surface. Default target on this host: "${resolvedDefaultTarget}". Pass browser_target to choose explicitly; browser_backend and browser_profile select the same Linux identity used by browser-fast. Managed CloakBrowser is attached through its live CDP endpoint. Path arguments are OS-temp-only.`
    }
  );
  mcp.server.registerCapabilities({ tools: {} });
  mcp.server.setRequestHandler('tools/list', async () => ({ tools: await router.listTools() }));
  mcp.server.setRequestHandler('tools/call', async request => router.call({
    tool: request.params.name,
    arguments: request.params.arguments ?? {}
  }));
  return mcp;
}

export async function runBrowserFacadeStdio() {
  const env = loadOwnerBrowserEnv({ env: process.env, allowedKeys: OWNER_BROWSER_ENV_KEYS });
  const router = new BrowserRouter({ env });
  const transport = new StdioServerTransport();
  let server = null;
  const handle = serveStdio(() => {
    server = createBrowserFacadeServer({ router });
    return server;
  }, {
    transport,
    onerror: createStdioErrorReporter('browser')
  });
  let shutdownPromise = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      await router.shutdown();
      await handle.close();
    })();
    return shutdownPromise;
  };

  const serverClose = transport.onclose;
  transport.onclose = () => {
    serverClose?.();
    void shutdown();
  };

  return { router, get server() { return server; }, handle, transport, shutdown };
}

async function main() {
  const runtime = await runBrowserFacadeStdio();
  let exitStarted = false;

  process.stdin.once('end', () => {
    void runtime.shutdown();
  });

  const shutdownAndExit = () => {
    if (exitStarted) return;
    exitStarted = true;
    void runtime.shutdown().then(
      () => process.exit(0),
      error => {
        process.stderr.write(`Browser facade shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
      }
    );
  };

  process.once('SIGTERM', shutdownAndExit);
  process.once('SIGINT', shutdownAndExit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

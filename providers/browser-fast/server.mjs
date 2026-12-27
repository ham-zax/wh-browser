import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import packageJson from './package.json' with { type: 'json' };
import daemonIdentity from '../../lib/daemon-identity.cjs';
import { createStdioErrorReporter } from '../../lib/stdio-diagnostics.mjs';
import { ensureWindowsChrome, isWindowsInteropError, readWindowsProfileEndpoint } from '../browser/windows-chrome-runtime.mjs';
import {
  BROWSER_BACKENDS,
  OWNER_BROWSER_FAST_ENV_KEYS,
  defaultBrowserTarget,
  loadOwnerBrowserEnv,
  resolveLinuxBrowserBackend,
  resolveWindowsProfileOptions
} from './browser-backend-config.mjs';
import { ManagedCloakBrowserRuntime } from './cloakbrowser-runtime.mjs';
import { ManagedPatchrightRuntime } from './patchright-runtime.mjs';
import { ManagedBloodBrowserRuntime } from './bloodbrowser-runtime.mjs';
import { resolveBrowserMemory } from './browser-memory.mjs';
import { readPage, watchOptions, watchSchema } from './page-watch.mjs';
import {
  correlatePagesWithTargets,
  findPageByTargetId,
  findPageForBrowserTarget,
  loopbackUrl,
  readBrowserLevelTargets,
  readTargetInfo
} from './target-info.mjs';
import { snapshotChanges } from './snapshot-changes.mjs';
import { offscreenRefs, snapshotRefs, visibleSnapshot } from './visible-snapshot.mjs';
import { agentBrowserCommand } from './agent-browser-command.mjs';
import { readExternalCdpPages, closeExternalOwnedPage } from './external-pinned-session.mjs';
import targetProbe from './windows-page-watch.cjs';

// Windows downloads its own binary, so it must follow the installed dependency.
export const AGENT_BROWSER_VERSION = packageJson.dependencies['agent-browser'];
export const DEFAULT_SESSION_PREFIX = 'mcp-browser-fast';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const MANAGED_LINUX_BACKENDS = new Set(['cloakbrowser', 'patchright', 'bloodbrowser']);
const WH_BROWSER_CLI = path.resolve(DIR, '..', '..', 'scripts', 'wh-browser.cjs');
const SHARED_DAEMON_CALL_TIMEOUT_MS = 15 * 60 * 1000;
const AGENT_BROWSER_ROOT = path.join(DIR, 'node_modules', 'agent-browser');
const WINDOWS_AGENT_BROWSER_BIN_DIR = path.join(DIR, 'node_modules', '@agent-browser', 'cli-win32-x64-msvc', 'bin');
const WINDOWS_AGENT_BROWSER_SOURCE = path.join(WINDOWS_AGENT_BROWSER_BIN_DIR, 'agent-browser.exe');
const WINDOWS_AGENT_BROWSER_LEGACY_BIN_SOURCE = path.join(WINDOWS_AGENT_BROWSER_BIN_DIR, 'agent-browser-win32-x64.exe');
const WINDOWS_AGENT_BROWSER_LEGACY_SOURCE = path.join(DIR, 'node_modules', 'agent-browser', 'bin', 'agent-browser-win32-x64.exe');
const WINDOWS_RUNNER_SOURCE = path.join(DIR, 'windows-runner.cjs');
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_LAST_VIEWS = 64;
// Longer interactive snapshots return only the part inside the browser window.
const WHOLE_PAGE_CHARS = 8000;
// Pages often react just after an action, so look again before reporting no change.
const SETTLE_DELAYS_MS = [100, 200];
// Hovers and scrolls do settle: menus and lazy content often appear late.
const NO_SETTLE_OPS = new Set(['wait', 'tab_list', 'tab_close']);
const AGENT_BROWSER_MAX_OUTPUT_CHARS = 262144;
const DEFAULT_BROWSER_ARTIFACTS_FILE = path.join(os.homedir(), '.config', 'mcp-dev-bridge', 'browser-artifacts.json');
const DEFAULT_LINUX_CHROME_PROFILES_ROOT = path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
  'mcp-dev-bridge',
  'chrome-profiles'
);
// A claimed about:blank tab that stays untouched this long is free for the next caller to reuse.
const BLANK_TAB_CLAIM_IDLE_MS = 10 * 60 * 1000;

function fastError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw fastError('INVALID_ARGUMENT', `${name} must be a non-empty string`);
  return value;
}

function stringValue(value, name) {
  if (typeof value !== 'string') throw fastError('INVALID_ARGUMENT', `${name} must be a string`);
  return value;
}

function managedTargetPoint(box, humanize) {
  const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  if (!humanize || box.width < 6 || box.height < 6) return center;
  const centralSample = () => (Math.random() + Math.random() + Math.random()) / 3;
  return {
    x: box.x + box.width * (0.2 + centralSample() * 0.6),
    y: box.y + box.height * (0.2 + centralSample() * 0.6)
  };
}

function localDelay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function targetName(value, defaultTarget) {
  const target = value ?? defaultTarget;
  if (target !== 'windows' && target !== 'linux') throw fastError('INVALID_BROWSER_TARGET', `expected windows or linux, got ${String(target)}`);
  return target;
}

function browserProfileName(value) {
  if (value === undefined) return undefined;
  const profile = requiredString(value, 'browser_profile');
  if (
    profile.length > 64
    || profile === '.'
    || profile === '..'
    || !/^[A-Za-z0-9._-]+$/.test(profile)
  ) {
    throw fastError('INVALID_ARGUMENT', 'browser_profile must be 1-64 characters using only letters, numbers, dot, underscore, or hyphen, and cannot be . or ..');
  }
  return profile;
}

function browserSelection(target, backend, profile) {
  const browserProfile = browserProfileName(profile);
  if (backend !== undefined && !BROWSER_BACKENDS.includes(backend)) {
    throw fastError('INVALID_ARGUMENT', `browser_backend must be one of: ${BROWSER_BACKENDS.join(', ')}`);
  }
  if (target === 'windows') {
    if (backend === 'bloodbrowser') throw fastError('INVALID_ARGUMENT', 'bloodbrowser runs on Linux only; pass browser_target: "linux"');
    return { browserBackend: backend ?? 'chrome', browserProfile };
  }
  if (browserProfile !== undefined && backend === undefined) {
    throw fastError(
      'INVALID_ARGUMENT',
      'browser_profile requires an explicit browser_backend for Linux: pass browser_backend: "chrome", browser_backend: "patchright", browser_backend: "bloodbrowser" (auto-create named profiles), or browser_backend: "cloakbrowser" (uses profiles defined in ~/.config/mcp-dev-bridge/browser-fast.json)'
    );
  }
  return { browserBackend: backend, browserProfile };
}

function artifactName(value) {
  const name = requiredString(value, 'upload.artifact');
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw fastError('INVALID_ARGUMENT', 'upload.artifact must contain only letters, numbers, dot, underscore, or hyphen');
  return name;
}

async function resolveApprovedArtifact(name, manifestPath) {
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') throw fastError('BROWSER_FAST_ARTIFACTS_UNAVAILABLE', `approved artifact manifest not found: ${manifestPath}`);
    throw fastError('BROWSER_FAST_ARTIFACTS_INVALID', `could not read approved artifact manifest: ${manifestPath}`, error);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw fastError('BROWSER_FAST_ARTIFACTS_INVALID', 'approved artifact manifest must be a JSON object');
  }
  const configured = manifest[name];
  if (typeof configured !== 'string' || configured.length === 0) {
    throw fastError('BROWSER_FAST_ARTIFACT_NOT_APPROVED', `artifact is not approved: ${name}`);
  }
  if (!path.isAbsolute(configured)) throw fastError('BROWSER_FAST_ARTIFACTS_INVALID', `artifact path must be absolute: ${name}`);
  let resolved;
  try {
    resolved = await fs.realpath(configured);
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new Error('not a regular file');
  } catch (error) {
    throw fastError('BROWSER_FAST_ARTIFACT_UNAVAILABLE', `approved artifact is unavailable: ${name}`, error);
  }
  return resolved;
}

function withoutLifecycle(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { lifecycle: _lifecycle, ...rest } = value;
  return rest;
}

function jsonResult(value) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value
  };
}

function errorResult(error) {
  const code = typeof error?.code === 'string' ? error.code : 'BROWSER_FAST_FAILED';
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.startsWith(`${code}: `) ? raw.slice(code.length + 2) : raw;
  return {
    isError: true,
    content: [{ type: 'text', text: `${code}: ${message}` }],
    structuredContent: { error: { code, message } }
  };
}

const activeChildProcesses = new Set();

function signalOwnedProcessGroup(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function reapActiveChildProcesses() {
  await Promise.allSettled([...activeChildProcesses].map(async child => {
    const closed = new Promise(resolve => child.once('close', resolve));
    let timer;
    try {
      signalOwnedProcessGroup(child, 'SIGTERM');
      await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
      // Descendants can retain stdout after the direct child exits.
      signalOwnedProcessGroup(child, 'SIGKILL');
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }));
}

async function runProcess(command, args, { cwd, env, input, acceptNonZero = false } = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32'
    });
    activeChildProcesses.add(child);
    const untrack = () => activeChildProcesses.delete(child);
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const overflow = stream => {
      if (settled) return;
      settled = true;
      signalOwnedProcessGroup(child, 'SIGTERM');
      reject(fastError('BROWSER_FAST_OUTPUT_LIMIT', `${stream} exceeded ${MAX_OUTPUT_BYTES} bytes`));
    };

    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_OUTPUT_BYTES) return overflow('stdout');
      stdout.push(chunk);
    });
    child.stderr.on('data', chunk => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_OUTPUT_BYTES) return overflow('stderr');
      stderr.push(chunk);
    });
    child.once('error', error => {
      untrack();
      if (settled) return;
      settled = true;
      reject(fastError('BROWSER_FAST_PROCESS_FAILED', `failed to start ${command}`, error));
    });
    child.once('close', (code, signal) => {
      untrack();
      if (settled) return;
      settled = true;
      const result = {
        code: code ?? -1,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8').trim(),
        stderr: Buffer.concat(stderr).toString('utf8').trim()
      };
      if (result.code !== 0 && !acceptNonZero) {
        reject(fastError('BROWSER_FAST_COMMAND_FAILED', result.stderr || result.stdout || `${command} exited ${result.code}`));
        return;
      }
      resolve(result);
    });

    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function parseAgentBrowserBatch(result) {
  let parsed;
  try {
    parsed = JSON.parse(result.stdout || '[]');
  } catch (error) {
    throw fastError('BROWSER_FAST_INVALID_OUTPUT', result.stderr || 'agent-browser batch returned invalid JSON', error);
  }

  let items;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === 'object' && parsed.success === false) {
    const upstreamError = parsed.error;
    const message = typeof upstreamError === 'string' && upstreamError.length > 0
      ? upstreamError
      : upstreamError && typeof upstreamError === 'object' && typeof upstreamError.message === 'string'
        ? upstreamError.message
        : typeof parsed.message === 'string' && parsed.message.length > 0
          ? parsed.message
          : result.stderr || 'agent-browser batch failed before producing a step result';
    items = [{
      success: false,
      error: message,
      ...(typeof parsed.code === 'string' && parsed.code.length > 0 ? { code: parsed.code } : {}),
      ...(parsed.data === undefined ? {} : { result: parsed.data })
    }];
  } else {
    throw fastError('BROWSER_FAST_INVALID_OUTPUT', 'agent-browser batch did not return an array or structured failure');
  }

  if (result.code !== 0 && items.length === 0) {
    throw fastError('BROWSER_FAST_COMMAND_FAILED', result.stderr || 'agent-browser batch failed before producing a step result');
  }
  return { items, stderr: result.stderr, exitCode: result.code };
}

function cdpUrl(batch) {
  const item = batch.items[0];
  if (item?.success !== true) throw fastError('BROWSER_FAST_CDP_UNAVAILABLE', item?.error || 'failed to resolve browser endpoint');
  const result = item.result;
  return typeof result === 'string' ? result
    : ['url', 'cdpUrl', 'cdp_url', 'wsEndpoint'].map(key => result?.[key]).find(value => typeof value === 'string' && value.length > 0);
}

export class AgentBrowserRunner {
  constructor({
    env = process.env,
    processRunner = runProcess,
    windowsSource = WINDOWS_AGENT_BROWSER_SOURCE,
    windowsRunnerSource = WINDOWS_RUNNER_SOURCE,
    windowsChromeEnsure,
    linuxBackendResolve = resolveLinuxBrowserBackend,
    linuxChromeProfilesRoot = DEFAULT_LINUX_CHROME_PROFILES_ROOT,
    cloakbrowserRuntime = new ManagedCloakBrowserRuntime(),
    patchrightRuntime = new ManagedPatchrightRuntime(),
    bloodbrowserRuntime = new ManagedBloodBrowserRuntime(),
    now = () => Date.now()
  } = {}) {
    this.env = env;
    this.processRunner = processRunner;
    this.windowsSource = windowsSource;
    this.windowsRunnerSource = windowsRunnerSource;
    this.windowsChromeEnsure = windowsChromeEnsure ?? ((profile, options = {}) => ensureWindowsChrome({ processRunner: this.processRunner, profile, ...options }));
    this.linuxBackendResolve = linuxBackendResolve;
    this.linuxChromeProfilesRoot = linuxChromeProfilesRoot;
    this.cloakbrowserRuntime = cloakbrowserRuntime;
    this.patchrightRuntime = patchrightRuntime;
    this.bloodbrowserRuntime = bloodbrowserRuntime;
    this.now = now;
    this.windowsAgentRuntimePromise = null;
    this.windowsEndpoints = new Map();
    this.linuxSessions = new Map();
    this.externalPinnedReady = new Map();
    this.windowsPinnedReady = new Map();
    this.externalDefaultOwned = new Map();
    this.externalDefaultInspected = new Set();
    this.cloakbrowserClaims = new Map();
    this.patchrightClaims = new Map();
    this.bloodbrowserClaims = new Map();
    this.cloakbrowserAllocationTails = new Map();
    this.tabSessions = new Map();
    this.closed = false;
  }

  async resolveWindowsBinarySource() {
    for (const candidate of [this.windowsSource, WINDOWS_AGENT_BROWSER_LEGACY_BIN_SOURCE, WINDOWS_AGENT_BROWSER_LEGACY_SOURCE]) {
      try {
        const stat = await fs.stat(candidate);
        if (stat.isFile()) return { path: candidate, size: stat.size };
      } catch {}
    }
    return null;
  }

  async windowsAgentRuntime(chrome) {
    if (!this.windowsAgentRuntimePromise) {
      this.windowsAgentRuntimePromise = (async () => {
        const runtimeDir = path.join(chrome.localAppData, 'mcp-dev-bridge', 'agent-browser', AGENT_BROWSER_VERSION);
        const windowsRuntimeDir = `${chrome.windowsLocalAppData}\\mcp-dev-bridge\\agent-browser\\${AGENT_BROWSER_VERSION}`;
        const executable = path.join(runtimeDir, 'agent-browser.exe');
        const helper = path.join(runtimeDir, 'windows-runner.cjs');
        await fs.mkdir(runtimeDir, { recursive: true });
        const source = await this.resolveWindowsBinarySource();
        if (source) {
          let install = false;
          try {
            install = (await fs.stat(executable)).size !== source.size;
          } catch {
            install = true;
          }
          if (install) await fs.copyFile(source.path, executable);
        } else {
          let exists = false;
          try {
            exists = (await fs.stat(executable)).isFile();
          } catch {}
          if (!exists) {
            const installedBinDir = path.join(runtimeDir, 'node_modules', '@agent-browser', 'cli-win32-x64-msvc', 'bin');
            const findInstalledExe = async () => {
              for (const name of ['agent-browser.exe', 'agent-browser-win32-x64.exe']) {
                const candidate = path.join(installedBinDir, name);
                try {
                  if ((await fs.stat(candidate)).isFile()) return candidate;
                } catch {}
              }
              return null;
            };
            let installedExe = await findInstalledExe();
            if (!installedExe) {
              await this.processRunner('/mnt/c/Windows/System32/cmd.exe', [
                '/d', '/c', 'npm', 'install', '--no-save', '--prefix', windowsRuntimeDir,
                `@agent-browser/cli-win32-x64-msvc@${AGENT_BROWSER_VERSION}`
              ], { cwd: '/mnt/c' });
              installedExe = await findInstalledExe();
            }
            if (!installedExe) {
              throw fastError(
                'WINDOWS_AGENT_BROWSER_BINARY_MISSING',
                `could not find agent-browser.exe or agent-browser-win32-x64.exe under ${installedBinDir}`
              );
            }
            await fs.copyFile(installedExe, executable);
          }
        }
        await fs.copyFile(this.windowsRunnerSource, helper);
        return {
          executable,
          helper,
          nodeExecutable: chrome.nodeExecutable,
          windowsExecutable: `${windowsRuntimeDir}\\agent-browser.exe`,
          windowsHelper: `${windowsRuntimeDir}\\windows-runner.cjs`
        };
      })().catch(error => {
        this.windowsAgentRuntimePromise = null;
        throw error;
      });
    }
    return this.windowsAgentRuntimePromise;
  }

  async windowsRuntime(profile, backend = 'chrome') {
    let chrome;
    if (backend === 'cloakbrowser' || backend === 'patchright') {
      const options = await resolveWindowsProfileOptions(backend, profile, this.linuxBackendResolve);
      chrome = await this.windowsChromeEnsure(profile, backend === 'cloakbrowser'
        ? { backend, cloakOptions: options }
        : { backend, patchrightOptions: options });
    } else {
      chrome = await this.windowsChromeEnsure(profile);
    }
    return { ...chrome, ...(await this.windowsAgentRuntime(chrome)) };
  }

  async runWindowsAgentBrowser(runtime, args, { input, acceptNonZero = false } = {}) {
    const wrapped = await this.processRunner(runtime.nodeExecutable, [
      runtime.windowsHelper,
      runtime.windowsExecutable,
      JSON.stringify(args),
      String(MAX_OUTPUT_BYTES)
    ], {
      cwd: '/mnt/c',
      input,
      acceptNonZero: true
    });
    let result;
    try {
      result = JSON.parse(wrapped.stdout || '{}');
    } catch (error) {
      if (isWindowsInteropError(wrapped.stderr) || isWindowsInteropError(wrapped.stdout)) {
        throw fastError('WINDOWS_INTEROP_FAILED', 'WSL-to-Windows interop failed while invoking Windows Agent Browser');
      }
      throw fastError('WINDOWS_AGENT_BROWSER_HELPER_INVALID', wrapped.stderr || 'Windows Agent Browser helper returned invalid JSON', error);
    }
    if (wrapped.code !== 0 || result?.error) {
      if (isWindowsInteropError(wrapped.stderr) || isWindowsInteropError(result?.error)) {
        throw fastError('WINDOWS_INTEROP_FAILED', 'WSL-to-Windows interop failed while invoking Windows Agent Browser');
      }
      throw fastError('WINDOWS_AGENT_BROWSER_HELPER_FAILED', result?.error || wrapped.stderr || `Windows Agent Browser helper exited ${wrapped.code}`);
    }
    const normalized = {
      code: Number.isInteger(result?.code) ? result.code : -1,
      signal: result?.signal ?? null,
      stdout: typeof result?.stdout === 'string' ? result.stdout : '',
      stderr: typeof result?.stderr === 'string' ? result.stderr : ''
    };
    if (normalized.code !== 0 && !acceptNonZero) {
      throw fastError('BROWSER_FAST_COMMAND_FAILED', normalized.stderr || normalized.stdout || `agent-browser exited ${normalized.code}`);
    }
    return normalized;
  }

  // A first attach with --pin-tab always opens an extra about:blank tab (see
  // ensureExternalPinnedSession). Attach unpinned, then choose the tab to pin: the
  // requested one, else an unused blank one, else a new one. Never a tab with content.
  async ensureWindowsPinnedSession(session, wsEndpoint, requestedTab, run) {
    const previous = this.windowsPinnedReady.get(session);
    if (previous?.wsEndpoint === wsEndpoint) return previous.ready;
    const ready = (async () => {
      const [listed] = (await run([['tab', 'list']], { pin: false })).items;
      // Leave failures to the caller's own command. A live session already has its tab.
      if (listed?.success !== true || listed.result?.lifecycle?.reused === true) return;
      const tabs = listed.result?.tabs ?? [];
      const choice = tabs.find(item => item.targetId === requestedTab) ?? tabs.find(item => item.url === 'about:blank');
      const [selected] = choice ? (await run([['tab', choice.targetId]], { pin: false })).items : [];
      if (selected?.success !== true) await run([['tab', 'new']], { pin: false });
    })();
    this.windowsPinnedReady.set(session, { wsEndpoint, ready });
    try {
      await ready;
    } catch (error) {
      this.windowsPinnedReady.delete(session);
      throw error;
    }
  }

  async windowsBatch(commands, { bail = true, browserBackend = 'chrome', browserProfile, sessionTab } = {}) {
    const runtime = await this.windowsRuntime(browserProfile, browserBackend);
    this.windowsEndpoints.set(JSON.stringify([browserBackend, browserProfile]), {
      wsEndpoint: runtime.wsEndpoint,
      browserUrl: runtime.browserUrl,
      nodeExecutable: runtime.nodeExecutable,
      windowsPageWatchHelper: runtime.windowsPageWatchHelper
    });
    const sessionBase = browserBackend === 'cloakbrowser'
      ? `${DEFAULT_SESSION_PREFIX}-windows-cloakbrowser`
      : browserBackend === 'patchright'
        ? `${DEFAULT_SESSION_PREFIX}-windows-patchright`
        : `${DEFAULT_SESSION_PREFIX}-windows`;
    const session = browserProfile === undefined ? sessionBase : `${sessionBase}-${browserProfile}`;
    const run = async (batchCommands, { pin = true } = {}) => parseAgentBrowserBatch(await this.runWindowsAgentBrowser(runtime, [
      '--session', session,
      '--cdp', runtime.wsEndpoint,
      ...(pin ? ['--pin-tab'] : []),
      '--idle-timeout', '0',
      '--max-output', String(AGENT_BROWSER_MAX_OUTPUT_CHARS),
      'batch',
      ...(bail ? ['--bail'] : []),
      '--json'
    ], {
      input: JSON.stringify(batchCommands),
      acceptNonZero: true
    }));
    const requestedTab = commands[0]?.[0] === 'tab' && commands[0].length === 2 && commands[0][1] !== 'list' && commands[0][1] !== 'new'
      ? commands[0][1] : sessionTab;
    await this.ensureWindowsPinnedSession(session, runtime.wsEndpoint, requestedTab, run);
    return {
      ...(await run(commands)),
      browserBackend,
      browserProfile: browserProfile ?? null
    };
  }

  async windowsReadOnlyProbe(selection, mode, payload = {}, signal) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.windowsProbeOnce(selection, mode, payload, signal);
      } catch (error) {
        // Eval can submit a form. A lost response cannot establish whether it ran.
        if (!['inventory', 'health', 'watch'].includes(mode) ||
            error?.code !== 'WINDOWS_INTEROP_FAILED' || attempt >= 2) throw error;
        await delay(300 * 3 ** attempt, undefined, { signal });
      }
    }
  }

  async windowsProbeOnce({ browserBackend, browserProfile }, mode, payload, signal, { retried = false } = {}) {
    const key = JSON.stringify([browserBackend, browserProfile]);
    const cached = this.windowsEndpoints.get(key);
    // Plain string endpoints are used by unit tests pointing at local loopback test servers.
    if (typeof cached === 'string') return null;
    signal?.throwIfAborted();

    let endpoint = cached && cached.browserUrl && cached.nodeExecutable && cached.windowsPageWatchHelper ? cached : null;
    const fromCache = Boolean(endpoint);
    if (!endpoint) {
      if (this.processRunner !== runProcess) return null;
      try {
        endpoint = await readWindowsProfileEndpoint({
          profile: browserProfile,
          backend: browserBackend
        });
      } catch (error) {
        if (error?.code === 'WINDOWS_INTEROP_FAILED') {
          throw fastError('WINDOWS_INTEROP_FAILED', 'WSL-to-Windows interop failed while probing Windows browser endpoint', error);
        }
        endpoint = null;
      }
      if (endpoint?.browserUrl && endpoint?.nodeExecutable && endpoint?.windowsPageWatchHelper) {
        this.windowsEndpoints.set(key, {
          wsEndpoint: endpoint.wsEndpoint,
          browserUrl: endpoint.browserUrl,
          nodeExecutable: endpoint.nodeExecutable,
          windowsPageWatchHelper: endpoint.windowsPageWatchHelper
        });
      }
    }
    if (!endpoint) {
      if (mode === 'inventory') return { tabs: [] };
      throw fastError('BROWSER_FAST_TAB_NOT_FOUND', 'no matching live page in the selected browser');
    }

    const outcome = await new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const identity = JSON.stringify([key, endpoint.browserUrl, endpoint.nodeExecutable, endpoint.windowsPageWatchHelper]);
      const idle = this.idleProbe;
      this.idleProbe = null;
      clearTimeout(idle?.timer);
      const reuse = idle?.identity === identity && idle.child.exitCode === null && !idle.child.killed;
      if (idle && !reuse) idle.child.stdin.end();
      const child = reuse ? idle.child : spawn(endpoint.nodeExecutable,
        [endpoint.windowsPageWatchHelper, mode, endpoint.browserUrl, '-', '--pipe'], {
          cwd: existsSync('/mnt/c') ? '/mnt/c' : undefined,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true
        });
      if (!reuse) {
        activeChildProcesses.add(child);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdin.on('error', () => {});
        child.once('close', () => {
          activeChildProcesses.delete(child);
          if (this.idleProbe?.child === child) {
            clearTimeout(this.idleProbe.timer);
            this.idleProbe = null;
          }
        });
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      let reusable = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        child.stdout.off('data', onData);
        child.stderr.off('data', onErrorData);
        child.off('error', onError);
        child.off('close', onClose);
        if (reusable && !this.closed && !this.idleProbe) {
          // Keep at most one idle process. Concurrent watches never queue behind each other.
          const timer = setTimeout(() => {
            this.idleProbe = null;
            child.stdin.end();
          }, 300000);
          timer.unref();
          this.idleProbe = { identity, child, timer };
        } else {
          child.stdin.end();
          if (!reusable) child.kill();
        }
        if (err) reject(err);
        else resolve(val);
      };
      const onAbort = () => finish(signal.reason);
      const onError = error => finish(fastError('WINDOWS_INTEROP_FAILED', 'Windows page probe unavailable', error));
      const onErrorData = chunk => { if (stderr.length < 4096) stderr += chunk; };
      const onClose = () => {
        if (!stdout.trim() || isWindowsInteropError(stderr)) return onError();
        parseReply(false);
      };
      const onData = chunk => {
        stdout += chunk;
        if (stdout.length > MAX_OUTPUT_BYTES)
          return finish(fastError('BROWSER_FAST_OUTPUT_LIMIT', 'Windows page probe output exceeded limit'));
        if (stdout.endsWith('\n')) parseReply(true);
      };
      const parseReply = live => {
        let parsed;
        try {
          parsed = JSON.parse(stdout);
        } catch (error) {
          if (isWindowsInteropError(stderr) || isWindowsInteropError(stdout)) return onError(error);
          return finish(fastError('WINDOWS_PAGE_PROBE_INVALID', 'Windows page probe returned invalid JSON', error));
        }
        reusable = live && parsed?.reusable === true;
        if (parsed.ok === true) return finish(null, { ok: true, result: parsed.result });
        if (mode === 'watch' && /^document changed (?:or tab closed )?during observation$/.test(parsed.message)) {
          return finish(fastError('BROWSER_FAST_DOCUMENT_CHANGED', 'Document changed during observation'));
        }
        if (parsed.code === 'ABORT_ERR') {
          const abortErr = new Error(parsed.message || 'aborted');
          abortErr.name = 'AbortError';
          return finish(abortErr);
        }
        if (parsed.code === 'BROWSER_FAST_TAB_NOT_FOUND' || parsed.code === 'INVALID_ARGUMENT' || parsed.code === 'BROWSER_FAST_INSPECT_FAILED') {
          return finish(fastError(parsed.code, parsed.message || 'probe failed'));
        }
        if (/ECONNREFUSED|fetch failed|CDP connect timeout/i.test(parsed.message || '')) {
          this.windowsEndpoints.delete(key);
          return finish(null, { stale: true });
        }
        return finish(new Error(parsed.message || stderr.trim() || 'Windows page probe failed'));
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onErrorData);
      child.once('error', onError);
      child.once('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdin.write(JSON.stringify({ mode, payload }) + '\n', error => {
        if (error && !settled) onError(error);
      });
    });

    if (outcome?.stale) {
      if (fromCache && !retried) {
        return await this.windowsProbeOnce({ browserBackend, browserProfile }, mode, payload, signal, { retried: true });
      }
      if (mode === 'inventory') return { tabs: [] };
      throw fastError('BROWSER_FAST_TAB_NOT_FOUND', 'tab closed or missing from the selected browser');
    }
    return outcome.result;
  }

  linuxSession(backend, sessionTab) {
    if (sessionTab === undefined) return backend.session;
    // Per-tab sessions only work when multiple sessions attach to one shared browser
    // (external CDP or managed CloakBrowser). A launched Linux Chrome owns one process
    // per session name, so changing the session name after listing tabs starts a second
    // browser whose tab IDs and profile lock collide with the first.
    if (backend.cdp === undefined && backend.managed !== true) return backend.session;
    const token = createHash('sha256')
      .update(`${backend.session}\0${String(sessionTab)}`)
      .digest('hex')
      .slice(0, 16);
    const session = `${DEFAULT_SESSION_PREFIX}-linux-tab-${token}`;
    this.tabSessions.set(String(sessionTab), session);
    return session;
  }

  async linuxAgentBatch(backend, commands, { bail = true, pin = true } = {}) {
    const session = backend.session;
    const env = { ...this.env, AGENT_BROWSER_NO_XVFB: '1', AGENT_BROWSER_NO_VERSION_CHECK: '1' };
    if (backend.cdp !== undefined) {
      delete env.AGENT_BROWSER_EXECUTABLE_PATH;
      delete env.AGENT_BROWSER_PROFILE;
      delete env.AGENT_BROWSER_ARGS;
    } else if (backend.profileName !== undefined) {
      const profilesRoot = path.resolve(this.linuxChromeProfilesRoot);
      const profileDir = path.resolve(profilesRoot, backend.profileName);
      if (path.dirname(profileDir) !== profilesRoot) {
        throw fastError('BROWSER_FAST_PROFILE_INVALID', `Linux Chrome profile must resolve beneath ${profilesRoot}`);
      }
      env.AGENT_BROWSER_PROFILE = profileDir;
    }
    this.linuxSessions.set(session, env);
    const idleTimeout = backend.managed === true ? '0' : '1h';
    const [command, ...launcher] = await agentBrowserCommand(AGENT_BROWSER_ROOT);
    const args = [
      ...launcher,
      '--session', session,
      ...(backend.cdp === undefined ? [] : ['--cdp', backend.cdp]),
      '--headed',
      ...(pin ? ['--pin-tab'] : []),
      '--idle-timeout', idleTimeout,
      '--max-output', String(AGENT_BROWSER_MAX_OUTPUT_CHARS),
      'batch'
    ];
    if (bail) args.push('--bail');
    args.push('--json');
    const result = await this.processRunner(command, args, {
      env,
      input: JSON.stringify(commands),
      acceptNonZero: true
    });
    return parseAgentBrowserBatch(result);
  }

  managedRuntimeFor(browser) {
    if (browser === 'bloodbrowser') return this.bloodbrowserRuntime;
    return browser === 'patchright' ? this.patchrightRuntime : this.cloakbrowserRuntime;
  }

  managedClaimsFor(browser) {
    if (browser === 'bloodbrowser') return this.bloodbrowserClaims;
    return browser === 'patchright' ? this.patchrightClaims : this.cloakbrowserClaims;
  }

  managedKey(browser, profileName) {
    return `${browser}:${profileName}`;
  }

  isManagedCloakBrowserCommand(command) {
    const op = command?.[0];
    return ['click', 'fill', 'type', 'check', 'uncheck', 'select', 'press', 'hover', 'drag'].includes(op)
      || (op === 'mouse' && command?.[1] === 'wheel');
  }

  // Finds the session's current page and runs the given commands on it in the same process.
  async activeManagedPage(backend, commands = []) {
    const listed = await this.linuxAgentBatch(backend, [['tab', 'list'], ...commands], { bail: true });
    const [item, ...results] = listed.items;
    if (item?.success !== true) throw fastError('BROWSER_FAST_COMMAND_FAILED', item?.error || 'failed to inspect current tab');
    const tabs = item.result?.tabs ?? [];
    const active = tabs.find(tab => tab.active === true) ?? tabs[0];
    const targetId = active?.targetId ?? active?.tabId;
    if (!targetId) throw fastError('BROWSER_FAST_COMMAND_FAILED', 'browser has no active tab');
    const page = await this.managedRuntimeFor(backend.browser).pageForTarget(backend.profileName, targetId);
    return { page, results };
  }

  async managedRefBox(backend, ref) {
    const batch = await this.linuxAgentBatch(backend, [['get', 'box', ref]], { bail: true });
    return this.refBox(batch.items[0], ref);
  }

  refBox(item, ref) {
    if (item?.success !== true) return { error: item?.error || `could not resolve ${ref}` };
    const box = item.result ?? {};
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) return { error: `invalid bounding box for ${ref}` };
    return { box };
  }

  async managedCloakBrowserCommand(backend, command) {
    const op = command[0];
    const humanize = backend.profile?.humanize === true;
    const fail = error => ({ command, success: false, error });
    const uncertain = error => ({ command, success: false, uncertain: true, error });
    const lookups = op === 'drag'
      ? [['get', 'box', command[1]], ['get', 'box', command[2]]]
      : op === 'press' || op === 'mouse' ? [] : [['focus', command[1]]];
    let page;
    let results;
    try {
      ({ page, results } = await this.activeManagedPage(backend, lookups));
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    const focusError = lookups[0]?.[0] === 'focus' && results[0]?.success !== true
      ? results[0]?.error || `could not focus ${command[1]}`
      : null;

    try {
      if (op === 'click' || op === 'hover') {
        const ref = command[1];
        if (!focusError) {
          const focused = page.locator(':focus');
          if (await focused.count() === 1) {
            if (op === 'click') await focused.click();
            else await focused.hover();
            return { command, success: true, error: null, result: { target: ref } };
          }
        }

        const resolved = await this.managedRefBox(backend, ref);
        if (resolved.error) return fail(focusError || resolved.error);
        const point = managedTargetPoint(resolved.box, humanize);
        if (op === 'click') await page.mouse.click(point.x, point.y);
        else await page.mouse.move(point.x, point.y);
        return { command, success: true, error: null, result: { target: ref } };
      }

      if (op === 'drag') {
        const source = this.refBox(results[0], command[1]);
        if (source.error) return fail(source.error);
        const destination = this.refBox(results[1], command[2]);
        if (destination.error) return fail(destination.error);
        const sourcePoint = managedTargetPoint(source.box, humanize);
        const destinationPoint = managedTargetPoint(destination.box, humanize);
        // With humanize on, CloakBrowser curves every page.mouse.move, including this held one.
        await page.mouse.move(sourcePoint.x, sourcePoint.y);
        if (humanize) await localDelay(100 + Math.random() * 100);
        await page.mouse.down();
        try {
          if (humanize) await localDelay(80 + Math.random() * 120);
          await page.mouse.move(destinationPoint.x, destinationPoint.y);
          if (humanize) await localDelay(60 + Math.random() * 100);
        } finally {
          await page.mouse.up();
        }
        return { command, success: true, error: null, result: { source: command[1], destination: command[2] } };
      }

      if (op === 'mouse' && command[1] === 'wheel') {
        const deltaY = Number(command[2]);
        const deltaX = Number(command[3]);
        if (humanize && (Math.abs(deltaX) > 120 || Math.abs(deltaY) > 120)) {
          const steps = Math.min(12, Math.max(2, Math.ceil(Math.max(Math.abs(deltaX), Math.abs(deltaY)) / 100)));
          let remX = deltaX;
          let remY = deltaY;
          for (let i = 0; i < steps; i += 1) {
            const left = steps - i;
            const stepX = left === 1 ? remX : Math.round(remX / left);
            const stepY = left === 1 ? remY : Math.round(remY / left);
            remX -= stepX;
            remY -= stepY;
            await page.mouse.wheel(stepX, stepY);
            if (left > 1) await localDelay(35 + Math.random() * 45);
          }
        } else {
          await page.mouse.wheel(deltaX, deltaY);
        }
        return { command, success: true, error: null, result: { delta_y: deltaY, delta_x: deltaX } };
      }

      if (op === 'press') {
        await page.keyboard.press(command[1]);
        return { command, success: true, error: null, result: { key: command[1] } };
      }

      if (['fill', 'type', 'check', 'uncheck', 'select'].includes(op)) {
        const ref = command[1];
        if (focusError) return fail(focusError);
        const focused = page.locator(':focus');
        if (op === 'fill') await focused.fill(command[2]);
        else if (op === 'type') {
          if (humanize) await focused.hover();
          await focused.type(command[2]);
        }
        else if (op === 'check') await focused.check();
        else if (op === 'uncheck') await focused.uncheck();
        else await focused.selectOption(command[2]);
        return { command, success: true, error: null, result: { target: ref } };
      }

      return null;
    } catch (error) {
      return uncertain(error instanceof Error ? error.message : String(error));
    }
  }

  async managedLinuxBatch(backend, commands, { bail = true } = {}) {
    const items = [];
    const stderr = [];
    let exitCode = 0;
    let index = 0;

    while (index < commands.length) {
      if (this.isManagedCloakBrowserCommand(commands[index])) {
        const item = await this.managedCloakBrowserCommand(backend, commands[index]);
        items.push(item);
        if (item?.success !== true) {
          exitCode = 1;
          if (bail) break;
        }
        index += 1;
        continue;
      }

      let end = index + 1;
      while (end < commands.length && !this.isManagedCloakBrowserCommand(commands[end])) end += 1;
      const batch = await this.linuxAgentBatch(backend, commands.slice(index, end), { bail });
      items.push(...batch.items);
      if (batch.stderr) stderr.push(batch.stderr);
      if (batch.exitCode !== 0) exitCode = batch.exitCode;
      if (bail && batch.items.some(item => item?.success !== true)) break;
      index = end;
    }

    return { items, stderr: stderr.join('\n'), exitCode };
  }

  async ensureExternalPinnedSession(selected, session, sessionTab) {
    // Attaching a new session with --pin-tab always opens an extra about:blank tab.
    // An unpinned attach borrows an existing tab instead, so select ours first.
    // Every later command passes --pin-tab, which pins that selection in place.
    if (!/^\d{2,5}$/.test(String(selected.cdp || ''))
        || !/^[a-f0-9]{32}$/i.test(String(sessionTab || ''))) return;
    const previous = this.externalPinnedReady.get(session);
    if (previous) return previous;
    const initialization = (async () => {
      const { pages } = await readExternalCdpPages(selected.cdp);
      if (!pages.has(sessionTab)) {
        throw fastError('BROWSER_FAST_TAB_NOT_FOUND', `tab ${sessionTab} is no longer open in the selected browser`);
      }
      const bound = await this.linuxAgentBatch({ ...selected, session }, [['tab', sessionTab]], { bail: true, pin: false });
      if (bound.items?.[0]?.success !== true) {
        throw fastError('BROWSER_FAST_PIN_INIT_FAILED', bound.items?.[0]?.error || 'could not bind pre-existing tab');
      }
    })().catch(error => {
      this.externalPinnedReady.delete(session);
      throw error;
    });
    this.externalPinnedReady.set(session, initialization);
    return initialization;
  }

  // Headed Chrome opens its own New Tab page beside the tab Agent Browser uses.
  // Call this only right after launching that Chrome, before anyone else can own a tab.
  async closeStartupNewTab(backend) {
    const { port } = new URL(cdpUrl(await this.linuxAgentBatch(backend, [['get', 'cdp-url']])));
    const { websocket, pages } = await readExternalCdpPages(port);
    const startup = [...pages].filter(([, url]) => url === 'chrome://newtab/');
    if (startup.length === 1 && pages.size > 1) await closeExternalOwnedPage(websocket, startup[0][0]);
  }

  async linuxBatch(commands, { bail = true, browserBackend, browserProfile, sessionTab } = {}) {
    const selected = await this.linuxBackendResolve({ browser: browserBackend, profile: browserProfile });
    const session = this.linuxSession(selected, sessionTab);
    if (selected.managed === true) {
      const runtime = await this.withCloakBrowserAllocation(`shared:${selected.profileName}`,
        () => this.managedRuntimeFor(selected.browser).ensure(selected));
      const backend = { ...selected, session, cdp: runtime.cdp };
      // Serialized with tab allocation so the before/after inventory sees one new page.
      await this.withCloakBrowserAllocation(this.managedKey(selected.browser, selected.profileName),
        () => this.ensureExternalPinnedSession(backend, session, sessionTab));
      const result = await this.managedLinuxBatch(backend, commands, { bail });
      return { ...result, browserBackend: selected.browser, browserProfile: selected.profileName };
    }
    await this.ensureExternalPinnedSession(selected, session, sessionTab);
    let initialInventory;
    const checkDefault = sessionTab === undefined && /^\d{2,5}$/.test(String(selected.cdp || ''))
      && !this.externalDefaultInspected.has(session);
    if (checkDefault) {
      this.externalDefaultInspected.add(session);
      initialInventory = await readExternalCdpPages(selected.cdp);
    }
    const result = await this.linuxAgentBatch({ ...selected, session }, commands, { bail });
    if (selected.cdp === undefined && result.items.some(item => item?.result?.lifecycle?.launched === true)) {
      await this.closeStartupNewTab({ ...selected, session }).catch(() => {}); // Cosmetic: never fail the caller's batch.
    }
    if (initialInventory) {
      try {
        const later = await readExternalCdpPages(selected.cdp);
        const initialPage = result.items?.[0]?.result?.tabs?.find(t => t.active === true)?.targetId;
        const added = [...later.pages].filter(([id]) => !initialInventory.pages.has(id));
        if (later.websocket === initialInventory.websocket && added.length === 1
          && added[0][0] === initialPage && added[0][1] === 'about:blank') {
          this.externalDefaultOwned.set(session, {
            port: selected.cdp, websocket: initialInventory.websocket, targetId: initialPage,
          });
        }
      } catch {} // No speculative ownership when provider discovery is incomplete.
    }
    return { ...result, browserBackend: selected.browser, browserProfile: selected.profileName ?? null };
  }

  async withCloakBrowserAllocation(profileName, operation) {
    const previous = this.cloakbrowserAllocationTails.get(profileName) ?? Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => gate);
    this.cloakbrowserAllocationTails.set(profileName, tail);
    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (this.cloakbrowserAllocationTails.get(profileName) === tail) this.cloakbrowserAllocationTails.delete(profileName);
    }
  }

  async resolveSelection(target, { browserBackend, browserProfile } = {}) {
    if (target !== 'linux') return { browserBackend: browserBackend ?? 'chrome', browserProfile };
    const selected = await this.linuxBackendResolve({ browser: browserBackend, profile: browserProfile });
    return {
      browserBackend: selected.browser,
      browserProfile: selected.profileName
    };
  }

  claimTab(target, { browserBackend, browserProfile, tab } = {}) {
    if (target !== 'linux' || !MANAGED_LINUX_BACKENDS.has(browserBackend) || !browserProfile || !tab) return;
    const map = this.managedClaimsFor(browserBackend);
    const claims = map.get(browserProfile) ?? new Map();
    claims.set(tab, this.now());
    map.set(browserProfile, claims);
  }

  releaseTab(target, { browserBackend, browserProfile, tab } = {}) {
    if (target !== 'linux' || !tab) return;
    if (MANAGED_LINUX_BACKENDS.has(browserBackend) && browserProfile) {
      this.managedClaimsFor(browserBackend).get(browserProfile)?.delete(tab);
    }
    const session = this.tabSessions.get(String(tab));
    if (session) {
      this.externalPinnedReady.delete(session);
      this.tabSessions.delete(String(tab));
    }
  }

  async prepareObservation(target, { browserBackend, browserProfile, tab } = {}) {
    if (target !== 'linux') return { tab, browserBackend, browserProfile };
    const selected = await this.linuxBackendResolve({ browser: browserBackend, profile: browserProfile });
    if (selected.managed !== true) {
      return { tab, browserBackend: selected.browser, browserProfile: selected.profileName };
    }

    const runtime = this.managedRuntimeFor(selected.browser);
    const claimsMap = this.managedClaimsFor(selected.browser);
    const allocKey = this.managedKey(selected.browser, selected.profileName);
    await this.withCloakBrowserAllocation(`shared:${selected.profileName}`, () => runtime.ensure(selected));
    return await this.withCloakBrowserAllocation(allocKey, async () => {
      const liveTargets = await runtime.listTargets(selected.profileName);
      const liveIds = new Set(liveTargets.map(item => item.targetId));
      const isBlankUrl = url => url === 'about:blank' || url === 'chrome://newtab/' || url === '';
      const blankIds = new Set(liveTargets.filter(item => isBlankUrl(item.url)).map(item => item.targetId));
      const claims = claimsMap.get(selected.profileName) ?? new Map();
      const now = this.now();
      for (const [claimed, claimedAt] of claims) {
        // Drop a claim on a tab that died, and release a claim on a blank tab after a long
        // idle period. An empty tab holds no caller's work, so the next caller may reuse it
        // instead of opening another tab. A tab with content stays claimed.
        if (!liveIds.has(claimed)) claims.delete(claimed);
        else if (blankIds.has(claimed) && now - claimedAt > BLANK_TAB_CLAIM_IDLE_MS) claims.delete(claimed);
      }

      let targetId = tab;
      if (targetId !== undefined && !liveIds.has(targetId)) {
        this.releaseTab(target, { browserBackend: selected.browser, browserProfile: selected.profileName, tab: targetId });
        throw fastError(
          'BROWSER_FAST_TAB_NOT_FOUND',
          `tab ${targetId} is no longer open in managed ${selected.browser} profile ${selected.profileName}; call observe() without tab to attach to an active tab`
        );
      }
      if (targetId === undefined) {
        const reusableBlank = liveTargets.find(item => blankIds.has(item.targetId) && !claims.has(item.targetId));
        targetId = reusableBlank?.targetId ?? (claims.size === 0 ? liveTargets[0]?.targetId : undefined);
        if (targetId === undefined) targetId = (await runtime.newTarget(selected.profileName)).targetId;
      }
      claims.set(targetId, now);
      claimsMap.set(selected.profileName, claims);
      return {
        tab: targetId,
        browserBackend: selected.browser,
        browserProfile: selected.profileName
      };
    });
  }

  async targetBatch(target, commands, options) {
    return target === 'windows'
      ? this.windowsBatch(commands, options)
      : this.linuxBatch(commands, options);
  }

  // Only borrow a provider-owned live endpoint. Never ensure a browser,
  // select a tab or allocate a pinned session for discovery or a watch.
  async linuxReadOnlyProbe({ browserBackend, browserProfile }, mode, payload, signal) {
    const selected = await this.linuxBackendResolve({ browser: browserBackend, profile: browserProfile });
    if (selected.managed || !selected.cdp) return null;
    signal?.throwIfAborted();
    const { targets } = await readExternalCdpPages(selected.cdp);
    return targetProbe.readOnlyProbe(mode, targets, payload, signal ?? new AbortController().signal);
  }

  // Null when this browser cannot say which refs are on screen without a new connection.
  async offscreenRefs(target, { browserBackend, browserProfile }, tab, refs) {
    if (target !== 'linux' || !MANAGED_LINUX_BACKENDS.has(browserBackend)) return null;
    try {
      return await offscreenRefs(await this.managedRuntimeFor(browserBackend).pageForTarget(browserProfile, tab), refs);
    } catch {
      return null; // The caller then returns the whole page.
    }
  }

  async withPages(target, { browserBackend, browserProfile }, tab, read) {
    const TARGET_IDENTIFY_TIMEOUT_MS = 3000;
    let endpoint;
    let browserTargets = null;
    if (target === 'windows') {
      const entry = this.windowsEndpoints.get(JSON.stringify([browserBackend, browserProfile]));
      endpoint = typeof entry === 'string' ? entry : entry?.wsEndpoint;
    } else {
      const selected = await this.linuxBackendResolve({ browser: browserBackend, profile: browserProfile });
      if (selected.managed) {
        const runtime = this.managedRuntimeFor(selected.browser);
        const profileName = selected.profileName ?? browserProfile;
        if (tab) {
          const page = await runtime.pageForTarget(profileName, tab);
          return read([{ targetId: tab, page }]);
        }
        try {
          return read(await runtime.listTargets(profileName));
        } catch (error) {
          if (String(error.code).endsWith('_RUNTIME_UNAVAILABLE')) return read([]);
          throw error;
        }
      }
      if (selected.cdp) {
        endpoint = (await readExternalCdpPages(selected.cdp)).websocket;
      } else if (this.linuxSessions.has(selected.session)) {
        // Agent Browser guarantees a get-only cdp-url batch cannot launch.
        endpoint = cdpUrl(await this.linuxAgentBatch(selected, [['get', 'cdp-url']]));
      }
    }
    if (!endpoint) return read([]);
    if (!browserTargets) {
      // Browser-level identity from the same endpoint, without attaching to
      // any renderer. Failure leaves the bounded fallback below in charge.
      try {
        const wsUrl = loopbackUrl(endpoint, ['ws:', 'wss:']);
        browserTargets = await readBrowserLevelTargets(`http://${wsUrl.host}`);
      } catch {
        browserTargets = null;
      }
    }
    // A tab absent from the browser-level inventory is stale; fail without
    // connecting or attaching to any other tab's renderer.
    if (tab && browserTargets && !browserTargets.some(item => item.targetId === tab)) return read([]);
    const url = loopbackUrl(endpoint, ['ws:', 'wss:']);
    const { chromium } = await import('playwright-core');
    const connection = await chromium.connectOverCDP(url.href, { noDefaults: true, timeout: 5000 });
    try {
      const pageContexts = new Map();
      const allPages = [];
      for (const context of connection.contexts()) {
        for (const page of context.pages()) {
          pageContexts.set(page, context);
          allPages.push(page);
        }
      }
      const identifyPage = page => this.cloakbrowserRuntime.targetIdForPage({ context: pageContexts.get(page) }, page);
      if (browserTargets) {
        if (tab) {
          const hit = browserTargets.find(item => item.targetId === tab);
          const { page, timedOut } = await findPageForBrowserTarget(
            allPages, hit, identifyPage, { timeoutMs: TARGET_IDENTIFY_TIMEOUT_MS }
          );
          if (!page && timedOut) {
            throw fastError(
              'BROWSER_FAST_TARGET_TIMEOUT',
              `tab ${tab} exists but could not be identified within ${TARGET_IDENTIFY_TIMEOUT_MS}ms`
            );
          }
          return await read(page ? [{ targetId: tab, page }] : []);
        }
        const correlated = correlatePagesWithTargets(browserTargets, allPages);
        return await read(browserTargets.map(item => ({
          targetId: item.targetId, url: item.url, title: item.title, page: correlated.get(item.targetId)
        })));
      }
      // Fallback without a browser-level snapshot: identify pages in parallel
      // and bounded, never serially, so one hung peer cannot suppress the rest.
      if (tab) {
        const { page, timedOut } = await findPageByTargetId(allPages, tab, identifyPage, {
          timeoutMs: TARGET_IDENTIFY_TIMEOUT_MS
        });
        if (!page && timedOut) {
          throw fastError(
            'BROWSER_FAST_TARGET_TIMEOUT',
            `tab ${tab} could not be identified within ${TARGET_IDENTIFY_TIMEOUT_MS}ms`
          );
        }
        return await read(page ? [{ targetId: tab, page }] : []);
      }
      const identified = await Promise.all(allPages.map(async page => {
        let timer;
        try {
          const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('target identification timed out')), TARGET_IDENTIFY_TIMEOUT_MS);
          });
          const targetId = await Promise.race([identifyPage(page), timeout]);
          return { targetId, page };
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      }));
      return await read(identified.filter(Boolean));
    } finally {
      // close() on a connectOverCDP client disconnects only this client.
      await connection.close();
    }
  }

  async tabOpener(target, tab, options) {
    const batch = await this.targetBatch(target, [['get', 'cdp-url']], { ...options, bail: true });
    const info = await readTargetInfo(cdpUrl(batch), tab);
    return info.openerId;
  }

  async pathForTarget(target, file) {
    if (target !== 'windows') return file;
    const translated = await this.processRunner('wslpath', ['-w', file]);
    if (!translated.stdout) throw fastError('BROWSER_FAST_ARTIFACT_PATH_FAILED', `could not translate artifact path for Windows: ${file}`);
    return translated.stdout;
  }

  async batch(target, commands, { bail = true, tab, browserBackend, browserProfile, sessionTab } = {}) {
    if (this.closed) throw fastError('BROWSER_FAST_CLOSED', 'browser-fast runner is shut down');
    if (tab !== undefined) {
      try {
        const requestedTab = requiredString(tab, 'tab');
        const listing = await this.targetBatch(target, [['tab', 'list']], {
          bail: true,
          browserBackend,
          browserProfile,
          sessionTab: sessionTab ?? requestedTab
        });
        const listed = listing.items[0];
        if (listed?.success !== true) {
          return { items: [], stderr: listing.stderr, exitCode: 1, contextError: listed?.error || 'failed to inspect current tab context' };
        }
        const tabs = listed.result?.tabs ?? [];
        const current = tabs.find(item => item.active === true) ?? tabs[0];
        const currentTab = current?.targetId ?? current?.tabId;
        if (!currentTab || currentTab !== requestedTab) {
          const stillOpen = tabs.some(item => (item.targetId ?? item.tabId) === requestedTab);
          const recovery = stillOpen
            ? `tab ${requestedTab} is still open but not active; call observe({ tab: "${requestedTab}" }) to refocus and refresh refs before executing`
            : `tab ${requestedTab} is no longer open (closed or from another backend/profile); call observe() without tab to attach to an active tab`;
          return {
            items: [],
            stderr: listing.stderr,
            exitCode: 1,
            contextError: `TAB_CONTEXT_MISMATCH: requested ${requestedTab}, current ${currentTab ?? 'none'}; ${recovery}`
          };
        }
        if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') return listing;
      } catch (error) {
        return { items: [], stderr: '', exitCode: 1, contextError: error instanceof Error ? error.message : String(error) };
      }
    }
    try {
      return await this.targetBatch(target, commands, { bail, browserBackend, browserProfile, sessionTab });
    } catch (error) {
      if (target !== 'windows') throw error;
      const message = error instanceof Error ? error.message : String(error);
      return {
        items: commands.map(command => ({ command, success: false, uncertain: true, error: message })),
        stderr: '',
        exitCode: 1
      };
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idleProbe?.timer);
    this.idleProbe?.child.stdin.end();
    this.idleProbe = null;
    if (this.processRunner === runProcess) await reapActiveChildProcesses();
    const sessions = [...this.linuxSessions];
    this.linuxSessions.clear();
    this.externalPinnedReady.clear();
    this.windowsPinnedReady.clear();
    this.tabSessions.clear();
    const defaultOwned = [...this.externalDefaultOwned.values()];
    this.externalDefaultOwned.clear();
    this.externalDefaultInspected.clear();
    const [command, ...launcher] = await agentBrowserCommand(AGENT_BROWSER_ROOT);
    await Promise.all(sessions.map(([session, env]) => this.processRunner(command, [
      ...launcher,
      '--session', session,
      'close'
    ], { env, acceptNonZero: true }).catch(() => {})));
    for (const owned of defaultOwned) {
      try {
        const current = await readExternalCdpPages(owned.port);
        if (current.websocket !== owned.websocket || current.pages.get(owned.targetId) !== 'about:blank') continue;
        await closeExternalOwnedPage(owned.websocket, owned.targetId);
      } catch {} // Never close other clients' tabs on ambiguous state.
    }
    await Promise.all([this.cloakbrowserRuntime.close(), this.patchrightRuntime.close(), this.bloodbrowserRuntime.close()]);
  }
}

function snapshotCommand(scope, includeUrls) {
  const command = ['snapshot'];
  if (scope === 'interactive') command.push('-i');
  else if (scope === 'compact') command.push('-c', '-d', '6');
  else if (scope !== 'full' && scope !== 'none') throw fastError('INVALID_ARGUMENT', `unknown observe scope: ${String(scope)}`);
  if (includeUrls) command.push('-u');
  return command;
}

function directRef(value, name) {
  const ref = requiredString(value, name);
  return ref.startsWith('e') && /^e\d+$/.test(ref) ? `@${ref}` : ref;
}

function directTarget(action) {
  return directRef(action.target, `${action.op}.target`);
}

export function actionCommand(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) throw fastError('INVALID_ARGUMENT', 'each action must be an object');
  const op = requiredString(action.op, 'action.op');
  switch (op) {
    case 'navigate': return ['open', requiredString(action.url, 'navigate.url')];
    case 'back': return ['back'];
    case 'forward': return ['forward'];
    case 'reload': return ['reload'];
    case 'click': return ['click', directTarget(action)];
    case 'fill': return ['fill', directTarget(action), stringValue(action.value, 'fill.value')];
    case 'type': return ['type', directTarget(action), requiredString(action.value, 'type.value')];
    case 'check': return ['check', directTarget(action)];
    case 'uncheck': return ['uncheck', directTarget(action)];
    case 'upload': return ['upload', directTarget(action), requiredString(action.file, 'upload.file')];
    case 'select': {
      if (!Array.isArray(action.values) || action.values.length !== 1 || typeof action.values[0] !== 'string') {
        throw fastError('INVALID_ARGUMENT', 'select.values must contain exactly one string');
      }
      return ['select', directTarget(action), action.values[0]];
    }
    case 'press': return ['press', requiredString(action.key, 'press.key')];
    case 'hover': return ['hover', directTarget(action)];
    case 'drag': return ['drag', directTarget(action), directRef(action.destination, 'drag.destination')];
    case 'scroll': {
      const deltaX = action.delta_x ?? 0;
      const deltaY = action.delta_y ?? 0;
      if (!Number.isInteger(deltaX) || !Number.isInteger(deltaY) || (deltaX === 0 && deltaY === 0)) {
        throw fastError('INVALID_ARGUMENT', 'scroll requires integer delta_x/delta_y with at least one non-zero value');
      }
      return ['mouse', 'wheel', String(deltaY), String(deltaX)];
    }
    case 'wait': {
      const modes = [action.text !== undefined, action.milliseconds !== undefined].filter(Boolean).length;
      if (modes !== 1) throw fastError('INVALID_ARGUMENT', 'wait requires exactly one of text or milliseconds');
      if (action.text !== undefined) return ['wait', '--text', requiredString(action.text, 'wait.text')];
      if (!Number.isInteger(action.milliseconds) || action.milliseconds < 0) throw fastError('INVALID_ARGUMENT', 'wait.milliseconds must be a non-negative integer');
      return ['wait', String(action.milliseconds)];
    }
    case 'tab_list': return ['tab', 'list'];
    case 'tab_new': return action.url === undefined ? ['tab', 'new'] : ['tab', 'new', requiredString(action.url, 'tab_new.url')];
    case 'tab_switch': return ['tab', requiredString(action.tab, 'tab_switch.tab')];
    case 'tab_close': return action.tab === undefined ? ['tab', 'close'] : ['tab', 'close', requiredString(action.tab, 'tab_close.tab')];
    default: throw fastError('INVALID_ARGUMENT', `unsupported action op: ${op}`);
  }
}

const START_TAB_HINT = 'On managed Linux, run `wh-browser open <url>` or observe with scope "compact" and no tab, then execute navigate using active_tab. On Windows or external browsers, open may navigate the current tab. Use only a task-owned or explicitly shared tab. Keep the same browser selectors.';

function requiredTab(value) {
  if (value === undefined || value === null || value === '') {
    throw fastError('INVALID_ARGUMENT', `tab must be a non-empty string. ${START_TAB_HINT}`);
  }
  return requiredString(value, 'tab');
}

function unknownToolError(name) {
  return fastError('UNKNOWN_BROWSER_FAST_TOOL', `unknown tool: ${name}. Tools are observe, execute, inspect and watch. Page actions such as navigate and click are execute actions. ${START_TAB_HINT}`);
}

const MAX_TAB_BINDINGS = 512;

class TabBindingRegistry {
  constructor(maxEntries = MAX_TAB_BINDINGS) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  get(tabId) {
    if (typeof tabId !== 'string' || tabId.length === 0) return undefined;
    const binding = this.entries.get(tabId);
    if (!binding) return undefined;
    this.entries.delete(tabId);
    this.entries.set(tabId, binding);
    return binding;
  }

  bind(tabId, { target, browserBackend, browserProfile }) {
    if (typeof tabId !== 'string' || tabId.length === 0 || !target) return;
    const normalized = {
      target,
      browserBackend: browserBackend ?? undefined,
      browserProfile: browserProfile ?? undefined
    };
    this.entries.delete(tabId);
    this.entries.set(tabId, normalized);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
  }

  bindMany(tabIds, binding) {
    for (const tabId of tabIds) this.bind(tabId, binding);
  }

  evict(tabId) {
    if (typeof tabId === 'string' && tabId.length > 0) this.entries.delete(tabId);
  }

  clear() {
    this.entries.clear();
  }
}

function formatBinding(binding) {
  return `browser_target="${binding.target}", browser_backend=${binding.browserBackend ? `"${binding.browserBackend}"` : 'default'}, browser_profile=${binding.browserProfile ? `"${binding.browserProfile}"` : 'none'}`;
}

// A dialog or a navigating frame can stall renderer calls. Preserve the
// target ID and cached URL even when that page cannot report focus or title.
// Entries may carry browser-level identity (targetId/url/title) with no page
// object at all when correlation is ambiguous; identity then comes from the
// browser inventory alone and no renderer probe is attempted for that tab.
async function inventoryItem(entry) {
  const targetId = entry.targetId ?? entry.tabId;
  const page = entry.page;
  let url = entry.url;
  if (url === undefined && page) {
    try { url = page.url(); } catch { url = ''; }
  }
  const fallback = { targetId, url: url ?? '', title: entry.title ?? '', active: entry.active === true };
  if (!page || typeof page.title !== 'function' || typeof page.evaluate !== 'function') return fallback;
  let timer;
  try {
    const [title, active] = await Promise.race([
      Promise.all([page.title(), page.evaluate(() => document.hasFocus())]),
      new Promise(resolve => { timer = setTimeout(() => resolve([null, false]), 300); })
    ]);
    return { ...fallback, title: entry.title ?? title ?? '', active };
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export class FastBrowser {
  // defaultTarget is resolved once so an invalid MCP_BROWSER_DEFAULT_TARGET fails at startup.
  constructor({
    runner = new AgentBrowserRunner(),
    memoryRoot,
    artifactManifestPath = DEFAULT_BROWSER_ARTIFACTS_FILE,
    defaultTarget = defaultBrowserTarget(),
    settleDelays = SETTLE_DELAYS_MS
  } = {}) {
    if (!runner || typeof runner.batch !== 'function') throw new TypeError('runner with batch() is required');
    this.runner = runner;
    this.settleDelays = settleDelays;
    this.defaultTarget = defaultTarget;
    this.memoryRoot = memoryRoot;
    this.artifactManifestPath = artifactManifestPath;
    this.operationTails = new Map();
    this.tabBindings = new TabBindingRegistry();
    this.lastViews = new Map(); // tab -> the snapshot its caller last received
  }

  async withTargetLock(target, operation) {
    const previous = this.operationTails.get(target) ?? Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => gate);
    this.operationTails.set(target, tail);
    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (this.operationTails.get(target) === tail) this.operationTails.delete(target);
    }
  }

  async close() {
    this.tabBindings.clear();
    if (typeof this.runner.close === 'function') await this.runner.close();
  }

  resolveBoundCallSelectors({ browser_target, browser_backend, browser_profile, tab }) {
    const bound = typeof tab === 'string' && tab.length > 0 ? this.tabBindings.get(tab) : undefined;
    if (!bound) {
      return {
        target: targetName(browser_target, this.defaultTarget),
        requested: browserSelection(targetName(browser_target, this.defaultTarget), browser_backend, browser_profile)
      };
    }

    const conflicts = [];
    if (browser_target !== undefined) {
      const explicitTarget = targetName(browser_target, this.defaultTarget);
      if (explicitTarget !== bound.target) conflicts.push(`browser_target="${explicitTarget}"`);
    }
    if (browser_backend !== undefined) {
      if (!BROWSER_BACKENDS.includes(browser_backend)) {
        throw fastError('INVALID_ARGUMENT', `browser_backend must be one of: ${BROWSER_BACKENDS.join(', ')}`);
      }
      if (bound.browserBackend !== undefined && browser_backend !== bound.browserBackend) {
        conflicts.push(`browser_backend="${browser_backend}"`);
      }
    }
    if (browser_profile !== undefined) {
      const explicitProfile = browserProfileName(browser_profile);
      if (explicitProfile !== bound.browserProfile) {
        conflicts.push(`browser_profile="${explicitProfile}"`);
      }
    }
    if (conflicts.length > 0) {
      throw fastError(
        'TAB_BINDING_MISMATCH',
        `tab ${tab} is bound to ${formatBinding(bound)}, which conflicts with requested ${conflicts.join(', ')}. Omit the conflicting selector to reuse the bound tab, or call observe() without tab on the new target/backend/profile.`
      );
    }

    const effectiveTarget = browser_target ?? bound.target;
    const effectiveBackend = browser_backend ?? bound.browserBackend;
    const effectiveProfile = browser_profile ?? bound.browserProfile;
    return {
      target: targetName(effectiveTarget, this.defaultTarget),
      requested: browserSelection(targetName(effectiveTarget, this.defaultTarget), effectiveBackend, effectiveProfile)
    };
  }

  async listTabsUnlocked(target, options = {}) {
    const listed = await this.runner.batch(target, [['tab', 'list']], { bail: true, ...options });
    if (listed.contextError) return { error: listed.contextError };
    const item = listed.items[0];
    if (item?.success !== true) return { error: item?.error || 'tab list failed' };
    return {
      tabs: item.result?.tabs ?? [],
      browserBackend: listed.browserBackend,
      browserProfile: listed.browserProfile
    };
  }

  probeReadOnly(target, selection, mode, payload, signal) {
    return target === 'windows'
      ? this.runner.windowsReadOnlyProbe?.(selection, mode, payload, signal)
      : this.runner.linuxReadOnlyProbe?.(selection, mode, payload, signal);
  }

  async inventory(target, selection, includeUrls) {
    const supported = typeof this.runner.withPages === 'function';
    let items;
    const probed = await this.probeReadOnly(target, selection, 'inventory', {});
    if (probed) items = probed.tabs;
    if (items === undefined) {
      if (supported) {
        items = await this.runner.withPages(target, selection, undefined,
          pages => Promise.all(pages.map(inventoryItem)));
      } else {
        const listed = await this.listTabsUnlocked(target, selection);
        if (listed.error) throw fastError('BROWSER_FAST_OBSERVE_FAILED', listed.error);
        items = listed.tabs;
      }
    }
    const tabs = items.map(item => ({
      tab_id: item.targetId ?? item.tabId, active: item.active === true,
      title: item.title, ...(includeUrls ? { url: item.url } : {})
    }));
    this.tabBindings.bindMany(tabs.map(item => item.tab_id), { target, ...selection });
    return {
      browser_target: target, browser_backend: selection.browserBackend ?? null,
      browser_profile: selection.browserProfile ?? null,
      active_tab: tabs.find(item => item.active)?.tab_id ?? null, tabs,
      capabilities: { watch: supported, health: supported },
      ...(tabs.length === 0 ? { hint: START_TAB_HINT } : {})
    };
  }

  async readOnlyTab(target, selection, tab, options, signal) {
    if (!this.runner.withPages) throw fastError('BROWSER_FAST_UNSUPPORTED', 'this runner does not support page probes');
    signal?.throwIfAborted();
    let page;
    try {
      const mode = options ? 'watch' : 'health';
      const probed = await this.probeReadOnly(target, selection, mode, options ? { tab, options } : { tab }, signal);
      if (probed) return probed;
      return await this.runner.withPages(target, selection, tab, async pages => {
        page = pages.find(item => item.targetId === tab)?.page;
        if (!page) throw fastError('BROWSER_FAST_TAB_NOT_FOUND', 'no matching live page in the selected browser');
        return readPage(page, options, signal);
      });
    } catch (error) {
      if (page?.isClosed() || String(error.code).endsWith('_TARGET_NOT_FOUND') || error.code === 'BROWSER_FAST_TAB_NOT_FOUND') {
        this.forgetTab(tab);
        throw fastError('BROWSER_FAST_TAB_NOT_FOUND', 'tab closed or missing from the selected browser', error);
      }
      throw error;
    }
  }

  async watch(args = {}, signal) {
    const options = watchOptions(args);
    const { target, requested } = this.resolveBoundCallSelectors(args);
    const selection = await this.resolvedSelection(target, requested);
    const result = await this.readOnlyTab(target, selection, args.tab, options, signal);
    return { tab: args.tab, ...result };
  }

  // sessionTab without tab means the caller has just used that session, so nothing needs selecting.
  // Changes are reported against `since`, the views the caller has already received.
  async observeUnlocked(target, { scope = 'interactive', include_urls = false, area = 'visible', tab, browserBackend, browserProfile, sessionTab, changes = false, since = this.lastViews } = {}) {
    let selectedTab = tab === undefined ? undefined : requiredString(tab, 'tab');
    const runnerOptions = { browserBackend, browserProfile, sessionTab: sessionTab ?? selectedTab };
    const look = [snapshotCommand(scope, include_urls), ['tab', 'list']];
    const succeeded = result => !result.contextError && result.items.length > 0 && result.items.every(item => item?.success === true);
    let batch;
    if (selectedTab === undefined && sessionTab !== undefined) {
      batch = await this.runner.batch(target, look, { bail: true, ...runnerOptions });
      if (!succeeded(batch) || !batch.items[1]?.result?.tabs?.some(item => item.active === true)) batch = undefined;
    }
    if (!batch) {
      if (selectedTab === undefined) {
        const listed = await this.listTabsUnlocked(target, runnerOptions);
        if (listed.error) throw fastError('BROWSER_FAST_OBSERVE_FAILED', listed.error);
        const current = listed.tabs.find(item => item.active === true) ?? listed.tabs[0];
        selectedTab = current?.targetId ?? current?.tabId;
        if (!selectedTab) throw fastError('BROWSER_FAST_OBSERVE_FAILED', 'browser has no tab available');
        runnerOptions.sessionTab ??= selectedTab;
      }
      const commands = [['tab', selectedTab], ...(scope === 'none' ? [] : look)];
      batch = await this.runner.batch(target, commands, { bail: true, ...runnerOptions });
      if (batch.contextError) throw fastError('BROWSER_FAST_OBSERVE_FAILED', batch.contextError);
      if (batch.items[0]?.success !== true) throw fastError('BROWSER_FAST_OBSERVE_FAILED', batch.items[0]?.error || `failed to select tab ${selectedTab}`);
      if (!succeeded(batch)) {
        const failed = batch.items.find(item => item?.success !== true);
        throw fastError('BROWSER_FAST_OBSERVE_FAILED', failed?.error || 'observe command failed');
      }
      batch.items = batch.items.slice(1);
    }
    const { items } = batch;
    const selected = {
      browserBackend: batch.browserBackend ?? browserBackend ?? (target === 'windows' ? 'chrome' : null),
      browserProfile: batch.browserProfile ?? browserProfile ?? null
    };
    if (scope === 'none') {
      this.tabBindings.bind(selectedTab, { target, ...selected });
      return { browser_target: target, browser_backend: selected.browserBackend, browser_profile: selected.browserProfile, active_tab: selectedTab };
    }
    const snapshotItem = items[0]?.result ?? {};
    const tabItem = items[1]?.result ?? {};
    const tabs = (tabItem.tabs ?? []).map(item => ({
      tab_id: item.targetId ?? item.tabId,
      target_id: item.targetId,
      active: item.active === true,
      title: item.title,
      url: item.url
    }));
    const origin = snapshotItem.origin ?? tabs.find(item => item.active)?.url ?? null;
    const memory = await resolveBrowserMemory(origin, { root: this.memoryRoot });
    const { browserBackend: resolvedBackend, browserProfile: resolvedProfile } = selected;
    const activeTab = tabs.find(item => item.active)?.tab_id ?? null;
    this.tabBindings.bindMany(
      [activeTab, ...tabs.map(item => item.tab_id)].filter(Boolean),
      { target, browserBackend: resolvedBackend, browserProfile: resolvedProfile }
    );
    // Every ref, role and name is already in the snapshot text.
    const page = snapshotItem.snapshot ?? '';
    const previous = since.get(activeTab);
    let snapshot = page;
    let partial;
    if (area === 'visible' && scope === 'interactive' && activeTab && page.length > WHOLE_PAGE_CHARS) {
      const offscreen = await this.runner.offscreenRefs?.(target, selected, activeTab, snapshotRefs(page, snapshotItem.refs));
      if (offscreen?.size > 0) {
        const visible = visibleSnapshot(page, offscreen);
        snapshot = visible.text;
        partial = `on-screen part only, ${visible.shown} of ${visible.total} lines; scroll, or observe with area "page" for the rest`;
      }
    }
    const diff = changes && previous && previous.scope === scope && previous.include_urls === include_urls && previous.area === area
      ? snapshotChanges(previous.snapshot, snapshot, partial ? page : '')
      : null;
    const tabsKey = JSON.stringify(tabs);
    const memoryKey = JSON.stringify(memory);
    if (activeTab) {
      this.lastViews.delete(activeTab);
      this.lastViews.set(activeTab, { scope, include_urls, area, snapshot, page, tabsKey, memoryKey });
      if (this.lastViews.size > MAX_LAST_VIEWS) this.lastViews.delete(this.lastViews.keys().next().value);
    }
    const reply = { browser_target: target, browser_backend: resolvedBackend, browser_profile: resolvedProfile, active_tab: activeTab, origin };
    if (diff === null) return { ...reply, snapshot, ...(partial ? { partial } : {}), tabs, memory };
    return {
      ...reply,
      changes: diff,
      ...(diff === '' && previous.page !== page ? { offscreen_changed: true } : {}),
      ...(previous.tabsKey === tabsKey ? {} : { tabs }),
      ...(previous.memoryKey === memoryKey ? {} : { memory })
    };
  }

  forgetTab(tab) {
    this.tabBindings.evict(tab);
    this.lastViews.delete(tab);
  }

  operationKey(target, { browserBackend, browserProfile, tab } = {}) {
    if (target !== 'linux') return `${target}:${browserBackend ?? 'chrome'}:${browserProfile ?? 'default'}`;
    return `${target}:${browserBackend ?? 'default'}:${browserProfile ?? '-'}:${tab ?? 'browser'}`;
  }

  async resolvedSelection(target, selection) {
    if (typeof this.runner.resolveSelection !== 'function') return selection;
    return await this.runner.resolveSelection(target, selection);
  }

  async observe({ browser_target, browser_backend, browser_profile, scope = 'interactive', include_urls, area = 'visible', tab } = {}) {
    const requestedTab = tab === undefined ? undefined : requiredString(tab, 'tab');
    const { target, requested } = this.resolveBoundCallSelectors({
      browser_target,
      browser_backend,
      browser_profile,
      tab: requestedTab
    });
    const selection = await this.resolvedSelection(target, requested);
    if (!['visible', 'page'].includes(area)) throw fastError('INVALID_ARGUMENT', `unknown observe area: ${String(area)}`);
    if (scope === 'tabs') return this.inventory(target, selection, include_urls ?? true);
    let prepared;
    try {
      prepared = typeof this.runner.prepareObservation === 'function'
        ? await this.runner.prepareObservation(target, { ...selection, tab: requestedTab })
        : { ...selection, tab: requestedTab };
    } catch (error) {
      if (error?.code === 'BROWSER_FAST_TAB_NOT_FOUND' && requestedTab) this.forgetTab(requestedTab);
      throw error;
    }
    const selectedTab = prepared.tab === undefined ? undefined : requiredString(prepared.tab, 'tab');
    const key = this.operationKey(target, { ...prepared, tab: selectedTab });
    return this.withTargetLock(key, () => this.observeUnlocked(target, {
      scope,
      include_urls,
      area,
      tab: selectedTab,
      browserBackend: prepared.browserBackend,
      browserProfile: prepared.browserProfile,
      sessionTab: selectedTab
    }));
  }

  async execute({ browser_target, browser_backend, browser_profile, actions, stop_on_error = true, final_state = 'changes', tab } = {}) {
    const requestedTab = requiredTab(tab);
    const { target, requested } = this.resolveBoundCallSelectors({
      browser_target,
      browser_backend,
      browser_profile,
      tab: requestedTab
    });
    const selection = await this.resolvedSelection(target, requested);
    const sessionSelection = { ...selection, sessionTab: requestedTab };
    if (!Array.isArray(actions) || actions.length === 0) throw fastError('INVALID_ARGUMENT', 'actions must be a non-empty array');
    const preparedActions = [];
    for (const action of actions) {
      if (action?.op !== 'upload') {
        preparedActions.push(action);
        continue;
      }
      const artifact = artifactName(action.artifact);
      const approvedPath = await resolveApprovedArtifact(artifact, this.artifactManifestPath);
      const file = typeof this.runner.pathForTarget === 'function'
        ? await this.runner.pathForTarget(target, approvedPath)
        : approvedPath;
      preparedActions.push({ ...action, file });
    }
    const actionCommands = preparedActions.map(actionCommand);

    return this.withTargetLock(this.operationKey(target, { ...selection, tab: requestedTab }), async () => {
      const initial = await this.listTabsUnlocked(target, { tab: requestedTab, ...sessionSelection });
      if (initial.error) {
        if (/is no longer open/.test(initial.error)) {
          this.forgetTab(requestedTab);
          this.runner.releaseTab?.(target, {
            browserBackend: selection.browserBackend,
            browserProfile: selection.browserProfile,
            tab: requestedTab
          });
        }
        return {
          browser_target: target,
          outcome: 'failed',
          context_error: initial.error,
          steps: actions.map((action, index) => ({ index, op: action.op, status: 'not_run' }))
        };
      }

      const items = Array.from({ length: actions.length });
      let transitionError;
      let index = 0;

      while (index < actionCommands.length && !transitionError) {
        const relativeClick = actionCommands.slice(index).findIndex(command => command[0] === 'click');
        const clickIndex = relativeClick === -1 ? actionCommands.length : index + relativeClick;

        if (clickIndex > index) {
          const batch = await this.runner.batch(target, actionCommands.slice(index, clickIndex), {
            bail: stop_on_error !== false,
            ...sessionSelection
          });
          if (batch.contextError) {
            transitionError = batch.contextError;
            break;
          }
          for (let itemIndex = 0; itemIndex < clickIndex - index; itemIndex += 1) {
            items[index + itemIndex] = batch.items[itemIndex];
          }
          if (stop_on_error !== false && batch.items.some(item => item?.success !== true)) break;
          index = clickIndex;
        }

        if (index >= actionCommands.length) break;

        const before = index === 0 ? initial : await this.listTabsUnlocked(target, sessionSelection);
        if (before.error) {
          transitionError = `failed to inspect tabs before click: ${before.error}`;
          break;
        }
        const beforeIds = new Set(before.tabs.map(item => item.targetId ?? item.tabId).filter(Boolean));
        const click = await this.runner.batch(target, [actionCommands[index]], { bail: true, ...sessionSelection });
        if (click.contextError) {
          transitionError = click.contextError;
          break;
        }
        const clickItem = click.items[0];
        items[index] = clickItem;
        index += 1;

        if (clickItem?.success === true || clickItem?.uncertain === true) {
          const after = await this.listTabsUnlocked(target, sessionSelection);
          if (after.error) {
            transitionError = `click completed but new-tab detection failed: ${after.error}`;
            break;
          }
          const newTabs = after.tabs.filter(item => {
            const id = item.targetId ?? item.tabId;
            return id && !beforeIds.has(id);
          });
          if (newTabs.length > 1) {
            transitionError = `click opened multiple new tabs (${newTabs.length}); refusing to choose one`;
            break;
          }
          if (newTabs.length === 1) {
            const newTab = newTabs[0].targetId ?? newTabs[0].tabId;
            const openerTab = before.tabs.find(item => item.active === true) ?? before.tabs[0];
            const openerId = openerTab?.targetId ?? openerTab?.tabId;
            try {
              const actualOpener = await this.runner.tabOpener(target, newTab, sessionSelection);
              if (!openerId || actualOpener !== openerId) {
                transitionError = `new tab ${newTab} cannot be attributed to clicked tab ${openerId ?? 'unknown'}; observe the intended tab before continuing`;
                break;
              }
            } catch (error) {
              transitionError = `new tab ${newTab} ownership could not be verified: ${error instanceof Error ? error.message : String(error)}`;
              break;
            }
            const nextSessionSelection = { ...sessionSelection, sessionTab: newTab };
            const selected = await this.runner.batch(target, [['tab', newTab]], { bail: true, ...nextSessionSelection });
            const selectedItem = selected.items[0];
            if (selected.contextError || selectedItem?.success !== true) {
              transitionError = `click opened tab ${newTab}, but binding it failed: ${selected.contextError || selectedItem?.error || 'tab selection failed'}`;
              break;
            }
            sessionSelection.sessionTab = newTab;
            const boundBackend = initial.browserBackend ?? selection.browserBackend ?? (target === 'windows' ? 'chrome' : undefined);
            const boundProfile = initial.browserProfile ?? selection.browserProfile;
            this.tabBindings.bind(newTab, { target, browserBackend: boundBackend, browserProfile: boundProfile });
            this.runner.claimTab?.(target, { browserBackend: boundBackend, browserProfile: boundProfile, tab: newTab });
          }
        }

        if (stop_on_error !== false && clickItem?.success !== true) break;
      }

      const resolvedBackend = initial.browserBackend ?? selection.browserBackend ?? (target === 'windows' ? 'chrome' : null);
      const resolvedProfile = initial.browserProfile ?? selection.browserProfile ?? null;
      const steps = actions.map((action, index) => {
        const item = items[index];
        if (!item) return { index, op: action.op, status: 'not_run' };
        if (item.success === true) {
          if (action.op === 'tab_new') {
            const createdTab = item.result?.targetId ?? item.result?.tabId;
            if (createdTab) {
              this.tabBindings.bind(createdTab, { target, browserBackend: resolvedBackend, browserProfile: resolvedProfile });
              this.runner.claimTab?.(target, { browserBackend: resolvedBackend, browserProfile: resolvedProfile, tab: createdTab });
            }
          } else if (action.op === 'tab_close') {
            const closedTab = action.tab ?? requestedTab;
            this.forgetTab(closedTab);
            this.runner.releaseTab?.(target, { browserBackend: resolvedBackend, browserProfile: resolvedProfile, tab: closedTab });
          }
          return { index, op: action.op, status: 'completed', result: withoutLifecycle(item.result) };
        }
        if (item.uncertain === true) return { index, op: action.op, status: 'unknown', error: item.error || 'action outcome is uncertain' };
        return { index, op: action.op, status: 'failed', error: item.error || 'browser action failed' };
      });
      const failedAt = steps.find(step => step.status === 'failed' || step.status === 'unknown')?.index;
      const completedCount = steps.filter(step => step.status === 'completed').length;
      const hasUnknown = steps.some(step => step.status === 'unknown');
      const outcome = hasUnknown
        ? completedCount > 0 ? 'partial' : 'unknown'
        : completedCount === 0 && (failedAt !== undefined || transitionError)
          ? 'failed'
          : failedAt !== undefined || transitionError || steps.some(step => step.status === 'not_run')
            ? 'partial'
            : 'completed';

      let finalState;
      let finalStateError;
      if (final_state !== 'none') {
        try {
          if (!['changes', 'interactive', 'compact', 'full'].includes(final_state)) throw fastError('INVALID_ARGUMENT', `unknown final_state: ${String(final_state)}`);
          const changes = final_state === 'changes';
          const view = changes ? this.lastViews.get(sessionSelection.sessionTab) : undefined;
          // Every look compares with what the caller last saw, not with the look before it.
          const since = new Map(this.lastViews);
          const look = () => this.observeUnlocked(target, {
            since,
            scope: changes ? view?.scope ?? 'interactive' : final_state,
            include_urls: view?.include_urls,
            area: view?.area,
            changes,
            ...sessionSelection
          });
          finalState = await look();
          const lastDone = steps.findLast(step => step.status === 'completed');
          if (lastDone && !NO_SETTLE_OPS.has(lastDone.op)) {
            for (const ms of this.settleDelays) {
              if (finalState.changes !== '' || finalState.offscreen_changed) break;
              await localDelay(ms);
              finalState = await look();
            }
          }
        } catch (error) {
          finalStateError = error instanceof Error ? error.message : String(error);
        }
      }

      return {
        browser_target: target,
        browser_backend: resolvedBackend,
        browser_profile: resolvedProfile,
        outcome,
        failed_at: failedAt,
        transition_error: transitionError,
        steps,
        final_state: finalState,
        final_state_error: finalStateError
      };
    });
  }

  async inspect({
    browser_target,
    browser_backend,
    browser_profile,
    tab,
    kind,
    clear = false,
    filter,
    expression,
    full_page = false,
    annotate = false,
    path: outputPath
  } = {}, signal) {
    const requestedTab = requiredTab(tab);
    const { target, requested } = this.resolveBoundCallSelectors({
      browser_target,
      browser_backend,
      browser_profile,
      tab: requestedTab
    });
    const selection = await this.resolvedSelection(target, requested);
    const sessionSelection = { ...selection, sessionTab: requestedTab };
    const inspectKind = requiredString(kind, 'kind');

    let command;
    let screenshotPath;
    switch (inspectKind) {
      case 'health':
        return {
          browser_target: target, browser_backend: selection.browserBackend ?? null,
          browser_profile: selection.browserProfile ?? null, tab: requestedTab, kind,
          result: await this.readOnlyTab(target, selection, requestedTab, undefined, signal)
        };
      case 'console':
        command = clear ? ['console', '--clear'] : ['console'];
        break;
      case 'errors':
        command = clear ? ['errors', '--clear'] : ['errors'];
        break;
      case 'network':
        command = ['network', 'requests'];
        if (clear) command.push('--clear');
        if (filter !== undefined) command.push('--filter', requiredString(filter, 'filter'));
        break;
      case 'eval': {
        const evalExpression = requiredString(expression, 'expression');
        if (target === 'windows' && typeof this.runner.windowsReadOnlyProbe === 'function') {
          let probed;
          try {
            probed = await this.runner.windowsReadOnlyProbe(
              selection,
              'eval',
              { tab: requestedTab, expression: evalExpression },
              signal
            );
          } catch (error) {
            if (error?.code === 'BROWSER_FAST_TAB_NOT_FOUND') {
              this.forgetTab(requestedTab);
            }
            throw error;
          }
          if (probed !== null) {
            return {
              browser_target: target,
              browser_backend: selection.browserBackend ?? 'chrome',
              browser_profile: selection.browserProfile ?? null,
              tab: requestedTab,
              kind: inspectKind,
              result: withoutLifecycle(probed)
            };
          }
        }
        command = ['eval', evalExpression];
        break;
      }
      case 'vitals':
        command = ['vitals'];
        break;
      case 'screenshot': {
        const rawPath = outputPath === undefined
          ? path.join(os.tmpdir(), `browser-fast-shot-${Date.now()}.png`)
          : requiredString(outputPath, 'path');
        screenshotPath = target === 'windows' && !/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(rawPath) && typeof this.runner.pathForTarget === 'function'
          ? await this.runner.pathForTarget(target, rawPath)
          : rawPath;
        command = ['screenshot', screenshotPath];
        if (full_page) command.push('--full');
        if (annotate) command.push('--annotate');
        break;
      }
      default:
        throw fastError('INVALID_ARGUMENT', `unsupported inspect kind: ${inspectKind}`);
    }

    return this.withTargetLock(this.operationKey(target, { ...selection, tab: requestedTab }), async () => {
      const batch = await this.runner.batch(target, [command], { bail: true, tab: requestedTab, ...sessionSelection });
      if (batch.contextError) {
        if (/is no longer open/.test(batch.contextError)) {
          this.forgetTab(requestedTab);
          this.runner.releaseTab?.(target, {
            browserBackend: selection.browserBackend,
            browserProfile: selection.browserProfile,
            tab: requestedTab
          });
          throw fastError('BROWSER_FAST_TAB_NOT_FOUND', batch.contextError);
        }
        if (batch.contextError.startsWith('WINDOWS_INTEROP_FAILED:')) {
          throw fastError('WINDOWS_INTEROP_FAILED', batch.contextError.slice('WINDOWS_INTEROP_FAILED:'.length).trim());
        }
        if (batch.contextError.startsWith('TAB_CONTEXT_MISMATCH:')) {
          throw fastError('TAB_CONTEXT_MISMATCH', batch.contextError.slice('TAB_CONTEXT_MISMATCH:'.length).trim());
        }
        throw fastError('BROWSER_FAST_INSPECT_FAILED', batch.contextError);
      }
      const item = batch.items[0];
      if (item?.success !== true) {
        throw fastError('BROWSER_FAST_INSPECT_FAILED', item?.error || `inspect ${inspectKind} failed`);
      }
      return {
        browser_target: target,
        browser_backend: batch.browserBackend ?? selection.browserBackend ?? (target === 'windows' ? 'chrome' : null),
        browser_profile: batch.browserProfile ?? selection.browserProfile ?? null,
        tab: requestedTab,
        kind: inspectKind,
        ...(screenshotPath === undefined ? {} : { path: screenshotPath }),
        result: withoutLifecycle(item.result)
      };
    });
  }
}

const ACTION_SCHEMA = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: ['navigate', 'back', 'forward', 'reload', 'click', 'fill', 'type', 'check', 'uncheck', 'upload', 'select', 'press', 'hover', 'drag', 'scroll', 'wait', 'tab_list', 'tab_new', 'tab_switch', 'tab_close']
    },
    target: { type: 'string', minLength: 1, description: 'Opaque element ref/uid from the latest observe result. Do not invent CSS/XPath selectors.' },
    value: { type: 'string' },
    artifact: { type: 'string', minLength: 1, pattern: '^[A-Za-z0-9._-]+$', description: 'Logical approved artifact name from the local browser-artifacts manifest; arbitrary filesystem paths are not accepted.' },
    values: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 1 },
    key: { type: 'string', minLength: 1 },
    destination: { type: 'string', minLength: 1, description: 'Opaque destination element ref/uid from the latest observe result for drag.' },
    delta_x: { type: 'integer', description: 'Horizontal wheel delta in CSS pixels; positive scrolls right.' },
    delta_y: { type: 'integer', description: 'Vertical wheel delta in CSS pixels; positive scrolls down.' },
    text: { type: 'string', minLength: 1 },
    url: { type: 'string', minLength: 1 },
    milliseconds: { type: 'integer', minimum: 0 },
    tab: { type: 'string', minLength: 1 }
  },
  required: ['op'],
  additionalProperties: false
};

export function createBrowserFastServer({ browser } = {}) {
  if (!browser || typeof browser.observe !== 'function' || typeof browser.execute !== 'function') {
    throw new TypeError('browser with observe() and execute() is required');
  }
  const resolvedDefaultTarget = browser.defaultTarget ?? defaultBrowserTarget();
  const mcp = new McpServer(
    { name: 'browser-fast', version: '0.1.0' },
    {
      instructions: `Fast resource-local browser interaction. Default target on this host: "${resolvedDefaultTarget}". Use observe scope=tabs for inventory and capabilities without allocating a tab. Use watch for read-only waits. On managed Linux Patchright, CloakBrowser or Blood Browser, a snapshot observe without tab starts the browser if needed and allocates an independent tab workspace; reuse the returned active_tab for that task. Within this session, execute, inspect, and observe({ tab }) automatically inherit browser_target/browser_backend/browser_profile from the observed tab unless conflicting selectors are passed. Observe for stable refs/tabs plus bounded local site memory, execute mechanical sequences locally, and never assume failed or partial batches are safe to replay.`
    }
  );
  mcp.server.registerCapabilities({ tools: {} });
  mcp.server.setRequestHandler('tools/list', async () => ({ tools: [
    {
      name: 'observe',
      description: 'Return compact interactive browser state with stable tab IDs, element refs, and bounded read-only local policy/site/platform memory for the current URL when available. Scope tabs returns existing tab metadata and watch/health capabilities without claiming or activating a page. For snapshots on managed Linux Patchright, CloakBrowser or Blood Browser, omitting tab starts the browser if needed and allocates an independent tab workspace; pass a prior active_tab to continue that workspace. Unknown sites remain valid with empty memory.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          browser_target: { type: 'string', enum: ['windows', 'linux'], description: `Omit for this host's default (currently "${resolvedDefaultTarget}"). Use "linux" or "windows" with chrome, patchright, or cloakbrowser; bloodbrowser is Linux only.` },
          browser_backend: { type: 'string', enum: BROWSER_BACKENDS, description: 'Select Chrome, Patchright (stealth Chrome without session limits), CloakBrowser, or Blood Browser (Linux only: an experimental headless non-Chromium engine for public pages; no stealth, media or sign-ins). Omit for the host default; on Linux, set explicitly whenever browser_profile is set (chrome, patchright and bloodbrowser auto-create named profiles; cloakbrowser uses pre-defined profiles). On Windows, patchright and cloakbrowser share the same named profile directory and can swap cleanly.' },
          browser_profile: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$', description: 'Optional named persistent profile on Windows or Linux. Omit for the existing shared default. Windows patchright and cloakbrowser share %LOCALAPPDATA%\\mcp-dev-bridge\\cloakbrowser\\profiles\\<name> so one profile can swap between both.' },
          scope: { type: 'string', enum: ['interactive', 'compact', 'full', 'tabs', 'none'], default: 'interactive', description: 'interactive lists controls, compact and full add page text, tabs only lists tabs, none only claims a tab and returns its ID.' },
          area: { type: 'string', enum: ['visible', 'page'], default: 'visible', description: 'A long interactive snapshot on managed Linux browsers returns only what is on screen, and partial says how much. Use page for all of it.' },
          include_urls: { type: 'boolean', description: 'Include link addresses. Off by default for snapshots, on for scope tabs.' },
          tab: { type: 'string', minLength: 1, description: 'Optional stable tab ID or CDP target ID to continue/select before observing. For managed Linux Patchright, CloakBrowser or Blood Browser, omit it to allocate an independent workspace; reuse the returned active_tab on later observations for the same task.' }
        },
        additionalProperties: false
      }
    },
    {
      name: 'execute',
      description: 'Execute multiple mechanical browser actions locally in one call, including hover, wheel scroll, drag, and upload by logical approved artifact name rather than raw filesystem paths. Managed Patchright and CloakBrowser route supported input through their humanized Playwright layer while Agent Browser keeps refs and tab identity. After a click, exactly one new tab is followed before later actions only when Chromium verifies its opener is the clicked tab; multiple new tabs or unverifiable ownership stop the sequence without guessing. Defaults to fail-fast, never auto-retries, and reports completed/failed/unknown/not-run steps plus what changed on the page so partial step outcomes are explicit.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          browser_target: { type: 'string', enum: ['windows', 'linux'], description: 'Optional when tab was returned by observe in this session (inherited automatically); if provided, must match the tab binding.' },
          browser_backend: { type: 'string', enum: BROWSER_BACKENDS, description: 'Optional when tab was returned by observe in this session (inherited automatically); if provided, must match the tab binding.' },
          browser_profile: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$', description: 'Optional when tab was returned by observe in this session (inherited automatically); if provided, must match the tab binding. Omit if observe returned null.' },
          tab: { type: 'string', minLength: 1, description: 'Required tab ID from the latest observe result. Execution validates that the pinned Agent Browser session is still on this exact tab and fails closed on mismatch; it does not switch tabs.' },
          actions: { type: 'array', items: ACTION_SCHEMA, minItems: 1, maxItems: 64 },
          stop_on_error: { type: 'boolean', default: true, description: 'Stop at the first failed action. The executor never retries actions automatically.' },
          final_state: { type: 'string', enum: ['changes', 'none', 'interactive', 'compact', 'full'], default: 'changes', description: 'changes returns only snapshot lines added (+) or removed (-) since this tab was last returned, each group under one unchanged line; an empty string means nothing on screen changed within about 300 ms, and earlier refs on unchanged lines stay valid. tabs and memory appear only when they changed. It returns a full snapshot instead for a new page or a large change. The other values always return a full snapshot, or none.' }
        },
        required: ['tab', 'actions'],
        additionalProperties: false
      }
    },
    {
      name: 'inspect',
      description: 'Run compact diagnostics on the observed tab without starting a separate DevTools child: health (readiness and login or verification hints), console logs, page errors, network requests, JavaScript eval, Core Web Vitals (reloads the page, so unsaved input is lost), or screenshots saved to a file path.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          browser_target: { type: 'string', enum: ['windows', 'linux'], description: 'Optional when tab was returned by observe in this session (inherited automatically); if provided, must match the tab binding.' },
          browser_backend: { type: 'string', enum: BROWSER_BACKENDS, description: 'Optional when tab was returned by observe in this session (inherited automatically); if provided, must match the tab binding.' },
          browser_profile: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$', description: 'Optional when tab was returned by observe in this session (inherited automatically); if provided, must match the tab binding. Omit if observe returned null.' },
          tab: { type: 'string', minLength: 1, description: 'Required tab ID from the latest observe result. Validated fail-closed before inspecting.' },
          kind: { type: 'string', enum: ['console', 'errors', 'network', 'eval', 'vitals', 'screenshot', 'health'], description: 'Diagnostic operation to run on the pinned tab.' },
          clear: { type: 'boolean', default: false, description: 'Clear buffered console/errors/network records after reading.' },
          filter: { type: 'string', minLength: 1, description: 'Optional substring filter for kind=network.' },
          expression: { type: 'string', minLength: 1, description: 'JavaScript expression for kind=eval.' },
          full_page: { type: 'boolean', default: false, description: 'Full-page capture for kind=screenshot.' },
          annotate: { type: 'boolean', default: false, description: 'Add ref labels for kind=screenshot.' },
          path: { type: 'string', minLength: 1, description: 'Optional output PNG file path for kind=screenshot.' }
        },
        required: ['tab', 'kind'],
        additionalProperties: false
      }
    },
    {
      name: 'watch',
      description: 'Wait on an existing tab without locking it. Choose one CSS selector, text or URL substring. Selectors allow one bounded text or attribute extraction. Document changes interrupt DOM watches. No JavaScript input.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: watchSchema
    }
  ] }));
  mcp.server.setRequestHandler('tools/call', async (request, ctx) => {
    const signal = ctx.mcpReq.signal;
    try {
      if (typeof browser.callTool === 'function') {
        return await browser.callTool(request.params.name, request.params.arguments ?? {}, signal);
      }
      if (request.params.name === 'observe') return jsonResult(await browser.observe(request.params.arguments ?? {}));
      if (request.params.name === 'execute') return jsonResult(await browser.execute(request.params.arguments ?? {}));
      if (request.params.name === 'watch') return jsonResult(await browser.watch(request.params.arguments ?? {}, signal));
      if (request.params.name === 'inspect') return jsonResult(await browser.inspect(request.params.arguments ?? {}, signal));
      return errorResult(unknownToolError(request.params.name));
    } catch (error) {
      return errorResult(error);
    }
  });
  return mcp;
}

// Proxies browser-fast tool calls lazily over the single per-user wh-browser fast daemon
// socket so Antigravity, Pi, OpenCode, 1MCP, and wh-browser CLI share one CloakBrowser
// lifecycle, tab-claim table, and TabBindingRegistry without CLOAKBROWSER_PROFILE_IN_USE.
class SharedDaemonBrowserProxy {
  constructor({ env = process.env, defaultTarget, cliPath = WH_BROWSER_CLI } = {}) {
    this.env = env;
    this.defaultTarget = defaultTarget;
    this.explicitTargetOverride = typeof process.env.MCP_BROWSER_DEFAULT_TARGET === 'string'
      && process.env.MCP_BROWSER_DEFAULT_TARGET.length > 0
      ? defaultTarget
      : undefined;
    this.cliPath = cliPath;
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
    this.runDir = path.join(runtimeDir, 'wh-browser');
    this.socketPath = path.join(this.runDir, 'fast.sock');
    this.lockDir = path.join(this.runDir, 'fast.start.lock');
    this.ensuring = null;
  }

  probe() {
    return daemonIdentity.probe(this.socketPath);
  }

  async acquireStartLock() {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        await fs.mkdir(this.lockDir, { mode: 0o700 });
        return async () => { await fs.rmdir(this.lockDir).catch(() => {}); };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const stat = await fs.stat(this.lockDir);
          if (Date.now() - stat.mtimeMs > 15000) {
            await fs.rmdir(this.lockDir).catch(() => {});
            continue;
          }
        } catch {}
        if (await this.probe()) return null;
        await localDelay(50);
      }
    }
    return async () => {};
  }

  async ensureDaemon() {
    if (await this.probe()) return;
    if (this.ensuring) return this.ensuring;
    this.ensuring = (async () => {
      await fs.mkdir(this.runDir, { recursive: true, mode: 0o700 });
      const release = await this.acquireStartLock();
      if (release === null) return;
      try {
        if (await this.probe()) return;
        await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [this.cliPath, '__daemon', 'fast'], {
            detached: true,
            env: this.env,
            stdio: ['ignore', 'ignore', 'ignore', 'ipc']
          });
          child.once('message', () => { child.disconnect(); child.unref(); resolve(); });
          child.once('error', reject);
          child.once('exit', code => reject(fastError('BROWSER_FAST_DAEMON_FAILED', `shared browser-fast daemon exited (${code})`)));
        });
      } finally {
        await release();
      }
    })().finally(() => {
      this.ensuring = null;
    });
    return this.ensuring;
  }

  sendOnce(method, params, signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      let connected = false;
      let out = '';
      const socket = net.connect(this.socketPath);
      const cancel = () => {
        socket.destroy();
        reject(signal.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      socket.once('close', () => signal?.removeEventListener('abort', cancel));
      socket.setTimeout(SHARED_DAEMON_CALL_TIMEOUT_MS, () => {
        socket.destroy();
        reject(fastError('BROWSER_FAST_DAEMON_TIMEOUT', 'shared browser-fast daemon call timed out'));
      });
      socket.once('connect', () => {
        connected = true;
        socket.write(`${JSON.stringify({ method, params, ...daemonIdentity.identity })}\n`);
      });
      socket.on('data', chunk => { out += chunk; });
      socket.once('end', () => {
        try {
          resolve(JSON.parse(out));
        } catch (error) {
          reject(fastError('BROWSER_FAST_DAEMON_INVALID', 'shared browser-fast daemon returned invalid JSON', error));
        }
      });
      socket.once('error', error => {
        error.beforeConnect = !connected;
        reject(error);
      });
    });
  }

  async callTool(name, args = {}, signal) {
    signal?.throwIfAborted();
    if (!['observe', 'execute', 'inspect', 'watch'].includes(name)) {
      return errorResult(unknownToolError(name));
    }
    const forwardedArgs = this.explicitTargetOverride && args.browser_target === undefined && args.tab === undefined
      ? { ...args, browser_target: this.explicitTargetOverride }
      : args;
    await this.ensureDaemon();
    let response;
    try {
      response = await this.sendOnce('tools/call', { name, arguments: forwardedArgs }, signal);
    } catch (error) {
      // Retry connect once if the daemon exited between probe() and connect(); never retry after sending.
      if (error?.beforeConnect && ['ENOENT', 'ECONNREFUSED'].includes(error?.code)) {
        await this.ensureDaemon();
        response = await this.sendOnce('tools/call', { name, arguments: forwardedArgs }, signal);
      } else {
        throw error;
      }
    }
    if (response?.error) {
      throw fastError('BROWSER_FAST_DAEMON_ERROR', response.error.message || JSON.stringify(response.error));
    }
    return response.result;
  }

  async observe(args) { return (await this.callTool('observe', args))?.structuredContent; }
  async execute(args) { return (await this.callTool('execute', args))?.structuredContent; }
  async inspect(args) { return (await this.callTool('inspect', args))?.structuredContent; }
  async close() {}
}

export async function runBrowserFastStdio() {
  const env = loadOwnerBrowserEnv({ env: process.env, allowedKeys: OWNER_BROWSER_FAST_ENV_KEYS });
  const defaultTarget = defaultBrowserTarget({ env });
  const useSharedDaemon = process.platform !== 'win32'
    && env.MCP_BROWSER_FAST_DIRECT !== '1'
    && env.MCP_BROWSER_FAST_SHARED !== '0'
    && existsSync(WH_BROWSER_CLI);
  const browser = useSharedDaemon
    ? new SharedDaemonBrowserProxy({ env, defaultTarget })
    : new FastBrowser({ runner: new AgentBrowserRunner({ env }), defaultTarget });
  const transport = new StdioServerTransport();
  let server = null;
  const handle = serveStdio(() => {
    server = createBrowserFastServer({ browser });
    return server;
  }, {
    transport,
    onerror: createStdioErrorReporter('browser-fast')
  });
  let shutdownPromise = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      await browser.close();
      await handle.close();
    })();
    return shutdownPromise;
  };

  const serverClose = transport.onclose;
  transport.onclose = () => {
    serverClose?.();
    void shutdown();
  };

  return { browser, get server() { return server; }, handle, transport, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runtime = await runBrowserFastStdio();
  let exitStarted = false;
  process.stdin.once('end', () => { void runtime.shutdown(); });
  const shutdownAndExit = () => {
    if (exitStarted) return;
    exitStarted = true;
    void runtime.shutdown().then(
      () => process.exit(0),
      error => {
        process.stderr.write(`Browser Fast shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
      }
    );
  };
  process.once('SIGTERM', shutdownAndExit);
  process.once('SIGINT', shutdownAndExit);
}

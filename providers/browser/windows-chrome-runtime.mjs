import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const WINDOWS_CHROME_HELPER_SOURCE = path.join(DIR, 'windows-chrome.cjs');
const WINDOWS_CLOAKBROWSER_HELPER_SOURCE = path.join(DIR, 'windows-cloakbrowser.cjs');
const WINDOWS_PATCHRIGHT_HELPER_SOURCE = path.join(DIR, 'windows-patchright.cjs');
const WINDOWS_HANDOFF_HELPER_SOURCE = path.join(DIR, 'windows-handoff.cjs');
const WINDOWS_PAGE_WATCH_HELPER_SOURCE = path.resolve(DIR, '..', 'browser-fast', 'windows-page-watch.cjs');
const WINDOWS_CMD = '/mnt/c/Windows/System32/cmd.exe';
const MAX_OUTPUT_BYTES = 1024 * 1024;
const STARTUP_TIMEOUT_MS = 15000;
const CLOAKBROWSER_STARTUP_TIMEOUT_MS = 90000;
const PATCHRIGHT_STARTUP_TIMEOUT_MS = 60000;
const MAX_PROFILE_NAME_LENGTH = 64;
const PROFILE_NAME = /^[A-Za-z0-9._-]+$/;

function runtimeError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function optionalProfileName(value) {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_PROFILE_NAME_LENGTH
    || value === '.'
    || value === '..'
    || !PROFILE_NAME.test(value)
  ) {
    throw runtimeError(
      'WINDOWS_MCP_CHROME_PROFILE_INVALID',
      `profile must be 1-${MAX_PROFILE_NAME_LENGTH} characters using only letters, numbers, dot, underscore, or hyphen, and cannot be . or ..`
    );
  }
  return value;
}

export function isWindowsInteropError(text) {
  return typeof text === 'string'
    && /(?:UtilAcceptVsock|accept4 failed|vsock|WSL.*interop|interop.*failed)/i.test(text);
}

export async function runWindowsHostProcess(command, args, { cwd = '/mnt/c', input, acceptNonZero = false } = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const overflow = stream => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(runtimeError('WINDOWS_HOST_OUTPUT_LIMIT', `${stream} exceeded ${MAX_OUTPUT_BYTES} bytes`));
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
      if (settled) return;
      settled = true;
      reject(runtimeError('WINDOWS_HOST_PROCESS_FAILED', `failed to start ${command}`, error));
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      const result = {
        code: code ?? -1,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8').trim(),
        stderr: Buffer.concat(stderr).toString('utf8').trim()
      };
      if (result.code !== 0 && !acceptNonZero) {
        if (isWindowsInteropError(result.stderr) || isWindowsInteropError(result.stdout)) {
          reject(runtimeError('WINDOWS_INTEROP_FAILED', 'WSL-to-Windows interop failed while invoking Windows host process'));
          return;
        }
        reject(runtimeError('WINDOWS_HOST_COMMAND_FAILED', result.stderr || result.stdout || `${command} exited ${result.code}`));
        return;
      }
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const hostPromises = new WeakMap();

export async function resolveWindowsHost({ processRunner = runWindowsHostProcess } = {}) {
  let promise = hostPromises.get(processRunner);
  if (!promise) {
    promise = (async () => {
      const local = await processRunner(WINDOWS_CMD, ['/d', '/c', 'echo', '%LOCALAPPDATA%'], { cwd: '/mnt/c' });
      const windowsLocalAppData = local.stdout.replace(/\r/g, '').trim();
      if (!/^[A-Za-z]:\\/.test(windowsLocalAppData)) throw runtimeError('WINDOWS_LOCALAPPDATA_INVALID', 'could not resolve Windows LOCALAPPDATA');

      const node = await processRunner(WINDOWS_CMD, ['/d', '/c', 'where', 'node'], { cwd: '/mnt/c' });
      const windowsNode = node.stdout.replace(/\r/g, '').split('\n').find(line => /^[A-Za-z]:\\.*node\.exe$/i.test(line.trim()))?.trim();
      if (!windowsNode) throw runtimeError('WINDOWS_NODE_NOT_FOUND', 'could not resolve native Windows node.exe');

      const [translatedLocal, translatedNode] = await Promise.all([
        processRunner('wslpath', ['-u', windowsLocalAppData]),
        processRunner('wslpath', ['-u', windowsNode])
      ]);
      const localAppData = translatedLocal.stdout.trim();
      const nodeExecutable = translatedNode.stdout.trim();
      const runtimeDir = path.join(localAppData, 'mcp-dev-bridge', 'chrome-runtime');
      const windowsRuntimeDir = `${windowsLocalAppData}\\mcp-dev-bridge\\chrome-runtime`;
      const cloakRuntimeDir = path.join(localAppData, 'mcp-dev-bridge', 'cloakbrowser-runtime');
      const windowsCloakRuntimeDir = `${windowsLocalAppData}\\mcp-dev-bridge\\cloakbrowser-runtime`;
      const patchrightRuntimeDir = path.join(localAppData, 'mcp-dev-bridge', 'patchright-runtime');
      const windowsPatchrightRuntimeDir = `${windowsLocalAppData}\\mcp-dev-bridge\\patchright-runtime`;
      const profileDir = path.join(localAppData, 'mcp-dev-bridge', 'chrome-profile');
      const windowsProfileDir = `${windowsLocalAppData}\\mcp-dev-bridge\\chrome-profile`;
      const helper = path.join(runtimeDir, 'windows-chrome.cjs');
      const windowsHelper = `${windowsRuntimeDir}\\windows-chrome.cjs`;
      const cloakHelper = path.join(cloakRuntimeDir, 'windows-cloakbrowser.cjs');
      const windowsCloakHelper = `${windowsCloakRuntimeDir}\\windows-cloakbrowser.cjs`;
      const patchrightHelper = path.join(patchrightRuntimeDir, 'windows-patchright.cjs');
      const windowsPatchrightHelper = `${windowsPatchrightRuntimeDir}\\windows-patchright.cjs`;
      const handoffHelper = path.join(runtimeDir, 'windows-handoff.cjs');
      const windowsHandoffHelper = `${windowsRuntimeDir}\\windows-handoff.cjs`;
      const pageWatchHelper = path.join(runtimeDir, 'windows-page-watch.cjs');
      const windowsPageWatchHelper = `${windowsRuntimeDir}\\windows-page-watch.cjs`;

      await fs.mkdir(runtimeDir, { recursive: true });
      await fs.copyFile(WINDOWS_CHROME_HELPER_SOURCE, helper);
      await fs.copyFile(WINDOWS_HANDOFF_HELPER_SOURCE, handoffHelper);
      await fs.copyFile(WINDOWS_PAGE_WATCH_HELPER_SOURCE, pageWatchHelper);
      return {
        windowsLocalAppData,
        localAppData,
        windowsNode,
        nodeExecutable,
        profileDir,
        windowsProfileDir,
        helper,
        windowsHelper,
        cloakRuntimeDir,
        windowsCloakRuntimeDir,
        cloakHelper,
        windowsCloakHelper,
        patchrightRuntimeDir,
        windowsPatchrightRuntimeDir,
        patchrightHelper,
        windowsPatchrightHelper,
        handoffHelper,
        windowsHandoffHelper,
        pageWatchHelper,
        windowsPageWatchHelper
      };
    })().catch(error => {
      if (hostPromises.get(processRunner) === promise) hostPromises.delete(processRunner);
      throw error;
    });
    hostPromises.set(processRunner, promise);
  }
  return promise;
}

async function syncCloakLicenseToWindows(localAppData) {
  const linuxKeyFile = path.join(os.homedir(), '.cloakbrowser', 'license.key');
  let keyText;
  try {
    keyText = await fs.readFile(linuxKeyFile, 'utf8');
  } catch {
    return;
  }
  const windowsHome = path.resolve(localAppData, '..', '..');
  if (windowsHome === path.parse(windowsHome).root) return;
  const targetDir = path.join(windowsHome, '.cloakbrowser');
  const targetKeyFile = path.join(targetDir, 'license.key');
  try {
    const current = await fs.readFile(targetKeyFile, 'utf8');
    if (current === keyText) return;
  } catch {}
  await fs.mkdir(targetDir, { recursive: true });
  await fs.writeFile(targetKeyFile, keyText, { encoding: 'utf8', mode: 0o600 });
}

export async function ensureWindowsChrome({
  processRunner = runWindowsHostProcess,
  profile,
  backend = 'chrome',
  cloakOptions,
  patchrightOptions,
  swap = false
} = {}) {
  const profileName = optionalProfileName(profile);
  const host = await resolveWindowsHost({ processRunner });
  if (backend === 'cloakbrowser') {
    const cloakName = profileName ?? 'x-main';
    // Shared Windows profile root so the same profile name swaps cleanly between CloakBrowser and Patchright.
    const profileDir = path.join(host.localAppData, 'mcp-dev-bridge', 'cloakbrowser', 'profiles', cloakName);
    const windowsProfileDir = `${host.windowsLocalAppData}\\mcp-dev-bridge\\cloakbrowser\\profiles\\${cloakName}`;
    await fs.mkdir(host.cloakRuntimeDir, { recursive: true });
    await fs.copyFile(WINDOWS_CLOAKBROWSER_HELPER_SOURCE, host.cloakHelper);
    await syncCloakLicenseToWindows(host.localAppData);
    const result = await processRunner(host.nodeExecutable, [
      host.windowsCloakHelper,
      host.windowsCloakRuntimeDir,
      windowsProfileDir,
      String(CLOAKBROWSER_STARTUP_TIMEOUT_MS),
      JSON.stringify({ ...(cloakOptions ?? {}), ...(swap ? { swap: true } : {}) })
    ], { cwd: '/mnt/c' });

    let endpoint;
    try {
      endpoint = JSON.parse(result.stdout || '{}');
    } catch (error) {
      throw runtimeError('WINDOWS_CLOAKBROWSER_INVALID_OUTPUT', result.stderr || 'Windows CloakBrowser helper returned invalid JSON', error);
    }
    if (typeof endpoint.browserUrl !== 'string' || typeof endpoint.wsEndpoint !== 'string') {
      throw runtimeError('WINDOWS_CLOAKBROWSER_START_FAILED', result.stderr || 'Windows CloakBrowser helper did not return a DevTools endpoint');
    }
    return { ...host, profileDir, windowsProfileDir, profileName: cloakName, backend: 'cloakbrowser', ...endpoint };
  }

  if (backend === 'patchright') {
    const sharedName = profileName ?? 'default';
    // Shared Windows profile root with CloakBrowser so the same profile swaps seamlessly between both.
    const profileDir = path.join(host.localAppData, 'mcp-dev-bridge', 'cloakbrowser', 'profiles', sharedName);
    const windowsProfileDir = `${host.windowsLocalAppData}\\mcp-dev-bridge\\cloakbrowser\\profiles\\${sharedName}`;
    await fs.mkdir(host.patchrightRuntimeDir, { recursive: true });
    await fs.copyFile(WINDOWS_PATCHRIGHT_HELPER_SOURCE, host.patchrightHelper);
    const result = await processRunner(host.nodeExecutable, [
      host.windowsPatchrightHelper,
      host.windowsPatchrightRuntimeDir,
      windowsProfileDir,
      String(PATCHRIGHT_STARTUP_TIMEOUT_MS),
      JSON.stringify({ ...(patchrightOptions ?? {}), ...(swap ? { swap: true } : {}) })
    ], { cwd: '/mnt/c' });

    let endpoint;
    try {
      endpoint = JSON.parse(result.stdout || '{}');
    } catch (error) {
      throw runtimeError('WINDOWS_PATCHRIGHT_INVALID_OUTPUT', result.stderr || 'Windows Patchright helper returned invalid JSON', error);
    }
    if (typeof endpoint.browserUrl !== 'string' || typeof endpoint.wsEndpoint !== 'string') {
      throw runtimeError('WINDOWS_PATCHRIGHT_START_FAILED', result.stderr || 'Windows Patchright helper did not return a DevTools endpoint');
    }
    return { ...host, profileDir, windowsProfileDir, profileName: sharedName, backend: 'patchright', ...endpoint };
  }

  const profileDir = profileName === undefined
    ? host.profileDir
    : path.join(host.localAppData, 'mcp-dev-bridge', 'chrome-profiles', profileName);
  const windowsProfileDir = profileName === undefined
    ? host.windowsProfileDir
    : `${host.windowsLocalAppData}\\mcp-dev-bridge\\chrome-profiles\\${profileName}`;
  await fs.copyFile(WINDOWS_CHROME_HELPER_SOURCE, host.helper);
  const result = await processRunner(host.nodeExecutable, [
    host.windowsHelper,
    windowsProfileDir,
    String(STARTUP_TIMEOUT_MS)
  ], { cwd: '/mnt/c' });

  let endpoint;
  try {
    endpoint = JSON.parse(result.stdout || '{}');
  } catch (error) {
    throw runtimeError('WINDOWS_MCP_CHROME_INVALID_OUTPUT', result.stderr || 'Windows MCP Chrome helper returned invalid JSON', error);
  }
  if (typeof endpoint.browserUrl !== 'string' || typeof endpoint.wsEndpoint !== 'string') {
    throw runtimeError('WINDOWS_MCP_CHROME_START_FAILED', result.stderr || 'Windows MCP Chrome helper did not return a DevTools endpoint');
  }
  return { ...host, profileDir, windowsProfileDir, profileName: profileName ?? null, backend: 'chrome', ...endpoint };
}

export async function readWindowsProfileEndpoint({
  processRunner = runWindowsHostProcess,
  profile,
  backend
} = {}) {
  const profileName = optionalProfileName(profile);
  const host = await resolveWindowsHost({ processRunner });
  let profileDir;
  let effectiveName = profileName ?? null;
  if (backend === 'chrome') {
    profileDir = profileName === undefined
      ? host.profileDir
      : path.join(host.localAppData, 'mcp-dev-bridge', 'chrome-profiles', profileName);
  } else {
    effectiveName = profileName ?? (backend === 'cloakbrowser' ? 'x-main' : 'default');
    profileDir = path.join(host.localAppData, 'mcp-dev-bridge', 'cloakbrowser', 'profiles', effectiveName);
  }

  let portText;
  try {
    portText = await fs.readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8');
  } catch {
    return null;
  }
  const [rawPort, wsPath] = portText.trim().split(/\r?\n/);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof wsPath !== 'string' || !wsPath.startsWith('/devtools/browser/')) {
    return null;
  }

  let marker = null;
  try {
    marker = JSON.parse(await fs.readFile(path.join(profileDir, '.wh-browser-session.json'), 'utf8'));
  } catch {}
  const owner = marker?.port === port ? marker.backend : null;
  if (backend && backend !== 'chrome' && owner && owner !== backend) {
    return null;
  }

  const browserUrl = `http://127.0.0.1:${port}`;
  const wsEndpoint = `ws://127.0.0.1:${port}${wsPath}`;

  // Verify the Windows loopback endpoint is actually alive from Windows node.exe without launching anything.
  const probe = await processRunner(host.nodeExecutable, [
    '-e',
    'fetch(process.argv[1] + "/json/version", { signal: AbortSignal.timeout(750) }).then(async r => process.exit(r.ok && (await r.json()).webSocketDebuggerUrl === process.argv[2] ? 0 : 1)).catch(() => process.exit(1))',
    browserUrl, wsEndpoint
  ], { cwd: '/mnt/c', acceptNonZero: true });
  if (probe.code !== 0) {
    if (isWindowsInteropError(probe.stderr) || isWindowsInteropError(probe.stdout)) {
      throw runtimeError('WINDOWS_INTEROP_FAILED', 'WSL-to-Windows interop failed while probing Windows browser endpoint');
    }
    return null;
  }

  return {
    ...host,
    profileDir,
    profileName: effectiveName,
    backend: owner || backend || 'chrome',
    port,
    browserUrl,
    wsEndpoint
  };
}

export async function closeWindowsProfile({ processRunner = runWindowsHostProcess, profile = 'default', expectedEndpoint } = {}) {
  const profileName = optionalProfileName(profile);
  const host = await resolveWindowsHost({ processRunner });
  const profileDir = path.join(host.localAppData, 'mcp-dev-bridge', 'cloakbrowser', 'profiles', profileName);
  const windowsProfileDir = `${host.windowsLocalAppData}\\mcp-dev-bridge\\cloakbrowser\\profiles\\${profileName}`;
  await fs.mkdir(host.patchrightRuntimeDir, { recursive: true });
  await fs.copyFile(WINDOWS_PATCHRIGHT_HELPER_SOURCE, host.patchrightHelper);
  const result = await processRunner(host.nodeExecutable, [
    host.windowsPatchrightHelper,
    host.windowsPatchrightRuntimeDir,
    windowsProfileDir,
    String(STARTUP_TIMEOUT_MS),
    JSON.stringify({ closeOnly: true, expectedEndpoint })
  ], { cwd: '/mnt/c' });
  try {
    return { ...JSON.parse(result.stdout || '{}'), profileDir, windowsProfileDir, profileName };
  } catch (error) {
    throw runtimeError('WINDOWS_PROFILE_CLOSE_INVALID_OUTPUT', result.stderr || 'Windows profile close helper returned invalid JSON', error);
  }
}

export const WINDOWS_MCP_CHROME_PROFILE_SUFFIX = 'mcp-dev-bridge\\chrome-profile';

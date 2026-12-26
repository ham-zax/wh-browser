import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'patchright';
import { ManagedPatchrightRuntime, waitForEndpoint } from './patchright-runtime.mjs';

const STATE_BASE = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
// Blood Browser keeps its own storage format, so its profiles never share a Chromium directory.
export const DEFAULT_BLOODBROWSER_STATE_ROOT = path.join(STATE_BASE, 'mcp-dev-bridge', 'bloodbrowser');
const STOP_TIMEOUT_MS = 3000;
const MAX_STDERR_CHARS = 2000;

function bloodError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

export function findBloodBrowser(env = process.env) {
  const candidates = env.BLOOD_BROWSER_BIN
    ? [env.BLOOD_BROWSER_BIN]
    : [
        path.join(os.homedir(), '.local', 'bin', 'blood-browser'),
        ...(env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'blood-browser'))
      ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  throw bloodError(
    'BLOODBROWSER_NOT_INSTALLED',
    'blood-browser was not found; install it from https://bloodbrowser.context.dev/#install or set BLOOD_BROWSER_BIN'
  );
}

export async function launchBloodBrowser(userDataDir, { binary = findBloodBrowser() } = {}) {
  // setpriv ends the browser with this process, even after SIGKILL. Otherwise an orphan would hold the profile.
  const child = spawn('setpriv', [
    '--pdeathsig', 'TERM', binary,
    'serve', '--cdp', '--shared', '--port=0', '--window-size=1280,800', `--user-data-dir=${userDataDir}`
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS); });
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', error => { stderr += error.message; resolve(); });
  });
  const stop = async () => {
    const timer = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS);
    child.kill('SIGTERM');
    await exited;
    clearTimeout(timer);
  };

  const waiting = new AbortController();
  try {
    const endpoint = await Promise.race([
      waitForEndpoint(userDataDir, waiting),
      exited.then(() => {
        waiting.abort();
        throw bloodError('BLOODBROWSER_START_FAILED', `blood-browser exited during startup: ${stderr.trim() || 'no output'}`);
      })
    ]);
    const browser = await chromium.connectOverCDP(endpoint.browserUrl);
    browser.once('disconnected', () => { void stop(); });
    const [context] = browser.contexts();
    // Closing a CDP client only disconnects it, but the runtime owns this browser process.
    context.close = async () => {
      await browser.close().catch(() => {});
      await stop();
    };
    return context;
  } catch (error) {
    await stop();
    throw error;
  }
}

export class ManagedBloodBrowserRuntime extends ManagedPatchrightRuntime {
  constructor({ stateRoot = DEFAULT_BLOODBROWSER_STATE_ROOT, launch = userDataDir => launchBloodBrowser(userDataDir), ...options } = {}) {
    super({ ...options, stateRoot, launch, browser: 'bloodbrowser', label: 'Blood Browser' });
  }
}

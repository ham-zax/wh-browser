import { lstatSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BROWSER_FAST_CONFIG_FILE = path.join(
  os.homedir(),
  '.config',
  'mcp-dev-bridge',
  'browser-fast.json'
);
export const OWNER_BROWSER_ENV_KEYS = new Set(['GALLIUM_DRIVER', 'MCP_BROWSER_DEFAULT_TARGET']);
export const OWNER_BROWSER_FAST_ENV_KEYS = new Set([
  'GALLIUM_DRIVER',
  'AGENT_BROWSER_PROFILE',
  'AGENT_BROWSER_EXECUTABLE_PATH',
  'MCP_BROWSER_DEFAULT_TARGET'
]);
export const BROWSER_BACKENDS = ['chrome', 'patchright', 'cloakbrowser', 'bloodbrowser'];
const OWNER_ENV_MAX_BYTES = 64 * 1024;
const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_PROFILE_NAME_LENGTH = 64;
const PROFILE_NAME = /^[A-Za-z0-9._-]+$/;

function parseOwnerEnvLines(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
      val = val.slice(1, -1);
    }
    if (key && val !== '') out[key] = val;
  }
  return out;
}

// Loads whitelisted owner browser defaults from ~/.config/mcp-dev-bridge/owner/gui.env
// (or MCP_OWNER_ENV_FILE) as a fallback beneath explicit process.env values.
export function loadOwnerBrowserEnv({
  env = process.env,
  file,
  allowedKeys = OWNER_BROWSER_FAST_ENV_KEYS
} = {}) {
  const merged = { ...env };
  const candidate = file
    ?? (typeof env.MCP_OWNER_ENV_FILE === 'string' && env.MCP_OWNER_ENV_FILE.trim() !== ''
      ? env.MCP_OWNER_ENV_FILE.trim()
      : path.join(env.HOME || os.homedir(), '.config', 'mcp-dev-bridge', 'owner', 'gui.env'));
  if (!path.isAbsolute(candidate)) return merged;
  let stat;
  try {
    stat = lstatSync(candidate);
  } catch {
    return merged;
  }
  if (!stat.isFile() || stat.size > OWNER_ENV_MAX_BYTES) return merged;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return merged;
  let text;
  try {
    text = readFileSync(candidate, 'utf8');
  } catch {
    return merged;
  }
  const parsed = parseOwnerEnvLines(text);
  for (const [key, value] of Object.entries(parsed)) {
    if (!allowedKeys.has(key)) continue;
    if (merged[key] === undefined || merged[key] === '') merged[key] = value;
  }
  return merged;
}

// browser_target used when a call omits it: windows only on WSL hosts, where Windows Chrome
// is reachable through interop. MCP_BROWSER_DEFAULT_TARGET overrides the detection.
export function defaultBrowserTarget({ env = process.env, readOsRelease = readKernelOsRelease } = {}) {
  const override = env.MCP_BROWSER_DEFAULT_TARGET;
  if (override !== undefined && override !== '') {
    if (override !== 'windows' && override !== 'linux') {
      throw configError('INVALID_BROWSER_TARGET', `MCP_BROWSER_DEFAULT_TARGET must be windows or linux, got ${override}`);
    }
    return override;
  }
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return 'windows';
  return /microsoft|wsl/i.test(readOsRelease()) ? 'windows' : 'linux';
}

function readKernelOsRelease() {
  try {
    return readFileSync('/proc/sys/kernel/osrelease', 'utf8');
  } catch {
    return os.release();
  }
}

function configError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknownKeys(value, allowed, location) {
  const unknown = Object.keys(value).filter(key => !allowed.has(key));
  if (unknown.length > 0) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `${location} contains unknown key: ${unknown[0]}`);
  }
}

function requiredProfileName(value, location) {
  if (
    typeof value !== 'string'
    || value.length > MAX_PROFILE_NAME_LENGTH
    || value === '.'
    || value === '..'
    || !PROFILE_NAME.test(value)
  ) {
    throw configError(
      'BROWSER_FAST_CONFIG_INVALID',
      `${location} must be 1-${MAX_PROFILE_NAME_LENGTH} characters using only letters, numbers, dot, underscore, or hyphen, and cannot be . or ..`
    );
  }
  return value;
}

function optionalString(value, location) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `${location} must be a non-empty string`);
  }
  return value;
}

function optionalBoolean(value, location) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw configError('BROWSER_FAST_CONFIG_INVALID', `${location} must be a boolean`);
  return value;
}

function optionalStringArray(value, location) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.length === 0)) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `${location} must be an array of non-empty strings`);
  }
  return value;
}

function optionalProxy(value, location) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    if (value.length === 0) throw configError('BROWSER_FAST_CONFIG_INVALID', `${location} must be a non-empty string or object`);
    return value;
  }
  if (!isRecord(value)) throw configError('BROWSER_FAST_CONFIG_INVALID', `${location} must be a non-empty string or object`);
  rejectUnknownKeys(value, new Set(['server', 'bypass', 'username', 'password']), location);
  const server = optionalString(value.server, `${location}.server`);
  if (server === undefined) throw configError('BROWSER_FAST_CONFIG_INVALID', `${location}.server is required`);
  const bypass = optionalString(value.bypass, `${location}.bypass`);
  const username = optionalString(value.username, `${location}.username`);
  const password = optionalString(value.password, `${location}.password`);
  return {
    server,
    ...(bypass === undefined ? {} : { bypass }),
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password })
  };
}

function resolveChrome(profileName) {
  return {
    browser: 'chrome',
    ...(profileName === undefined ? {} : { profileName }),
    session: profileName === undefined
      ? 'mcp-browser-fast-linux'
      : `mcp-browser-fast-linux-chrome-${profileName}`
  };
}

function resolveBloodBrowser(profileName = 'default') {
  return {
    browser: 'bloodbrowser',
    managed: true,
    profileName,
    profile: { humanize: false },
    session: `mcp-browser-fast-linux-bloodbrowser-${profileName}`
  };
}

function resolvePatchright(config, requestedProfile, target) {
  let profileName = requestedProfile;
  if (profileName === undefined && config?.linux?.browser === 'patchright') {
    profileName = config.linux.profile;
  }
  profileName = requiredProfileName(profileName ?? 'default', 'browser-fast Patchright profile');

  let raw = {};
  if (config?.patchright !== undefined) {
    if (!isRecord(config.patchright)) throw configError('BROWSER_FAST_CONFIG_INVALID', 'browser-fast config patchright must be an object');
    rejectUnknownKeys(config.patchright, new Set(['profiles']), 'browser-fast config patchright');
    if (config.patchright.profiles !== undefined) {
      if (!isRecord(config.patchright.profiles)) throw configError('BROWSER_FAST_CONFIG_INVALID', 'browser-fast config patchright.profiles must be an object');
      if (config.patchright.profiles[profileName] !== undefined) {
        if (!isRecord(config.patchright.profiles[profileName])) {
          throw configError('BROWSER_FAST_CONFIG_INVALID', `patchright profile ${profileName} must be an object`);
        }
        raw = config.patchright.profiles[profileName];
      }
    }
  }

  rejectUnknownKeys(
    raw,
    new Set(['headless', 'linuxHeadless', 'linuxVirtualDisplay', 'humanize', 'humanPreset', 'channel', 'executablePath', 'locale', 'timezone', 'extensions', 'proxy', 'stealthArgs']),
    `browser-fast config patchright.profiles.${profileName}`
  );
  const virtual = optionalBoolean(raw.linuxVirtualDisplay, 'Patchright linuxVirtualDisplay') && target === 'linux';
  const linuxHeadless = optionalBoolean(raw.linuxHeadless, 'Patchright linuxHeadless');
  const headless = optionalBoolean(raw.headless, `patchright profile ${profileName}.headless`) ?? false;
  const humanize = optionalBoolean(raw.humanize, `patchright profile ${profileName}.humanize`) ?? true;
  const humanPreset = optionalString(raw.humanPreset, `patchright profile ${profileName}.humanPreset`) ?? 'default';
  if (!['default', 'careful'].includes(humanPreset)) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `patchright profile ${profileName}.humanPreset must be default or careful`);
  }
  const channel = optionalString(raw.channel, `patchright profile ${profileName}.channel`);
  const executablePath = optionalString(raw.executablePath, `patchright profile ${profileName}.executablePath`);
  const locale = optionalString(raw.locale, `patchright profile ${profileName}.locale`);
  const timezone = optionalString(raw.timezone, `patchright profile ${profileName}.timezone`);
  const extensions = optionalStringArray(raw.extensions, `patchright profile ${profileName}.extensions`);
  const proxy = optionalProxy(raw.proxy, `patchright profile ${profileName}.proxy`);
  const stealthArgs = optionalBoolean(raw.stealthArgs, `patchright profile ${profileName}.stealthArgs`);

  if (virtual && (executablePath || (channel && channel !== 'chrome') || (linuxHeadless ?? headless))) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', 'A virtual display requires headed Google Chrome');
  }
  const profile = {
    headless: target === 'windows' ? headless : linuxHeadless ?? headless,
    humanize,
    humanPreset,
    ...(virtual ? { executablePath: path.resolve(import.meta.dirname, '../../scripts/virtual-chrome') }
      : executablePath !== undefined ? { executablePath } : { channel: channel ?? 'chrome' }),
    ...(locale === undefined ? {} : { locale }),
    ...(timezone === undefined ? {} : { timezone }),
    ...(extensions === undefined ? {} : { extensions }),
    ...(proxy === undefined ? {} : { proxy }),
    ...(stealthArgs === undefined ? {} : { stealthArgs })
  };

  return {
    browser: 'patchright',
    managed: true,
    profileName,
    profile,
    session: `mcp-browser-fast-linux-patchright-${profileName}`
  };
}

function resolveManagedCloakBrowser(config, requestedProfile) {
  rejectUnknownKeys(config, new Set(['version', 'linux', 'cloakbrowser', 'patchright', '_comment']), 'browser-fast config');
  rejectUnknownKeys(config.linux, new Set(['browser', 'profile']), 'browser-fast config linux');

  let profileName = requestedProfile;
  if (profileName === undefined && config.linux.browser === 'cloakbrowser') profileName = config.linux.profile;
  if (profileName === undefined && isRecord(config.cloakbrowser?.profiles)) {
    const profiles = Object.keys(config.cloakbrowser.profiles);
    if (profiles.length === 1) [profileName] = profiles;
    else if (profiles.includes('x-main')) profileName = 'x-main';
  }
  profileName = requiredProfileName(profileName, 'browser-fast CloakBrowser profile');
  if (!isRecord(config.cloakbrowser)) throw configError('BROWSER_FAST_CONFIG_INVALID', 'browser-fast config cloakbrowser must be an object');
  rejectUnknownKeys(config.cloakbrowser, new Set(['profiles']), 'browser-fast config cloakbrowser');
  if (!isRecord(config.cloakbrowser.profiles)) throw configError('BROWSER_FAST_CONFIG_INVALID', 'browser-fast config cloakbrowser.profiles must be an object');

  const raw = config.cloakbrowser.profiles[profileName];
  if (raw !== undefined && !isRecord(raw)) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `cloakbrowser profile ${profileName} must be an object`);
  }
  if (raw === undefined) {
    const defined = Object.keys(config.cloakbrowser.profiles).filter(key => isRecord(config.cloakbrowser.profiles[key]));
    const definedHint = defined.length > 0 ? `Defined profiles: ${defined.join(', ')}. ` : '';
    throw configError(
      'BROWSER_FAST_CONFIG_INVALID',
      `cloakbrowser profile is not defined: ${profileName}. ${definedHint}Create it with \`wh-browser profile add ${profileName}\`, or use browser_backend: "chrome" (which auto-creates named profiles).`
    );
  }
  rejectUnknownKeys(
    raw,
    new Set(['fingerprint', 'platform', 'headless', 'humanize', 'humanPreset', 'timezone', 'locale', 'extensions', 'proxy', 'geoip']),
    `browser-fast config cloakbrowser.profiles.${profileName}`
  );

  // Seeds outside 10000..99999 are legal for the binary; the wrapper only draws from that range.
  if (raw.fingerprint !== undefined && (!Number.isSafeInteger(raw.fingerprint) || raw.fingerprint < 1)) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `cloakbrowser profile ${profileName}.fingerprint must be a positive integer seed`);
  }
  const platform = optionalString(raw.platform, `cloakbrowser profile ${profileName}.platform`);
  if (platform !== undefined && !['windows', 'macos'].includes(platform)) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `cloakbrowser profile ${profileName}.platform must be windows or macos`);
  }
  const humanPreset = optionalString(raw.humanPreset, `cloakbrowser profile ${profileName}.humanPreset`);
  if (humanPreset !== undefined && !['default', 'careful'].includes(humanPreset)) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `cloakbrowser profile ${profileName}.humanPreset must be default or careful`);
  }

  const proxy = optionalProxy(raw.proxy, `cloakbrowser profile ${profileName}.proxy`);
  const geoip = optionalBoolean(raw.geoip, `cloakbrowser profile ${profileName}.geoip`);

  const profile = {
    ...(raw.fingerprint === undefined ? {} : { fingerprint: raw.fingerprint }),
    ...(platform === undefined ? {} : { platform }),
    headless: optionalBoolean(raw.headless, `cloakbrowser profile ${profileName}.headless`) ?? false,
    humanize: optionalBoolean(raw.humanize, `cloakbrowser profile ${profileName}.humanize`) ?? true,
    ...(humanPreset === undefined ? {} : { humanPreset }),
    ...(raw.timezone === undefined ? {} : { timezone: optionalString(raw.timezone, `cloakbrowser profile ${profileName}.timezone`) }),
    ...(raw.locale === undefined ? {} : { locale: optionalString(raw.locale, `cloakbrowser profile ${profileName}.locale`) }),
    ...(raw.extensions === undefined ? {} : { extensions: optionalStringArray(raw.extensions, `cloakbrowser profile ${profileName}.extensions`) }),
    ...(proxy === undefined ? {} : { proxy }),
    ...(geoip === undefined ? {} : { geoip })
  };

  return {
    browser: 'cloakbrowser',
    managed: true,
    profileName,
    profile,
    session: `mcp-browser-fast-linux-cloakbrowser-${profileName}`
  };
}

export async function resolveWindowsProfileOptions(browser, profile, resolve = resolveLinuxBrowserBackend) {
  try {
    const resolved = await resolve({ browser, profile, target: 'windows' });
    return resolved?.profile ?? {};
  } catch (error) {
    const missingProfile = error?.code === 'BROWSER_FAST_CONFIG_INVALID'
      && /cloakbrowser profile is not defined:/.test(error.message);
    if (browser === 'cloakbrowser' && ((error?.code === 'BROWSER_FAST_CONFIG_UNAVAILABLE' && !error.cause) || missingProfile)) return {};
    throw error;
  }
}

export async function resolveLinuxBrowserBackend({
  configFile = DEFAULT_BROWSER_FAST_CONFIG_FILE,
  readFile = fs.readFile,
  lstat = fs.lstat,
  browser: requestedBrowser,
  profile: requestedProfile,
  target = 'linux'
} = {}) {
  if (requestedBrowser !== undefined && !BROWSER_BACKENDS.includes(requestedBrowser)) {
    throw configError('BROWSER_FAST_BACKEND_INVALID', `browser backend must be one of: ${BROWSER_BACKENDS.join(', ')}`);
  }
  if (requestedProfile !== undefined) requiredProfileName(requestedProfile, 'browser profile');
  // Blood Browser has no per-profile options, so it needs no configuration entry.
  if (requestedBrowser === 'bloodbrowser') return resolveBloodBrowser(requestedProfile);
  let stat;
  try {
    stat = await lstat(configFile);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (requestedBrowser === 'cloakbrowser') {
        throw configError('BROWSER_FAST_CONFIG_UNAVAILABLE', 'managed CloakBrowser requires browser-fast configuration with at least one profile');
      }
      if (requestedBrowser === 'patchright') {
        return resolvePatchright(null, requestedProfile);
      }
      return resolveChrome(requestedProfile);
    }
    throw configError('BROWSER_FAST_CONFIG_UNAVAILABLE', `could not inspect ${configFile}`, error);
  }
  if (!stat.isFile()) throw configError('BROWSER_FAST_CONFIG_INVALID', `${configFile} must be a regular file`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `${configFile} must be owned by the current user`);
  }
  if (stat.size > MAX_CONFIG_BYTES) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `${configFile} exceeds the ${MAX_CONFIG_BYTES}-byte limit`);
  }

  let text;
  try {
    text = await readFile(configFile, 'utf8');
  } catch (error) {
    throw configError('BROWSER_FAST_CONFIG_UNAVAILABLE', `could not read ${configFile}`, error);
  }

  let config;
  try {
    config = JSON.parse(text);
  } catch (error) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', `${configFile} is not valid JSON`, error);
  }
  if (!isRecord(config)) throw configError('BROWSER_FAST_CONFIG_INVALID', `${configFile} must contain a JSON object`);
  if (!isRecord(config.linux)) throw configError('BROWSER_FAST_CONFIG_INVALID', 'browser-fast config linux must be an object');

  if (config.version === 2) {
    const configuredBrowser = config.linux.browser;
    if (configuredBrowser === 'firefox') {
      throw configError(
        'UNSUPPORTED_BROWSER_BACKEND',
        'Firefox does not expose Chromium CDP and Agent Browser cannot drive it; use chrome, patchright, or cloakbrowser'
      );
    }
    if (configuredBrowser === 'chrome') {
      rejectUnknownKeys(config, new Set(['version', 'linux', 'cloakbrowser', 'patchright', '_comment']), 'browser-fast config');
      rejectUnknownKeys(config.linux, new Set(['browser']), 'browser-fast config linux');
    } else if (configuredBrowser === 'patchright') {
      rejectUnknownKeys(config, new Set(['version', 'linux', 'cloakbrowser', 'patchright', '_comment']), 'browser-fast config');
      rejectUnknownKeys(config.linux, new Set(['browser', 'profile']), 'browser-fast config linux');
      if (config.linux.profile !== undefined) requiredProfileName(config.linux.profile, 'browser-fast config linux.profile');
    } else if (configuredBrowser === 'cloakbrowser') {
      rejectUnknownKeys(config, new Set(['version', 'linux', 'cloakbrowser', 'patchright', '_comment']), 'browser-fast config');
      rejectUnknownKeys(config.linux, new Set(['browser', 'profile']), 'browser-fast config linux');
      requiredProfileName(config.linux.profile, 'browser-fast config linux.profile');
    } else {
      throw configError('BROWSER_FAST_CONFIG_INVALID', 'browser-fast config linux.browser must be chrome, patchright, cloakbrowser, or firefox');
    }

    const browser = requestedBrowser ?? configuredBrowser;
    if (browser === 'chrome') {
      return resolveChrome(requestedProfile);
    }
    if (browser === 'patchright') {
      return resolvePatchright(config, requestedProfile, target);
    }
    return resolveManagedCloakBrowser(config, requestedProfile);
  }

  rejectUnknownKeys(config, new Set(['version', 'linux', '_comment']), 'browser-fast config');
  if (config.version !== 1) throw configError('BROWSER_FAST_CONFIG_INVALID', 'browser-fast config version must be 1 or 2');
  rejectUnknownKeys(config.linux, new Set(['browser', 'cdpPort']), 'browser-fast config linux');

  const configuredBrowser = config.linux.browser;
  if (configuredBrowser === 'firefox') {
    throw configError(
      'UNSUPPORTED_BROWSER_BACKEND',
      'Firefox does not expose Chromium CDP and Agent Browser cannot drive it; use chrome, patchright, or cloakbrowser'
    );
  }
  if (!['chrome', 'cloakbrowser'].includes(configuredBrowser)) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', 'browser-fast config linux.browser must be chrome, cloakbrowser, or firefox');
  }
  const browser = requestedBrowser ?? configuredBrowser;
  if (browser === 'chrome') {
    return resolveChrome(requestedProfile);
  }
  if (browser === 'patchright') {
    return resolvePatchright(null, requestedProfile);
  }
  if (configuredBrowser !== 'cloakbrowser' || requestedProfile !== undefined) {
    throw configError('BROWSER_FAST_BACKEND_INVALID', 'V1 CloakBrowser can only use its configured external cdpPort; use V2 for per-call managed CloakBrowser profiles');
  }

  const cdpPort = config.linux.cdpPort;
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) {
    throw configError('BROWSER_FAST_CONFIG_INVALID', 'cloakbrowser requires linux.cdpPort to be an integer from 1 to 65535');
  }
  return {
    browser,
    cdp: String(cdpPort),
    session: `mcp-browser-fast-linux-cloakbrowser-${cdpPort}`
  };
}

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_CLOAKBROWSER_STATE_ROOT,
  readCloakBrowserEndpoint
} from '../browser-fast/cloakbrowser-runtime.mjs';
import {
  LEGACY_PATCHRIGHT_STATE_ROOT,
  readPatchrightEndpoint
} from '../browser-fast/patchright-runtime.mjs';
import {
  adoptLegacyProfile,
  closeLinuxProfileByEndpoint,
  readSessionMarker
} from '../browser-fast/profile-session.mjs';
import {
  closeWindowsProfile,
  ensureWindowsChrome,
  readWindowsProfileEndpoint,
  resolveWindowsHost,
  runWindowsHostProcess
} from './windows-chrome-runtime.mjs';

function handoffError(code, message, cause) {
  const error = new Error(`${code}: ${message}`, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function connectLocalCdp(wsUrl, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let seq = 0;
    const pending = new Map();
    const ws = new WebSocket(wsUrl);
    const openTimer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('CDP connect timeout'));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      clearTimeout(openTimer);
      resolve({
        send(method, params = {}, sessionId, callTimeout = 15000) {
          return new Promise((res, rej) => {
            const id = ++seq;
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP timeout: ${method}`));
            }, callTimeout);
            pending.set(id, {
              resolve: v => { clearTimeout(t); res(v); },
              reject: e => { clearTimeout(t); rej(e); }
            });
            const msg = { id, method, params };
            if (sessionId) msg.sessionId = sessionId;
            ws.send(JSON.stringify(msg));
          });
        },
        close() {
          try { ws.close(); } catch {}
        }
      });
    });
    ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
    ws.addEventListener('error', () => {
      clearTimeout(openTimer);
      reject(new Error('CDP websocket error'));
    });
  });
}

async function resolveLinuxProfileDir(profileName, stateRoot = DEFAULT_CLOAKBROWSER_STATE_ROOT) {
  const sharedDir = path.resolve(stateRoot, 'profiles', profileName);
  try {
    const stat = await fs.stat(sharedDir);
    if (stat.isDirectory()) return sharedDir;
  } catch {}
  if (stateRoot === DEFAULT_CLOAKBROWSER_STATE_ROOT) {
    const legacyDir = path.resolve(LEGACY_PATCHRIGHT_STATE_ROOT, 'profiles', profileName);
    try {
      const stat = await fs.stat(legacyDir);
      if (stat.isDirectory()) return legacyDir;
    } catch {}
  }
  return sharedDir;
}

export async function exportLinuxCookiesOffline(profileDir) {
  const candidates = [
    path.join(profileDir, 'Default', 'Cookies'),
    path.join(profileDir, 'Default', 'Network', 'Cookies')
  ];
  let cookieDbPath = null;
  for (const cand of candidates) {
    try {
      const stat = await fs.stat(cand);
      if (stat.isFile() && stat.size > 0) {
        cookieDbPath = cand;
        break;
      }
    } catch {}
  }
  if (!cookieDbPath) {
    return { cookies: [], skipped: 0, source: 'offline-empty' };
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-handoff-sql-'));
  try {
    const dbCopy = path.join(tmpDir, 'Cookies');
    await fs.copyFile(cookieDbPath, dbCopy);
    const db = new DatabaseSync(dbCopy, { readOnly: true });
    let dbVersion = 0;
    let rows = [];
    try {
      const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get();
      dbVersion = Number(metaRow?.value || 0);
      rows = db.prepare(`
        SELECT host_key, name, value, encrypted_value, path, is_secure, is_httponly, samesite, CAST(expires_utc AS TEXT) AS expires_utc
        FROM cookies
      `).all();
    } finally {
      db.close();
    }

    const key = crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
    const iv = Buffer.alloc(16, 0x20);
    const sameSiteMap = { 0: 'None', 1: 'Lax', 2: 'Strict' };
    const cookies = [];
    let skipped = 0;

    for (const r of rows) {
      let val = r.value || '';
      if (!val && r.encrypted_value && r.encrypted_value.length > 3) {
        const buf = Buffer.from(r.encrypted_value);
        const prefix = buf.subarray(0, 3).toString('ascii');
        if (prefix !== 'v10') {
          skipped++;
          continue;
        }
        try {
          const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
          let plain = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
          const hostHash = crypto.createHash('sha256').update(r.host_key).digest();
          if (dbVersion >= 24 && plain.length >= 32 && plain.subarray(0, 32).equals(hostHash)) {
            plain = plain.subarray(32);
          }
          val = plain.toString('utf8');
        } catch {
          skipped++;
          continue;
        }
      }
      if (!val) continue;
      const host = r.host_key;
      const isDomain = host.startsWith('.');
      const cleanHost = isDomain ? host.slice(1) : host;
      const cookiePath = r.path || '/';
      const expBig = r.expires_utc ? BigInt(r.expires_utc) : 0n;
      const expires = expBig > 0n ? Number(expBig / 1000000n - 11644473600n) : undefined;
      cookies.push({
        name: r.name,
        value: val,
        domain: host,
        url: `https://${cleanHost}${cookiePath}`,
        path: cookiePath,
        secure: Boolean(r.is_secure),
        httpOnly: Boolean(r.is_httponly),
        ...(sameSiteMap[r.samesite] ? { sameSite: sameSiteMap[r.samesite] } : {}),
        ...(expires && expires > 0 ? { expires } : {})
      });
    }
    return { cookies, skipped, source: 'offline-sqlite' };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function exportLinuxLiveCdp(endpoint) {
  const cdp = await connectLocalCdp(endpoint.wsEndpoint);
  try {
    const { cookies = [] } = await cdp.send('Storage.getCookies');
    const pagesRes = await fetch(`${endpoint.browserUrl}/json/list`, { signal: AbortSignal.timeout(3000) });
    const list = pagesRes.ok ? await pagesRes.json() : [];
    const pages = list.filter(t => t.type === 'page');
    const urls = [];
    const origins = {};
    for (const p of pages) {
      if (typeof p.url === 'string' && /^https?:\/\//i.test(p.url)) {
        urls.push(p.url);
        if (p.webSocketDebuggerUrl) {
          let pCdp;
          try {
            pCdp = await connectLocalCdp(p.webSocketDebuggerUrl, 3000);
            const ev = await pCdp.send('Runtime.evaluate', {
              expression: '(() => { const out = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); out[k] = localStorage.getItem(k); } return { origin: location.origin, items: out }; })()',
              returnByValue: true
            }, undefined, 4000);
            const val = ev?.result?.value;
            if (val?.origin && val.items && Object.keys(val.items).length > 0) {
              origins[val.origin] = val.items;
            }
          } catch {} finally {
            pCdp?.close();
          }
        }
      }
    }
    return { cookies, urls, origins, skipped: 0, source: 'live-cdp' };
  } finally {
    cdp.close();
  }
}

async function importLinuxLiveCdp(endpoint, payload) {
  const cookies = Array.isArray(payload.cookies) ? payload.cookies : [];
  const origins = payload.origins && typeof payload.origins === 'object' ? payload.origins : {};
  const urls = Array.isArray(payload.urls) ? payload.urls.filter(u => typeof u === 'string' && /^https?:\/\//i.test(u)) : [];
  const cdp = await connectLocalCdp(endpoint.wsEndpoint);
  let target;
  let keepTab = false;
  try {
    // Existing tabs may contain unsaved work, even when their URL is about:blank.
    target = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);

    let cookiesInjected = 0;
    let cookiesFailed = 0;
    for (const raw of cookies) {
      if (!raw?.name || raw.value === undefined) continue;
      const domain = typeof raw.domain === 'string' ? raw.domain : undefined;
      const isDomain = domain && domain.startsWith('.');
      const cleanHost = (domain || '').replace(/^\./, '');
      const cookiePath = raw.path || '/';
      const url = raw.url || (cleanHost ? `https://${cleanHost}${cookiePath}` : undefined);
      if (!url) { cookiesFailed++; continue; }
      const param = {
        name: raw.name,
        value: String(raw.value),
        url,
        path: cookiePath,
        secure: Boolean(raw.secure),
        httpOnly: Boolean(raw.httpOnly),
        ...(isDomain ? { domain } : {}),
        ...(raw.sameSite && ['Strict', 'Lax', 'None'].includes(raw.sameSite) ? { sameSite: raw.sameSite } : {}),
        ...(typeof raw.expires === 'number' && raw.expires > 0 ? { expires: raw.expires } : {})
      };
      try {
        const res = await cdp.send('Network.setCookie', param, sessionId, 5000);
        if (res?.success) cookiesInjected++;
        else cookiesFailed++;
      } catch {
        cookiesFailed++;
      }
    }

    let localStorageOrigins = 0;
    for (const [origin, items] of Object.entries(origins)) {
      if (!/^https?:\/\//i.test(origin) || !items || typeof items !== 'object') continue;
      try {
        await cdp.send('Page.navigate', { url: origin }, sessionId, 10000);
        for (let i = 0; i < 20; i++) {
          const r = await cdp.send('Runtime.evaluate', {
            expression: 'document.readyState !== "loading" && location.origin === ' + JSON.stringify(origin),
            returnByValue: true
          }, sessionId, 2000).catch(() => null);
          if (r?.result?.value === true) break;
          await new Promise(res => setTimeout(res, 200));
        }
        const entries = Object.entries(items);
        const setExpr = `(() => {
          if (location.origin !== ${JSON.stringify(origin)}) return false;
          for (const [k, v] of ${JSON.stringify(entries)}) {
            try { localStorage.setItem(k, v); } catch {}
          }
          return true;
        })()`;
        const applied = await cdp.send('Runtime.evaluate', { expression: setExpr, returnByValue: true }, sessionId, 4000);
        if (applied?.result?.value === true) localStorageOrigins++;
      } catch {}
    }

    const openedUrls = [];
    const uniqueUrls = [...new Set(urls)].slice(0, 5);
    if (uniqueUrls.length > 0) {
      const navigation = await cdp.send('Page.navigate', { url: uniqueUrls[0] }, sessionId, 15000);
      if (navigation.errorText) throw new Error(navigation.errorText);
      keepTab = true;
      openedUrls.push(uniqueUrls[0]);
      for (const extraUrl of uniqueUrls.slice(1)) {
        try {
          await cdp.send('Target.createTarget', { url: extraUrl });
          openedUrls.push(extraUrl);
        } catch {}
      }
    }

    return {
      cookiesInjected,
      cookiesFailed,
      localStorageOrigins,
      tabsOpened: openedUrls.length,
      urls: openedUrls,
      activeTab: keepTab ? target.targetId : null
    };
  } finally {
    try {
      if (target && !keepTab) await cdp.send('Target.closeTarget', { targetId: target.targetId });
    } finally {
      cdp.close();
    }
  }
}

async function copySeedIfMissing(srcDir, dstDir) {
  const src = path.join(srcDir, '.cloakbrowser-seed');
  const dst = path.join(dstDir, '.cloakbrowser-seed');
  try {
    await fs.access(dst);
    return false;
  } catch {}
  try {
    const seed = await fs.readFile(src, 'utf8');
    await fs.mkdir(dstDir, { recursive: true });
    await fs.writeFile(dst, seed, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export async function handoffProfile({
  profile,
  to,
  backend = 'patchright',
  fromBackend,
  url,
  closeSource = false,
  swap = false,
  cloakOptions = {},
  patchrightOptions = {},
  startLinuxDestination,
  processRunner = runWindowsHostProcess,
  linuxStateRoot = DEFAULT_CLOAKBROWSER_STATE_ROOT
}) {
  if (!['windows', 'linux'].includes(to)) {
    throw handoffError('INVALID_ARGUMENT', 'handoff destination must be windows or linux');
  }
  if (!['patchright', 'cloakbrowser'].includes(backend)) {
    throw handoffError('INVALID_ARGUMENT', 'handoff backend must be patchright or cloakbrowser');
  }

  const from = to === 'windows' ? 'linux' : 'windows';
  const linuxDir = await resolveLinuxProfileDir(profile, linuxStateRoot);

  if (to === 'windows') {
    const linuxLive = await readCloakBrowserEndpoint(linuxDir, { allowMissing: true });
    const linuxMarker = await readSessionMarker(linuxDir);
    const detectedFrom = fromBackend || (linuxMarker?.port === linuxLive?.port ? linuxMarker?.backend : undefined) || 'patchright';

    const exported = linuxLive
      ? await exportLinuxLiveCdp(linuxLive)
      : { ...(await exportLinuxCookiesOffline(linuxDir)), urls: [], origins: {} };

    let sourceClosed = false;
    // CloakBrowser free license allows 1 concurrent session total: close Linux CloakBrowser
    // before starting Windows CloakBrowser so seat release doesn't fail with code 76.
    const mustCloseSource = closeSource || (linuxLive && detectedFrom === 'cloakbrowser' && backend === 'cloakbrowser');
    if (linuxLive && mustCloseSource) {
      await closeLinuxProfileByEndpoint(linuxDir, linuxLive);
      sourceClosed = true;
    }

    const host = await resolveWindowsHost({ processRunner });
    const winProfileDir = path.join(host.localAppData, 'mcp-dev-bridge', 'cloakbrowser', 'profiles', profile);
    const seedCopied = await copySeedIfMissing(linuxDir, winProfileDir);

    const dest = await ensureWindowsChrome({
      processRunner,
      profile,
      backend,
      swap,
      cloakOptions,
      patchrightOptions
    });

    const targetUrls = url ? [url] : exported.urls;
    const importedRaw = await processRunner(dest.nodeExecutable, [
      dest.windowsHandoffHelper,
      'import',
      dest.browserUrl,
      dest.wsEndpoint
    ], {
      cwd: '/mnt/c',
      input: JSON.stringify({
        cookies: exported.cookies,
        origins: exported.origins,
        urls: targetUrls
      })
    });
    const imported = JSON.parse(importedRaw.stdout || '{}');
    return {
      ok: true,
      profile,
      from,
      to,
      backend,
      exportSource: exported.source,
      cookiesRead: exported.cookies.length,
      cookiesSkipped: exported.skipped || 0,
      seedCopied,
      sourceClosed,
      ...imported
    };
  }

  // Direction: windows -> linux
  if (typeof startLinuxDestination !== 'function') {
    throw handoffError('HANDOFF_MISCONFIGURED', 'startLinuxDestination callback is required for windows -> linux handoff');
  }
  await adoptLegacyProfile(linuxStateRoot, profile, readCloakBrowserEndpoint);
  const host = await resolveWindowsHost({ processRunner });
  const winProfileDir = path.join(host.localAppData, 'mcp-dev-bridge', 'cloakbrowser', 'profiles', profile);
  let winEndpoint = await readWindowsProfileEndpoint({ processRunner, profile, backend: fromBackend });
  let tempWinStarted = false;

  if (!winEndpoint) {
    // Profile is stopped on Windows: briefly start Patchright headless on Windows so
    // Windows DPAPI decrypts the Cookies DB natively, export over CDP, then close it.
    const exportBackend = fromBackend || 'patchright';
    const temp = await ensureWindowsChrome({
      processRunner,
      profile,
      backend: exportBackend,
      patchrightOptions: { headless: true },
      cloakOptions: { headless: true }
    });
    winEndpoint = temp;
    tempWinStarted = temp.launched === true;
  }

  const closeSourceWindow = async () => {
    const result = await closeWindowsProfile({ processRunner, profile, expectedEndpoint: winEndpoint.wsEndpoint });
    if (!result.closed) throw handoffError('WINDOWS_PROFILE_CLOSE_FAILED', 'Could not confirm source browser shutdown');
  };
  let exported;
  try {
    const expRaw = await processRunner(winEndpoint.nodeExecutable, [
      winEndpoint.windowsHandoffHelper || host.windowsHandoffHelper,
      'export',
      winEndpoint.browserUrl,
      winEndpoint.wsEndpoint
    ], { cwd: '/mnt/c' });
    exported = JSON.parse(expRaw.stdout || '{}');
  } finally {
    if (tempWinStarted) {
      await closeSourceWindow();
    }
  }

  let sourceClosed = tempWinStarted;
  const detectedFrom = fromBackend || winEndpoint.backend || 'patchright';
  const mustCloseSource = !tempWinStarted && (closeSource || (detectedFrom === 'cloakbrowser' && backend === 'cloakbrowser'));
  if (mustCloseSource) {
    await closeSourceWindow();
    sourceClosed = true;
  }

  const destLinuxDir = path.resolve(linuxStateRoot, 'profiles', profile);
  const seedCopied = await copySeedIfMissing(winProfileDir, destLinuxDir);

  if (swap) {
    const existingLinux = await readPatchrightEndpoint(destLinuxDir, { allowMissing: true });
    if (existingLinux) {
      const marker = await readSessionMarker(destLinuxDir);
      if (marker?.backend && marker.backend !== backend) {
        await closeLinuxProfileByEndpoint(destLinuxDir, existingLinux);
      }
    }
  }

  await startLinuxDestination({ profile, backend });

  const destEndpoint = await readPatchrightEndpoint(destLinuxDir, { allowMissing: true });
  if (!destEndpoint) {
    throw handoffError('LINUX_DESTINATION_UNAVAILABLE', `Linux ${backend} profile ${profile} did not expose DevToolsActivePort`);
  }

  const targetUrls = url ? [url] : (exported.urls || []);
  const imported = await importLinuxLiveCdp(destEndpoint, {
    cookies: exported.cookies || [],
    origins: exported.origins || {},
    urls: targetUrls
  });

  return {
    ok: true,
    profile,
    from,
    to,
    backend,
    exportSource: tempWinStarted ? 'windows-headless-cdp' : 'windows-live-cdp',
    cookiesRead: (exported.cookies || []).length,
    cookiesSkipped: 0,
    seedCopied,
    sourceClosed,
    ...imported
  };
}

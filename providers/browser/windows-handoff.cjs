// Runs inside native Windows node.exe to export or import decrypted cookies,
// localStorage, and open tab URLs via CDP on a running Windows browser profile.
// Secrets arrive/leave only via stdin/stdout JSON — never CLI args or temp files.

function connectCdp(wsUrl, timeoutMs = 8000) {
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

async function exportState(browserUrl, wsEndpoint) {
  const cdp = await connectCdp(wsEndpoint);
  try {
    const { cookies = [] } = await cdp.send('Storage.getCookies');
    const pagesRes = await fetch(`${browserUrl}/json/list`, { signal: AbortSignal.timeout(3000) });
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
            pCdp = await connectCdp(p.webSocketDebuggerUrl, 3000);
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
    return { cookies, urls, origins };
  } finally {
    cdp.close();
  }
}

async function importState(browserUrl, wsEndpoint, payload) {
  const cookies = Array.isArray(payload.cookies) ? payload.cookies : [];
  const origins = payload.origins && typeof payload.origins === 'object' ? payload.origins : {};
  const urls = Array.isArray(payload.urls) ? payload.urls.filter(u => typeof u === 'string' && /^https?:\/\//i.test(u)) : [];
  const cdp = await connectCdp(wsEndpoint);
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
    const originEntries = Object.entries(origins);
    for (const [origin, items] of originEntries) {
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

async function main() {
  const [mode, browserUrl, wsEndpoint] = process.argv.slice(2);
  if (!browserUrl || !wsEndpoint) throw new Error('browserUrl and wsEndpoint are required');
  if (mode === 'export') {
    return await exportState(browserUrl, wsEndpoint);
  }
  if (mode === 'import') {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const payload = raw.trim() ? JSON.parse(raw) : {};
    return await importState(browserUrl, wsEndpoint, payload);
  }
  throw new Error(`unknown handoff mode: ${mode}`);
}

main().then(
  result => process.stdout.write(JSON.stringify(result)),
  error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
);

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_INVENTORY_TIMEOUT_MS = 3000;
const DEFAULT_TARGET_ATTACH_TIMEOUT_MS = 3000;

export function loopbackUrl(value, protocols) {
  const url = new URL(value);
  if (
    !protocols.includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || !url.port
    || url.username
    || url.password
  ) {
    throw new Error('browser endpoint must be a credential-free loopback URL with an explicit port');
  }
  return url;
}

// Read Chromium's opener relationship without selecting or mutating a tab.
export async function readTargetInfo(endpoint, targetId, {
  fetchImpl = fetch,
  WebSocketImpl = WebSocket,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  let url = loopbackUrl(endpoint, ['http:', 'https:', 'ws:', 'wss:']);
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    const response = await fetchImpl(new URL('/json/version', url), { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error('browser endpoint discovery failed');
    url = loopbackUrl((await response.json()).webSocketDebuggerUrl, ['ws:', 'wss:']);
  }

  return await new Promise((resolve, reject) => {
    const socket = new WebSocketImpl(url.href);
    let settled = false;
    const finish = (error, info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      // Keep the error listener until close, including a timeout during connect.
      socket.addEventListener('close', () => socket.removeEventListener('error', onError), { once: true });
      socket.close();
      if (error) reject(error);
      else resolve(info);
    };
    const onOpen = () => {
      try {
        socket.send(JSON.stringify({ id: 1, method: 'Target.getTargetInfo', params: { targetId } }));
      } catch {
        finish(new Error('browser target request failed'));
      }
    };
    const onMessage = event => {
      let response;
      try { response = JSON.parse(event.data); } catch { return finish(new Error('invalid browser target response')); }
      if (!response || typeof response !== 'object' || Array.isArray(response)) return finish(new Error('invalid browser target response'));
      if (response.id !== 1) return;
      const info = response.result?.targetInfo;
      if (response.error || info?.targetId !== targetId || info.type !== 'page') {
        finish(new Error('browser target ownership is unavailable'));
      } else {
        finish(null, info);
      }
    };
    const onError = () => finish(new Error('browser target connection failed'));
    const onClose = () => finish(new Error('browser target connection closed before responding'));
    const timer = setTimeout(() => finish(new Error('browser target lookup timed out')), timeoutMs);
    socket.addEventListener('open', onOpen);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
  });
}

// Browser-level target inventory via Chromium's HTTP /json/list endpoint.
// This never attaches to a renderer: a hung tab cannot delay the durable
// targetId/url/title list, and a stale saved targetId is provably absent.
// Mirrors the Windows probe precedent in windows-page-watch.cjs (listPages).
export async function readBrowserLevelTargets(browserUrl, {
  fetchImpl = fetch,
  timeoutMs = DEFAULT_INVENTORY_TIMEOUT_MS
} = {}) {
  const url = loopbackUrl(browserUrl, ['http:', 'https:']);
  const response = await fetchImpl(new URL('/json/list', url), { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    const error = new Error('browser target inventory unavailable');
    error.code = 'BROWSER_TARGET_INVENTORY_UNAVAILABLE';
    throw error;
  }
  const list = await response.json();
  if (!Array.isArray(list)) {
    const error = new Error('browser target inventory unavailable');
    error.code = 'BROWSER_TARGET_INVENTORY_UNAVAILABLE';
    throw error;
  }
  return list
    .filter(entry => entry && typeof entry === 'object' && entry.type === 'page'
      && typeof entry.id === 'string' && entry.id.length > 0)
    .map(entry => ({
      targetId: entry.id,
      url: typeof entry.url === 'string' ? entry.url : '',
      title: typeof entry.title === 'string' ? entry.title : ''
    }));
}

function defaultPageUrl(page) {
  try {
    return page.url();
  } catch {
    return undefined;
  }
}

// Best-effort inventory decoration. URLs from the two snapshots can change
// independently, so targeted operations must verify the CDP ID separately.
export function correlatePagesWithTargets(targets, pages, urlOfPage = defaultPageUrl) {
  const correlated = new Map();
  const targetUrlCounts = new Map();
  for (const target of targets) targetUrlCounts.set(target.url, (targetUrlCounts.get(target.url) ?? 0) + 1);
  const pagesByUrl = new Map();
  for (const page of pages) {
    const url = urlOfPage(page);
    if (url === undefined) continue;
    const list = pagesByUrl.get(url) ?? [];
    list.push(page);
    pagesByUrl.set(url, list);
  }
  for (const target of targets) {
    if (targetUrlCounts.get(target.url) !== 1) continue;
    const candidates = pagesByUrl.get(target.url);
    if (candidates?.length === 1) correlated.set(target.targetId, candidates[0]);
  }
  return correlated;
}

function isTimeoutError(error) {
  return /timeout/i.test(String(error?.code ?? '')) || /timed out|timeout/i.test(String(error?.message ?? ''));
}

// Identify pages in parallel, bounded per candidate, returning as soon as one
// page matches. A hung candidate neither serializes nor suppresses a healthy
// sibling: it settles as a timeout while the match wins immediately.
// `timedOut` distinguishes "exists but could not be identified in time" from
// "every candidate definitively identified as a different target".
export async function findPageByTargetId(pages, targetId, identifyPage, {
  timeoutMs = DEFAULT_TARGET_ATTACH_TIMEOUT_MS
} = {}) {
  if (pages.length === 0) return { page: undefined, timedOut: false };
  return await new Promise(resolve => {
    let remaining = pages.length;
    let timedOut = false;
    let settled = false;
    const timers = [];
    const finish = page => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      resolve({ page, timedOut });
    };
    for (const page of pages) {
      let finished = false;
      const settleOne = (identified, expired = false) => {
        if (settled || finished) return;
        finished = true;
        clearTimeout(timer);
        timedOut ||= expired;
        if (identified === targetId) return finish(page);
        remaining -= 1;
        if (remaining === 0) finish(undefined);
      };
      const timer = setTimeout(() => settleOne(undefined, true), timeoutMs);
      timers.push(timer);
      Promise.resolve()
        .then(() => identifyPage(page))
        .then(identified => settleOne(identified), error => settleOne(undefined, isTimeoutError(error)));
    }
  });
}

// A cached URL narrows the first probe. If those pages identify as different
// targets, allow for navigation between the two snapshots and look elsewhere.
export async function findPageForBrowserTarget(pages, target, identifyPage, options) {
  const candidates = pages.filter(page => defaultPageUrl(page) === target.url);
  if (candidates.length === 0) return findPageByTargetId(pages, target.targetId, identifyPage, options);
  const found = await findPageByTargetId(candidates, target.targetId, identifyPage, options);
  if (found.page || found.timedOut || candidates.length === pages.length) return found;
  const checked = new Set(candidates);
  return findPageByTargetId(pages.filter(page => !checked.has(page)), target.targetId, identifyPage, options);
}

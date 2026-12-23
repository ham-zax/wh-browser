const { randomUUID } = require('node:crypto');

// Runs inside native Windows node.exe to execute read-only CDP inventory, health,
// and watch operations against Windows loopback Chrome/Patchright/CloakBrowser
// endpoints without needing WSL->Windows 127.0.0.1 port forwarding.

function healthExpr() {
  const fn = () => {
    const human = document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], input[name="cf-turnstile-response"], #challenge-running, #challenge-form')
      || /^(just a moment|verify you are human|attention required)/i.test(document.title);
    const login = /^\/(?:auth\/)?(?:login|sign-in|signin)(?:\/|$)/i.test(location.pathname)
      || [...document.querySelectorAll('input[type="password"]')].some(el => el.getClientRects().length);
    const authGate = human ? 'HUMAN_CHECK_REQUIRED' : login ? 'LOGIN_REQUIRED' : null;
    return {
      url: location.href.slice(0, 512),
      title: document.title.slice(0, 160),
      authGate,
      ready: !authGate && document.readyState !== 'loading' && !!document.body
    };
  };
  return '(' + fn.toString() + ')()';
}

function observeDocumentFn({ selector, state, text, extract_attr, extract_text, max_bytes, timeout_ms }, key) {
  return new Promise(resolve => {
    let frame, timer, textTimer;
    const observer = new MutationObserver(text ? () => {
      textTimer ??= setTimeout(() => {
        textTimer = undefined;
        check();
      }, 50);
    } : check);
    function finish(value) {
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      clearTimeout(textTimer);
      delete globalThis[key];
      resolve(value);
    }
    function check() {
      const el = selector && document.querySelector(selector);
      let matched;
      if (text) matched = document.body?.innerText.includes(text);
      else if (state === 'attached' || state === 'detached') matched = Boolean(el) === (state === 'attached');
      else {
        const box = el?.getBoundingClientRect();
        const visible = !!(box?.width && box.height && getComputedStyle(el).visibility === 'visible');
        matched = visible === (state === 'visible');
      }
      if (!matched) return;
      const result = { matched: true, timed_out: false };
      if (extract_attr || extract_text) {
        const raw = extract_attr ? el.getAttribute(extract_attr) : el.textContent;
        const value = raw ?? '';
        const buffer = new Uint8Array(max_bytes);
        const { read, written } = new TextEncoder().encodeInto(value, buffer);
        result.data = raw === null ? null : new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer.subarray(0, written));
        result.truncated = read < value.length;
      }
      finish(result);
    }
    globalThis[key] = () => finish({ matched: false, timed_out: true });
    timer = setTimeout(globalThis[key], timeout_ms);
    observer.observe(document, { childList: true, attributes: !text, characterData: true, subtree: true });
    if (state === 'visible' || state === 'hidden') {
      const tick = () => { frame = requestAnimationFrame(tick); check(); };
      frame = requestAnimationFrame(tick);
    }
    check();
  });
}

function connectCdp(wsUrl, timeoutMs = 5000, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    let seq = 0;
    const pending = new Map();
    const listeners = new Set();
    let closed = false;
    const ws = new WebSocket(wsUrl);
    const abort = () => {
      clearTimeout(openTimer);
      ws.close();
      reject(signal.reason);
    };
    const openTimer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('CDP connect timeout'));
    }, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });

    const rejectAll = err => {
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    };

    ws.addEventListener('open', () => {
      clearTimeout(openTimer);
      signal?.removeEventListener('abort', abort);
      resolve({
        send(method, params = {}, callTimeout = 10000) {
          if (closed) return Promise.reject(new Error('tab closed or crashed'));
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
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch (e) {
              clearTimeout(t);
              pending.delete(id);
              rej(e);
            }
          });
        },
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        onClose(fn) {
          const handler = () => fn();
          ws.addEventListener('close', handler, { once: true });
          return () => ws.removeEventListener('close', handler);
        },
        close() {
          closed = true;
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
      } else if (msg.method) {
        for (const fn of listeners) fn(msg.method, msg.params || {});
      }
    });
    ws.addEventListener('close', () => {
      closed = true;
      clearTimeout(openTimer);
      signal?.removeEventListener('abort', abort);
      const error = new Error('tab closed or crashed');
      reject(error);
      rejectAll(error);
    });
    ws.addEventListener('error', () => {
      clearTimeout(openTimer);
      signal?.removeEventListener('abort', abort);
      reject(new Error('CDP websocket error'));
    });
  });
}

async function listPages(browserUrl) {
  const res = await fetch(`${browserUrl}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from /json/list`);
  const list = await res.json();
  return list.filter(t => t.type === 'page');
}

async function runInventory(pages, signal) {
  const tabs = await Promise.all(pages.map(async target => {
    let active = false;
    let title = target.title || '';
    if (target.webSocketDebuggerUrl) {
      let cdp;
      try {
        cdp = await connectCdp(target.webSocketDebuggerUrl, 500, signal);
        const ev = await cdp.send('Runtime.evaluate', {
          expression: '({ active: document.hasFocus(), title: document.title })',
          returnByValue: true
        }, 500);
        if (ev?.result?.value) {
          active = ev.result.value.active === true;
          if (typeof ev.result.value.title === 'string') title = ev.result.value.title;
        }
      } catch {
        // Hanging or navigating tab must never suppress its peers.
      } finally {
        cdp?.close();
      }
    }
    return { targetId: target.id, active, title, url: target.url || '' };
  }));
  signal?.throwIfAborted();
  return { tabs };
}

async function runReadPage(pages, tab, options, signal) {
  const target = pages.find(p => p.id === tab);
  if (!target?.webSocketDebuggerUrl) {
    const err = new Error('no matching live page in the selected browser');
    err.code = 'BROWSER_FAST_TAB_NOT_FOUND';
    throw err;
  }

  const timeoutMs = options?.timeout_ms ?? 5000;
  const cdp = await connectCdp(target.webSocketDebuggerUrl, Math.min(timeoutMs, 5000), signal);
  const key = 'watch_' + randomUUID();
  let contextId = null;
  let timer = null;
  let complete, fail;
  const stopped = new Promise((res, rej) => { complete = res; fail = rej; });

  const cleanupRemote = async () => {
    if (contextId && options) {
      await cdp.send('Runtime.evaluate', {
        contextId,
        expression: 'globalThis[' + JSON.stringify(key) + ']?.()'
      }, 500).catch(() => {});
    }
  };

  const onSignal = () => {
    fail(signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
  };
  if (signal) {
    signal.addEventListener('abort', onSignal, { once: true });
  } else {
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    process.stdin.resume();
    process.stdin.once('end', onSignal);
  }

  let mainFrameId = null;
  let offEvent = () => {};
  let offClose = () => {};

  try {
    signal?.throwIfAborted();
    offClose = cdp.onClose(() => fail(new Error('tab closed or crashed')));
    offEvent = cdp.onEvent((method, params) => {
      if (method === 'Page.frameNavigated' && params.frame?.id === mainFrameId) {
        if (!options?.url) {
          fail(new Error('document changed during observation'));
        } else if (typeof params.frame.url === 'string' && params.frame.url.includes(options.url)) {
          complete({ matched: true, timed_out: false });
        }
      }
    });

    timer = setTimeout(() => {
      if (options) complete({ matched: false, timed_out: true });
      else fail(new Error('health probe timed out'));
    }, timeoutMs);

    const run = async () => {
      await cdp.send('Page.enable', {}, 5000);
      const { frameTree } = await cdp.send('Page.getFrameTree', {}, 5000);
      mainFrameId = frameTree.frame.id;
      if (options?.url) {
        if (typeof frameTree.frame.url === 'string' && frameTree.frame.url.includes(options.url)) {
          return { matched: true, timed_out: false };
        }
        return stopped;
      }
      ({ executionContextId: contextId } = await cdp.send('Page.createIsolatedWorld', {
        frameId: mainFrameId,
        worldName: 'wh-browser-read'
      }, 5000));
      const expression = options
        ? '(' + observeDocumentFn.toString() + ')(' + JSON.stringify(options) + ',' + JSON.stringify(key) + ')'
        : healthExpr();
      const response = await cdp.send('Runtime.evaluate', {
        contextId,
        expression,
        awaitPromise: true,
        returnByValue: true
      }, timeoutMs + 2000);
      if (response.exceptionDetails) {
        if (response.exceptionDetails.exception?.description?.includes('querySelector')) {
          throw Object.assign(new Error('invalid CSS selector'), { code: 'INVALID_ARGUMENT' });
        }
        throw new Error('document probe failed');
      }
      return response.result.value;
    };

    return await Promise.race([stopped, run()]);
  } catch (error) {
    if (/navigated or closed|execution context was destroyed|cannot find context/i.test(error?.message || '')) {
      throw new Error('document changed or tab closed during observation');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    offEvent();
    offClose();
    if (signal) {
      signal.removeEventListener('abort', onSignal);
    } else {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      process.stdin.off('end', onSignal);
    }
    await cleanupRemote();
    cdp.close();
  }
}

async function runEval(browserUrl, tab, expression) {
  const pages = await listPages(browserUrl);
  const target = pages.find(p => p.id === tab);
  if (!target?.webSocketDebuggerUrl) {
    const err = new Error('no matching live page in the selected browser');
    err.code = 'BROWSER_FAST_TAB_NOT_FOUND';
    throw err;
  }

  const cdp = await connectCdp(target.webSocketDebuggerUrl, 5000);
  try {
    const response = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    }, 25000);
    if (response.exceptionDetails) {
      const err = new Error('eval threw an exception in the target tab');
      err.code = 'BROWSER_FAST_INSPECT_FAILED';
      throw err;
    }
    return {
      origin: target.url || '',
      result: response.result ? response.result.value : undefined
    };
  } finally {
    cdp.close();
  }
}

function readStdinLine() {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = chunk => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        cleanup();
        resolve(buf.slice(0, nl));
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(buf.trim());
    };
    const onError = err => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    process.stdin.resume();
  });
}

async function main() {
  const [mode, browserUrl, rawPayload] = process.argv.slice(2);
  let payloadText = rawPayload;
  if (rawPayload === '-') {
    payloadText = await readStdinLine();
  }
  const payload = payloadText ? JSON.parse(payloadText) : {};
  return probe(mode, browserUrl, payload);
}

async function probe(mode, browserUrl, payload) {
  if (!browserUrl || !/^http:\/\/127\.0\.0\.1:\d+$/.test(browserUrl)) {
    throw new Error('browserUrl must be a loopback http://127.0.0.1:<port> URL');
  }
  if (mode === 'eval') return await runEval(browserUrl, payload.tab, payload.expression);
  return readOnlyProbe(mode, await listPages(browserUrl), payload);
}

function readOnlyProbe(mode, pages, payload, signal) {
  if (mode === 'inventory') return runInventory(pages, signal);
  if (mode === 'health') return runReadPage(pages, payload.tab, undefined, signal);
  if (mode === 'watch') return runReadPage(pages, payload.tab, payload.options, signal);
  throw new Error(`unknown probe mode: ${mode}`);
}

function failure(error) {
  return {
    ok: false,
    code: error?.code || (error?.name === 'AbortError' ? 'ABORT_ERR' : undefined),
    message: error instanceof Error ? error.message : String(error)
  };
}

// One request at a time on private stdio. Each probe still opens and closes
// its own CDP connection, so tab identity is checked on every request.
async function serve(browserUrl) {
  const lines = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let reply;
    try {
      const { mode, payload } = JSON.parse(line);
      reply = { ok: true, result: await probe(mode, browserUrl, payload) };
    } catch (error) {
      reply = failure(error);
    }
    process.stdout.write(JSON.stringify({ ...reply, reusable: true }) + '\n');
  }
}

module.exports = { readOnlyProbe };
if (require.main === module) {
  if (process.argv[5] === '--pipe') {
    serve(process.argv[3]).catch(() => process.exit(1));
  } else {
    main().then(result => ({ ok: true, result }), failure)
      .then(reply => process.stdout.write(JSON.stringify(reply), () => process.exit(0)));
  }
}

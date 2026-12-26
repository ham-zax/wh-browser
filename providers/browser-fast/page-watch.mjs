import { randomUUID } from 'node:crypto';
import { BROWSER_BACKENDS } from './browser-backend-config.mjs';

const MAX_TIMEOUT = 600_000;
const MAX_BYTES = 16_384;
const states = ['attached', 'visible', 'hidden', 'detached'];
const criteria = ['selector', 'text', 'url'];
export const watchSchema = {
  type: 'object',
  properties: {
    browser_target: { type: 'string', enum: ['linux', 'windows'] },
    browser_backend: { type: 'string', enum: BROWSER_BACKENDS },
    browser_profile: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$' },
    tab: { type: 'string', minLength: 1 },
    selector: { type: 'string', minLength: 1, maxLength: 2048, description: 'CSS selector, first matching element.' },
    state: { type: 'string', enum: states, default: 'attached' },
    text: { type: 'string', minLength: 1, maxLength: 2048, description: 'Literal rendered page text substring.' },
    url: { type: 'string', minLength: 1, maxLength: 2048, description: 'Literal main-frame URL substring, including navigation.' },
    timeout_ms: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT, default: 30000 },
    extract_attr: { type: 'string', pattern: '^[a-zA-Z_:][a-zA-Z0-9_.:-]{0,127}$' },
    extract_text: { type: 'boolean' },
    max_bytes: { type: 'integer', minimum: 1, maximum: MAX_BYTES, default: 4096 }
  },
  required: ['tab'],
  oneOf: criteria.map(key => ({ required: [key] })),
  additionalProperties: false
};

export function watchOptions(args) {
  const invalid = message => { throw Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' }); };
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(watchSchema.properties, key)) invalid('unknown watch option: ' + key);
    const spec = watchSchema.properties[key];
    if (spec.type === 'integer' ? !Number.isInteger(value) || value < spec.minimum || value > spec.maximum
      : typeof value !== spec.type || value.length < spec.minLength || value.length > spec.maxLength
        || (spec.enum && !spec.enum.includes(value)) || (spec.pattern && !new RegExp(spec.pattern).test(value))) {
      invalid('invalid watch option: ' + key);
    }
  }
  if (!args.tab || criteria.filter(key => args[key] !== undefined).length !== 1) {
    invalid('watch requires tab and exactly one of selector, text or url');
  }
  if (args.state && !args.selector) invalid('state requires selector');
  if (args.extract_attr && args.extract_text) invalid('choose one extraction');
  if ((args.extract_attr || args.extract_text) && (!args.selector || ['hidden', 'detached'].includes(args.state))) {
    invalid('extraction requires an attached or visible selector');
  }
  return { state: 'attached', timeout_ms: 30000, max_bytes: 4096, ...args };
}

// Both probes run in a CDP isolated world. Caller strings are JSON data only.
function health() {
  const human = document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], input[name="cf-turnstile-response"], #challenge-running, #challenge-form')
    || /^(just a moment|verify you are human|attention required)/i.test(document.title);
  const login = /^\/(?:auth\/)?(?:login|sign-in|signin)(?:\/|$)/i.test(location.pathname)
    || [...document.querySelectorAll('input[type="password"]')].some(el => el.getClientRects().length);
  const authGate = human ? 'HUMAN_CHECK_REQUIRED' : login ? 'LOGIN_REQUIRED' : null;
  return { url: location.href.slice(0, 512), title: document.title.slice(0, 160), authGate,
    ready: !authGate && document.readyState !== 'loading' && !!document.body };
}

function observeDocument({ selector, state, text, extract_attr, extract_text, max_bytes, timeout_ms }, key) {
  return new Promise(resolve => {
    let frame, timer, textTimer;
    // Reading rendered text can force layout. Sample a continuous stream
    // without postponing the check indefinitely while tokens keep arriving.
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
    // A CSS animation can change visibility without any DOM mutation.
    if (state === 'visible' || state === 'hidden') {
      const tick = () => { frame = requestAnimationFrame(tick); check(); };
      frame = requestAnimationFrame(tick);
    }
    check();
  });
}

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export async function readPage(page, options, signal) {
  signal?.throwIfAborted();
  if (page.isClosed()) throw new Error('tab closed');
  const key = 'watch_' + randomUUID();
  // The deadline, abort and close listeners are installed BEFORE attaching a
  // CDP session to this one selected page, so a hung renderer bounds the
  // attach itself (health: 5s, watch: the caller's timeout) instead of
  // hanging the probe forever. Each send is additionally bounded.
  let session, contextId, timer, complete, fail, sessionPromise, attachAbandoned = false;
  const stopped = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  const abort = () => fail(signal.reason);
  const close = () => fail(new Error('tab closed or crashed'));
  const navigate = frame => {
    if (frame !== page.mainFrame()) return;
    if (!options?.url) fail(new Error('document changed during observation'));
    else if (page.url().includes(options.url)) complete({ matched: true, timed_out: false });
  };
  const run = async () => {
    if (options?.url) {
      navigate(page.mainFrame());
      return stopped;
    }
    const { frameTree } = await session.send('Page.getFrameTree', {}, { timeout: 5000 });
    ({ executionContextId: contextId } = await session.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id, worldName: 'wh-browser-read'
    }, { timeout: 5000 }));
    const expression = options
      ? '(' + observeDocument + ')(' + JSON.stringify(options) + ',' + JSON.stringify(key) + ')'
      : '(' + health + ')()';
    const response = await session.send('Runtime.evaluate', {
      contextId, expression, awaitPromise: true, returnByValue: true
    }, { timeout: (options?.timeout_ms ?? 5000) + 2000 });
    if (response.exceptionDetails) {
      if (response.exceptionDetails.exception?.description?.includes('querySelector')) {
        throw Object.assign(new Error('invalid CSS selector'), { code: 'INVALID_ARGUMENT' });
      }
      throw new Error('document probe failed');
    }
    return response.result.value;
  };
  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    page.on('close', close);
    page.on('crash', close);
    page.on('framenavigated', navigate);
    timer = setTimeout(() => options ? complete({ matched: false, timed_out: true }) : fail(new Error('health probe timed out')),
      options?.timeout_ms ?? 5000);
    sessionPromise = page.context().newCDPSession(page);
    const creation = await Promise.race([
      sessionPromise.then(value => ({ session: value }), error => ({ error })),
      stopped.then(value => ({ value }), error => ({ error }))
    ]);
    if (!('session' in creation)) {
      attachAbandoned = true;
      if ('value' in creation) return creation.value;
      throw creation.error;
    }
    session = creation.session;
    return await Promise.race([stopped, run()]);
  } catch (error) {
    // The protocol can invalidate the world before Playwright emits navigation.
    if (/navigated or closed|execution context was destroyed|cannot find context/i.test(error.message)) {
      throw new Error('document changed or tab closed during observation', { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    page.off('close', close);
    page.off('crash', close);
    page.off('framenavigated', navigate);
    if (attachAbandoned && sessionPromise) {
      // The caller has its bounded result; detach the late session in the
      // background instead of letting it leak or re-block this probe.
      sessionPromise.then(late => late.detach().catch(() => {}), () => {});
    }
    if (session && contextId && options) {
      await session.send('Runtime.evaluate', {
        contextId, expression: 'globalThis[' + JSON.stringify(key) + ']?.()'
      }, { timeout: 500 }).catch(() => {});
    }
    if (session) {
      await Promise.race([session.detach().catch(() => {}), delay(500)]);
    }
  }
}

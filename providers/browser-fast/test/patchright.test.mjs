import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveLinuxBrowserBackend } from '../browser-backend-config.mjs';
import {
  ManagedPatchrightRuntime,
  PATCHRIGHT_IGNORE_DEFAULT_ARGS,
  buildPatchrightLaunchOptions
} from '../patchright-runtime.mjs';
import { readPage } from '../page-watch.mjs';
import { AgentBrowserRunner, FastBrowser } from '../server.mjs';
import { findPageForBrowserTarget } from '../target-info.mjs';
import { ensureWindowsChrome } from '../../browser/windows-chrome-runtime.mjs';

test('resolveLinuxBrowserBackend defaults patchright to stealth + humanized profiles with overrides', async () => {
  const missing = await resolveLinuxBrowserBackend({
    configFile: '/nonexistent/browser-fast.json',
    browser: 'patchright',
    profile: 'work'
  });
  assert.deepEqual(missing, {
    browser: 'patchright',
    managed: true,
    profileName: 'work',
    profile: { headless: false, humanize: true, humanPreset: 'default', channel: 'chrome' },
    session: 'mcp-browser-fast-linux-patchright-work'
  });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-pr-cfg-'));
  try {
    const file = path.join(dir, 'browser-fast.json');
    await fs.writeFile(file, JSON.stringify({
      version: 2,
      linux: { browser: 'cloakbrowser', profile: 'x-main' },
      cloakbrowser: { profiles: { 'x-main': { headless: false, humanize: true } } },
      patchright: {
        profiles: {
          quiet: {
            headless: true,
            humanize: true,
            humanPreset: 'careful',
            locale: 'en-US',
            timezone: 'America/New_York',
            proxy: 'http://127.0.0.1:8080'
          },
          raw: {
            humanize: false,
            stealthArgs: false
          }
        }
      }
    }));

    const autoDefault = await resolveLinuxBrowserBackend({ configFile: file, browser: 'patchright' });
    assert.equal(autoDefault.browser, 'patchright');
    assert.equal(autoDefault.managed, true);
    assert.equal(autoDefault.profileName, 'default');
    assert.deepEqual(autoDefault.profile, {
      headless: false,
      humanize: true,
      humanPreset: 'default',
      channel: 'chrome'
    });

    const configured = await resolveLinuxBrowserBackend({ configFile: file, browser: 'patchright', profile: 'quiet' });
    assert.equal(configured.profileName, 'quiet');
    assert.deepEqual(configured.profile, {
      headless: true,
      humanize: true,
      humanPreset: 'careful',
      channel: 'chrome',
      locale: 'en-US',
      timezone: 'America/New_York',
      proxy: 'http://127.0.0.1:8080'
    });

    const rawProfile = await resolveLinuxBrowserBackend({ configFile: file, browser: 'patchright', profile: 'raw' });
    assert.equal(rawProfile.profile.humanize, false);
    assert.equal(rawProfile.profile.stealthArgs, false);

    await fs.writeFile(file, JSON.stringify({
      version: 2,
      linux: { browser: 'patchright', profile: 'main' }
    }));
    const defaultBackend = await resolveLinuxBrowserBackend({ configFile: file });
    assert.equal(defaultBackend.browser, 'patchright');
    assert.equal(defaultBackend.profileName, 'main');
    assert.equal(defaultBackend.profile.humanize, true);
    assert.equal(defaultBackend.profile.humanPreset, 'default');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildPatchrightLaunchOptions sets stealth args, hardware GPU flags, locale and TZ without CDP overrides', () => {
  const headed = buildPatchrightLaunchOptions({
    headless: false,
    locale: 'en-GB',
    timezone: 'Europe/London',
    proxy: 'http://127.0.0.1:8080'
  });
  assert.equal(headed.headless, false);
  assert.equal(headed.viewport, null);
  assert.equal(headed.channel, 'chrome');
  assert.deepEqual(headed.ignoreDefaultArgs, PATCHRIGHT_IGNORE_DEFAULT_ARGS);
  assert.ok(headed.args.includes('--disable-blink-features=AutomationControlled'));
  assert.ok(headed.args.includes('--ignore-gpu-blocklist'));
  assert.ok(headed.args.includes('--start-maximized'));
  assert.ok(headed.args.includes('--lang=en-GB'));
  assert.equal(headed.env?.TZ, 'Europe/London');
  assert.deepEqual(headed.proxy, { server: 'http://127.0.0.1:8080' });

  const minimal = buildPatchrightLaunchOptions({ headless: true, stealthArgs: false });
  assert.equal(minimal.args.includes('--start-maximized'), false);
  assert.equal(minimal.args.includes('--disable-blink-features=AutomationControlled'), false);
});

test('FastBrowser routes patchright through ManagedPatchrightRuntime on linux and supports windows patchright + shared cloakbrowser profiles', async () => {
  const seen = [];
  const fakeRuntime = (name) => {
    const targets = new Map();
    return {
      async ensure(selected) {
        seen.push({ runtime: name, op: 'ensure', profile: selected.profileName });
        if (!targets.has(selected.profileName)) {
          targets.set(selected.profileName, [{ targetId: `${name.toUpperCase()}-TAB-1`, url: 'about:blank', page: null }]);
        }
        return { cdp: name === 'patchright' ? '45111' : '45222', port: name === 'patchright' ? 45111 : 45222 };
      },
      async listTargets(profileName) {
        return targets.get(profileName) ?? [];
      },
      async newTarget(profileName) {
        const list = targets.get(profileName) ?? [];
        const created = { targetId: `${name.toUpperCase()}-TAB-${list.length + 1}`, url: 'about:blank', page: null };
        list.push(created);
        targets.set(profileName, list);
        return created;
      },
      async pageForTarget(profileName, targetId) {
        return (targets.get(profileName) ?? []).find(t => t.targetId === targetId)?.page ?? null;
      },
      async close() {
        seen.push({ runtime: name, op: 'close' });
      }
    };
  };

  const runner = new AgentBrowserRunner({
    linuxBackendResolve: async ({ browser, profile }) => ({
      browser: browser ?? 'patchright',
      managed: true,
      profileName: profile ?? 'default',
      profile: { headless: true, humanize: true, humanPreset: 'default', channel: 'chrome' },
      session: `mcp-browser-fast-linux-${browser ?? 'patchright'}-${profile ?? 'default'}`
    }),
    cloakbrowserRuntime: fakeRuntime('cloak'),
    patchrightRuntime: fakeRuntime('patchright'),
    processRunner: async (_cmd, args, { input }) => {
      const commands = JSON.parse(input);
      const isPatchright = args.includes('45111');
      const id = isPatchright ? 'PATCHRIGHT-TAB-1' : 'CLOAK-TAB-1';
      const items = commands.map(command => {
        if (command[0] === 'tab' && command[1] === 'list') {
          return { command, success: true, result: { tabs: [{ targetId: id, active: true, title: 'Blank', url: 'about:blank' }] } };
        }
        if (command[0] === 'tab') return { command, success: true, result: {} };
        if (command[0] === 'snapshot') return { command, success: true, result: { origin: 'about:blank', snapshot: '' } };
        return { command, success: true, result: {} };
      });
      return { exitCode: 0, stdout: JSON.stringify(items), stderr: '' };
    }
  });

  const browser = new FastBrowser({ runner, defaultTarget: 'linux' });
  const pr = await browser.observe({ browser_target: 'linux', browser_backend: 'patchright', browser_profile: 'dot', scope: 'compact' });
  assert.equal(pr.browser_backend, 'patchright');
  assert.equal(pr.browser_profile, 'dot');
  assert.equal(pr.active_tab, 'PATCHRIGHT-TAB-1');

  const cb = await browser.observe({ browser_target: 'linux', browser_backend: 'cloakbrowser', browser_profile: 'dot', scope: 'compact' });
  assert.equal(cb.browser_backend, 'cloakbrowser');
  assert.equal(cb.browser_profile, 'dot');
  assert.equal(cb.active_tab, 'CLOAK-TAB-1');

  const winCalls = [];
  const winRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-win-pr-'));
  const winLocalAppData = path.join(winRoot, 'AppData', 'Local');
  await fs.mkdir(winLocalAppData, { recursive: true });
  try {
    const winProcess = async (cmd, args) => {
      winCalls.push({ cmd, args });
      if (cmd.endsWith('cmd.exe') && args.includes('%LOCALAPPDATA%')) return { code: 0, stdout: 'C:\\Users\\Hamza\\AppData\\Local', stderr: '' };
      if (cmd.endsWith('cmd.exe') && args.includes('node')) return { code: 0, stdout: 'C:\\Program Files\\nodejs\\node.exe', stderr: '' };
      if (cmd === 'wslpath' && args[1] === 'C:\\Users\\Hamza\\AppData\\Local') return { code: 0, stdout: winLocalAppData, stderr: '' };
      if (cmd === 'wslpath') return { code: 0, stdout: '/mnt/c/Program Files/nodejs/node.exe', stderr: '' };
      const helper = args[0] || '';
      if (helper.endsWith('windows-patchright.cjs')) {
        return { code: 0, stdout: JSON.stringify({ port: 49111, browserUrl: 'http://127.0.0.1:49111', wsEndpoint: 'ws://127.0.0.1:49111/devtools/browser/pr', backend: 'patchright', launched: true }), stderr: '' };
      }
      if (helper.endsWith('windows-cloakbrowser.cjs')) {
        return { code: 0, stdout: JSON.stringify({ port: 49112, browserUrl: 'http://127.0.0.1:49112', wsEndpoint: 'ws://127.0.0.1:49112/devtools/browser/cb', backend: 'cloakbrowser', launched: true }), stderr: '' };
      }
      throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
    };
    const prWin = await ensureWindowsChrome({ processRunner: winProcess, backend: 'patchright', profile: 'dot', swap: true });
    const cbWin = await ensureWindowsChrome({ processRunner: winProcess, backend: 'cloakbrowser', profile: 'dot', swap: true });
    assert.equal(prWin.profileDir, cbWin.profileDir);
    assert.equal(prWin.windowsProfileDir, cbWin.windowsProfileDir);
    assert.equal(prWin.backend, 'patchright');
    assert.equal(cbWin.backend, 'cloakbrowser');
    const prHelperCall = winCalls.find(c => c.args[0]?.endsWith('windows-patchright.cjs'));
    const cbHelperCall = winCalls.find(c => c.args[0]?.endsWith('windows-cloakbrowser.cjs'));
    assert.equal(JSON.parse(prHelperCall.args[4]).swap, true);
    assert.equal(JSON.parse(cbHelperCall.args[4]).swap, true);
  } finally {
    await fs.rm(winRoot, { recursive: true, force: true });
  }

  // Invalid Patchright/CloakBrowser config must propagate instead of silently dropping proxy/options.
  const badConfigRunner = new AgentBrowserRunner({
    linuxBackendResolve: async () => {
      const err = new Error('BROWSER_FAST_CONFIG_INVALID: patchright profile dot.proxy.server is required');
      err.code = 'BROWSER_FAST_CONFIG_INVALID';
      throw err;
    },
    windowsChromeEnsure: async () => {
      assert.fail('must not launch Windows browser on invalid config');
    }
  });
  await assert.rejects(
    badConfigRunner.windowsRuntime('dot', 'patchright'),
    error => error?.code === 'BROWSER_FAST_CONFIG_INVALID'
  );
  await assert.rejects(
    badConfigRunner.windowsRuntime('dot', 'cloakbrowser'),
    error => error?.code === 'BROWSER_FAST_CONFIG_INVALID'
  );
  await badConfigRunner.close();

  await browser.close();
  assert.ok(seen.some(e => e.runtime === 'patchright' && e.op === 'close'));
  assert.ok(seen.some(e => e.runtime === 'cloak' && e.op === 'close'));
});

test('ManagedPatchrightRuntime runs two concurrent humanized stealth profiles with health and watch', async t => {
  const chromeExists = await fs.access('/usr/bin/google-chrome').then(() => true, () => false);
  if (!chromeExists) {
    t.skip('/usr/bin/google-chrome not installed');
    return;
  }
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-pr-live-'));
  const runtime = new ManagedPatchrightRuntime({ stateRoot });
  t.after(async () => {
    await runtime.close();
    await fs.rm(stateRoot, { recursive: true, force: true });
  });

  const [r1, r2] = await Promise.all([
    runtime.ensure({
      browser: 'patchright',
      managed: true,
      profileName: 'one',
      profile: { headless: true, humanize: true, humanPreset: 'default', channel: 'chrome' }
    }),
    runtime.ensure({
      browser: 'patchright',
      managed: true,
      profileName: 'two',
      profile: { headless: true, humanize: true, humanPreset: 'default', channel: 'chrome' }
    })
  ]);
  assert.notEqual(r1.port, r2.port);
  const [t1] = await runtime.listTargets('one');
  const [t2] = await runtime.listTargets('two');
  assert.ok(t1?.targetId && t2?.targetId);

  await t1.page.setContent(`
    <div id="status" data-state="init">loading</div>
    <button id="btn" style="margin:80px;padding:12px 24px;">Go</button>
    <input id="inp" style="display:block;margin:20px;width:200px;" />
    <div id="telemetry"></div>
    <script>
      let moves = 0, clicked = false;
      const sync = () => {
        document.getElementById('telemetry').textContent = JSON.stringify({
          moves, clicked, val: document.getElementById('inp').value, webdriver: navigator.webdriver
        });
      };
      document.addEventListener('mousemove', () => { moves++; sync(); });
      document.getElementById('btn').addEventListener('click', () => { clicked = true; sync(); });
      document.getElementById('inp').addEventListener('input', sync);
      sync();
    </script>
  `);
  const health = await readPage(t1.page);
  assert.equal(health.ready, true);
  assert.equal(health.authGate, null);

  // Verify humanized Bezier cursor trajectory + realistic typing on Patchright
  await t1.page.locator('#btn').click();
  await t1.page.locator('#inp').fill('ok');
  const telemetry = JSON.parse(await t1.page.locator('#telemetry').textContent());
  assert.equal(telemetry.clicked, true);
  assert.equal(telemetry.val, 'ok');
  assert.equal(telemetry.webdriver, false);
  assert.ok(telemetry.moves > 5, `expected humanized Bezier mouse moves (>5), got ${telemetry.moves}`);

  const watching = readPage(t1.page, {
    selector: '#status[data-state="done"]',
    state: 'attached',
    extract_attr: 'data-state',
    max_bytes: 256,
    timeout_ms: 5000
  });
  setTimeout(() => {
    void t1.page.evaluate(() => {
      document.querySelector('#status')?.setAttribute('data-state', 'done');
    });
  }, 100);
  const result = await watching;
  assert.deepEqual(result, { matched: true, timed_out: false, data: 'done', truncated: false });
});

test('a Linux-only headless override leaves the same Windows profile visible', async t => {
  const { resolveWindowsProfileOptions } = await import('../browser-backend-config.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-target-'));
  t.after(() => fs.rm(dir, { recursive:true, force:true }));
  const configFile = path.join(dir, 'browser-fast.json');
  await fs.writeFile(configFile, JSON.stringify({
    version:2, linux:{ browser:'patchright', profile:'dot' },
    patchright:{ profiles:{ dot:{ linuxHeadless:true } } }
  }));
  const resolve = args => resolveLinuxBrowserBackend({ configFile, ...args });
  assert.equal((await resolve({})).profile.headless, true);
  assert.equal((await resolveWindowsProfileOptions('patchright','dot',resolve)).headless, false);
});

test('virtual display selects the Linux Chrome wrapper only for headed profiles', async t => {
  const { resolveWindowsProfileOptions } = await import('../browser-backend-config.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-display-'));
  t.after(() => fs.rm(dir, { recursive:true, force:true }));
  const configFile = path.join(dir, 'browser-fast.json');
  const save = options => fs.writeFile(configFile, JSON.stringify({
    version:2, linux:{ browser:'patchright', profile:'dot' },
    patchright:{ profiles:{ dot:{ linuxVirtualDisplay:true, ...options } } }
  }));
  const resolve = args => resolveLinuxBrowserBackend({ configFile, ...args });
  await save({ linuxHeadless:false });
  const {profile} = await resolve({});
  assert.equal(profile.headless, false);
  assert.equal(path.basename(profile.executablePath), 'virtual-chrome');
  await fs.access(profile.executablePath, fs.constants.X_OK);
  const windows = await resolveWindowsProfileOptions('patchright','dot',resolve);
  assert.equal(windows.channel, 'chrome');
  assert.equal(windows.executablePath, undefined);
  await save({ linuxHeadless:true });
  await assert.rejects(async () => resolve({}), /headed Google Chrome/);
});

test('managed Patchright inventory and lookup survive a frozen peer tab', async () => {
  const CONVO_URL = 'https://chat.example/c/abc123';
  const pending = () => new Promise(() => {});
  const attaches = [];
  const readSession = {
    async send(method) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate') {
        return { result: { value: { url: CONVO_URL, title: 'Chat', authGate: null, ready: true } } };
      }
      throw new Error(`unexpected read probe: ${method}`);
    },
    async detach() {}
  };
  const frozenPage = {
    label: 'frozen', url: () => CONVO_URL, title: pending, evaluate: pending,
    isClosed: () => false, on() {}, off() {}, mainFrame: () => ({}),
    context: () => ({ newCDPSession: async () => ({ send: pending, detach: async () => {} }) })
  };
  const healthyPage = {
    label: 'healthy', url: () => CONVO_URL, title: async () => 'Chat', evaluate: async () => true,
    isClosed: () => false, on() {}, off() {}, mainFrame: () => ({}),
    context: () => ({ newCDPSession: async () => readSession })
  };
  const otherPage = {
    label: 'other', url: () => 'https://example.com/other', title: async () => 'Other',
    evaluate: async () => false, isClosed: () => false, on() {}, off() {}, mainFrame: () => ({}),
    context: () => ({ newCDPSession: async () => readSession })
  };
  const context = {
    browser: () => ({ isConnected: () => true }),
    pages: () => [frozenPage, healthyPage, otherPage],
    async newCDPSession(page) {
      attaches.push(page.label);
      if (page === frozenPage) return { send: pending, detach: async () => {} };
      const ids = new Map([[healthyPage, 'HEALTHY'], [otherPage, 'OTHER']]);
      return {
        send: async method => {
          assert.equal(method, 'Target.getTargetInfo');
          return { targetInfo: { targetId: ids.get(page) } };
        },
        detach: async () => {}
      };
    }
  };
  // Browser-level order deliberately differs from Playwright page order, and
  // the healthy/frozen siblings share one URL: identity must not come from
  // position or URL alone for the duplicates.
  const browserList = [
    { id: 'OTHER', type: 'page', url: 'https://example.com/other', title: 'Other' },
    { id: 'HEALTHY', type: 'page', url: CONVO_URL, title: 'Chat' },
    { id: 'FROZEN', type: 'page', url: CONVO_URL, title: 'Chat' },
    { id: 'worker-1', type: 'service_worker', url: '', title: '' }
  ];
  const fetchImpl = async url => {
    assert.equal(new URL(url).pathname, '/json/list');
    return { ok: true, json: async () => browserList };
  };
  const runtime = new ManagedPatchrightRuntime({
    fetchImpl, targetInventoryTimeoutMs: 80, targetAttachTimeoutMs: 80,
    launch: async () => assert.fail('must not launch')
  });
  runtime.runtimes.set('dot3', {
    key: 'dot3', profileName: 'dot3', context, browserUrl: 'http://127.0.0.1:9222', port: 9222
  });

  // Inventory is browser-level: the frozen tab is listed, never probed, and
  // no renderer attach happens for any tab.
  const listed = await runtime.listTargets('dot3');
  assert.deepEqual(listed.map(item => item.targetId), ['OTHER', 'HEALTHY', 'FROZEN']);
  assert.deepEqual(listed.map(item => item.title), ['Other', 'Chat', 'Chat']);
  assert.equal(listed[0].page, otherPage);
  assert.equal(listed[1].page, undefined);
  assert.equal(listed[2].page, undefined);
  assert.deepEqual(attaches, []);

  // A stale saved target fails specifically, with zero renderer attaches.
  await assert.rejects(runtime.pageForTarget('dot3', 'STALE-SAVED'), { code: 'PATCHRIGHT_TARGET_NOT_FOUND' });
  assert.deepEqual(attaches, []);

  // A unique URL still requires an ID check.
  assert.equal(await runtime.pageForTarget('dot3', 'OTHER'), otherPage);
  assert.deepEqual(attaches, ['other']);
  attaches.length = 0;

  // A duplicate-URL healthy sibling resolves by verifying only its URL
  // candidates in parallel; the unrelated OTHER page is never attached to.
  assert.equal(await runtime.pageForTarget('dot3', 'HEALTHY'), healthyPage);
  assert.deepEqual([...attaches].sort(), ['frozen', 'healthy']);
  attaches.length = 0;

  // Selecting the frozen duplicate itself times out specifically (bounded),
  // instead of hanging or being misreported as stale.
  await assert.rejects(runtime.pageForTarget('dot3', 'FROZEN'), { code: 'PATCHRIGHT_TARGET_TIMEOUT' });
  assert.deepEqual([...attaches].sort(), ['frozen', 'healthy']);

  // Fallback without a browser-level endpoint: parallel bounded
  // identification still returns healthy peers and omits the frozen page.
  const fallback = new ManagedPatchrightRuntime({
    fetchImpl, targetInventoryTimeoutMs: 80, targetAttachTimeoutMs: 80,
    launch: async () => assert.fail('must not launch')
  });
  fallback.runtimes.set('dot3', { key: 'dot3', profileName: 'dot3', context });
  const fallbackListed = await fallback.listTargets('dot3');
  assert.deepEqual(fallbackListed.map(item => item.targetId).sort(), ['HEALTHY', 'OTHER']);
  assert.equal(await fallback.pageForTarget('dot3', 'HEALTHY'), healthyPage);

  // Server level: scope=tabs inventory and a fresh-target health probe both
  // succeed under the frozen peer; the stale saved ID fails as tab-not-found.
  const runner = new AgentBrowserRunner({
    patchrightRuntime: runtime,
    linuxBackendResolve: async () => ({
      browser: 'patchright', managed: true, profileName: 'dot3', profile: {}, session: 'test-session'
    })
  });
  const browser = new FastBrowser({ runner, defaultTarget: 'linux' });
  const inventory = await browser.observe({
    browser_target: 'linux', browser_backend: 'patchright', browser_profile: 'dot3', scope: 'tabs'
  });
  assert.deepEqual(inventory.tabs.map(item => item.tab_id), ['OTHER', 'HEALTHY', 'FROZEN']);
  assert.deepEqual(inventory.tabs.map(item => item.title), ['Other', 'Chat', 'Chat']);
  assert.equal(inventory.tabs[0].url, 'https://example.com/other');

  const health = await browser.inspect({
    browser_target: 'linux', browser_backend: 'patchright', browser_profile: 'dot3',
    tab: 'HEALTHY', kind: 'health'
  });
  assert.equal(health.result.ready, true);
  assert.equal(health.result.title, 'Chat');

  browser.tabBindings.bind('STALE-SAVED', { target: 'linux', browserBackend: 'patchright', browserProfile: 'dot3' });
  await assert.rejects(
    browser.inspect({
      browser_target: 'linux', browser_backend: 'patchright', browser_profile: 'dot3',
      tab: 'STALE-SAVED', kind: 'health'
    }),
    { code: 'BROWSER_FAST_TAB_NOT_FOUND' }
  );
  assert.equal(browser.tabBindings.get('STALE-SAVED'), undefined);
  await browser.close();
});

test('a cached URL cannot select the wrong tab after navigation', async () => {
  const target = { targetId: 'original', url: 'https://example.com/chat' };
  const original = { id: 'original', url: () => 'https://example.com/elsewhere' };
  const other = { id: 'other', url: () => target.url };
  const inspected = [];
  const identify = async page => {
    inspected.push(page.id);
    return page.id;
  };
  assert.deepEqual(
    await findPageForBrowserTarget([original, other], target, identify),
    { page: original, timedOut: false }
  );
  assert.deepEqual(inspected, ['other', 'original']);
});

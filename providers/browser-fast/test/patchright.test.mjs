import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveLinuxBrowserBackend } from '../browser-backend-config.mjs';
import { ManagedPatchrightRuntime } from '../patchright-runtime.mjs';
import { readPage } from '../page-watch.mjs';
import { AgentBrowserRunner, FastBrowser } from '../server.mjs';

test('resolveLinuxBrowserBackend supports patchright with auto-created profiles and optional config overrides', async () => {
  const missing = await resolveLinuxBrowserBackend({
    configFile: '/nonexistent/browser-fast.json',
    browser: 'patchright',
    profile: 'work'
  });
  assert.deepEqual(missing, {
    browser: 'patchright',
    managed: true,
    profileName: 'work',
    profile: { headless: false, channel: 'chrome' },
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
          quiet: { headless: true, proxy: 'http://127.0.0.1:8080' }
        }
      }
    }));

    const autoDefault = await resolveLinuxBrowserBackend({ configFile: file, browser: 'patchright' });
    assert.equal(autoDefault.browser, 'patchright');
    assert.equal(autoDefault.managed, true);
    assert.equal(autoDefault.profileName, 'default');
    assert.deepEqual(autoDefault.profile, { headless: false, channel: 'chrome' });

    const configured = await resolveLinuxBrowserBackend({ configFile: file, browser: 'patchright', profile: 'quiet' });
    assert.equal(configured.profileName, 'quiet');
    assert.deepEqual(configured.profile, { headless: true, channel: 'chrome', proxy: 'http://127.0.0.1:8080' });

    await fs.writeFile(file, JSON.stringify({
      version: 2,
      linux: { browser: 'patchright', profile: 'main' }
    }));
    const defaultBackend = await resolveLinuxBrowserBackend({ configFile: file });
    assert.equal(defaultBackend.browser, 'patchright');
    assert.equal(defaultBackend.profileName, 'main');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('FastBrowser routes patchright through ManagedPatchrightRuntime with isolated claims and rejects windows patchright', async () => {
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
      profile: { headless: true, channel: 'chrome' },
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

  await assert.rejects(
    browser.observe({ browser_target: 'windows', browser_backend: 'patchright', scope: 'tabs' }),
    error => error?.code === 'UNSUPPORTED_BROWSER_BACKEND'
  );

  await browser.close();
  assert.ok(seen.some(e => e.runtime === 'patchright' && e.op === 'close'));
  assert.ok(seen.some(e => e.runtime === 'cloak' && e.op === 'close'));
});

test('ManagedPatchrightRuntime runs two concurrent profiles with health and watch', async t => {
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
    runtime.ensure({ browser: 'patchright', managed: true, profileName: 'one', profile: { headless: true, channel: 'chrome' } }),
    runtime.ensure({ browser: 'patchright', managed: true, profileName: 'two', profile: { headless: true, channel: 'chrome' } })
  ]);
  assert.notEqual(r1.port, r2.port);
  const [t1] = await runtime.listTargets('one');
  const [t2] = await runtime.listTargets('two');
  assert.ok(t1?.targetId && t2?.targetId);

  await t1.page.setContent('<div id="status" data-state="init">loading</div>');
  const health = await readPage(t1.page);
  assert.equal(health.ready, true);
  assert.equal(health.authGate, null);
  assert.equal(await t1.page.evaluate(() => navigator.webdriver), false);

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

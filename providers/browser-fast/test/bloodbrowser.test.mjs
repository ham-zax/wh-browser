import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveLinuxBrowserBackend } from '../browser-backend-config.mjs';
import { ManagedBloodBrowserRuntime, findBloodBrowser, launchBloodBrowser } from '../bloodbrowser-runtime.mjs';
import { AgentBrowserRunner, FastBrowser } from '../server.mjs';

let installed = true;
try { findBloodBrowser(); } catch { installed = false; }
const skip = installed ? false : 'blood-browser is not installed';
const temp = async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-blood-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};
const backend = await resolveLinuxBrowserBackend({ configFile: '/nonexistent/config.json', browser: 'bloodbrowser' });

test('bloodbrowser resolves without configuration and stays Linux only', async () => {
  assert.equal(backend.managed, true);
  assert.equal(backend.profileName, 'default');
  assert.equal(backend.profile.humanize, false);
  await assert.rejects(resolveLinuxBrowserBackend({ browser: 'bloodbrowser', profile: '../x' }), /1-64 characters/);

  const browser = new FastBrowser({ runner: new AgentBrowserRunner() });
  await assert.rejects(browser.observe({ browser_target: 'windows', browser_backend: 'bloodbrowser' }), /Linux only/);
  const cold = await browser.observe({ browser_target: 'linux', browser_backend: 'bloodbrowser', browser_profile: 'never-started', scope: 'tabs' });
  assert.deepEqual(cold.tabs, []);
});

test('a missing or failing blood-browser reports why', async t => {
  assert.throws(() => findBloodBrowser({ BLOOD_BROWSER_BIN: '/nonexistent/blood' }), { code: 'BLOODBROWSER_NOT_INSTALLED' });
  const dir = await temp(t);
  const binary = path.join(dir, 'broken');
  await fs.writeFile(binary, '#!/bin/sh\necho "bad flag" >&2\nexit 2\n', { mode: 0o755 });
  await assert.rejects(launchBloodBrowser(dir, { binary }), /BLOODBROWSER_START_FAILED.*bad flag/);
});

test('a managed profile keeps its cookies, recovers from a crash and leaves no process', { skip }, async t => {
  const stateRoot = await temp(t);
  const site = http.createServer((req, res) => {
    res.setHeader('set-cookie', 'seen=1; Max-Age=3600');
    res.end(`<title>${req.headers.cookie ?? 'none'}</title>`);
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const url = `http://127.0.0.1:${site.address().port}/`;
  const alive = async runtime => fetch(`${runtime.browserUrl}/json/version`).then(() => true, () => false);
  const visit = async (manager, runtime) => {
    const { targetId, page } = await manager.newTarget('default');
    await page.goto(url);
    assert.ok((await manager.listTargets('default')).some(item => item.targetId === targetId));
    assert.equal(await manager.pageForTarget('default', targetId), page);
    assert.equal(await alive(runtime), true);
    return page.title();
  };

  const first = new ManagedBloodBrowserRuntime({ stateRoot });
  t.after(() => first.close());
  const one = await first.ensure(backend);
  assert.equal(await visit(first, one), 'none');
  await first.close();
  assert.equal(await alive(one), false);

  const second = new ManagedBloodBrowserRuntime({ stateRoot });
  t.after(() => second.close());
  const two = await second.ensure(backend);
  assert.equal(await visit(second, two), 'seen=1');
  const crashed = new Promise(resolve => two.context.once('close', resolve));
  execFileSync('pkill', ['-KILL', '-f', `user-data-dir=${two.userDataDir}`]);
  await crashed;
  const three = await second.ensure(backend);
  assert.notEqual(three, two);
  assert.equal(await visit(second, three), 'seen=1');
  await second.close();
  assert.equal(await alive(three), false);
});

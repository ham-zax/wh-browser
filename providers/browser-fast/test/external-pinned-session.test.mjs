import test from 'node:test';
import assert from 'node:assert/strict';
import { cliBootstrapPage } from '../external-pinned-session.mjs';
import { AgentBrowserRunner } from '../server.mjs';

const owned = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const existing = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const unrelated = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const version = 'ws://127.0.0.1:9222/devtools/browser/browser-id';
const snapshot = entries => ({ websocket: version, pages: new Map(entries) });

test('raw CLI bootstrap is owned only when it is the one new blank page the session pinned', () => {
  const before = snapshot([[existing, 'https://example.com']]);
  const blank = snapshot([[existing, 'https://example.com'], [owned, 'about:blank']]);
  assert.equal(cliBootstrapPage({ before, after: blank, pinnedTargetId: owned }), owned);
  assert.equal(cliBootstrapPage({ before, after: before, pinnedTargetId: existing }), null);
  assert.equal(cliBootstrapPage({ before, after: blank, pinnedTargetId: existing }), null);
  assert.equal(cliBootstrapPage({ before, after: blank, pinnedTargetId: undefined }), null);
  assert.equal(cliBootstrapPage({ before, after: snapshot([[existing, 'https://example.com'], [owned, 'https://x.com']]), pinnedTargetId: owned }), null);
  assert.equal(cliBootstrapPage({ before, after: snapshot([...blank.pages, [unrelated, 'about:blank']]), pinnedTargetId: owned }), null);
  assert.equal(cliBootstrapPage({ before, after: { ...blank, websocket: 'ws://127.0.0.1:9222/devtools/browser/restarted' }, pinnedTargetId: owned }), null);
});

test('a new Linux tab session selects its tab unpinned before any pinned command', async t => {
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    const port = server.address().port;
    res.end(JSON.stringify(req.url === '/json/version'
      ? { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/id` }
      : [{ id: existing, type: 'page', url: 'https://example.com', title: '' }]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const calls = [];
  const runner = new AgentBrowserRunner({
    linuxBackendResolve: async () => ({ browser: 'cloakbrowser', cdp: String(server.address().port), session: 's' }),
    processRunner: async (_command, args, { input }) => {
      const commands = JSON.parse(input);
      calls.push({ commands, pinned: args.includes('--pin-tab') });
      return { code: 0, stdout: JSON.stringify(commands.map(() => ({ success: true, result: {} }))), stderr: '' };
    }
  });
  await runner.linuxBatch([['snapshot']], { sessionTab: existing });
  await runner.linuxBatch([['snapshot']], { sessionTab: existing });
  assert.deepEqual(calls, [
    { commands: [['tab', existing]], pinned: false },
    { commands: [['snapshot']], pinned: true },
    { commands: [['snapshot']], pinned: true }
  ]);
  await assert.rejects(runner.linuxBatch([['snapshot']], { sessionTab: unrelated }), { code: 'BROWSER_FAST_TAB_NOT_FOUND' });
});

test('a new Windows session reuses a blank tab and never takes over a tab with content', async () => {
  const page = { targetId: existing, url: 'https://example.com', active: true };
  const blank = { targetId: owned, url: 'about:blank' };
  const attach = async ({ tabs, requested, reused = false, locked = false }) => {
    const sent = [];
    const runner = new AgentBrowserRunner();
    const run = async ([command], { pin }) => {
      assert.equal(pin, false);
      sent.push(command);
      return { items: [{ success: !(locked && command[1] === owned), result: { tabs, lifecycle: { reused } } }] };
    };
    await runner.ensureWindowsPinnedSession('s', 'ws://one', requested, run);
    await runner.ensureWindowsPinnedSession('s', 'ws://one', requested, run); // Same browser: nothing more to do.
    return sent.slice(1);
  };
  assert.deepEqual(await attach({ tabs: [page, blank] }), [['tab', owned]]);
  assert.deepEqual(await attach({ tabs: [page, blank], requested: existing }), [['tab', existing]]);
  assert.deepEqual(await attach({ tabs: [page] }), [['tab', 'new']]);
  assert.deepEqual(await attach({ tabs: [page, blank], locked: true }), [['tab', owned], ['tab', 'new']]);
  assert.deepEqual(await attach({ tabs: [page, blank], reused: true }), []);
});

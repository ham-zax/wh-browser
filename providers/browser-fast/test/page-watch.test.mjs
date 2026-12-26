import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { readPage } from '../page-watch.mjs';
import { AgentBrowserRunner, FastBrowser } from '../server.mjs';
import { ManagedCloakBrowserRuntime } from '../cloakbrowser-runtime.mjs';

test('inventory bypasses preparation, activation and snapshots, honors URL opt-out and binds IDs', async () => {
  const runner = {
    prepareObservation() { assert.fail('allocated tab'); },
    async batch(_, commands) {
      assert.deepEqual(commands, [['tab', 'list']]);
      return {items:[{success:true,result:{tabs:[{targetId:'tab1',active:true,url:'private',title:'title'}]}}]};
    }
  };
  const browser = new FastBrowser({runner, defaultTarget:'windows'});
  const inventory = await browser.observe({scope:'tabs', include_urls:false});
  assert.deepEqual(inventory.tabs, [{tab_id:'tab1',active:true,title:'title'}]);
  assert.equal(inventory.active_tab, 'tab1');
  assert.equal('snapshot' in inventory, false);
  assert.equal('hint' in inventory, false);
  assert.equal(inventory.capabilities.watch, false);
  await assert.rejects(browser.watch({tab:'tab1', text:'ready'}), {code:'BROWSER_FAST_UNSUPPORTED'});
  await assert.rejects(browser.watch({tab:'tab1', text:'ready', browser_target:'linux'}), /conflict|mismatch/i);
});

test('an empty inventory and a missing tab both say how to open a page', async () => {
  const runner = { batch: assert.fail, withPages: (_, _sel, _tab, read) => read([]) };
  const browser = new FastBrowser({runner});
  const inventory = await browser.observe({scope:'tabs'});
  assert.deepEqual(inventory.tabs, []);
  assert.match(inventory.hint, /wh-browser open <url>/);
  const missing = {code:'INVALID_ARGUMENT', message:/tab must be a non-empty string.*wh-browser open <url>/};
  await assert.rejects(browser.execute({actions:[{op:'tab_new',url:'https://example.test'}]}), missing);
  await assert.rejects(browser.inspect({kind:'health'}), missing);
});

test('a hanging or navigating tab cannot suppress its peers', { timeout: 2000 }, async () => {
  const pending = () => new Promise(() => {});
  const page = { url: () => 'about:blank', title: async () => 'ok', evaluate: async () => true };
  const runner = { batch: assert.fail, withPages: (_, _sel, _tab, read) => read([
    { targetId: 'blocked', page: { ...page, title: pending } },
    { targetId: 'dialog', page: { ...page, evaluate: pending } },
    { targetId: 'moving', page: { ...page, evaluate() { throw Error('context destroyed'); } } },
    { targetId: 'ready', page }
  ]) };
  const result = await new FastBrowser({runner}).observe({scope:'tabs'});
  assert.equal(result.active_tab, 'ready');
  assert.equal(result.tabs.length, 4);
  assert.equal(result.tabs[3].title, 'ok');
});

test('missing pages evict bindings, cancelled health preserves them', async () => {
  const runner = { batch: assert.fail, withPages: (_, _sel, tab, read) => {
    if (tab === 'managed') throw Object.assign(Error('gone'), {code:'CLOAKBROWSER_TARGET_NOT_FOUND'});
    return read([]);
  }};
  const browser = new FastBrowser({runner});
  for (const tab of ['managed','external','aborted']) {
    browser.tabBindings.bind(tab, { target:'windows', browserBackend:'chrome' });
    if (tab === 'aborted') {
      await assert.rejects(browser.inspect({tab,kind:'health'}, AbortSignal.abort()), {name:'AbortError'});
      assert.ok(browser.tabBindings.get(tab));
    } else {
      await assert.rejects(browser.inspect({tab,kind:'health'}), {code:'BROWSER_FAST_TAB_NOT_FOUND'});
      assert.equal(browser.tabBindings.get(tab), undefined);
    }
  }
});

test('watch rejects scripts, ambiguous conditions and out-of-range limits before accessing the browser', async () => {
  const browser = new FastBrowser({runner:{batch:assert.fail},defaultTarget:'linux'});
  for (const input of [{}, {url:'x',selector:'x'}, {text:'t',extract_text:true}, {selector:'x',state:'hidden',extract_attr:'id'},
    {selector:'x',extract_attr:'data-a',extract_text:true}, {text:'x',timeout_ms:0}, {url:'z',timeout_ms:600001},
    {selector:'a',max_bytes:16385}, {selector:'b',read_expr:'alert(1)'}, {selector:'c',extract_attr:'a b'}]) {
    await assert.rejects(browser.watch({tab:'abc', ...input}), {code:'INVALID_ARGUMENT'});
  }
});

const executablePath = process.env.WH_BROWSER_TEST_CHROME || ['/usr/bin/google-chrome','/usr/bin/chromium',chromium.executablePath()].find(existsSync);
test('isolated Chromium page probes and concurrent waits', { skip: !executablePath }, async t => {
  const home = await mkdtemp(join(tmpdir(),'wh-chrome-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const context = await chromium.launchPersistentContext(home, {
    executablePath, headless:true, args:['--remote-debugging-port=0','--disable-background-networking']
  });
  t.after(() => context.close());
  const page = context.pages()[0];
  await page.setContent('<title>Test</title><main><i>idle</i></main>');
  const managed = new ManagedCloakBrowserRuntime({launch:assert.fail});
  managed.runtimes.set('work',{context});
  const runner = new AgentBrowserRunner({
    cloakbrowserRuntime:managed,
    linuxBackendResolve:async () => ({managed:true,profileName:'work',browser:'cloakbrowser'})
  });
  const browser = new FastBrowser({runner,defaultTarget:'linux'});
  const inventory = await browser.observe({scope:'tabs'});
  assert.equal(inventory.tabs.length,1);
  assert.equal(inventory.tabs[0].title,'Test');
  assert.equal(inventory.capabilities.watch,true);
  assert.equal(runner.cloakbrowserClaims.size,0);
  const tab = inventory.tabs[0].tab_id;
  const watch = input => browser.watch({tab,timeout_ms:3000,...input});
  const health = async () => (await browser.inspect({tab,kind:'health'})).result;
  const counts = () => ['close','crash','framenavigated'].map(event => page.listenerCount(event));
  const baseline = counts();
  const waitForWatches = async n => {
    for (let i=0;i<100 && counts()[0] !== baseline[0]+n;i++) await delay(10);
    assert.equal(counts()[0],baseline[0]+n);
  };

  await t.test('five waits do not block two serialized executes or a health read', async () => {
    let writers=0, peak=0;
    runner.batch = async (_target, commands) => {
      if (commands[0][0]==='tab') return {items:[{success:true,result:{tabs:[{targetId:tab,active:true}]}}]};
      peak=Math.max(peak,++writers);
      await page.evaluate(() => { document.querySelector('main').innerHTML='<p data-result="ok🙂!">Done</p>'; });
      writers--;
      return {items:[{success:true,result:{}}]};
    };
    const waiting = Promise.all([
      watch({selector:'p',extract_attr:'data-result',max_bytes:5}), watch({selector:'p',state:'visible',extract_text:true}),
      watch({text:'Done'}), watch({selector:'main i',state:'detached'}), watch({selector:'[data-result]'})
    ]);
    await waitForWatches(5);
    assert.equal((await health()).ready,true);
    const send = () => browser.execute({tab,actions:[{op:'press',key:'Enter'}],final_state:'none'});
    for (const result of await Promise.all([send(),send()])) assert.equal(result.outcome,'completed');
    assert.equal(peak,1);
    const results=await waiting;
    assert.ok(results.every(r => r.matched && !r.timed_out));
    assert.equal(results[0].data,'ok');
    assert.equal(results[0].truncated,true);
    assert.equal(results[1].data,'Done');
    assert.equal(results[1].truncated,false);
    assert.deepEqual(counts(),baseline);
  });

  await t.test('timeout, hidden, bad CSS, cancellation and gate hints', async () => {
    assert.deepEqual(await watch({selector:'#missing',timeout_ms:60}),{tab,matched:false,timed_out:true});
    assert.equal((await watch({selector:'#absent',state:'hidden'})).matched,true);
    await assert.rejects(watch({selector:'['}), /invalid CSS selector/);
    const controller=new AbortController();
    const cancelled=browser.watch({tab,selector:'#missing'},controller.signal);
    await waitForWatches(1);
    controller.abort();
    await assert.rejects(cancelled,{name:'AbortError'});
    assert.deepEqual(counts(),baseline);
    await page.setContent('<input type="password">');
    assert.equal((await health()).authGate,'LOGIN_REQUIRED');
    for (const markup of ['<iframe src="about:blank#turnstile"></iframe>', '<input type="hidden" name="cf-turnstile-response">']) {
      await page.setContent(markup);
      assert.equal((await health()).authGate,'HUMAN_CHECK_REQUIRED');
    }
    await page.setContent('<title>Verify you are human</title>');
    const gate=await health();
    assert.equal(gate.authGate,'HUMAN_CHECK_REQUIRED');
    assert.equal(gate.ready,false);
  });

  await t.test('external and Windows endpoint adapters disconnect without closing tabs', async () => {
    const [port,wsPath]=(await readFile(join(home,'DevToolsActivePort'),'utf8')).trim().split('\n');
    for(const target of ['linux','windows']) {
      const external=new AgentBrowserRunner({linuxBackendResolve:async () => ({browser:'cloakbrowser',cdp:port})});
      external.windowsEndpoints.set(JSON.stringify(['chrome',undefined]),'ws://127.0.0.1:'+port+wsPath);
      const client=new FastBrowser({runner:external,defaultTarget:target});
      const tabs=await client.observe({scope:'tabs'});
      assert.equal(tabs.tabs[0].tab_id,tab);
      assert.equal((await client.watch({tab,selector:'title'})).matched,true);
      assert.deepEqual(context.pages(),[page]);
    }
  });

  await t.test('standalone CLI reads the same external tab through an isolated Fast daemon',async () => {
    const [port] = (await readFile(join(home,'DevToolsActivePort'),'utf8')).trim().split('\n');
    const dir = join(home,'cli','.config','mcp-dev-bridge');
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,'browser-fast.json'), JSON.stringify({version:1,linux:{browser:'cloakbrowser',cdpPort:Number(port)}}));
    const env = { PATH:process.env.PATH, HOME:join(home,'cli'), XDG_RUNTIME_DIR:join(home,'cli'), MCP_BROWSER_DEFAULT_TARGET:'linux' };
    const cli=fileURLToPath(new URL('../../../bin/wh-browser',import.meta.url));
    const run=async (command,args) => {
      const {stdout}=await promisify(execFile)(cli,['fast',command,JSON.stringify(args)],{env,timeout:10000});
      return stdout && JSON.parse(stdout);
    };
    try {
      const list=await run('observe',{scope:'tabs'});
      assert.deepEqual(list.tabs.map(t => t.tab_id),[tab]);
      assert.equal((await run('inspect',{tab,kind:'health'})).result.authGate,'HUMAN_CHECK_REQUIRED');
      const result=await run('watch',{tab,selector:'title',extract_text:true,max_bytes:6});
      assert.deepEqual(result,{tab,matched:true,timed_out:false,data:'Verify',truncated:true});
    } finally {
      await run('stop',{});
    }
    assert.deepEqual(context.pages(),[page]);
  });

  await t.test('a frozen external renderer does not hide a healthy sibling', async () => {
    const [port] = (await readFile(join(home,'DevToolsActivePort'),'utf8')).trim().split('\n');
    await page.setContent('<title>Healthy sibling</title><main>Composer</main>');
    const frozen = await context.newPage();
    await frozen.goto('data:text/html,<title>Frozen sibling</title>');
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = pages.find(item => item.title === 'Frozen sibling');
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const client = new FastBrowser({
      runner: new AgentBrowserRunner({ linuxBackendResolve: async () => ({ browser: 'patchright', cdp: port }) }),
      defaultTarget: 'linux'
    });
    try {
      await once(socket, 'open');
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
        expression: 'setTimeout(() => { const end = performance.now() + 6500; while (performance.now() < end) {} }, 0)'
      } }));
      await once(socket, 'message');
      await delay(100);
      const list = await client.observe({ scope: 'tabs' });
      assert.deepEqual(new Set(list.tabs.map(item => item.tab_id)), new Set([tab, target.id]));
      const stale = '00000000000000000000000000000001';
      await assert.rejects(client.inspect({ tab: stale, kind: 'health' }), { code: 'BROWSER_FAST_TAB_NOT_FOUND' });
      await assert.rejects(client.observe({ tab: stale }), { code: 'BROWSER_FAST_TAB_NOT_FOUND' });
      const rejected = await client.execute({ tab: stale, actions: [{ op: 'press', key: 'Enter' }] });
      assert.equal(rejected.outcome, 'failed');
      assert.match(rejected.context_error, /is no longer open/);
      assert.deepEqual(rejected.steps, [{ index: 0, op: 'press', status: 'not_run' }]);
      assert.equal((await client.inspect({ tab, kind: 'health' })).result.ready, true);
      assert.deepEqual(await client.watch({ tab: target.id, selector: 'body', timeout_ms: 200 }), {
        tab: target.id, matched: false, timed_out: true
      });
    } finally {
      socket.close();
      await client.close();
      await frozen.close();
    }
  });

  await t.test('URL waits follow navigation, DOM waits fail on document change and tab close',async () => {
    const url=watch({url:'changed'});
    const dom=assert.rejects(watch({text:'never'}),/document|context/i);
    await waitForWatches(2);
    await page.goto('data:text/html,changed');
    assert.equal((await url).matched,true);
    await dom;
    assert.deepEqual(counts(),baseline);
    const closing=assert.rejects(watch({selector:'#never'}),/closed|context/i);
    await waitForWatches(1);
    await page.close();
    await closing;
    assert.equal(browser.tabBindings.get(tab), undefined);
    // Playwright consumes its own once('close') listener when the page closes.
    assert.equal(page.listenerCount('close'), 0);
    assert.deepEqual(counts().slice(1), baseline.slice(1));
  });
});

test('readPage bounds a hung CDP attach for the selected tab', { timeout: 5000 }, async () => {
  const listeners = new Map();
  const hungPage = {
    isClosed: () => false,
    url: () => 'https://chat.example/c/abc123',
    mainFrame: () => ({}),
    on(event, fn) { listeners.set(event, fn); },
    off(event) { listeners.delete(event); },
    context: () => ({ newCDPSession: () => new Promise(() => {}) })
  };
  // Watch: bounded by the caller's timeout, reported as a timed-out wait.
  assert.deepEqual(
    await readPage(hungPage, { selector: 'main', state: 'attached', timeout_ms: 100 }),
    { matched: false, timed_out: true }
  );
  assert.deepEqual([...listeners.keys()], []);
  // Health: bounded by the caller's abort signal while attach is pending,
  // instead of hanging past the probe deadline.
  await assert.rejects(
    readPage(hungPage, undefined, AbortSignal.timeout(100)),
    error => error?.name === 'TimeoutError' || /timed out|abort/i.test(error?.message ?? '')
  );
  assert.deepEqual([...listeners.keys()], []);
});

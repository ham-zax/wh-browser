import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserRouter, addBrowserTarget, childConfig } from '../server.mjs';

test('browser facade adds locality and deployment path guidance without changing unrelated upstream metadata', () => {
  const upstream = {
    name: 'take_screenshot',
    description: 'Capture a screenshot',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['png', 'jpeg'] },
        filePath: { type: 'string', description: 'Path to save the screenshot to.' }
      },
      required: ['format']
    },
    annotations: { readOnlyHint: true }
  };

  const tool = addBrowserTarget(upstream);
  assert.equal(tool.name, upstream.name);
  assert.equal(tool.description, upstream.description);
  assert.deepEqual(tool.annotations, upstream.annotations);
  assert.deepEqual(tool.inputSchema.required, ['format']);
  assert.deepEqual(tool.inputSchema.properties.format, upstream.inputSchema.properties.format);
  assert.match(tool.inputSchema.properties.filePath.description, /selected target.*OS temporary directory/i);
  assert.deepEqual(tool.inputSchema.properties.browser_target.enum, ['windows', 'linux']);
  assert.deepEqual(tool.inputSchema.properties.browser_backend.enum, ['chrome', 'patchright', 'cloakbrowser']);
  assert.equal(tool.inputSchema.properties.browser_profile.maxLength, 64);
  assert.equal(upstream.inputSchema.properties.browser_target, undefined);
  assert.equal(upstream.inputSchema.properties.browser_backend, undefined);
  assert.equal(upstream.inputSchema.properties.browser_profile, undefined);
  assert.equal(upstream.inputSchema.properties.filePath.description, 'Path to save the screenshot to.');
});

test('browser router uses its configured default target, resolves Linux through the shared backend policy, and forwards native results unchanged', async () => {
  const calls = [];
  const imageResult = {
    content: [{ type: 'image', data: 'cG5n', mimeType: 'image/png' }],
    structuredContent: { source: 'native' }
  };
  const children = [];
  const childFactory = async (target, config) => {
    const child = {
      alive: true,
      async listTools() {
        return { tools: [{ name: 'take_screenshot', inputSchema: { type: 'object', properties: {} } }] };
      },
      async callTool(name, args) {
        calls.push({ target, config, name, args });
        return imageResult;
      },
      async close() { this.alive = false; }
    };
    children.push(child);
    return child;
  };

  const router = new BrowserRouter({
    childFactory,
    env: { DISPLAY: ':0' },
    defaultTarget: 'windows',
    linuxBackendResolve: async ({ browser, profile }) => {
      assert.equal(browser, undefined);
      assert.equal(profile, undefined);
      return { browser: 'cloakbrowser', managed: true, profileName: 'x-main' };
    },
    cloakbrowserEndpointResolve: async profileName => {
      assert.equal(profileName, 'x-main');
      return { browserUrl: 'http://127.0.0.1:42425' };
    }
  });
  const tools = await router.listTools();
  assert.deepEqual(tools[0].inputSchema.properties.browser_target.enum, ['windows', 'linux']);
  assert.deepEqual(tools[0].inputSchema.properties.browser_backend.enum, ['chrome', 'patchright', 'cloakbrowser']);

  const windowsResult = await router.call({ tool: 'take_screenshot', arguments: { format: 'png' } });
  assert.strictEqual(windowsResult, imageResult);
  assert.equal(calls.at(-1).target, 'windows');
  assert.equal(calls.at(-1).config, undefined);
  assert.deepEqual(calls.at(-1).args, { format: 'png' });

  const linuxResult = await router.call({
    tool: 'take_screenshot',
    arguments: { format: 'png', browser_target: 'linux' }
  });
  assert.strictEqual(linuxResult, imageResult);
  assert.equal(calls.at(-1).target, 'linux');
  assert.deepEqual(calls.at(-1).config, childConfig('linux', { DISPLAY: ':0' }, [], { browserUrl: 'http://127.0.0.1:42425' }));
  assert.deepEqual(calls.at(-1).args, { format: 'png' });

  await router.shutdown();
  assert.ok(children.every(child => child.alive === false));

  const linuxDefault = new BrowserRouter({
    childFactory,
    env: { DISPLAY: ':0' },
    defaultTarget: 'linux',
    linuxBackendResolve: async () => ({ browser: 'cloakbrowser', managed: true, profileName: 'x-main' }),
    cloakbrowserEndpointResolve: async () => ({ browserUrl: 'http://127.0.0.1:42425' })
  });
  await linuxDefault.call({ tool: 'take_screenshot', arguments: { format: 'png' } });
  assert.equal(calls.at(-1).target, 'linux');
  assert.deepEqual(calls.at(-1).args, { format: 'png' });
  await linuxDefault.shutdown();
});

test('browser router attaches to a V1 external CDP endpoint without resolving a managed profile', async () => {
  const calls = [];
  const childFactory = async (target, config) => ({
    alive: true,
    async callTool(name, args) {
      calls.push({ target, config, name, args });
      return { content: [] };
    },
    async listTools() { return [{ name: 'list_pages', inputSchema: { type: 'object', properties: {} } }]; },
    async close() { this.alive = false; }
  });
  const router = new BrowserRouter({
    childFactory,
    env: { DISPLAY: ':99' },
    linuxBackendResolve: async () => ({ browser: 'cloakbrowser', cdp: '9222', session: 'mcp-browser-fast-linux-cloakbrowser-9222' }),
    cloakbrowserEndpointResolve: async () => { throw new Error('managed endpoint must not be resolved for external CDP'); }
  });
  await router.call({ tool: 'list_pages', arguments: { browser_target: 'linux' } });
  assert.deepEqual(calls.at(-1).config, childConfig('linux', { DISPLAY: ':99' }, [], { browserUrl: 'http://127.0.0.1:9222' }));
  await router.shutdown();
});

test('browser router supports explicit Linux Chrome profiles and rejects ambiguous selectors', async () => {
  const calls = [];
  const childFactory = async (target, config) => ({
    alive: true,
    async callTool(name, args) {
      calls.push({ target, config, name, args });
      return { content: [] };
    },
    async close() { this.alive = false; }
  });
  const router = new BrowserRouter({
    childFactory,
    env: { DISPLAY: ':0' },
    defaultTarget: 'windows',
    linuxChromeProfilesRoot: '/state/chrome-profiles',
    linuxBackendResolve: async ({ browser, profile }) => ({ browser, profileName: profile })
  });

  await router.call({
    tool: 'list_pages',
    arguments: {
      browser_target: 'linux',
      browser_backend: 'chrome',
      browser_profile: 'agent-two'
    }
  });
  assert.equal(calls.at(-1).target, 'linux');
  assert.deepEqual(
    calls.at(-1).config,
    childConfig('linux', { DISPLAY: ':0' }, [], { userDataDir: '/state/chrome-profiles/agent-two' })
  );
  assert.deepEqual(calls.at(-1).args, {});

  await assert.rejects(
    router.call({ tool: 'list_pages', arguments: { browser_target: 'linux', browser_profile: 'agent-two' } }),
    /browser_profile requires an explicit browser_backend/
  );
  await assert.rejects(
    router.call({ tool: 'list_pages', arguments: { browser_backend: 'firefox' } }),
    /browser_backend must be chrome, patchright, or cloakbrowser/
  );

  const prCalls = [];
  const prRouter = new BrowserRouter({
    childFactory: async (target, config) => {
      prCalls.push({ target, config });
      return { alive: true, async callTool(tool, a) { return { tool, a }; }, async close() {} };
    },
    env: { DISPLAY: ':0' },
    defaultTarget: 'linux',
    linuxBackendResolve: async ({ browser, profile }) => ({ browser, managed: true, profileName: profile ?? 'default' }),
    patchrightEndpointResolve: async profileName => ({ browserUrl: `http://127.0.0.1:43210` })
  });
  await prRouter.call({ tool: 'list_pages', arguments: { browser_target: 'linux', browser_backend: 'patchright', browser_profile: 'dot' } });
  assert.equal(prCalls[0].target, 'linux');
  assert.match(prCalls[0].config.args.join(' '), /http:\/\/127\.0\.0\.1:43210/);
  await prRouter.shutdown();

  const winCalls = [];
  const winRouter = new BrowserRouter({
    childFactory: async (target, config) => {
      winCalls.push({ target, config });
      return { alive: true, async callTool(tool, a) { return { tool, a }; }, async close() {} };
    },
    env: { DISPLAY: ':0' },
    defaultTarget: 'windows',
    windowsChromeEnsure: async opts => {
      winCalls.push({ ensure: opts });
      return { browserUrl: opts.backend === 'patchright' ? 'http://127.0.0.1:49998' : 'http://127.0.0.1:49999' };
    }
  });
  await winRouter.call({ tool: 'list_pages', arguments: { browser_backend: 'cloakbrowser', browser_profile: 'x-main' } });
  assert.deepEqual(winCalls[0], { ensure: { backend: 'cloakbrowser', profile: 'x-main' } });
  assert.equal(winCalls[1].target, 'windows');
  assert.match(winCalls[1].config.args.join(' '), /http:\/\/127\.0\.0\.1:49999/);
  await winRouter.call({ tool: 'list_pages', arguments: { browser_backend: 'patchright', browser_profile: 'x-main' } });
  assert.deepEqual(winCalls[2], { ensure: { backend: 'patchright', profile: 'x-main' } });
  assert.equal(winCalls[3].target, 'windows');
  assert.match(winCalls[3].config.args.join(' '), /http:\/\/127\.0\.0\.1:49998/);
  await winRouter.shutdown();
  await router.shutdown();
});

test('shutdown wins while a dead child is being replaced', async () => {
  let releaseClose;
  let markCloseStarted;
  const closeStarted = new Promise(resolve => { markCloseStarted = resolve; });
  const closeRelease = new Promise(resolve => { releaseClose = resolve; });
  const stale = {
    alive: false,
    async close() {
      markCloseStarted();
      await closeRelease;
    }
  };
  let replacementStarts = 0;
  const router = new BrowserRouter({
    childFactory: async () => {
      replacementStarts += 1;
      return { alive: true, async close() { this.alive = false; } };
    }
  });
  router.children.set('linux', stale);

  const replacement = router.child('linux');
  await closeStarted;
  const shutdown = router.shutdown();
  releaseClose();

  await shutdown;
  await assert.rejects(replacement, /BROWSER_ROUTER_CLOSED/);
  assert.equal(replacementStarts, 0);
  assert.equal(router.children.size, 0);
});

test('child configs keep Linux and Windows execution resource-local', () => {
  const env = {
    XDG_RUNTIME_DIR: '/run/user/1000',
    WAYLAND_DISPLAY: 'wayland-0',
    DISPLAY: ':0',
    PULSE_SERVER: 'unix:/mnt/wslg/PulseServer'
  };
  const linux = childConfig('linux', env);
  assert.equal(linux.command, process.execPath);
  assert.deepEqual(linux.env, env);
  assert.ok(linux.args[0].endsWith('chrome-devtools-mcp.js'));

  const npxLinux = childConfig('linux', { ...env, MCP_BROWSER_DEVTOOLS_USE_NPX: '1' });
  assert.equal(npxLinux.command, 'npx');
  assert.deepEqual(npxLinux.env, env);
  assert.ok(npxLinux.args.includes('chrome-devtools-mcp@1.14.0'));

  const attachedLinux = childConfig('linux', env, [], { browserUrl: 'http://127.0.0.1:42425' });
  assert.deepEqual(
    attachedLinux.args.slice(attachedLinux.args.indexOf('--browserUrl'), attachedLinux.args.indexOf('--browserUrl') + 2),
    ['--browserUrl', 'http://127.0.0.1:42425']
  );
  const profiledLinux = childConfig('linux', env, [], { userDataDir: '/state/chrome-profiles/agent-two' });
  assert.deepEqual(
    profiledLinux.args.slice(profiledLinux.args.indexOf('--userDataDir'), profiledLinux.args.indexOf('--userDataDir') + 2),
    ['--userDataDir', '/state/chrome-profiles/agent-two']
  );
  assert.throws(
    () => childConfig('linux', env, [], { browserUrl: 'http://127.0.0.1:42425', userDataDir: '/state/chrome-profiles/agent-two' }),
    /mutually exclusive/
  );

  assert.throws(() => childConfig('windows', env), /WINDOWS_BROWSER_URL_REQUIRED/);
  const windows = childConfig('windows', env, [], { browserUrl: 'http://127.0.0.1:43111' });
  assert.equal(windows.command, '/mnt/c/Windows/System32/cmd.exe');
  assert.equal(windows.cwd, '/mnt/c');
  assert.equal(windows.args.includes('--autoConnect'), false);
  assert.equal(windows.args.includes('--user-data-dir=%LOCALAPPDATA%\\Google\\Chrome\\User Data'), false);
  assert.deepEqual(windows.args.slice(windows.args.indexOf('--browserUrl'), windows.args.indexOf('--browserUrl') + 2), ['--browserUrl', 'http://127.0.0.1:43111']);

  const routed = childConfig('windows', env, ['--experimentalPageIdRouting'], { browserUrl: 'http://127.0.0.1:43111' });
  assert.ok(routed.args.includes('--experimentalPageIdRouting'));
  assert.equal(windows.args.includes('--experimentalPageIdRouting'), false);
});

test('browser router lists tools through the child that serves the first Linux call', async () => {
  const created = [];
  const closed = [];
  const childFactory = async (target, config) => {
    const child = {
      alive: true,
      target,
      config,
      async listTools() {
        return { tools: [{ name: 'list_pages', inputSchema: { type: 'object', properties: {} } }] };
      },
      async callTool() { return { content: [] }; },
      async close() { this.alive = false; closed.push(target); }
    };
    created.push(child);
    return child;
  };
  const router = new BrowserRouter({
    childFactory,
    env: { DISPLAY: ':0' },
    defaultTarget: 'linux',
    linuxBackendResolve: async () => ({ browser: 'chrome' })
  });

  await router.listTools();
  assert.equal(created.length, 1);
  assert.deepEqual(closed, []);

  await router.call({ tool: 'list_pages', arguments: {} });
  assert.equal(created.length, 1);
  assert.deepEqual(closed, []);

  await router.shutdown();
  assert.equal(created[0].alive, false);
});

test('browser router rejects a path form the selected target cannot use before starting a child', async () => {
  const created = [];
  const childFactory = async () => {
    const child = {
      alive: true,
      async listTools() { return { tools: [] }; },
      async callTool() { return { content: [] }; },
      async close() { this.alive = false; }
    };
    created.push(child);
    return child;
  };
  const router = new BrowserRouter({
    childFactory,
    env: { DISPLAY: ':0' },
    defaultTarget: 'linux',
    linuxBackendResolve: async () => ({ browser: 'chrome' })
  });

  await assert.rejects(
    router.call({ tool: 'take_screenshot', arguments: { browser_target: 'windows', filePath: '/tmp/shot.png' } }),
    /INVALID_ARGUMENT: filePath must be a Windows path/
  );
  assert.equal(created.length, 0);

  await assert.rejects(
    router.call({ tool: 'take_screenshot', arguments: { browser_target: 'linux', filePath: 'C:\\tmp\\shot.png' } }),
    /INVALID_ARGUMENT: filePath must be a POSIX path/
  );
  assert.equal(created.length, 0);

  await router.call({ tool: 'take_screenshot', arguments: { browser_target: 'windows', filePath: 'C:\\Users\\u\\AppData\\Local\\Temp\\shot.png' } });
  assert.equal(created.length, 1);

  await router.call({ tool: 'take_screenshot', arguments: { browser_target: 'linux', filePath: '/tmp/shot.png' } });
  assert.equal(created.length, 2);

  await router.call({ tool: 'take_screenshot', arguments: { browser_target: 'linux', filePath: 'shot.png' } });
  assert.equal(created.length, 2);

  await router.shutdown();
});

test('browser router lists tools from a browser-free child when the managed CloakBrowser is not running', async () => {
  const created = [];
  const closed = [];
  const childFactory = async (target, config) => {
    const child = {
      alive: true,
      target,
      config,
      async listTools() {
        return { tools: [{ name: 'list_pages', inputSchema: { type: 'object', properties: {} } }] };
      },
      async callTool() { throw new Error('a discovery child must never serve a call'); },
      async close() { this.alive = false; closed.push(target); }
    };
    created.push(child);
    return child;
  };
  const down = Object.assign(
    new Error('LINUX_BROWSER_NOT_RUNNING: managed CloakBrowser profile x-main is not active'),
    { code: 'LINUX_BROWSER_NOT_RUNNING' }
  );
  const router = new BrowserRouter({
    childFactory,
    env: { DISPLAY: ':0' },
    defaultTarget: 'windows',
    linuxBackendResolve: async () => ({ browser: 'cloakbrowser', managed: true, profileName: 'x-main' }),
    cloakbrowserEndpointResolve: async () => { throw down; }
  });

  const tools = await router.listTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'list_pages');
  assert.deepEqual(tools[0].inputSchema.properties.browser_target.enum, ['windows', 'linux']);
  assert.equal(created.length, 1);
  assert.equal(created[0].target, 'linux');
  assert.match(created[0].config.args.join(' '), /--browserUrl http:\/\/127\.0\.0\.1:9\b/);
  assert.deepEqual(closed, ['linux']);

  // Discovery is cached: one cold start per router, never one per call.
  assert.equal((await router.listTools()).length, 1);
  assert.equal(created.length, 1);

  // The fallback child is gone, so a Linux call still reports the missing browser.
  await assert.rejects(
    router.call({ tool: 'list_pages', arguments: { browser_target: 'linux' } }),
    /LINUX_BROWSER_NOT_RUNNING/
  );
  assert.equal(created.length, 1);
  await router.shutdown();
});

test('browser router keeps a broken Linux browser configuration a visible error instead of serving a fallback list', async () => {
  let factoryCalls = 0;
  const router = new BrowserRouter({
    childFactory: async () => { factoryCalls += 1; throw new Error('must not start a child'); },
    env: { DISPLAY: ':0' },
    defaultTarget: 'windows',
    linuxBackendResolve: async () => {
      throw Object.assign(new Error('BROWSER_FAST_CONFIG_INVALID: browser-fast.json is not valid JSON'), {
        code: 'BROWSER_FAST_CONFIG_INVALID'
      });
    }
  });

  await assert.rejects(router.listTools(), /BROWSER_FAST_CONFIG_INVALID/);
  assert.equal(factoryCalls, 0);
  await router.shutdown();
});

test('browser router advertises resolved defaultTarget in schemas and gives actionable Linux browser_profile error', async () => {
  const childFactory = async () => ({
    alive: true,
    async listTools() {
      return { tools: [{ name: 'list_pages', inputSchema: { type: 'object', properties: {} } }] };
    },
    async callTool() { return { content: [] }; },
    async close() {}
  });
  const router = new BrowserRouter({
    childFactory,
    env: { DISPLAY: ':0' },
    defaultTarget: 'linux',
    linuxBackendResolve: async () => ({ browser: 'chrome' })
  });
  const tools = await router.listTools();
  assert.match(tools[0].inputSchema.properties.browser_target.description, /currently "linux"/);

  await assert.rejects(
    router.call({ tool: 'list_pages', arguments: { browser_target: 'linux', browser_profile: 'custom' } }),
    /browser_profile requires an explicit browser_backend for Linux.*browser_backend: "chrome".*browser_backend: "cloakbrowser"/
  );
  await router.shutdown();
});

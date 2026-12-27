import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { resolveBrowserMemory } from '../browser-memory.mjs';
import {
  OWNER_BROWSER_ENV_KEYS,
  OWNER_BROWSER_FAST_ENV_KEYS,
  defaultBrowserTarget,
  loadOwnerBrowserEnv,
  resolveLinuxBrowserBackend
} from '../browser-backend-config.mjs';
import { ManagedCloakBrowserRuntime, readCloakBrowserEndpoint } from '../cloakbrowser-runtime.mjs';
import { ensureWindowsChrome } from '../../browser/windows-chrome-runtime.mjs';
import { readTargetInfo } from '../target-info.mjs';
import {
  AgentBrowserRunner,
  FastBrowser,
  AGENT_BROWSER_VERSION,
  actionCommand,
  createBrowserFastServer
} from '../server.mjs';

test('browser-fast exposes observe, execute, inspect and watch', async t => {
  const browser = {
    async observe() { return { snapshot: '', refs: {}, tabs: [] }; },
    async execute() { return { outcome: 'completed', steps: [] }; },
    async inspect() { return { kind: 'console', result: [] }; }
  };
  const server = createBrowserFastServer({ browser });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'browser-fast-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['observe', 'execute', 'inspect', 'watch']);
  assert.ok(tools[0].inputSchema.properties.scope.enum.includes('tabs'));
  assert.ok(tools[2].inputSchema.properties.kind.enum.includes('health'));
  assert.equal(tools[3].annotations.readOnlyHint, true);
  assert.equal(tools[3].inputSchema.additionalProperties, false);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.match(tools[0].description, /local policy\/site\/platform memory/i);
  assert.equal(tools[1].annotations.readOnlyHint, false);
  assert.equal(tools[1].annotations.idempotentHint, false);
  assert.match(tools[1].description, /never auto-retries/i);
  assert.match(tools[1].description, /exactly one new tab/i);
  const actionSchema = tools[1].inputSchema.properties.actions.items;
  assert.equal(actionSchema.properties.op.enum.includes('upload'), true);
  assert.equal(actionSchema.properties.artifact.pattern, '^[A-Za-z0-9._-]+$');
  assert.equal(actionSchema.properties.file, undefined);
  assert.deepEqual(tools[1].inputSchema.required, ['tab', 'actions']);
  assert.match(tools[0].inputSchema.properties.browser_profile.description, /Windows or Linux/i);
  assert.match(tools[0].inputSchema.properties.browser_profile.description, /persistent/i);
});

test('action mapping prefers observation refs and keeps batching vocabulary small', () => {
  assert.deepEqual(actionCommand({ op: 'navigate', url: 'https://example.test' }), ['open', 'https://example.test']);
  assert.deepEqual(actionCommand({ op: 'click', target: 'e3' }), ['click', '@e3']);
  assert.deepEqual(actionCommand({ op: 'fill', target: '@e4', value: 'hello' }), ['fill', '@e4', 'hello']);
  assert.deepEqual(actionCommand({ op: 'select', target: 'e5', values: ['senior'] }), ['select', '@e5', 'senior']);
  assert.deepEqual(actionCommand({ op: 'upload', target: 'e5', file: '/tmp/approved.pdf' }), ['upload', '@e5', '/tmp/approved.pdf']);
  assert.deepEqual(actionCommand({ op: 'wait', text: 'Submitted' }), ['wait', '--text', 'Submitted']);
  assert.deepEqual(actionCommand({ op: 'wait', milliseconds: 250 }), ['wait', '250']);
  assert.deepEqual(actionCommand({ op: 'tab_switch', tab: 't2' }), ['tab', 't2']);
  assert.throws(() => actionCommand({ op: 'upload', target: 'e5', artifact: 'document.current' }), /upload.file/);
  assert.throws(() => actionCommand({ op: 'wait', url: '**/done' }), /exactly one/);
  assert.throws(() => actionCommand({ op: 'select', target: 'e5', values: ['a', 'b'] }), /exactly one/);
});

test('execute clears a field with an empty fill value and rejects non-string values before dispatch', async () => {
  const commandsRun = [];
  const browser = new FastBrowser({ runner: {
    async batch(_target, commands) {
      commandsRun.push(...commands);
      return { exitCode: 0, items: commands.map(command => ({
        success: true,
        result: command[0] === 'tab' ? { tabs: [{ active: true, targetId: 'A' }] } : { value: command[2] }
      })) };
    }
  } });
  const result = await browser.execute({ tab: 'A', final_state: 'none', actions: [{ op: 'fill', target: 'e1', value: '' }] });
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(commandsRun.at(-1), ['fill', '@e1', '']);
  const dispatched = commandsRun.length;
  for (const value of [undefined, null, 0]) {
    await assert.rejects(browser.execute({ tab: 'A', actions: [{ op: 'fill', target: 'e1', value }] }), /fill.value must be a string/);
  }
  assert.equal(commandsRun.length, dispatched);
});

test('target ownership lookup reads CDP metadata without switching tabs and closes its connection', async () => {
  const connections = [];
  class Socket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      connections.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(message) {
      this.request = JSON.parse(message);
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
        id: this.request.id, result: { targetInfo: { targetId: 'B', type: 'page', openerId: 'A' } }
      }) }));
    }
    close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  }
  const info = await readTargetInfo('http://127.0.0.1:9222', 'B', {
    fetchImpl: async url => {
      assert.equal(url.href, 'http://127.0.0.1:9222/json/version');
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/browser-id' }) };
    },
    WebSocketImpl: Socket
  });
  assert.equal(info.openerId, 'A');
  assert.deepEqual(connections[0].request, { id: 1, method: 'Target.getTargetInfo', params: { targetId: 'B' } });
  assert.equal(connections[0].closed, true);
  await assert.rejects(readTargetInfo('ws://example.com:9222', 'B', { WebSocketImpl: Socket }), /loopback/);
  assert.equal(connections.length, 1);
});

test('target ownership lookup times out and closes an unresponsive connection', async () => {
  let socket;
  class Socket extends EventTarget {
    constructor() { super(); socket = this; }
    close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  }
  await assert.rejects(readTargetInfo('ws://127.0.0.1:9222/browser', 'B', {
    WebSocketImpl: Socket, timeoutMs: 10
  }), /timed out/);
  assert.equal(socket.closed, true);
});

test('browser memory resolves exact sites and reusable platforms without first-label collisions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-memory-test-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });

  await fs.mkdir(path.join(root, 'policies', 'account.example.test'), { recursive: true });
  await fs.writeFile(path.join(root, 'policies', 'account.example.test', 'manual.md'), 'Authenticated interaction is manual-only.');

  await fs.mkdir(path.join(root, 'platforms', 'hosted-forms'), { recursive: true });
  await fs.writeFile(path.join(root, 'platforms', 'hosted-forms', 'match.json'), JSON.stringify({ host_suffixes: ['forms.example.test'] }));
  await fs.writeFile(path.join(root, 'platforms', 'hosted-forms', 'strategy.md'), 'Verify the final confirmation state.');

  await fs.mkdir(path.join(root, 'sites', 'careers.example.test'), { recursive: true });
  await fs.writeFile(path.join(root, 'sites', 'careers.example.test', 'application.md'), 'Custom company form memory.');

  const custom = await resolveBrowserMemory('https://careers.example.test/apply/123', { root });
  assert.equal(custom.host, 'careers.example.test');
  assert.deepEqual(custom.matches.map(item => [item.kind, item.key]), [['site', 'careers.example.test']]);
  assert.match(custom.matches[0].content, /Custom company form memory/);

  const unrelated = await resolveBrowserMemory('https://careers.other.test/apply/123', { root });
  assert.equal(unrelated.host, 'careers.other.test');
  assert.deepEqual(unrelated.matches, []);

  await fs.mkdir(path.join(root, 'sites', 'tenant.forms.example.test'), { recursive: true });
  await fs.writeFile(path.join(root, 'sites', 'tenant.forms.example.test', 'local.md'), 'This host has a site-specific quirk.');
  const hosted = await resolveBrowserMemory('https://tenant.forms.example.test/application/1', { root });
  assert.deepEqual(hosted.matches.map(item => [item.kind, item.key]), [
    ['site', 'tenant.forms.example.test'],
    ['platform', 'hosted-forms']
  ]);

  const policy = await resolveBrowserMemory('https://www.account.example.test/settings', { root });
  assert.equal(policy.host, 'account.example.test');
  assert.deepEqual(policy.matches.map(item => [item.kind, item.key]), [['policy', 'account.example.test']]);
});

test('browser memory bounds returned file count and content size', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-memory-bounds-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const site = path.join(root, 'sites', 'example.test');
  await fs.mkdir(site, { recursive: true });
  await fs.writeFile(path.join(site, 'a.md'), 'abcdefghij');
  await fs.writeFile(path.join(site, 'b.md'), 'klmnopqrst');

  const memory = await resolveBrowserMemory('https://example.test/', {
    root,
    maxFiles: 1,
    maxFileBytes: 4,
    maxTotalBytes: 4
  });
  assert.equal(memory.matches.length, 1);
  assert.equal(memory.matches[0].content, 'abcd');
  assert.equal(memory.matches[0].truncated, true);
});

test('upload resolves only approved artifacts and delegates target path translation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-artifact-test-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const file = path.join(root, 'document.pdf');
  const manifest = path.join(root, 'browser-artifacts.json');
  await fs.writeFile(file, 'document-bytes');
  await fs.writeFile(manifest, JSON.stringify({ 'document.current': file }));

  const calls = [];
  const runner = {
    async pathForTarget(target, approvedPath) {
      assert.equal(target, 'windows');
      assert.equal(approvedPath, file);
      return `WIN:${approvedPath}`;
    },
    async batch(target, commands, options) {
      calls.push({ target, commands, options });
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        return { exitCode: 0, items: [{ success: true, result: { tabs: [{ active: true, targetId: 'TAB-1', url: 'https://example.test/' }] } }] };
      }
      if (commands.length === 1 && commands[0][0] === 'upload') {
        return { exitCode: 0, items: [{ success: true, result: { uploaded: true } }] };
      }
      throw new Error(`unexpected commands: ${JSON.stringify(commands)}`);
    }
  };
  const browser = new FastBrowser({ runner, artifactManifestPath: manifest });
  const result = await browser.execute({
    browser_target: 'windows',
    tab: 'TAB-1',
    final_state: 'none',
    actions: [{ op: 'upload', target: 'e5', artifact: 'document.current' }]
  });

  assert.equal(result.outcome, 'completed');
  assert.deepEqual(calls[1].commands, [['upload', '@e5', `WIN:${file}`]]);
  await assert.rejects(
    browser.execute({ browser_target: 'windows', tab: 'TAB-1', final_state: 'none', actions: [{ op: 'upload', target: 'e5', artifact: 'not-approved' }] }),
    /BROWSER_FAST_ARTIFACT_NOT_APPROVED/
  );
});

test('failed tab-context validation is always fail-closed before action dispatch', async () => {
  const calls = [];
  const runner = {
    async batch(target, commands, options) {
      calls.push({ target, commands, options });
      return { exitCode: 1, items: [], contextError: 'tab not found' };
    }
  };
  const browser = new FastBrowser({ runner });
  const result = await browser.execute({
    browser_target: 'linux',
    tab: 'STALE-TARGET',
    stop_on_error: false,
    final_state: 'none',
    actions: [
      { op: 'fill', target: 'e1', value: 'Hamza' },
      { op: 'click', target: 'e2' }
    ]
  });

  assert.equal(result.outcome, 'failed');
  assert.match(result.context_error, /tab not found/);
  assert.deepEqual(result.steps.map(step => step.status), ['not_run', 'not_run']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    target: 'linux',
    commands: [['tab', 'list']],
    options: {
      bail: true,
      tab: 'STALE-TARGET',
      browserBackend: undefined,
      browserProfile: undefined,
      sessionTab: 'STALE-TARGET'
    }
  });
});

test('partial execution is explicit and never replayed after a later failure', async () => {
  const calls = [];
  const runner = {
    async batch(target, commands, options) {
      calls.push({ target, commands, options });
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        return {
          exitCode: 0,
          items: [{ success: true, result: { tabs: [{ active: true, tabId: 't2', targetId: 'ABC', title: 'Submitted', url: 'https://example.test/submitted' }] } }]
        };
      }
      if (commands.length === 1 && commands[0][0] === 'fill') {
        return { exitCode: 0, items: [{ success: true, result: { filled: '@e1', lifecycle: { noisy: true } } }] };
      }
      if (commands.length === 1 && commands[0][0] === 'click') {
        return { exitCode: 0, items: [{ success: true, result: { clicked: '@e2', lifecycle: { noisy: true } } }] };
      }
      if (commands.length === 1 && commands[0][0] === 'wait') {
        return { exitCode: 1, items: [{ success: false, error: 'Timed out waiting for text' }] };
      }
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'ABC') {
        return { exitCode: 0, items: [{ success: true, result: { tabId: 't2', targetId: 'ABC' } }] };
      }
      if (commands.length === 2 && commands[0][0] === 'snapshot') return {
        exitCode: 0,
        items: [
          { success: true, result: { origin: 'https://example.test/submitted', snapshot: '- heading "Submitted"', refs: {} } },
          { success: true, result: { tabs: [{ active: true, tabId: 't2', targetId: 'ABC', title: 'Submitted', url: 'https://example.test/submitted' }] } }
        ]
      };
      throw new Error(`unexpected commands: ${JSON.stringify(commands)}`);
    }
  };
  const browser = new FastBrowser({ runner });
  const result = await browser.execute({
    browser_target: 'linux',
    tab: 'ABC',
    actions: [
      { op: 'fill', target: 'e1', value: 'Hamza' },
      { op: 'click', target: 'e2' },
      { op: 'wait', text: 'Application submitted' }
    ]
  });

  assert.equal(result.outcome, 'partial');
  assert.equal(result.failed_at, 2);
  assert.deepEqual(result.steps.map(step => step.status), ['completed', 'completed', 'failed']);
  assert.deepEqual(result.steps[0].result, { filled: '@e1' });
  assert.equal(result.final_state.active_tab, 'ABC');
  assert.equal(result.final_state.origin, 'https://example.test/submitted');
  assert.equal(calls.filter(call => call.commands[0]?.[0] === 'fill').length, 1);
  assert.equal(calls.filter(call => call.commands[0]?.[0] === 'click').length, 1);
  assert.equal(calls.filter(call => call.commands[0]?.[0] === 'wait').length, 1);
});

test('Windows upload paths are translated through wslpath while Linux paths stay local', async () => {
  const calls = [];
  const runner = new AgentBrowserRunner({
    processRunner: async (command, args) => {
      calls.push({ command, args });
      return { code: 0, stdout: '\\\\wsl.localhost\\Ubuntu\\home\\tester\\document.pdf', stderr: '' };
    }
  });
  assert.equal(await runner.pathForTarget('linux', '/home/tester/document.pdf'), '/home/tester/document.pdf');
  assert.equal(await runner.pathForTarget('windows', '/home/tester/document.pdf'), '\\\\wsl.localhost\\Ubuntu\\home\\tester\\document.pdf');
  assert.deepEqual(calls, [{ command: 'wslpath', args: ['-w', '/home/tester/document.pdf'] }]);
});

test('Linux browser backend config defaults to Chrome and rejects Firefox explicitly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-backend-config-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const configFile = path.join(root, 'browser-fast.json');

  assert.deepEqual(await resolveLinuxBrowserBackend({ configFile }), {
    browser: 'chrome',
    session: 'mcp-browser-fast-linux'
  });

  await fs.writeFile(configFile, JSON.stringify({ version: 1, linux: { browser: 'firefox' } }));
  await assert.rejects(
    resolveLinuxBrowserBackend({ configFile }),
    error => error?.code === 'UNSUPPORTED_BROWSER_BACKEND' && /cannot drive it/.test(error.message)
  );
});

test('an explicit Linux Chrome profile gets its own persistent session', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-chrome-profile-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const configFile = path.join(root, 'missing-browser-fast.json');

  assert.deepEqual(await resolveLinuxBrowserBackend({
    configFile,
    browser: 'chrome',
    profile: 'agent-two'
  }), {
    browser: 'chrome',
    profileName: 'agent-two',
    session: 'mcp-browser-fast-linux-chrome-agent-two'
  });

  const calls = [];
  const profilesRoot = path.join(root, 'profiles');
  const runner = new AgentBrowserRunner({
    linuxChromeProfilesRoot: profilesRoot,
    linuxBackendResolve: selection => resolveLinuxBrowserBackend({ configFile, ...selection }),
    processRunner: async (command, args, options = {}) => {
      calls.push({ command, args, options });
      return { code: 0, stdout: JSON.stringify([{ success: true, result: {} }]), stderr: '' };
    }
  });

  const result = await runner.linuxBatch([['tab', 'list']], {
    browserBackend: 'chrome',
    browserProfile: 'agent-two'
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.includes('mcp-browser-fast-linux-chrome-agent-two'), true);
  assert.equal(calls[0].options.env.AGENT_BROWSER_PROFILE, path.join(profilesRoot, 'agent-two'));
  assert.equal(result.browserProfile, 'agent-two');
});

test('an explicit Windows Chrome profile uses a separate persistent data directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-windows-profile-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const calls = [];
  const processRunner = async (command, args) => {
    calls.push({ command, args });
    if (command.endsWith('/cmd.exe') && args.includes('%LOCALAPPDATA%')) {
      return { code: 0, stdout: 'C:\\Users\\Hamza\\AppData\\Local\r\n', stderr: '' };
    }
    if (command.endsWith('/cmd.exe') && args.includes('node')) {
      return { code: 0, stdout: 'C:\\Program Files\\nodejs\\node.exe\r\n', stderr: '' };
    }
    if (command === 'wslpath' && args[1].includes('AppData')) {
      return { code: 0, stdout: `${root}\n`, stderr: '' };
    }
    if (command === 'wslpath') {
      return { code: 0, stdout: '/mnt/c/Program Files/nodejs/node.exe\n', stderr: '' };
    }
    if (command === '/mnt/c/Program Files/nodejs/node.exe') {
      return {
        code: 0,
        stdout: JSON.stringify({
          browserUrl: 'http://127.0.0.1:43111',
          wsEndpoint: 'ws://127.0.0.1:43111/devtools/browser/agent-two'
        }),
        stderr: ''
      };
    }
    throw new Error(`unexpected process ${command}`);
  };

  const runtime = await ensureWindowsChrome({ processRunner, profile: 'agent-two' });
  const helperCall = calls.find(call => call.command === '/mnt/c/Program Files/nodejs/node.exe');

  assert.equal(runtime.profileName, 'agent-two');
  assert.equal(runtime.profileDir, path.join(root, 'mcp-dev-bridge', 'chrome-profiles', 'agent-two'));
  assert.equal(helperCall.args[1], 'C:\\Users\\Hamza\\AppData\\Local\\mcp-dev-bridge\\chrome-profiles\\agent-two');
});

test('Windows Browser Fast passes the selected profile to Chrome and its Agent Browser session', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-windows-runner-profile-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const source = path.join(root, 'agent-browser-win32-x64.exe');
  const helperSource = path.join(root, 'windows-runner-source.cjs');
  await fs.writeFile(source, 'pinned-binary');
  await fs.writeFile(helperSource, 'helper-source');
  const selectedProfiles = [];
  const nativeArgs = [];
  const runner = new AgentBrowserRunner({
    windowsSource: source,
    windowsRunnerSource: helperSource,
    windowsChromeEnsure: async profile => {
      selectedProfiles.push(profile);
      return {
        localAppData: root,
        windowsLocalAppData: 'C:\\Users\\Hamza\\AppData\\Local',
        nodeExecutable: '/mnt/c/Program Files/nodejs/node.exe',
        wsEndpoint: 'ws://127.0.0.1:43111/devtools/browser/agent-two'
      };
    },
    processRunner: async (_command, args) => {
      nativeArgs.push(JSON.parse(args[2]));
      return {
        code: 0,
        stdout: JSON.stringify({
          code: 0,
          signal: null,
          stdout: JSON.stringify([{ success: true, result: { tabs: [] } }]),
          stderr: ''
        }),
        stderr: ''
      };
    }
  });

  const result = await runner.windowsBatch([['tab', 'list']], { browserProfile: 'agent-two' });

  assert.deepEqual(selectedProfiles, ['agent-two']);
  assert.deepEqual(nativeArgs[0].slice(0, 2), ['--session', 'mcp-browser-fast-windows-agent-two']);
  assert.equal(result.browserBackend, 'chrome');
  assert.equal(result.browserProfile, 'agent-two');
});

test('Linux runner hot-switches from managed Chrome to a CloakBrowser CDP session', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-backend-switch-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const configFile = path.join(root, 'browser-fast.json');
  let cdpPort;
  const cdp = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/json/version') {
      response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/browser/fixture` }));
    } else if (request.url === '/json/list') {
      response.end('[]');
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => cdp.listen(0, '127.0.0.1', resolve));
  cdpPort = cdp.address().port;
  t.after(() => new Promise(resolve => cdp.close(resolve)));
  const calls = [];
  const processRunner = async (command, args, options = {}) => {
    calls.push({ command, args, options });
    return { code: 0, stdout: JSON.stringify([{ success: true, result: {} }]), stderr: '' };
  };
  const runner = new AgentBrowserRunner({
    env: {
      AGENT_BROWSER_EXECUTABLE_PATH: '/usr/bin/google-chrome',
      AGENT_BROWSER_PROFILE: 'Default'
    },
    processRunner,
    linuxBackendResolve: () => resolveLinuxBrowserBackend({ configFile })
  });

  await fs.writeFile(configFile, JSON.stringify({ version: 1, linux: { browser: 'chrome' } }));
  await runner.linuxBatch([['tab', 'list']]);
  await fs.writeFile(configFile, JSON.stringify({ version: 1, linux: { browser: 'cloakbrowser', cdpPort } }));
  await runner.linuxBatch([['tab', 'list']]);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.includes('mcp-browser-fast-linux'), true);
  assert.equal(calls[0].args.includes('--cdp'), false);
  assert.equal(calls[0].options.env.AGENT_BROWSER_EXECUTABLE_PATH, '/usr/bin/google-chrome');
  assert.equal(calls[1].args.includes(`mcp-browser-fast-linux-cloakbrowser-${cdpPort}`), true);
  assert.deepEqual(calls[1].args.slice(calls[1].args.indexOf('--cdp'), calls[1].args.indexOf('--cdp') + 2), ['--cdp', String(cdpPort)]);
  assert.equal(calls[1].options.env.AGENT_BROWSER_EXECUTABLE_PATH, undefined);
  assert.equal(calls[1].options.env.AGENT_BROWSER_PROFILE, undefined);
});

test('per-call Chrome selection stays profileless through Linux observation preparation', async () => {
  const selections = [];
  const runner = new AgentBrowserRunner({
    linuxBackendResolve: async selection => {
      selections.push(selection);
      if (selection.profile !== undefined) throw new Error(`unexpected Chrome profile: ${String(selection.profile)}`);
      return { browser: 'chrome', session: 'mcp-browser-fast-linux' };
    }
  });

  const selected = await runner.resolveSelection('linux', { browserBackend: 'chrome' });
  assert.deepEqual(selected, { browserBackend: 'chrome', browserProfile: undefined });

  const prepared = await runner.prepareObservation('linux', selected);
  assert.deepEqual(prepared, { tab: undefined, browserBackend: 'chrome', browserProfile: undefined });
  assert.deepEqual(selections, [
    { browser: 'chrome', profile: undefined },
    { browser: 'chrome', profile: undefined }
  ]);
});

test('headless managed CloakBrowser keeps supported input on the CloakBrowser executor', async () => {
  const runner = new AgentBrowserRunner({
    processRunner: async () => { throw new Error('Agent Browser must not execute managed CloakBrowser input'); }
  });
  runner.managedCloakBrowserCommand = async command => ({
    command,
    success: true,
    error: null,
    result: { executor: 'cloakbrowser' }
  });

  const result = await runner.managedLinuxBatch({
    browser: 'cloakbrowser',
    managed: true,
    profileName: 'x-main',
    profile: { headless: true, humanize: true },
    session: 'mcp-browser-fast-linux-cloakbrowser-x-main',
    cdp: '43111'
  }, [['click', '@e1']]);

  assert.deepEqual(result.items[0].result, { executor: 'cloakbrowser' });
});

function idleAllocationRunner({ targets, now }) {
  let created = 0;
  const runner = new AgentBrowserRunner({
    now,
    linuxBackendResolve: async () => ({
      browser: 'cloakbrowser',
      managed: true,
      profileName: 'x-main',
      profile: { humanize: true },
      session: 'mcp-browser-fast-linux-cloakbrowser-x-main'
    }),
    cloakbrowserRuntime: {
      async ensure() { return { cdp: '43111' }; },
      async listTargets() { return [...targets]; },
      async newTarget() {
        created += 1;
        const target = { targetId: `TARGET-NEW-${created}`, url: 'about:blank' };
        targets.push(target);
        return target;
      },
      async close() {}
    }
  });
  return { runner, created: () => created };
}

test('managed CloakBrowser reuses a blank tab whose claim went idle', async () => {
  let clock = 0;
  const targets = [{ targetId: 'TARGET-A', url: 'about:blank' }];
  const { runner, created } = idleAllocationRunner({ targets, now: () => clock });

  const first = await runner.prepareObservation('linux');
  clock = 11 * 60 * 1000;
  const second = await runner.prepareObservation('linux');

  assert.equal(first.tab, 'TARGET-A');
  assert.equal(second.tab, 'TARGET-A');
  assert.equal(created(), 0);
});

test('managed CloakBrowser keeps a recent blank claim and opens a tab for the next caller', async () => {
  let clock = 0;
  const targets = [{ targetId: 'TARGET-A', url: 'about:blank' }];
  const { runner, created } = idleAllocationRunner({ targets, now: () => clock });

  await runner.prepareObservation('linux');
  clock = 60 * 1000;
  const second = await runner.prepareObservation('linux');

  assert.equal(second.tab, 'TARGET-NEW-1');
  assert.equal(created(), 1);
});

test('managed CloakBrowser never reuses a claimed tab that holds content', async () => {
  let clock = 0;
  const targets = [{ targetId: 'TARGET-A', url: 'https://example.com/' }];
  const { runner, created } = idleAllocationRunner({ targets, now: () => clock });

  await runner.prepareObservation('linux');
  clock = 11 * 60 * 1000;
  const second = await runner.prepareObservation('linux');

  assert.equal(second.tab, 'TARGET-NEW-1');
  assert.equal(created(), 1);
});

test('managed CloakBrowser allocates a fresh tab for a second independent agent', async () => {
  const targets = [{ targetId: 'TARGET-A' }];
  let created = 0;
  const runner = new AgentBrowserRunner({
    linuxBackendResolve: async () => ({
      browser: 'cloakbrowser',
      managed: true,
      profileName: 'x-main',
      profile: { humanize: true },
      session: 'mcp-browser-fast-linux-cloakbrowser-x-main'
    }),
    cloakbrowserRuntime: {
      async ensure() { return { cdp: '43111' }; },
      async listTargets() { return [...targets]; },
      async newTarget() {
        created += 1;
        const target = { targetId: `TARGET-NEW-${created}` };
        targets.push(target);
        return target;
      },
      async close() {}
    }
  });

  const [first, second] = await Promise.all([
    runner.prepareObservation('linux'),
    runner.prepareObservation('linux')
  ]);

  assert.equal(first.tab, 'TARGET-A');
  assert.equal(second.tab, 'TARGET-NEW-1');
  assert.equal(created, 1);
});

test('managed CloakBrowser coalesces concurrent startup of the same profile without a filesystem lock', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-cloakbrowser-start-'));
  let port;
  const server = http.createServer((request, response) => {
    if (request.url !== '/json/version') {
      response.writeHead(404).end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/test` }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });

  let launches = 0;
  let releaseLaunch;
  let markLaunchStarted;
  const launchStarted = new Promise(resolve => { markLaunchStarted = resolve; });
  const launchGate = new Promise(resolve => { releaseLaunch = resolve; });
  const closeListeners = [];
  const context = {
    browser() { return { isConnected: () => true }; },
    on(event, listener) { if (event === 'close') closeListeners.push(listener); },
    pages() { return []; },
    async close() { for (const listener of closeListeners) listener(); }
  };
  const runtime = new ManagedCloakBrowserRuntime({
    stateRoot: root,
    launch: async ({ userDataDir }) => {
      launches += 1;
      markLaunchStarted();
      await launchGate;
      await fs.writeFile(path.join(userDataDir, 'DevToolsActivePort'), `${port}\n/devtools/browser/test\n`);
      return context;
    }
  });
  t.after(async () => { await runtime.close(); });
  const backend = {
    browser: 'cloakbrowser',
    managed: true,
    profileName: 'x-main',
    profile: { humanize: true }
  };

  const first = runtime.ensure(backend);
  await launchStarted;
  const second = runtime.ensure(backend);
  releaseLaunch();
  const [firstRuntime, secondRuntime] = await Promise.all([first, second]);

  assert.equal(launches, 1);
  assert.equal(firstRuntime, secondRuntime);
});

test('managed CloakBrowser launch supplies a stable WSLg application class', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-cloakbrowser-wslg-class-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  let launchOptions;
  const runtime = new ManagedCloakBrowserRuntime({
    stateRoot: root,
    launch: async options => {
      launchOptions = options;
      const error = new Error('launch options captured');
      error.code = 'TEST_CAPTURE_COMPLETE';
      throw error;
    }
  });

  await assert.rejects(runtime.ensure({
    browser: 'cloakbrowser',
    managed: true,
    profileName: 'x-main',
    profile: { headless: false, humanize: true }
  }), error => error?.code === 'TEST_CAPTURE_COMPLETE');

  assert.equal(launchOptions.args.includes('--class=google-chrome'), true);
});

test('Agent Browser structured batch failures stay structured instead of becoming invalid output', async () => {
  const runner = new AgentBrowserRunner({
    processRunner: async () => ({
      code: 1,
      stdout: JSON.stringify({
        success: false,
        code: 'tab_gone',
        error: 'Pinned tab was closed',
        data: { targetId: 'TARGET-OLD', lastUrl: 'https://example.test/' }
      }),
      stderr: ''
    })
  });

  const result = await runner.linuxAgentBatch(
    { browser: 'chrome', session: 'mcp-browser-fast-linux-test' },
    [['tab', 'list']]
  );

  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.items, [{
    success: false,
    error: 'Pinned tab was closed',
    code: 'tab_gone',
    result: { targetId: 'TARGET-OLD', lastUrl: 'https://example.test/' }
  }]);
});

test('Windows Agent Browser runner provisions native runtime and validates tab context before non-bailing actions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-windows-test-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const source = path.join(root, 'agent-browser-win32-x64.exe');
  const helperSource = path.join(root, 'windows-runner-source.cjs');
  await fs.writeFile(source, 'pinned-binary');
  await fs.writeFile(helperSource, 'helper-source');
  const nativeCalls = [];
  const processRunner = async (command, args, options = {}) => {
    if (command === '/mnt/c/Program Files/nodejs/node.exe') {
      nativeCalls.push({ command, args, options });
      const commands = options.input ? JSON.parse(options.input) : [];
      let inner;
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        inner = {
          code: 0,
          stdout: JSON.stringify([{ success: true, result: { tabs: [
            { active: true, tabId: 't1', targetId: 'TARGET-ABC', title: 'Example', url: 'https://example.test/' }
          ] } }]),
          stderr: ''
        };
      } else {
        inner = {
          code: 1,
          stdout: JSON.stringify([
            { success: true, result: { filled: '@e1' } },
            { success: false, error: 'click failed' }
          ]),
          stderr: ''
        };
      }
      return { code: 0, stdout: JSON.stringify({ ...inner, signal: null }), stderr: '' };
    }
    throw new Error(`unexpected process ${command}`);
  };

  const windowsChromeEnsure = async () => ({
    localAppData: root,
    windowsLocalAppData: 'C:\\Users\\Hamza\\AppData\\Local',
    nodeExecutable: '/mnt/c/Program Files/nodejs/node.exe',
    browserUrl: 'http://127.0.0.1:43111',
    wsEndpoint: 'ws://127.0.0.1:43111/devtools/browser/abc-123',
    profileDir: path.join(root, 'mcp-dev-bridge', 'chrome-profile'),
    windowsProfileDir: 'C:\\Users\\Hamza\\AppData\\Local\\mcp-dev-bridge\\chrome-profile'
  });
  const runner = new AgentBrowserRunner({ processRunner, windowsSource: source, windowsRunnerSource: helperSource, windowsChromeEnsure });
  const result = await runner.batch('windows', [
    ['fill', '@e1', 'Hamza'],
    ['click', '@e2']
  ], { bail: false, tab: 'TARGET-ABC' });

  // First use attaches unpinned and selects the requested tab, so no blank tab appears.
  const attach = nativeCalls.splice(0, 2);
  assert.deepEqual(attach.map(call => JSON.parse(call.options.input)), [[['tab', 'list']], [['tab', 'TARGET-ABC']]]);
  assert.ok(attach.every(call => !JSON.parse(call.args[2]).includes('--pin-tab')));
  assert.equal(nativeCalls.length, 2);
  assert.deepEqual(JSON.parse(nativeCalls[0].options.input), [['tab', 'list']]);
  const contextArgs = JSON.parse(nativeCalls[0].args[2]);
  assert.equal(contextArgs.includes('--bail'), true);
  assert.equal(contextArgs.includes('--pin-tab'), true);
  assert.equal(contextArgs.includes('ws://127.0.0.1:43111/devtools/browser/abc-123'), true);
  assert.deepEqual(JSON.parse(nativeCalls[1].options.input), [
    ['fill', '@e1', 'Hamza'],
    ['click', '@e2']
  ]);
  const actionArgs = JSON.parse(nativeCalls[1].args[2]);
  assert.equal(actionArgs.includes('--bail'), false);
  assert.deepEqual(result.items.map(item => item.success), [true, false]);

  const beforeStale = nativeCalls.length;
  const stale = await runner.batch('windows', [['click', '@e2']], { bail: false, tab: 'STALE' });
  assert.match(stale.contextError, /TAB_CONTEXT_MISMATCH/);
  assert.deepEqual(stale.items, []);
  assert.equal(nativeCalls.length, beforeStale + 1);

  const runtimeDir = path.join(root, 'mcp-dev-bridge', 'agent-browser', AGENT_BROWSER_VERSION);
  assert.equal(await fs.readFile(path.join(runtimeDir, 'agent-browser.exe'), 'utf8'), 'pinned-binary');
  assert.equal(await fs.readFile(path.join(runtimeDir, 'windows-runner.cjs'), 'utf8'), 'helper-source');
});

test('browser-fast lets different Linux tabs run concurrently with isolated session context', async () => {
  const calls = [];
  let releaseFirst;
  let markFirstStarted;
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const runner = {
    async batch(target, commands, options) {
      calls.push({ target, commands, options });
      if (options.tab === 't1') {
        markFirstStarted();
        await firstGate;
      }
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        return {
          exitCode: 0,
          items: [{ success: true, result: { tabs: [{ active: true, tabId: options.tab, targetId: options.tab }] } }]
        };
      }
      return {
        exitCode: 0,
        items: commands.map(command => ({ success: true, result: { command } }))
      };
    }
  };
  const browser = new FastBrowser({ runner });
  const first = browser.execute({
    browser_target: 'linux',
    tab: 't1',
    final_state: 'none',
    actions: [{ op: 'wait', milliseconds: 1 }]
  });
  await firstStarted;
  const secondResult = await browser.execute({
    browser_target: 'linux',
    tab: 't2',
    final_state: 'none',
    actions: [{ op: 'wait', milliseconds: 1 }]
  });
  assert.equal(secondResult.outcome, 'completed');
  assert.ok(calls.some(call => call.options.tab === 't2'));
  assert.ok(calls.some(call => call.options.sessionTab === 't2'));
  releaseFirst();
  await first;
});

test('browser-fast serializes the same Linux tab and releases its queue after failure', async () => {
  let releaseFirst;
  let markFirstStarted;
  let initialLists = 0;
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const runner = {
    async batch(target, commands, options) {
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list' && options.tab === 't1') {
        initialLists += 1;
        if (initialLists === 1) {
          markFirstStarted();
          await firstGate;
          throw new Error('first agent failed');
        }
        return {
          exitCode: 0,
          items: [{ success: true, result: { tabs: [{ active: true, tabId: 't1', targetId: 't1' }] } }]
        };
      }
      return { exitCode: 0, items: commands.map(command => ({ success: true, result: { command } })) };
    }
  };
  const browser = new FastBrowser({ runner });
  const first = browser.execute({
    browser_target: 'linux',
    tab: 't1',
    final_state: 'none',
    actions: [{ op: 'wait', milliseconds: 1 }]
  });
  await firstStarted;
  const second = browser.execute({
    browser_target: 'linux',
    tab: 't1',
    final_state: 'none',
    actions: [{ op: 'wait', milliseconds: 1 }]
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(initialLists, 1);
  releaseFirst();
  await assert.rejects(first, /first agent failed/);
  const secondResult = await second;
  assert.equal(secondResult.outcome, 'completed');
  assert.equal(initialLists, 2);
});

test('browser selection is explicit and Windows profile locks are isolated', async () => {
  const runner = {
    async resolveSelection(target, selection) {
      return {
        browserBackend: target === 'windows' ? (selection.browserBackend ?? 'chrome') : selection.browserBackend,
        browserProfile: selection.browserProfile
      };
    },
    async prepareObservation(_target, selection) {
      return selection;
    },
    async batch(_target, commands, options) {
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        return {
          browserBackend: options.browserBackend ?? 'chrome',
          browserProfile: options.browserProfile,
          exitCode: 0,
          items: [{ success: true, result: { tabs: [
            { active: true, targetId: 'TARGET-A', title: 'Example', url: 'https://example.test/' }
          ] } }]
        };
      }
      if (commands.length === 1 && commands[0][0] === 'tab') {
        return { exitCode: 0, items: [{ success: true, result: { targetId: 'TARGET-A' } }] };
      }
      return {
        browserBackend: options.browserBackend ?? 'chrome',
        browserProfile: options.browserProfile,
        exitCode: 0,
        items: [
          { success: true, result: { origin: 'https://example.test/', snapshot: '', refs: {} } },
          { success: true, result: { tabs: [
            { active: true, targetId: 'TARGET-A', title: 'Example', url: 'https://example.test/' }
          ] } }
        ]
      };
    }
  };
  const browser = new FastBrowser({ runner });

  const observed = await browser.observe({
    browser_target: 'windows',
    browser_backend: 'chrome',
    browser_profile: 'agent-two'
  });

  assert.equal(observed.browser_backend, 'chrome');
  assert.equal(observed.browser_profile, 'agent-two');
  assert.notEqual(
    browser.operationKey('windows', { browserProfile: 'agent-one', tab: 'TARGET-A' }),
    browser.operationKey('windows', { browserProfile: 'agent-two', tab: 'TARGET-A' })
  );
  assert.equal(
    browser.operationKey('windows', { browserProfile: 'agent-two', tab: 'TARGET-A' }),
    browser.operationKey('windows', { browserProfile: 'agent-two', tab: 'TARGET-B' })
  );
  const windowsCloak = await browser.observe({ browser_target: 'windows', browser_backend: 'cloakbrowser', browser_profile: 'x-main' });
  assert.equal(windowsCloak.browser_target, 'windows');
  assert.equal(windowsCloak.browser_backend, 'cloakbrowser');
  assert.equal(windowsCloak.browser_profile, 'x-main');
  assert.notEqual(
    browser.operationKey('windows', { browserBackend: 'chrome', browserProfile: 'x-main', tab: 'TARGET-A' }),
    browser.operationKey('windows', { browserBackend: 'cloakbrowser', browserProfile: 'x-main', tab: 'TARGET-A' })
  );
  await assert.rejects(
    browser.observe({ browser_target: 'linux', browser_profile: 'agent-two' }),
    /browser_profile requires an explicit browser_backend for Linux/
  );
});

test('observe explicitly rebinds the current target and attaches bounded site memory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-observe-memory-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  await fs.mkdir(path.join(root, 'sites', 'example.test'), { recursive: true });
  await fs.writeFile(path.join(root, 'sites', 'example.test', 'application.md'), 'Use the current form state; do not replay an unknown submit.');

  const calls = [];
  const runner = {
    async batch(target, commands, options) {
      calls.push({ target, commands, options });
      if (calls.length === 1) {
        assert.deepEqual(commands, [['tab', 'list']]);
        return {
          exitCode: 0,
          items: [{ success: true, result: { tabs: [
            { active: true, tabId: 't2', targetId: 'TARGET-STABLE-ABC', title: 'Example', url: 'https://example.test/' }
          ] } }]
        };
      }
      if (calls.length === 2) {
        assert.deepEqual(commands, [['tab', 'TARGET-STABLE-ABC']]);
        return { exitCode: 0, items: [{ success: true, result: { tabId: 't2', targetId: 'TARGET-STABLE-ABC' } }] };
      }
      assert.deepEqual(commands[0][0], 'snapshot');
      assert.deepEqual(commands[1], ['tab', 'list']);
      return {
        exitCode: 0,
        items: [
          { success: true, result: { origin: 'https://example.test/', snapshot: '- button "Apply" [ref=e1]', refs: { e1: { role: 'button', name: 'Apply' } } } },
          { success: true, result: { tabs: [
            { active: true, tabId: 't2', targetId: 'TARGET-STABLE-ABC', title: 'Example', url: 'https://example.test/' }
          ] } }
        ]
      };
    }
  };
  const browser = new FastBrowser({ runner, memoryRoot: root });
  const observed = await browser.observe({ browser_target: 'windows' });
  assert.equal(observed.active_tab, 'TARGET-STABLE-ABC');
  assert.equal(observed.tabs[0].tab_id, 'TARGET-STABLE-ABC');
  assert.equal(observed.tabs[0].target_id, 'TARGET-STABLE-ABC');
  assert.equal(observed.memory.host, 'example.test');
  assert.deepEqual(observed.memory.matches.map(item => [item.kind, item.key]), [['site', 'example.test']]);
  assert.match(observed.memory.matches[0].content, /do not replay an unknown submit/);
  assert.equal(calls.length, 3);
});

test('execute follows exactly one target opened by a click before later actions', async () => {
  const calls = [];
  const opener = { active: true, tabId: 't1', targetId: 'OPENER', title: 'Opener', url: 'https://example.test/' };
  const popup = { active: false, tabId: 't2', targetId: 'POPUP', title: 'Popup', url: 'https://example.test/popup' };
  const runner = {
    async tabOpener(target, tab) {
      assert.equal(target, 'windows');
      assert.equal(tab, 'POPUP');
      return 'OPENER';
    },
    async batch(target, commands, options) {
      calls.push({ target, commands, options });
      if (commands.length === 2 && commands[0][0] === 'click') {
        return {
          exitCode: 1,
          items: [
            { success: true, result: { clicked: '@e1' } },
            { success: false, error: 'Timed out waiting for Popup Ready' }
          ]
        };
      }
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        const afterClick = calls.some(call => call.commands.length === 1 && call.commands[0][0] === 'click');
        const afterBind = calls.some(call => call.commands.length === 1 && call.commands[0][0] === 'tab' && call.commands[0][1] === 'POPUP');
        return {
          exitCode: 0,
          items: [{ success: true, result: { tabs: afterClick ? [{ ...opener, active: !afterBind }, { ...popup, active: afterBind }] : [opener] } }]
        };
      }
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'POPUP') {
        return { exitCode: 0, items: [{ success: true, result: { tabId: 't2', targetId: 'POPUP' } }] };
      }
      if (commands.length === 1 && commands[0][0] === 'click') {
        return { exitCode: 0, items: [{ success: true, result: { clicked: '@e1' } }] };
      }
      if (commands.length === 1 && commands[0][0] === 'wait') {
        return { exitCode: 0, items: [{ success: true, result: { text: 'Popup Ready' } }] };
      }
      if (commands.length === 2 && commands[0][0] === 'snapshot') {
        return {
          exitCode: 0,
          items: [
            { success: true, result: { origin: popup.url, snapshot: '- heading "Popup Ready"', refs: {} } },
            { success: true, result: { tabs: [{ ...opener, active: false }, { ...popup, active: true }] } }
          ]
        };
      }
      throw new Error(`unexpected commands: ${JSON.stringify(commands)}`);
    }
  };
  const browser = new FastBrowser({ runner });
  const result = await browser.execute({
    browser_target: 'windows',
    tab: 'OPENER',
    actions: [
      { op: 'click', target: 'e1' },
      { op: 'wait', text: 'Popup Ready' }
    ]
  });

  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.steps.map(step => step.status), ['completed', 'completed']);
  assert.equal(result.final_state.active_tab, 'POPUP');
  assert.equal(result.final_state.origin, popup.url);
  assert.equal(calls.some(call => call.commands.length === 1 && call.commands[0][0] === 'tab' && call.commands[0][1] === 'POPUP'), true);
});

test('execute stops before following a new tab from another caller or an unverifiable opener', async () => {
  for (const opener of ['OTHER', undefined, new Error('CDP unavailable')]) {
    let clicked = false;
    const calls = [];
    const browser = new FastBrowser({ runner: {
      async tabOpener() {
        if (opener instanceof Error) throw opener;
        return opener;
      },
      async batch(_target, commands) {
        calls.push(...commands);
        return { exitCode: 0, items: commands.map(command => {
          if (command[0] === 'tab' && command[1] === 'list') return { success: true, result: {
            tabs: [{ active: true, targetId: 'A' }, ...(clicked ? [{ active: false, targetId: 'B' }] : [])]
          } };
          if (command[0] === 'click') clicked = true;
          return { success: true, result: {} };
        }) };
      }
    } });
    const result = await browser.execute({
      browser_target: 'linux', browser_backend: 'cloakbrowser', browser_profile: 'shared', tab: 'A',
      final_state: 'none', actions: [{ op: 'click', target: 'e1' }, { op: 'press', key: 'Enter' }]
    });
    assert.equal(result.outcome, 'partial');
    assert.deepEqual(result.steps.map(step => step.status), ['completed', 'not_run']);
    assert.match(result.transition_error, /attributed|ownership could not be verified/);
    assert.equal(calls.some(command => command[0] === 'press' || command[1] === 'B'), false);
  }
});

test('execute fails closed after a click opens multiple targets without relabeling the click', async () => {
  const calls = [];
  const opener = { active: true, tabId: 't1', targetId: 'OPENER', title: 'Opener', url: 'https://example.test/' };
  const runner = {
    async batch(target, commands, options) {
      calls.push({ target, commands, options });
      if (commands.length === 2 && commands[0][0] === 'click') {
        return {
          exitCode: 0,
          items: [
            { success: true, result: { clicked: '@e1' } },
            { success: true, result: { text: 'should not have run' } }
          ]
        };
      }
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        const afterClick = calls.some(call => call.commands.length === 1 && call.commands[0][0] === 'click');
        return {
          exitCode: 0,
          items: [{ success: true, result: { tabs: afterClick
            ? [opener,
                { active: false, tabId: 't2', targetId: 'POPUP-1', title: 'Popup 1', url: 'https://example.test/1' },
                { active: false, tabId: 't3', targetId: 'POPUP-2', title: 'Popup 2', url: 'https://example.test/2' }]
            : [opener] } }]
        };
      }
      if (commands.length === 1 && commands[0][0] === 'click') {
        return { exitCode: 0, items: [{ success: true, result: { clicked: '@e1' } }] };
      }
      throw new Error(`unexpected commands: ${JSON.stringify(commands)}`);
    }
  };
  const browser = new FastBrowser({ runner });
  const result = await browser.execute({
    browser_target: 'windows',
    tab: 'OPENER',
    final_state: 'none',
    actions: [
      { op: 'click', target: 'e1' },
      { op: 'wait', text: 'Popup Ready' }
    ]
  });

  assert.equal(result.outcome, 'partial');
  assert.deepEqual(result.steps.map(step => step.status), ['completed', 'not_run']);
  assert.match(result.transition_error, /multiple new tabs/i);
  assert.equal(calls.some(call => call.commands[0]?.[0] === 'wait'), false);
  assert.equal(calls.some(call => call.commands[0]?.[0] === 'tab' && String(call.commands[0][1] ?? '').startsWith('POPUP-')), false);
});

test('uncertain mutating failures are never reported as safe failures', async () => {
  const runner = {
    async batch(_target, commands) {
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        return {
          exitCode: 0,
          items: [{ success: true, result: { tabs: [{ active: true, tabId: 't1', targetId: 'TARGET-STABLE-ABC' }] } }]
        };
      }
      return { exitCode: 1, items: [{ success: false, uncertain: true, error: 'click result lost after dispatch' }] };
    }
  };
  const browser = new FastBrowser({ runner });
  const result = await browser.execute({
    browser_target: 'windows',
    tab: 'TARGET-STABLE-ABC',
    final_state: 'none',
    actions: [{ op: 'click', target: '7_2' }]
  });
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.steps[0].status, 'unknown');
});

test('observe over MCP without browser_target routes to the configured default target', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-default-target-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const tab = { active: true, tabId: 't1', targetId: 'TARGET-1', title: 'Blank', url: 'about:blank' };
  for (const defaultTarget of ['windows', 'linux']) {
    const targets = [];
    const runner = {
      async batch(target, commands) {
        targets.push(target);
        const items = commands.map(command => {
          if (command[0] === 'snapshot') return { success: true, result: { origin: 'about:blank', snapshot: '', refs: {} } };
          if (command[0] === 'tab' && command[1] === 'list') return { success: true, result: { tabs: [tab] } };
          return { success: true, result: { tabId: tab.tabId, targetId: tab.targetId } };
        });
        return { exitCode: 0, items };
      }
    };
    const server = createBrowserFastServer({ browser: new FastBrowser({ runner, memoryRoot: root, defaultTarget }) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'browser-fast-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({ name: 'observe', arguments: {} });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      assert.equal(result.structuredContent.browser_target, defaultTarget);
      assert.equal(result.structuredContent.active_tab, 'TARGET-1');
      assert.ok(targets.length > 0);
      assert.ok(targets.every(target => target === defaultTarget), `runner targets: ${targets.join(',')}`);
    } finally {
      await client.close();
      await server.close();
    }
  }
});

test('default browser target is windows only on WSL hosts unless overridden', () => {
  const linuxKernel = () => '6.8.0-1012-oracle';
  const wslKernel = () => '6.18.40.1-microsoft-standard-WSL2';
  assert.equal(defaultBrowserTarget({ env: {}, readOsRelease: linuxKernel }), 'linux');
  assert.equal(defaultBrowserTarget({ env: {}, readOsRelease: wslKernel }), 'windows');
  assert.equal(defaultBrowserTarget({ env: { WSL_DISTRO_NAME: 'Ubuntu' }, readOsRelease: linuxKernel }), 'windows');
  assert.equal(defaultBrowserTarget({ env: { MCP_BROWSER_DEFAULT_TARGET: 'linux' }, readOsRelease: wslKernel }), 'linux');
  assert.throws(
    () => defaultBrowserTarget({ env: { MCP_BROWSER_DEFAULT_TARGET: 'mac' }, readOsRelease: linuxKernel }),
    /INVALID_BROWSER_TARGET/,
  );
});

test('a stale DevToolsActivePort reads as no browser instead of a live endpoint', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloak-endpoint-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const userDataDir = path.join(root, 'x-main');
  await fs.mkdir(userDataDir, { recursive: true });

  // Reserve a loopback port, then release it, so the file names a port that refuses.
  const reserve = net.createServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  await fs.writeFile(path.join(userDataDir, 'DevToolsActivePort'), `${port}\n/devtools/browser/stale\n`);

  assert.equal(await readCloakBrowserEndpoint(userDataDir, { allowMissing: true }), null);

  // No file at all is the same answer, and a non-missing caller still gets a hard error.
  await fs.rm(path.join(userDataDir, 'DevToolsActivePort'));
  assert.equal(await readCloakBrowserEndpoint(userDataDir, { allowMissing: true }), null);
  await assert.rejects(readCloakBrowserEndpoint(userDataDir), /ENOENT/);
});

test('managed CloakBrowser config validates proxy and geoip fields and launch forwards them with --test-type', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloak-proxy-config-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const configFile = path.join(root, 'browser-fast.json');

  await fs.writeFile(configFile, JSON.stringify({
    version: 2,
    linux: { browser: 'cloakbrowser', profile: 'x-main' },
    cloakbrowser: {
      profiles: {
        'x-main': {
          headless: false,
          humanize: true,
          proxy: 'socks5://user:pass@127.0.0.1:1080',
          geoip: true
        },
        work: {
          proxy: { server: 'http://proxy.local:8080', bypass: '.local', username: 'u', password: 'p' }
        }
      }
    }
  }));

  const resolvedMain = await resolveLinuxBrowserBackend({ configFile });
  assert.equal(resolvedMain.profile.proxy, 'socks5://user:pass@127.0.0.1:1080');
  assert.equal(resolvedMain.profile.geoip, true);

  const resolvedWork = await resolveLinuxBrowserBackend({ configFile, browser: 'cloakbrowser', profile: 'work' });
  assert.deepEqual(resolvedWork.profile.proxy, {
    server: 'http://proxy.local:8080',
    bypass: '.local',
    username: 'u',
    password: 'p'
  });

  await fs.writeFile(configFile, JSON.stringify({
    version: 2,
    linux: { browser: 'cloakbrowser', profile: 'bad' },
    cloakbrowser: { profiles: { bad: { proxy: { bypass: '.local' } } } }
  }));
  await assert.rejects(resolveLinuxBrowserBackend({ configFile }), /BROWSER_FAST_CONFIG_INVALID/);

  let captured;
  const runtime = new ManagedCloakBrowserRuntime({
    stateRoot: root,
    launch: async options => {
      captured = options;
      const err = new Error('captured');
      err.code = 'TEST_CAPTURE_COMPLETE';
      throw err;
    }
  });
  await assert.rejects(runtime.ensure(resolvedMain), error => error?.code === 'TEST_CAPTURE_COMPLETE');
  assert.equal(captured.proxy, 'socks5://user:pass@127.0.0.1:1080');
  assert.equal(captured.geoip, true);
  assert.equal(captured.args.includes('--test-type'), true);
});

test('non-CDP Linux Chrome keeps one session name across tab listing and selection', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-linux-chrome-session-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const sessions = [];
  const runner = new AgentBrowserRunner({
    linuxBackendResolve: async () => ({ browser: 'chrome', profileName: 'dev', session: 'mcp-browser-fast-linux-chrome-dev' }),
    processRunner: async (_cmd, args, opts = {}) => {
      const idx = args.indexOf('--session');
      sessions.push(args[idx + 1]);
      const cmds = JSON.parse(opts.input);
      const items = cmds.map(c => {
        if (c[0] === 'tab' && c[1] === 'list') return { success: true, result: { tabs: [{ targetId: 'TAB-1', active: true, url: 'about:blank' }] } };
        if (c[0] === 'snapshot') return { success: true, result: { origin: 'about:blank', snapshot: '', refs: {} } };
        return { success: true, result: { targetId: 'TAB-1' } };
      });
      return { code: 0, stdout: JSON.stringify(items), stderr: '' };
    }
  });
  const browser = new FastBrowser({ runner, memoryRoot: root, defaultTarget: 'linux' });
  const observed = await browser.observe({ browser_target: 'linux', browser_backend: 'chrome', browser_profile: 'dev' });
  assert.equal(observed.active_tab, 'TAB-1');
  assert.ok(sessions.length >= 2);
  assert.ok(sessions.every(s => s === 'mcp-browser-fast-linux-chrome-dev'), `sessions: ${sessions.join(',')}`);
});

test('browser-fast inspect runs compact diagnostics on the pinned tab', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-inspect-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const dispatched = [];
  const browser = new FastBrowser({
    memoryRoot: root,
    defaultTarget: 'linux',
    runner: {
      async resolveSelection(target, sel) { return { browserBackend: sel.browserBackend ?? 'cloakbrowser', browserProfile: sel.browserProfile ?? 'x-main' }; },
      async batch(_target, commands, opts) {
        dispatched.push({ commands, opts });
        return {
          exitCode: 0,
          browserBackend: opts.browserBackend,
          browserProfile: opts.browserProfile,
          items: commands.map(cmd => ({ success: true, result: { cmd } }))
        };
      }
    }
  });

  const con = await browser.inspect({ tab: 'TAB-1', kind: 'console', clear: true });
  assert.equal(con.kind, 'console');
  assert.deepEqual(dispatched.at(-1).commands, [['console', '--clear']]);

  await browser.inspect({ tab: 'TAB-1', kind: 'network', filter: 'api' });
  assert.deepEqual(dispatched.at(-1).commands, [['network', 'requests', '--filter', 'api']]);

  await browser.inspect({ tab: 'TAB-1', kind: 'eval', expression: 'document.title' });
  assert.deepEqual(dispatched.at(-1).commands, [['eval', 'document.title']]);

  const shotRes = await browser.inspect({ tab: 'TAB-1', kind: 'screenshot', full_page: true, annotate: true, path: '/tmp/test-shot.png' });
  assert.equal(shotRes.path, '/tmp/test-shot.png');
  assert.deepEqual(dispatched.at(-1).commands, [['screenshot', '/tmp/test-shot.png', '--full', '--annotate']]);

  await assert.rejects(browser.inspect({ tab: 'TAB-1', kind: 'unknown' }), /unsupported inspect kind/);
  await assert.rejects(browser.inspect({ tab: 'TAB-1', kind: 'eval' }), /expression must be a non-empty string/);
});

test('loadOwnerBrowserEnv loads whitelisted gui.env keys without overriding explicit env', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-owner-env-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const ownerDir = path.join(root, '.config', 'mcp-dev-bridge', 'owner');
  await fs.mkdir(ownerDir, { recursive: true });
  await fs.writeFile(path.join(ownerDir, 'gui.env'), [
    '# owner defaults',
    'GALLIUM_DRIVER=d3d12',
    'MCP_BROWSER_DEFAULT_TARGET="linux"',
    'AGENT_BROWSER_PROFILE=Default',
    'AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome',
    'UNALLOWED_SECRET=ignore-me'
  ].join('\n'));

  const fastEnv = loadOwnerBrowserEnv({
    env: { HOME: root, GALLIUM_DRIVER: 'llvmpipe' },
    allowedKeys: OWNER_BROWSER_FAST_ENV_KEYS
  });
  assert.equal(fastEnv.MCP_BROWSER_DEFAULT_TARGET, 'linux');
  assert.equal(fastEnv.GALLIUM_DRIVER, 'llvmpipe');
  assert.equal(fastEnv.AGENT_BROWSER_PROFILE, 'Default');
  assert.equal(fastEnv.AGENT_BROWSER_EXECUTABLE_PATH, '/usr/bin/google-chrome');
  assert.equal(fastEnv.UNALLOWED_SECRET, undefined);

  const devtoolsEnv = loadOwnerBrowserEnv({
    env: { HOME: root },
    allowedKeys: OWNER_BROWSER_ENV_KEYS
  });
  assert.equal(devtoolsEnv.MCP_BROWSER_DEFAULT_TARGET, 'linux');
  assert.equal(devtoolsEnv.GALLIUM_DRIVER, 'd3d12');
  assert.equal(devtoolsEnv.AGENT_BROWSER_PROFILE, undefined);

  const missingEnv = loadOwnerBrowserEnv({
    env: { HOME: path.join(root, 'empty-home') },
    allowedKeys: OWNER_BROWSER_FAST_ENV_KEYS
  });
  assert.equal(missingEnv.MCP_BROWSER_DEFAULT_TARGET, undefined);
});

test('undefined CloakBrowser profile error lists defined profiles and remediation options', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloak-undefined-profile-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const configFile = path.join(root, 'browser-fast.json');
  await fs.writeFile(configFile, JSON.stringify({
    version: 2,
    linux: { browser: 'cloakbrowser', profile: 'x-main' },
    cloakbrowser: {
      profiles: {
        'x-main': { headless: false },
        'aistudio-carbon': { headless: false }
      }
    }
  }));

  await assert.rejects(
    resolveLinuxBrowserBackend({ configFile, browser: 'cloakbrowser', profile: 'au-signup' }),
    error => {
      assert.equal(error.code, 'BROWSER_FAST_CONFIG_INVALID');
      assert.match(error.message, /cloakbrowser profile is not defined: au-signup/);
      assert.match(error.message, /x-main, aistudio-carbon/);
      assert.match(error.message, /wh-browser profile add au-signup/);
      assert.match(error.message, /browser_backend: "chrome"/);
      return true;
    }
  );
});

test('Windows Agent Browser runtime finds agent-browser.exe under npm-installed package bin', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-win-npm-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const helperSource = path.join(root, 'windows-runner-source.cjs');
  await fs.writeFile(helperSource, 'helper');
  let npmCalls = 0;
  const runtimeDir = path.join(root, 'mcp-dev-bridge', 'agent-browser', AGENT_BROWSER_VERSION);
  const binDir = path.join(runtimeDir, 'node_modules', '@agent-browser', 'cli-win32-x64-msvc', 'bin');

  const runner = new AgentBrowserRunner({
    windowsSource: path.join(root, 'nonexistent.exe'),
    windowsRunnerSource: helperSource,
    processRunner: async (cmd, args) => {
      assert.equal(cmd, '/mnt/c/Windows/System32/cmd.exe');
      assert.equal(args.includes(`@agent-browser/cli-win32-x64-msvc@${AGENT_BROWSER_VERSION}`), true);
      npmCalls += 1;
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(path.join(binDir, 'agent-browser.exe'), 'win32-exe-043');
      return { code: 0, stdout: '', stderr: '' };
    }
  });

  const resolved = await runner.windowsAgentRuntime({
    localAppData: root,
    windowsLocalAppData: 'C:\\Users\\Hamza\\AppData\\Local',
    nodeExecutable: '/mnt/c/Program Files/nodejs/node.exe'
  });
  assert.equal(npmCalls, 1);
  assert.equal(await fs.readFile(resolved.executable, 'utf8'), 'win32-exe-043');
});

test('TAB_CONTEXT_MISMATCH distinguishes still-open unfocused tabs from closed tabs', async () => {
  const runner = new AgentBrowserRunner({
    linuxBackendResolve: async () => ({ browser: 'chrome', session: 'mcp-browser-fast-linux' }),
    processRunner: async () => ({
      code: 0,
      stdout: JSON.stringify([{
        success: true,
        result: {
          tabs: [
            { active: true, targetId: 'TAB-ACTIVE', url: 'https://example.test/a' },
            { active: false, targetId: 'TAB-BG', url: 'https://example.test/b' }
          ]
        }
      }]),
      stderr: ''
    })
  });

  const unfocused = await runner.batch('linux', [['click', '@e1']], { tab: 'TAB-BG' });
  assert.match(unfocused.contextError, /TAB_CONTEXT_MISMATCH/);
  assert.match(unfocused.contextError, /still open but not active/);
  assert.match(unfocused.contextError, /observe\(\{ tab: "TAB-BG" \}\)/);

  const closed = await runner.batch('linux', [['click', '@e1']], { tab: 'TAB-GONE' });
  assert.match(closed.contextError, /TAB_CONTEXT_MISMATCH/);
  assert.match(closed.contextError, /no longer open/);
  assert.match(closed.contextError, /observe\(\) without tab/);

  // FastBrowser.inspect preserves distinct sanitized codes for inactive tab, closed tab, and Windows interop failure.
  const browser = new FastBrowser({ runner, defaultTarget: 'linux' });
  await assert.rejects(
    browser.inspect({ tab: 'TAB-BG', kind: 'console' }),
    error => error?.code === 'TAB_CONTEXT_MISMATCH'
  );
  await assert.rejects(
    browser.inspect({ tab: 'TAB-GONE', kind: 'console' }),
    error => error?.code === 'BROWSER_FAST_TAB_NOT_FOUND'
  );

  const interopRunner = new AgentBrowserRunner({
    linuxBackendResolve: async () => ({ browser: 'chrome', session: 'mcp-browser-fast-linux' }),
    processRunner: async () => {
      const err = new Error('WINDOWS_INTEROP_FAILED: WSL-to-Windows interop failed while invoking Windows host process');
      err.code = 'WINDOWS_INTEROP_FAILED';
      throw err;
    }
  });
  const interopBrowser = new FastBrowser({ runner: interopRunner, defaultTarget: 'linux' });
  await assert.rejects(
    interopBrowser.inspect({ tab: 'TAB-BG', kind: 'console' }),
    error => error?.code === 'WINDOWS_INTEROP_FAILED'
  );
});

test('FastBrowser binds observed tabs across execute, inspect, observe, tab_new, tab_close, and rejects conflicting selectors', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-tab-binding-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const seen = [];
  const runner = {
    async resolveSelection(target, sel) {
      return {
        browserBackend: sel.browserBackend ?? (target === 'windows' ? 'chrome' : 'cloakbrowser'),
        browserProfile: sel.browserProfile ?? (target === 'linux' && (sel.browserBackend ?? 'cloakbrowser') === 'cloakbrowser' ? 'x-main' : undefined)
      };
    },
    async batch(target, commands, opts) {
      seen.push({ target, commands, opts });
      const items = commands.map(cmd => {
        if (cmd[0] === 'tab' && cmd[1] === 'list') {
          return {
            success: true,
            result: {
              tabs: [
                { active: true, targetId: opts.sessionTab ?? 'CHROME-TAB-1', url: 'https://example.test/1' },
                { active: false, targetId: 'CHROME-TAB-2', url: 'https://example.test/2' }
              ]
            }
          };
        }
        if (cmd[0] === 'tab' && cmd[1] === 'new') {
          return { success: true, result: { targetId: 'CHROME-TAB-3' } };
        }
        if (cmd[0] === 'snapshot') {
          return { success: true, result: { origin: 'https://example.test/1', snapshot: '- button "Go" [ref=e1]', refs: {} } };
        }
        return { success: true, result: { ok: true } };
      });
      return {
        exitCode: 0,
        browserBackend: opts.browserBackend,
        browserProfile: opts.browserProfile ?? null,
        items
      };
    }
  };

  // Deliberately default to windows so inherited linux/chrome bindings are proven to override defaultTarget.
  const browser = new FastBrowser({ runner, memoryRoot: root, defaultTarget: 'windows' });
  const obs = await browser.observe({ browser_target: 'linux', browser_backend: 'chrome' });
  assert.equal(obs.active_tab, 'CHROME-TAB-1');
  assert.equal(obs.browser_target, 'linux');
  assert.equal(obs.browser_backend, 'chrome');

  // Execute omitting browser_target and browser_backend inherits linux/chrome.
  const execRes = await browser.execute({
    tab: 'CHROME-TAB-1',
    actions: [{ op: 'tab_new', url: 'https://example.test/3' }],
    final_state: 'none'
  });
  assert.equal(execRes.outcome, 'completed');
  assert.equal(execRes.browser_target, 'linux');
  assert.equal(execRes.browser_backend, 'chrome');
  assert.equal(seen.at(-1).target, 'linux');
  assert.equal(seen.at(-1).opts.browserBackend, 'chrome');

  // Newly created tab from tab_new (even with final_state: none) is also bound.
  const inspectNew = await browser.inspect({ tab: 'CHROME-TAB-3', kind: 'eval', expression: '1+1' });
  assert.equal(inspectNew.browser_target, 'linux');
  assert.equal(inspectNew.browser_backend, 'chrome');

  // Secondary tab seen in observe.tabs[] is also bound with partial selector support.
  const inspectOther = await browser.inspect({ tab: 'CHROME-TAB-2', browser_target: 'linux', kind: 'console' });
  assert.equal(inspectOther.browser_target, 'linux');
  assert.equal(inspectOther.browser_backend, 'chrome');

  // Conflicting backend or target fails fast without dispatching to runner.
  const callsBeforeConflict = seen.length;
  await assert.rejects(
    browser.execute({ tab: 'CHROME-TAB-1', browser_backend: 'cloakbrowser', actions: [{ op: 'reload' }], final_state: 'none' }),
    error => error.code === 'TAB_BINDING_MISMATCH' && /browser_backend="cloakbrowser"/.test(error.message)
  );
  await assert.rejects(
    browser.inspect({ tab: 'CHROME-TAB-1', browser_target: 'windows', kind: 'console' }),
    error => error.code === 'TAB_BINDING_MISMATCH' && /browser_target="windows"/.test(error.message)
  );
  assert.equal(seen.length, callsBeforeConflict);

  // Closing a tab evicts its binding.
  await browser.execute({ tab: 'CHROME-TAB-3', actions: [{ op: 'tab_close', tab: 'CHROME-TAB-3' }], final_state: 'none' });
  assert.equal(browser.tabBindings.get('CHROME-TAB-3'), undefined);
});

test('createBrowserFastServer advertises resolved defaultTarget in observe schema', async t => {
  const browser = {
    defaultTarget: 'linux',
    async observe() { return { snapshot: '', refs: {}, tabs: [] }; },
    async execute() { return { outcome: 'completed', steps: [] }; },
    async inspect() { return { kind: 'console', result: [] }; }
  };
  const server = createBrowserFastServer({ browser });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'browser-fast-default-schema-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  assert.match(tools[0].inputSchema.properties.browser_target.description, /currently "linux"/);
  assert.match(tools[1].inputSchema.properties.browser_target.description, /inherited automatically/i);
});

test('prepareObservation rejects dead tab without polluting claims and reuses idle chrome://newtab/ blank tabs', async () => {
  let clock = 0;
  const targets = [{ targetId: 'TARGET-NEWTAB', url: 'chrome://newtab/' }];
  const { runner, created } = idleAllocationRunner({ targets, now: () => clock });

  const first = await runner.prepareObservation('linux');
  assert.equal(first.tab, 'TARGET-NEWTAB');
  clock = 11 * 60 * 1000;
  const second = await runner.prepareObservation('linux');
  assert.equal(second.tab, 'TARGET-NEWTAB');
  assert.equal(created(), 0);

  await assert.rejects(
    runner.prepareObservation('linux', { tab: 'TARGET-DEAD' }),
    error => error.code === 'BROWSER_FAST_TAB_NOT_FOUND' && /no longer open/.test(error.message)
  );
  assert.equal(runner.cloakbrowserClaims.get('x-main')?.has('TARGET-DEAD'), false);
});

test('execute claims click-followed popups on their own sessionTab and releases closed tabs', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-popup-claim-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const claimed = [];
  const released = [];
  const batchOpts = [];
  let clicked = false;
  const runner = {
    async resolveSelection(_target, sel) {
      return { browserBackend: sel.browserBackend ?? 'cloakbrowser', browserProfile: sel.browserProfile ?? 'x-main' };
    },
    claimTab(target, info) { claimed.push({ target, ...info }); },
    releaseTab(target, info) { released.push({ target, ...info }); },
    async tabOpener(_target, tab) { return tab === 'POPUP-1' ? 'OPENER-1' : undefined; },
    async batch(_target, commands, opts) {
      batchOpts.push({ commands, sessionTab: opts.sessionTab });
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'list') {
        const tabs = clicked
          ? [{ active: opts.sessionTab !== 'POPUP-1', targetId: 'OPENER-1' }, { active: opts.sessionTab === 'POPUP-1', targetId: 'POPUP-1' }]
          : [{ active: true, targetId: 'OPENER-1' }];
        return { exitCode: 0, browserBackend: 'cloakbrowser', browserProfile: 'x-main', items: [{ success: true, result: { tabs } }] };
      }
      if (commands.length === 1 && commands[0][0] === 'click') {
        clicked = true;
        return { exitCode: 0, browserBackend: 'cloakbrowser', browserProfile: 'x-main', items: [{ success: true, result: { clicked: '@e1' } }] };
      }
      if (commands.length === 1 && commands[0][0] === 'tab' && commands[0][1] === 'POPUP-1') {
        return { exitCode: 0, browserBackend: 'cloakbrowser', browserProfile: 'x-main', items: [{ success: true, result: { targetId: 'POPUP-1' } }] };
      }
      return {
        exitCode: 0,
        browserBackend: 'cloakbrowser',
        browserProfile: 'x-main',
        items: commands.map(() => ({ success: true, result: {} }))
      };
    }
  };

  const browser = new FastBrowser({ runner, memoryRoot: root, defaultTarget: 'linux' });
  const res = await browser.execute({
    tab: 'OPENER-1',
    actions: [{ op: 'click', target: 'e1' }, { op: 'press', key: 'Enter' }],
    final_state: 'none'
  });
  assert.equal(res.outcome, 'completed');
  assert.deepEqual(claimed, [{ target: 'linux', browserBackend: 'cloakbrowser', browserProfile: 'x-main', tab: 'POPUP-1' }]);
  const selectPopupCall = batchOpts.find(c => c.commands[0]?.[0] === 'tab' && c.commands[0]?.[1] === 'POPUP-1');
  const pressCall = batchOpts.find(c => c.commands[0]?.[0] === 'press');
  assert.equal(selectPopupCall.sessionTab, 'POPUP-1');
  assert.equal(pressCall.sessionTab, 'POPUP-1');

  await browser.execute({
    tab: 'POPUP-1',
    actions: [{ op: 'tab_close', tab: 'POPUP-1' }],
    final_state: 'none'
  });
  assert.deepEqual(released, [{ target: 'linux', browserBackend: 'cloakbrowser', browserProfile: 'x-main', tab: 'POPUP-1' }]);
});

test('Windows probes recover empty-stdout vsock failures without replaying eval', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-vsock-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const helper = path.join(dir, 'probe.cjs');
  await fs.writeFile(helper, `
    const fs = require('node:fs');
    const marker = __filename + process.argv[2];
    if (process.argv[2] === "watch") {
      console.log(JSON.stringify({ok:false,message:"document changed during observation"}));
      process.exit(0);
    }
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, '');
      console.error('WSL ERROR: UtilAcceptVsock: accept4 failed 110');
      process.exit(1);
    }
    console.log(JSON.stringify({ok:true,result:{ready:true}}));
  `);
  const runner = new AgentBrowserRunner();
  const selection = { browserBackend:'cloakbrowser', browserProfile:'test' };
  runner.windowsEndpoints.set(JSON.stringify(Object.values(selection)), {
    browserUrl:'http://localhost', nodeExecutable:process.execPath, windowsPageWatchHelper:helper
  });
  assert.deepEqual(await runner.windowsReadOnlyProbe(selection, 'health'), {ready:true});
  await assert.rejects(runner.windowsReadOnlyProbe(selection, 'eval'), {code:'WINDOWS_INTEROP_FAILED'});
  await assert.rejects(runner.windowsReadOnlyProbe(selection, 'watch'), {code:'BROWSER_FAST_DOCUMENT_CHANGED'});
});

test('inspect vitals sends no global flag inside the batch', async () => {
  let sent;
  const browser = new FastBrowser({
    runner: {
      async batch(_target, commands) {
        sent = commands;
        return { items: [{ success: true, result: { fcp: 112 } }] };
      }
    }
  });
  const result = await browser.inspect({ browser_target: 'linux', browser_backend: 'chrome', tab: 'TAB', kind: 'vitals' });
  // Agent Browser rejects --json here; the outer batch call already requests JSON.
  assert.deepEqual(sent, [['vitals']]);
  assert.equal(result.result.fcp, 112);
});

test('CloakBrowser without a profile uses x-main unless it is the configured browser', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-fast-cloak-default-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const configFile = path.join(root, 'browser-fast.json');
  const resolved = async (linux, profiles = { 'x-main': {}, work: {} }) => {
    await fs.writeFile(configFile, JSON.stringify({ version: 2, linux, cloakbrowser: { profiles } }));
    return (await resolveLinuxBrowserBackend({ configFile, browser: 'cloakbrowser' })).profileName;
  };
  assert.equal(await resolved({ browser: 'patchright', profile: 'default' }), 'x-main');
  assert.equal(await resolved({ browser: 'cloakbrowser', profile: 'work' }), 'work');
  assert.equal(await resolved({ browser: 'patchright' }, { work: {} }), 'work'); // The only profile.
  await assert.rejects(resolved({ browser: 'patchright' }, { a: {}, b: {} }), { code: 'BROWSER_FAST_CONFIG_INVALID' });
});

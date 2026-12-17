import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

test('CLI honors WH_BROWSER_NODE even when node is on PATH', () => {
  const bin = fileURLToPath(new URL('../../bin/wh-browser', import.meta.url));
  const result = spawnSync(bin, ['status'], {
    env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', WH_BROWSER_NODE: '/bin/echo', HOME: '/nonexistent', XDG_RUNTIME_DIR: '/nonexistent' },
    encoding: 'utf8'
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /scripts\/wh-browser\.cjs status\n$/);
});

function launcher(t) {
  const home = mkdtempSync(join(tmpdir(), 'wh-entry-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'wh-browser');
  symlinkSync(new URL('../../bin/wh-browser', import.meta.url), bin);
  const browse = join(home, 'browse');
  writeFileSync(browse, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  return (args, input = '') => execFileSync(bin, args, {
    cwd: home, input, encoding: 'utf8', timeout: 5000, stdio: 'pipe',
    env: {
      PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: home,
      XDG_RUNTIME_DIR: home, XDG_STATE_HOME: home, WH_BROWSE_BIN: browse
    }
  });
}

test('a linked launcher forwards CLI arguments intact from another directory', t => {
  const run = launcher(t);
  const args = '{"selector":"a b"}';
  assert.equal(run(['daily', 'snapshot', args]), 'snapshot\n--json\n' + args + '\n');
});

for (const [tier, name] of [['fast', 'browser-fast'], ['devtools', 'browser']]) {
  test('MCP initializes the ' + tier + ' provider over stdio', t => {
    const request = {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    };
    const reply = JSON.parse(launcher(t)(['mcp', tier], JSON.stringify(request) + '\n'));
    assert.equal(reply.id, request.id);
    assert.equal(reply.result.serverInfo.name, name);
  });
}

test('Daily MCP delegates to browse mcp', t => {
  assert.equal(launcher(t)(['mcp', 'daily']), 'mcp\n');
});

test('invalid MCP arguments fail on stderr without starting a provider', t => {
  const run = launcher(t);
  for (const args of [[], ['unknown'], ['fast', 'extra']]) {
    assert.throws(() => run(['mcp', ...args]), {
      status: 2, stdout: '', stderr: /^usage: wh-browser mcp /
    });
  }
});

for (const [tier, label] of [['fast', 'browser-fast'], ['devtools', 'browser']]) {
  test(tier + ' keeps malformed MCP diagnostics on stderr', () => {
    const bin = fileURLToPath(new URL('../../bin/wh-browser', import.meta.url));
    const child = spawnSync(bin, ['mcp', tier], {
      input: '{"invalid_envelope":true}\n', encoding: 'utf8', timeout: 5000
    });
    assert.equal(child.status, 0);
    assert.equal(child.stdout, '');
    assert.match(child.stderr.trim(), new RegExp('^' + label + ': stdio error: .+$'));
  });
}

test('Fast and DevTools retain the qualified MCP and browser dependencies', async () => {
  for (const provider of ['browser-fast', 'browser']) {
    const { default: { dependencies } } = await import('../../providers/' + provider + '/package.json', {
      with: { type: 'json' }
    });
    assert.equal(dependencies['@modelcontextprotocol/client'], '2.4.0');
    assert.equal(dependencies['@modelcontextprotocol/server'], '2.4.0');
    assert.equal(dependencies.zod, '4.4.3');
    if (provider === 'browser-fast') assert.equal(dependencies['agent-browser'], '0.45.0');
  }
});

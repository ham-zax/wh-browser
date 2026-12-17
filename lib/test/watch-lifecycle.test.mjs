import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../bin/wh-browser', import.meta.url));

async function until(predicate) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail('missing daemon lifecycle event');
}

for (const stuck of [false, true]) {
  test(stuck ? 'stop bounds a stuck provider and reports forced shutdown' :
    'stop keeps the socket until the provider finishes cleanup', async t => {
    const root = await mkdtemp(join(tmpdir(), 'wh-stop-'));
    const env = { PATH: process.env.PATH, HOME: root, WH_PROVIDERS: root, XDG_RUNTIME_DIR: root };
    const socket = join(root, 'wh-browser/fast.sock');
    const closing = join(root, 'closing');
    await mkdir(join(root, 'browser-fast'));
    await writeFile(join(root, 'browser-fast/server.mjs'), `
      import { createInterface } from 'node:readline';
      import { writeFileSync } from 'node:fs';
      process.on('SIGTERM', () => writeFileSync(process.env.HOME+'/closing', String(process.pid)));
      process.on('SIGUSR1', () => process.exit(0));
      setTimeout(() => process.exit(2), 15000);
      for await (const line of createInterface({input:process.stdin})) {
        const {id} = JSON.parse(line);
        if (id) console.log(JSON.stringify({id, result:{tools:[]}}));
      }
    `);
    let pid;
    t.after(async () => {
      if (pid) try { process.kill(pid, 'SIGKILL'); } catch {}
      await rm(root, {recursive:true, force:true});
    });
    assert.equal((await once(spawn(cli, ['fast','tools'], {env}), 'exit'))[0], 0);
    const stop = spawn(cli, ['fast','stop'], {env, timeout:10000});
    const finished = once(stop, 'exit');
    await until(async () => (pid = Number(await readFile(closing, 'utf8').catch(() => ''))));
    await access(socket);
    assert.equal(stop.exitCode, null);
    if (!stuck) process.kill(pid, 'SIGUSR1');
    assert.equal((await finished)[0], stuck ? 1 : 0);
    assert.throws(() => process.kill(pid, 0), {code:'ESRCH'});
    pid = null;
    await assert.rejects(access(socket), {code:'ENOENT'});
  });
}

test('parked CLI and MCP requests keep Fast alive, cancel independently and allow idle exit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wh-life-'));
  const env = { PATH: process.env.PATH, HOME: root, WH_PROVIDERS: root,
    XDG_RUNTIME_DIR: root, WH_BROWSER_IDLE_MS: '400' };
  const journal = join(root, 'events');
  const socket = join(root, 'wh-browser/fast.sock');
  const events = async () => (await readFile(journal, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  const running = () => access(socket).then(() => true, () => false);
  await mkdir(join(root, 'browser-fast'));
  await writeFile(journal, '');
  await writeFile(join(root, 'browser-fast/server.mjs'), `
    import { createInterface } from 'node:readline';
    import { appendFileSync } from 'node:fs';
    for await (const line of createInterface({input:process.stdin})) {
      const m = JSON.parse(line);
      if (m.method === 'initialize') console.log(JSON.stringify({id:m.id, result:{}}));
      else if (m.method !== 'notifications/initialized') appendFileSync(process.env.HOME+'/events',line+'\\n');
    }
  `);
  const client = spawn(cli, ['fast', 'watch', '{"tab":"a","selector":"#one"}'], { env });
  const proxy = spawn(cli, ['mcp', 'fast'], { env });
  t.after(async () => {
    client.kill(); proxy.kill();
    if (await running()) await once(spawn(cli, ['fast','stop'], {env}), 'exit');
    await rm(root, { recursive: true, force: true });
  });
  await until(async () => (await events()).length === 1);
  const send = msg => proxy.stdin.write(JSON.stringify({jsonrpc:'2.0', ...msg})+'\n');
  send({id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}}});
  await once(proxy.stdout, 'data');
  send({method:'notifications/initialized'});
  send({id:42,method:'tools/call',params:{name:'watch',arguments:{tab:'a',selector:'#two'}}});
  await until(async () => (await events()).length === 2);
  const [first, second] = await events();
  assert.notEqual(first.id, second.id);
  send({method:'notifications/cancelled',params:{requestId:42,reason:'test'}});
  await until(async () => (await events()).length === 3);
  await delay(650);
  assert.equal(await running(), true);
  client.kill('SIGINT');
  await until(async () => (await events()).length === 4);
  const cancellations = (await events()).slice(2);
  assert.deepEqual(cancellations.map(m => [m.method,m.params.requestId]),
    [second,first].map(m => ['notifications/cancelled',m.id]));
  await until(async () => !(await running()));

  send({id:43,method:'tools/call',params:{name:'watch',arguments:{tab:'a',selector:'#three'}}});
  await until(async () => (await events()).length === 5);
  proxy.stdin.end();
  await until(async () => (await events()).length === 6);
  const [, , , , third, disconnected] = await events();
  assert.equal(disconnected.method, 'notifications/cancelled');
  assert.equal(disconnected.params.requestId, third.id);
  await until(async () => !(await running()));
});

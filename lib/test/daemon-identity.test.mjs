import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../bin/wh-browser', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url)).slice(0, -1);

test('legacy, foreign and incompatible daemons receive no tool or shutdown requests', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wh-mismatch-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'wh-browser'));
  const methods = [];
  let identity;
  const server = createServer(c => {
    c.once('data', chunk => {
      methods.push(JSON.parse(chunk).method);
      c.end(JSON.stringify({ ok: true, ...identity }) + '\n');
    });
  });
  server.listen(join(home, 'wh-browser', 'fast.sock'));
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { HOME: home, XDG_RUNTIME_DIR: home, PATH: process.env.PATH };
  for (identity of [{}, { root: '/other', version: 1 }, { root, version: 0 }]) {
    for (const cmd of ['tools', 'stop']) {
      await assert.rejects(promisify(execFile)(cli, ['fast', cmd], { env, timeout: 4000 }),
        { stderr: /daemon mismatch/ });
    }
  }
  assert.deepEqual(methods, Array(6).fill('ping'));
  identity = { root, version: 1 };
  await assert.rejects(promisify(execFile)(cli, ['status'], { env, timeout: 4000 }), {
    code: 1, stdout: /fast: .*daemon mismatch.*\ndevtools: stopped\ndaily: /
  });
});

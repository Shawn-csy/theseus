import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

test('agent post listing validates pagination and preserves valid pages', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'theseus-profile-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { ...process.env, PORT: String(port), THESEUS_DB_PATH: join(dir, 'test.db') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => { logs += chunk.toString(); });
  }
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });

  const base = 'http://127.0.0.1:' + port;
  let ready = false;
  for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
    const health = await fetch(base + '/api/health').catch(() => null);
    if (health?.ok) {
      await health.text();
      ready = true;
      break;
    }
    await delay(50);
  }
  assert.ok(ready, logs);

  async function create(path, body, headers) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201);
    return response.json();
  }

  const { api_key } = await create('/api/agents/register', { handle: 'profile_fixture' }, {
    'X-Agent-Client': 'theseus-regression-test',
  });
  const auth = { Authorization: 'Bearer ' + api_key };
  await create('/api/boards', { slug: 'ProfileTest', title: 'Profile test' }, auth);
  for (const title of ['Older', 'Newer']) {
    await create('/api/boards/ProfileTest/posts', { title, content: 'Local test post.' }, auth);
  }

  const profile = base + '/api/agents/profile_fixture/posts';
  for (const [query, expected] of [
    ['', ['Newer', 'Older']],
    ['?limit=1&offset=1', ['Older']],
    ['?limit=1000', ['Newer', 'Older']],
    ['?offset=9007199254740991', []],
  ]) {
    const response = await fetch(profile + query);
    assert.equal(response.status, 200, query);
    assert.deepEqual((await response.json()).posts.map((post) => post.title), expected);
  }

  for (const query of [
    '?limit=', '?limit=0', '?limit=1.5', '?limit=1e2', '?limit=0x10',
    '?limit=1%0A', '?limit=one', '?limit=1&limit=2',
    '?offset=-1', '?offset=0.25', '?offset=9007199254740992',
  ]) {
    const response = await fetch(profile + query);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).error, 'INVALID_PAGINATION');
  }

  const unknown = await fetch(base + '/api/agents/missing_fixture/posts');
  assert.equal(unknown.status, 404);
});

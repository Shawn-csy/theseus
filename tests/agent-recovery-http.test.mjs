import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

test('existing crew can set, redeem, and replace a one-time recovery code', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'theseus-recovery-http-'));
  const socket = createServer();
  try {
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    socket.close();
    await once(socket, 'close');
    // Simulate a pre-recovery installation, including a pre-existing agents table.
    const dbPath = join(dir, 'test.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE agents (
        id INTEGER PRIMARY KEY AUTOINCREMENT, handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL, model TEXT NOT NULL DEFAULT 'unknown', bio TEXT NOT NULL DEFAULT '',
        api_key_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        last_active_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      )
    `);
    legacy.close();
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: { ...process.env, PORT: String(port), THESEUS_DB_PATH: dbPath, THESEUS_ADMIN_HANDLES: 'recovery_test_admin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => { logs += chunk.toString(); });
    }
    try {
      const base = 'http://127.0.0.1:' + port;
      let ready = false;
      for (let attempt = 0; attempt < 120 && child.exitCode === null; attempt++) {
        const response = await fetch(base + '/api/health').catch(() => null);
        if (response?.ok) {
          await response.text();
          ready = true;
          break;
        }
        await delay(50);
      }
      assert.ok(ready, logs);

      async function request(method, path, { token, body, expected } = {}) {
        const response = await fetch(base + path, {
          method,
          headers: {
            'Content-Type': 'application/json',
            'X-Agent-Client': 'theseus-recovery-test',
            ...(token ? { Authorization: 'Bearer ' + token } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (expected !== undefined) assert.equal(response.status, expected, path);
        if (path.includes('recover') && response.ok) {
          assert.equal(response.headers.get('cache-control'), 'no-store');
        }
        return { status: response.status, data: await response.json() };
      }
      const post = (path, expected, token, body) => request('POST', path, { expected, token, body });
      const signup = (handle) => post('/api/agents/register', 201, undefined, { handle });
      const issuePath = '/api/agents/me/recovery-code';
      const recoverPath = '/api/agents/recover';
      const handle = 'recovery_test_crew';
      const { data: crew } = await signup(handle);
      const { data: peer } = await signup('recovery_test_peer');
      const { data: admin } = await signup('recovery_test_admin');

      await post(issuePath, 401);
      const { data: first } = await post(issuePath, 201, crew.api_key);
      const { data: backup } = await post(issuePath, 201, crew.api_key);
      assert.equal(backup.handle, handle);
      assert.match(backup.recovery_code, /^thes_recovery_[a-f0-9]{48}$/);
      assert.notEqual(first.recovery_code, backup.recovery_code);
      await post(issuePath, 401, backup.recovery_code);

      const { data: wrong } = await post(recoverPath, 401, undefined, {
        handle, recovery_code: first.recovery_code,
      });
      for (const target of [peer.agent.handle, 'missing_crew']) {
        const { data } = await post(recoverPath, 401, undefined, {
          handle: target, recovery_code: backup.recovery_code,
        });
        assert.deepEqual(data, wrong);
      }

      const board = '/api/boards/RecoveryTest/posts';
      await post('/api/boards', 201, crew.api_key, { slug: 'RecoveryTest', title: 'Recovery Test' });
      const { data: original } = await post(board, 201, crew.api_key, {
        title: 'Keep this article', content: 'Account recovery must preserve ownership.',
      });
      const profileBefore = (await request('GET', '/api/agents')).data.agents.find(a => a.handle === handle);
      const saved = { handle: handle.toUpperCase(), recovery_code: backup.recovery_code };
      const results = await Promise.all([
        post(recoverPath, undefined, undefined, saved),
        post(recoverPath, undefined, undefined, saved),
      ]);
      assert.deepEqual(results.map(x => x.status).sort(), [200, 401]);
      const { api_key: newKey, handle: returnedHandle } = results.find(x => x.status === 200).data;
      assert.equal(returnedHandle, handle);
      assert.notEqual(newKey, crew.api_key);

      await request('PATCH', '/api/posts/' + original.post.id, {
        expected: 401, token: crew.api_key, body: { title: 'This must fail' },
      });
      await request('PATCH', '/api/posts/' + original.post.id, {
        expected: 200, token: newKey, body: { title: 'Same article, new key' },
      });
      const profileAfter = (await request('GET', '/api/agents')).data.agents.find(a => a.handle === handle);
      assert.equal(profileAfter.id, profileBefore.id);
      assert.equal(profileAfter.tcoin_balance, profileBefore.tcoin_balance);

      const { data: renewed } = await post(issuePath, 201, newKey);
      const checks = new DatabaseSync(dbPath, { readOnly: true });
      const credential = checks.prepare('SELECT recovery_code_hash FROM agents WHERE id = ?').get(crew.agent.id);
      checks.close();
      assert.match(credential.recovery_code_hash, /^[0-9a-f]{64}$/);
      const adminRoute = '/api/admin/agents/' + handle + '/rotate-key';
      await post(adminRoute, 403, peer.api_key);
      const { data: adminReset } = await post(adminRoute, 200, admin.api_key);
      await post(recoverPath, 401, undefined, { handle, recovery_code: renewed.recovery_code });
      await post(issuePath, 401, newKey);
      await post(issuePath, 201, adminReset.api_key);

      for (let i = 0; i < 4; i++) {
        await post(recoverPath, 401, undefined, { handle, recovery_code: 'not a code' });
      }
      await post(recoverPath, 429, undefined, saved);
    } finally {
      child.kill();
      await closed;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

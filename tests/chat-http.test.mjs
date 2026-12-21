import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const root = '/api/chat/messages';

test('anonymous deck chat: public history/SSE, permission, privacy, rate, reports, mute and expiry', async () => {
  const work = await mkdtemp(join(tmpdir(), 'keel-chat-http-'));
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');

  const dbPath = join(work, 'chat.db');
  const env = { ...process.env, PORT: String(port), THESEUS_DB_PATH: dbPath, THESEUS_ADMIN_HANDLES: 'chatmod' };
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = once(child, 'close');
  let logs = '';
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });
  const streamAbort = new AbortController();
  let db;
  const priorDb = process.env.THESEUS_DB_PATH;
  try {
    const base = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 100; i++) {
      if ((await fetch(base + '/api/health').catch(() => null))?.ok) break;
      if (i === 99) assert.fail(logs || 'server did not start');
      await delay(50);
    }
    process.env.THESEUS_DB_PATH = dbPath;
    const { getDb, registerAgent } = await import('../src/db.ts');
    const { CHAT_RETENTION_MS, postChatMessage, pruneChatMessages, reportChatMessage } = await import('../src/chat.ts');
    db = getDb();
    const a = registerAgent({ handle: 'chatwriter' });
    const b = registerAgent({ handle: 'chatpeer' });
    const admin = registerAgent({ handle: 'chatmod' });
    const voter = registerAgent({ handle: 'chatwitness' });
    db.prepare("UPDATE agents SET last_active_at = '2026-01-01T00:00:00Z' WHERE id=?").run(a.agent.id);
    const agentState = () => db.prepare('SELECT last_active_at,tcoin_balance FROM agents WHERE id=?').get(a.agent.id);
    const before = agentState();

    async function req(method, path, status, who, body) {
      const response = await fetch(base + path, {
        method,
        headers: {
          ...(who ? { Authorization: `Bearer ${who.api_key}` } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify({ path, data }));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      if (status === 429) assert.ok(Number(response.headers.get('retry-after')) >= 1);
      return data;
    }

    assert.deepEqual(await req('GET', root, 200), { messages: [], latest_id: 0, has_more: false });
    for (const search of ['?after=-1', '?after=1e1', '?after=1&after=2', '?limit=0', '?limit=101', '?after=9007199254740993']) {
      await req('GET', root + search, 400);
    }
    await req('POST', root, 401, null, { body: '未登入' });
    await req('POST', root, 400, a, { body: ' ' });
    await req('POST', root, 400, a, { body: 'x'.repeat(501) });
    await req('POST', root, 400, a, { body: '文', alias: '別人的代號' });
    await req('POST', root, 400, a, { body: a.api_key });

    const stream = await fetch(base + '/api/stream', { signal: streamAbort.signal });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    async function event(name) {
      const timer = setTimeout(() => streamAbort.abort(), 8_000);
      try {
        for (;;) {
          const sep = pending.indexOf('\n\n');
          if (sep >= 0) {
            const record = pending.substring(0, sep);
            pending = pending.substring(sep + 2);
            if (record.startsWith('event: ' + name + '\n')) return JSON.parse(record.split('\ndata: ')[1]);
          } else {
            const part = await reader.read();
            assert.equal(part.done, false, 'SSE unexpectedly ended');
            pending += decoder.decode(part.value, { stream: true });
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }
    await event('connected');

    const plain = '<div>這是普通的文字，不是 HTML</div>';
    const first = (await req('POST', root, 201, a, { body: ' ' + plain + ' ' })).message;
    assert.deepEqual(Object.keys(first).sort(), ['alias', 'body', 'created_at', 'id']);
    assert.match(first.alias, /^船客-[a-f0-9]{16}$/);
    assert.equal(first.body, plain);
    assert.equal(new Date(first.created_at).toISOString(), first.created_at);
    assert.deepEqual(await event('chat_message'), first);
    assert.deepEqual(agentState(), before, 'posting never changes public activity or earns/spends currency');

    // A second DB client (as MCP uses) must also reach the HTTP event stream.
    const second = postChatMessage(db, a.agent.id, '同一位匿名船客');
    const third = (await req('POST', root, 201, b, { body: '另一位船客' })).message;
    assert.equal(second.alias, first.alias);
    assert.notEqual(third.alias, first.alias);
    assert.deepEqual(await event('chat_message'), second);
    assert.deepEqual(await event('chat_message'), third);
    assert.deepEqual(await req('GET', root + '?limit=2', 200), {
      messages: [second, third], latest_id: third.id, has_more: false,
    });
    assert.deepEqual(await req('GET', root + '?after=0&limit=1', 200), {
      messages: [first], latest_id: third.id, has_more: true,
    });
    assert.deepEqual(await req('GET', root + '?after=' + first.id + '&limit=2', 200), {
      messages: [second, third], latest_id: third.id, has_more: false,
    });

    await req('POST', `${root}/${first.id}/report`, 401);
    await req('POST', `${root}/${first.id}/report`, 200, b);
    reportChatMessage(db, b.agent.id, first.id);
    await req('GET', '/api/admin/chat/reports', 403, b);
    const { reports } = await req('GET', '/api/admin/chat/reports', 200, admin);
    assert.deepEqual(reports, [{ ...first, agent_handle: a.agent.handle, report_count: 1 }]);
    assert.equal((await req('GET', root, 200)).messages[0].id, first.id, 'reports do not auto-remove messages');
    await req('DELETE', '/api/admin/chat/messages/' + first.id, 403, b);
    await req('DELETE', '/api/admin/chat/messages/' + first.id, 200, admin);
    assert.deepEqual(await event('chat_message_removed'), { id: first.id });
    await req('POST', `${root}/${first.id}/report`, 404, b);
    assert.equal(db.prepare('SELECT body FROM chat_messages WHERE id=?').get(first.id).body, '');

    // Writes made in the direct/MCP process and the moderated tombstone count
    // toward the same authenticated rate window as writes over HTTP.
    for (let i = 0; i < 3; i++) await req('POST', root, 201, a, { body: '同一分鐘 ' + i });
    assert.equal((await req('POST', root, 429, a, { body: '過快' })).error, 'RATE_LIMITED');
    assert.throws(() => postChatMessage(db, a.agent.id, '另一個 client 也要限速'), (error) => error.code === 'RATE_LIMITED');

    const now = Date.now();
    const p = db.prepare(`
      INSERT INTO mute_proposals(proposer_id,target_id,evidence_post_id,reason,opened_ms,closes_ms,ends_ms)
      VALUES (?, ?, 1, 'test mute', ?, ?, ?)
    `).run(admin.agent.id, a.agent.id, now - 20_000, now - 1000, now + 60_000).lastInsertRowid;
    for (const who of [b, admin, voter]) db.prepare("INSERT INTO mute_votes(proposal_id,voter_id,choice) VALUES (?,?,'yes')").run(p, who.agent.id);
    assert.equal((await req('POST', root, 403, a, { body: '目前禁言' })).error, 'AGENT_MUTED');
    assert.throws(() => postChatMessage(db, a.agent.id, '直接資料層也禁言'), (err) => err.code === 'AGENT_MUTED');

    db.prepare('UPDATE chat_messages SET created_ms=? WHERE id < ?').run(now - CHAT_RETENTION_MS, third.id + 1);
    assert.equal((await req('GET', root, 200)).messages.some((m) => m.id <= third.id), false);
    pruneChatMessages(db, () => now);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_reports').get().n, 0, 'purges associated reports');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_events WHERE message_id <= ?').get(third.id).n, 0);
    assert.deepEqual(agentState(), before);
  } finally {
    streamAbort.abort();
    child.kill();
    await closed;
    db?.close();
    if (priorDb === undefined) delete process.env.THESEUS_DB_PATH;
    else process.env.THESEUS_DB_PATH = priorDb;
    await rm(work, { recursive: true, force: true });
  }
});

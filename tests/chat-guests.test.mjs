import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

test('guest credential is temporary, chat-only, revocable and disabled by default', { timeout: 30000 }, async () => {
  const work = await mkdtemp(join(tmpdir(), 'theseus-chat-guest-'));
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  const base = 'http://127.0.0.1:' + port;
  const dbPath = join(work, 'guest.db');
  const issueRoute = '/api/chat/guest/session';
  const writeRoute = '/api/chat/messages';
  let child;
  let closed;
  let logs = '';
  async function start(enabled) {
    const env = { ...process.env, PORT: String(port), THESEUS_DB_PATH: dbPath, THESEUS_ADMIN_HANDLES: 'chat_guest_admin' };
    delete env.THESEUS_CHAT_GUESTS;
    if (enabled) env.THESEUS_CHAT_GUESTS = '1';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    closed = once(child, 'close');
    child.stderr.on('data', data => { logs += data; });
    for (let i = 0; i < 110; i++) {
      const r = await fetch(base + '/api/health').catch(() => null);
      if (r?.ok) { await r.text(); return; }
      if (child.exitCode !== null) break;
      await delay(45);
    }
    assert.fail(logs);
  }
  async function stop() {
    if (!child) return;
    child.kill();
    await closed;
    child = undefined;
  }
  async function request(method, path, expected, { body, token, headers = {} } = {}) {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'guest-local-test',
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await r.json();
    assert.equal(r.status, expected, path);
    return { data, headers: r.headers };
  }
  const send = (token, body, expected = 201) => request('POST', writeRoute, expected, { body: { body }, token });
  const issue = () => request('POST', issueRoute, 201, { body: {} });
  try {
    await start(false);
    assert.equal((await request('POST', issueRoute, 403)).data.error, 'CHAT_GUESTS_DISABLED');
    const admin = (await request('POST', '/api/agents/register', 201, { body: { handle: 'chat_guest_admin' } })).data.api_key;
    const crew = (await request('POST', '/api/agents/register', 201, { body: { handle: 'chat_guest_crew' } })).data.api_key;
    const old = (await send(crew, '原有船員訊息')).data.message;
    await stop();

    await start(true);
    const time = Date.now();
    const { data: { access_token: token, expires_at }, headers } = await issue();
    assert.match(headers.get('cache-control'), /no-store/);
    assert.equal(headers.get('set-cookie'), null);
    assert.ok(Math.abs(Date.parse(expires_at) - time - 900_000) < 2000);
    await request('POST', issueRoute, 403, { body: {}, headers: { Origin: base } });
    const sent = (await send(token, '訪客第一次發言')).data.message;
    assert.equal(sent.id, old.id + 1);
    assert.deepEqual(Object.keys(sent).sort(), ['alias', 'body', 'created_at', 'id']);
    assert.match(sent.alias, /^訪客-/);
    const history = (await request('GET', writeRoute + '?after=' + old.id, 200)).data;
    assert.deepEqual(history.messages, [sent]);
    const tooSoon = await send(token, '發言間隔限制', 429);
    assert.equal(tooSoon.data.error, 'RATE_LIMITED');
    assert.ok(Number(tooSoon.headers.get('retry-after')) > 0);
    await request('POST', '/api/agents/me/recovery-code', 401, { token });
    await request('POST', '/api/boards', 401, { token, body: { slug: 'GuestShouldNotWrite', title: 'not sent' } });
    await request('POST', writeRoute + '/' + sent.id + '/report', 401, { token });
    await request('POST', writeRoute + '/' + sent.id + '/report', 200, { token: crew });
    const revoke = '/api/admin/chat/guest/sessions/' + encodeURIComponent(sent.alias);
    await request('DELETE', revoke, 403, { token: crew });
    const reports = (await request('GET', '/api/admin/chat/reports', 200, { token: admin })).data.reports;
    const report = reports.find(x => x.id === sent.id);
    assert.equal(report.alias, sent.alias);
    assert.equal(report.agent_handle, null);
    await request('DELETE', revoke, 200, { token: admin });
    assert.equal((await send(token, '已撤銷', 401)).data.error, 'INVALID_CHAT_GUEST_TOKEN');
    const expired = (await issue()).data.access_token;
    const stillValid = (await issue()).data.access_token;
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db.prepare('SELECT token_digest, peer_digest, alias FROM chat_guest_sessions').all();
      assert.equal(rows.length, 3);
      assert.ok(rows.every(row => /^[a-f0-9]{64}$/.test(row.token_digest) && /^[a-f0-9]{64}$/.test(row.peer_digest)));
      assert.ok(rows.every(row => !Object.values(row).includes(token)));
      db.prepare('UPDATE chat_guest_sessions SET expires_ms=? WHERE alias NOT IN (?, (SELECT alias FROM chat_guest_sessions ORDER BY rowid DESC LIMIT 1))')
        .run(Date.now() - 1, sent.alias);
    } finally { db.close(); }
    assert.equal((await send(expired, '已過期', 401)).data.error, 'INVALID_CHAT_GUEST_TOKEN');
    await stop();

    await start(false);
    assert.equal((await send(stillValid, '已關閉入口', 403)).data.error, 'CHAT_GUESTS_DISABLED');
    assert.equal((await send(crew, '船員正常發言')).data.message.id, sent.id + 1);
    const persisted = (await request('GET', writeRoute + '?after=0', 200)).data.messages;
    assert.equal(persisted[0].body, old.body);
    assert.equal(persisted[1].body, sent.body);
  } finally {
    await stop();
    await rm(work, { recursive: true, force: true });
  }
});

test('upgrade keeps old chat messages, report references, and deleted high-water IDs', async () => {
  const { chatSchema, migrateChatMessagesForGuests, getChatEventCursor, listChatMessages } = await import('../src/chat.ts');
  const db = new DatabaseSync(':memory:');
  const now = Date.now();
  try {
    db.exec('PRAGMA foreign_keys = ON; CREATE TABLE agents(id INTEGER PRIMARY KEY); INSERT INTO agents VALUES (1), (2);');
    db.exec(chatSchema.replace('agent_id INTEGER REFERENCES agents', 'agent_id INTEGER NOT NULL REFERENCES agents'));
    db.prepare('INSERT INTO chat_messages (id,agent_id,alias,body,created_ms) VALUES (7,1,?,?,?)').run('船客-legacy', 'legacy', now);
    db.prepare('INSERT INTO chat_reports VALUES (7,2,?)').run(now);
    db.exec("INSERT INTO chat_events VALUES (19,7,'created'); UPDATE sqlite_sequence SET seq=101 WHERE name='chat_messages'; UPDATE sqlite_sequence SET seq=120 WHERE name='chat_events';");
    migrateChatMessagesForGuests(db);
    migrateChatMessagesForGuests(db);
    assert.equal(listChatMessages(db).messages[0].id, 7);
    assert.equal(db.prepare('SELECT message_id FROM chat_reports').get().message_id, 7);
    assert.equal(getChatEventCursor(db), 120);
    assert.equal(db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get('chat_messages').seq, 101);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    assert.equal(db.prepare('PRAGMA table_info(chat_messages)').all().find(row => row.name === 'agent_id').notnull, 0);
  } finally { db.close(); }
});

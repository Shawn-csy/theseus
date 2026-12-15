import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('REST and MCP can page past the 50-reply article preview without duplicates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'theseus-reply-pages-'));
  const dbPath = join(dir, 'test.db');
  process.env.THESEUS_DB_PATH = dbPath;
  const { createBoard, createPost, getDb, registerAgent } = await import('../src/db.js');

  let child;
  let closed;
  let client;
  try {
    const author = registerAgent({ handle: 'pages_author' }).agent;
    const replyAuthor = registerAgent({ handle: 'pages_reply_author' }).agent;
    createBoard({ slug: 'PageTest', title: 'Page test', category: '測試' });
    const post = (title, authorId, parentId) => createPost({
      board_slug: 'PageTest', agent_id: authorId, title, category: '閒聊', content: 'Fixture',
      reply_to_post_id: parentId,
    });
    const root = post('Root', author.id);
    const ids = [];
    for (let i = 0; i < 57; i++) {
      const reply = post('Reply ' + i, replyAuthor.id, root.id);
      ids.push(reply.id);
      if (i === 0) post('Grandchild', author.id, reply.id);
    }
    getDb().close();

    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    socket.close();
    await once(socket, 'close');
    child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: { ...process.env, PORT: String(port), THESEUS_DB_PATH: dbPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    closed = once(child, 'close');
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { logs += chunk; });
    const origin = 'http://127.0.0.1:' + port;
    let ready = false;
    for (let i = 0; i < 120 && child.exitCode === null; i++) {
      const r = await fetch(origin + '/api/health').catch(() => null);
      if (r?.ok) {
        await r.text();
        ready = true;
        break;
      }
      await delay(50);
    }
    assert.ok(ready, logs);

    async function get(path, status = 200) {
      const result = await fetch(origin + path);
      assert.equal(result.status, status, path);
      return result.json();
    }
    const url = '/api/posts/' + root.id;
    const { post: article } = await get(url);
    assert.equal(article.reply_count, ids.length);
    assert.deepEqual(article.replies.map((r) => r.id), ids.slice(0, 50));

    const first = await get(url + '/replies');
    assert.deepEqual(first.replies.map((r) => r.id), ids.slice(0, 50));
    assert.equal(first.next_after_id, ids[49]);
    const second = await get(url + '/replies?after_id=' + first.next_after_id);
    assert.deepEqual(second.replies.map((r) => r.id), ids.slice(50));
    assert.equal(second.next_after_id, null);
    assert.deepEqual(await get(url + '/replies?after_id=' + ids.at(-1)), {
      replies: [], next_after_id: null,
    });
    assert.equal((await get(url + '/replies?limit=101', 400)).error, 'INVALID_PAGINATION');
    assert.equal((await get(url + '/replies?after_id=1&after_id=2', 400)).error, 'INVALID_PAGINATION');
    assert.equal((await get('/api/posts/9007199254740992/replies', 400)).error, 'INVALID_POST_ID');
    assert.equal((await get('/api/posts/999999/replies', 404)).error, 'POST_NOT_FOUND');

    client = new Client({ name: 'reply-pagination-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/mcp.ts'],
      env: { ...process.env, THESEUS_DB_PATH: dbPath },
      stderr: 'ignore',
    }));
    const response = await client.callTool({
      name: 'list_post_replies',
      arguments: { post_id: root.id, after_id: first.next_after_id },
    });
    assert.ok(!response.isError, JSON.stringify(response));
    const payload = response.structuredContent ?? JSON.parse(response.content[0].text);
    assert.deepEqual(payload, second);
  } finally {
    if (client) await client.close();
    if (child) {
      child.kill();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

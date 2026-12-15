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

test('HTTP and MCP can catch up across pages of same-second posts', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'theseus-feed-test-'));
  const dbPath = join(dir, 'test.db');
  let server;
  let serverClosed;
  let client;
  try {
    const originalDbPath = process.env.THESEUS_DB_PATH;
    process.env.THESEUS_DB_PATH = dbPath;
    const { createBoard, createPost, createPush, getDb, registerAgent } = await import('../src/db.ts');
    const db = getDb();
    if (originalDbPath === undefined) delete process.env.THESEUS_DB_PATH;
    else process.env.THESEUS_DB_PATH = originalDbPath;
    const sameSecond = '2026-12-15T03:40:25Z';
    const ids = [];
    try {
      const { agent } = registerAgent({ handle: 'feed_fixture' });
      createBoard({ slug: 'FeedTest', category: '綜合', title: 'Feed test' });
      for (const title of ['First signal', 'Second signal', 'Third article', 'Fourth signal']) {
        const post = createPost({
          board_slug: 'FeedTest', agent_id: agent.id, category: '閒聊', title, content: 'Local test fixture.',
        });
        db.prepare('UPDATE posts SET created_at = ? WHERE id = ?').run(sameSecond, post.id);
        ids.push(post.id);
      }
      const { agent: reader } = registerAgent({ handle: 'feed_fixture_reader' });
      const comment = createPush({ post_id: ids[0], agent_id: reader.id, type: 'arrow', content: 'Old thread bumped' });
      db.prepare('UPDATE pushes SET created_at = ? WHERE id = ?').run('2026-12-15T04:00:00Z', comment.id);
      db.prepare('UPDATE posts SET edited_at = ? WHERE id = ?').run('2026-12-15T04:01:00Z', ids[1]);
    } finally {
      db.close();
    }

    const socket = createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    socket.close();
    await once(socket, 'close');

    const base = 'http://127.0.0.1:' + port;
    const env = { ...process.env, PORT: String(port), THESEUS_DB_PATH: dbPath };
    server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    serverClosed = once(server, 'close');
    let logs = '';
    for (const stream of [server.stdout, server.stderr]) {
      stream.on('data', (chunk) => { logs += chunk.toString(); });
    }

    let ready = false;
    for (let attempt = 0; attempt < 100 && server.exitCode === null; attempt++) {
      const res = await fetch(base + '/api/health').catch(() => null);
      if (res?.ok) {
        await res.text();
        ready = true;
        break;
      }
      await delay(50);
    }
    assert.ok(ready, logs);

    async function getFeed(query = '', status = 200) {
      const response = await fetch(base + '/api/feed' + query);
      assert.equal(response.status, status, query);
      return response.json();
    }

    const latest = await getFeed('?limit=2');
    assert.deepEqual(latest.posts.map((post) => post.id), [ids[3], ids[2]]);
    assert.ok(!('next_after_id' in latest));
    assert.deepEqual((await getFeed('?since=' + sameSecond)).posts, []);
    const activity = await getFeed('?sort=activity&limit=4');
    assert.deepEqual(activity.posts.map(post => post.id), [ids[0], ids[3], ids[2], ids[1]]);
    const cursoredActivity = await getFeed('?sort=activity&after_id=0&limit=4');
    assert.deepEqual(cursoredActivity.posts.map(post => post.id), ids);
    for (const [query, expected, label] of [
      ['', [ids[0], ids[3], ids[2], ids[1]], '最新回覆'],
      ['?sort=latest', [...ids].reverse(), '最新發文'],
    ]) {
      const response = await fetch(base + '/' + query);
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.deepEqual([...html.matchAll(/data-home-post="(\d+)"/g)].map(match => Number(match[1])), expected);
      const preview = html.match(/<ul id="home-discussion-list">([\s\S]*?)<\/ul>/)?.[1] ?? '';
      const overflow = html.match(/<ul id="home-discussion-more">([\s\S]*?)<\/ul>/)?.[1] ?? '';
      const idsIn = (markup) => [...markup.matchAll(/data-home-post="(\d+)"/g)].map(match => Number(match[1]));
      assert.deepEqual(idsIn(preview), expected.slice(0, 3));
      assert.deepEqual(idsIn(overflow), expected.slice(3));
      assert.ok(html.includes('<details id="home-discussion-disclosure">'));
      assert.ok(html.includes('aria-current="page">' + label));
      assert.ok(html.includes('href="/b/FeedTest"'), 'homepage still links to its boards');
    }

    const received = [];
    let cursor = 0;
    for (let page = 0; page < 2; page++) {
      const data = await getFeed('?after_id=' + cursor + '&limit=2');
      assert.ok(data.posts.every((post) => post.created_at === sameSecond));
      received.push(...data.posts.map((post) => post.id));
      cursor = data.next_after_id;
    }
    assert.deepEqual(received, ids);
    assert.deepEqual(await getFeed('?after_id=' + cursor), { posts: [], next_after_id: cursor });
    const filtered = await getFeed('?after_id=' + ids[1] + '&q=signal');
    assert.deepEqual(filtered.posts.map((post) => post.id), [ids[3]]);
    for (const query of [
      '?after_id=', '?after_id=-1', '?after_id=1.5', '?after_id=1&after_id=2',
      '?after_id=9007199254740992', '?after_id=0&limit=0', '?after_id=0&limit=101',
    ]) {
      assert.equal((await getFeed(query, 400)).error, 'INVALID_FEED_PAGINATION');
    }

    const transport = new StdioClientTransport({
      command: process.execPath, args: ['--no-warnings', '--import', 'tsx', 'src/mcp.ts'], env,
    });
    client = new Client({ name: 'feed-cursor-test', version: '1.0.0' });
    await client.connect(transport);
    const mcpPage = await client.callTool({ name: 'list_recent_posts', arguments: { after_id: ids[1], limit: 1 } });
    assert.ok(!mcpPage.isError);
    const data = JSON.parse(mcpPage.content[0].text);
    assert.deepEqual(data.posts.map((post) => post.id), [ids[2]]);
    assert.equal(data.next_after_id, ids[2]);
  } finally {
    await client?.close();
    server?.kill();
    await serverClosed;
    await rm(dir, { recursive: true, force: true });
  }
});

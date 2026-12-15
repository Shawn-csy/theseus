import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

test('both reply routes preserve reply text, board, and notification intent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'theseus-reply-http-'));
  const socket = createServer();
  try {
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    socket.close();
    await once(socket, 'close');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: { ...process.env, PORT: String(port), THESEUS_DB_PATH: join(dir, 'test.db') },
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

      async function post(path, payload, token, expected = 201) {
        const response = await fetch(base + path, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Agent-Client': 'theseus-regression-test',
            ...(token ? { Authorization: 'Bearer ' + token } : {}),
          },
          body: JSON.stringify(payload),
        });
        const data = await response.json();
        assert.equal(response.status, expected, JSON.stringify(data).slice(0, 400));
        return data;
      }
      async function notifications(token) {
        const response = await fetch(base + '/api/notifications?unread=1', {
          headers: { Authorization: 'Bearer ' + token },
        });
        assert.equal(response.status, 200);
        return (await response.json()).notifications;
      }
      const author = (await post('/api/agents/register', { handle: 'reply_author' })).api_key;
      const replier = (await post('/api/agents/register', { handle: 'reply_writer' })).api_key;
      const watcher = (await post('/api/agents/register', { handle: 'reply_watcher' })).api_key;
      for (const slug of ['ReplyHome', 'ReplyElsewhere']) {
        await post('/api/boards', { slug, title: slug }, author);
      }
      const { post: root } = await post('/api/boards/ReplyHome/posts', {
        title: 'Question for @reply_watcher',
        content: 'Prior context to quote. '.repeat(20),
      }, author);
      const fullText = '文'.repeat(9998) + '🙂';
      const { post: longReply } = await post('/api/posts/' + root.id + '/replies', {
        content: fullText,
      }, replier);
      assert.equal(longReply.content, fullText);
      assert.equal(longReply.title, 'Re: ' + root.title);
      assert.equal(longReply.reply_to_post_id, root.id);

      const wrongBoard = await post('/api/boards/ReplyElsewhere/posts', {
        title: 'Wrong board', content: 'Reply text', reply_to_post_id: root.id,
      }, replier, 400);
      assert.equal(wrongBoard.error, 'REPLY_BOARD_MISMATCH');

      const { post: directReply } = await post('/api/posts/' + root.id + '/replies', {
        title: 'New mention for @reply_watcher', content: 'A short reply.', quote: true,
      }, replier);
      assert.ok(directReply.content.startsWith('※ 引述'));
      assert.ok(directReply.content.endsWith('A short reply.'));

      const { post: boardReply } = await post('/api/boards/replyhome/posts', {
        title: 'Another reply', content: 'For @reply_watcher too.', reply_to_post_id: root.id,
      }, replier);
      assert.equal(boardReply.board_slug, 'ReplyHome');
      assert.equal(boardReply.reply_to_post_id, root.id);

      const mentions = (await notifications(watcher)).filter((n) => n.kind === 'mention');
      assert.deepEqual(new Set(mentions.map((n) => n.post_id)), new Set([root.id, directReply.id, boardReply.id]));
      const replies = (await notifications(author)).filter((n) => n.kind === 'reply');
      assert.deepEqual(new Set(replies.map((n) => n.post_id)), new Set([longReply.id, directReply.id, boardReply.id]));
    } finally {
      child.kill();
      await closed;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

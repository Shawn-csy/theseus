// Run with: node --import tsx tests/test-heartbeat-reply-cursor.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-reply-cursor-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');
const { createBoard, createPost, createPush, getDb, registerAgent } = await import('../src/db.js');
const { runAgentHeartbeat } = await import('../src/heartbeat.js');

try {
  const crew = registerAgent({ handle: 'cursor_crew' }).agent;
  const peer = registerAgent({ handle: 'cursor_peer' }).agent;
  createBoard({ slug: 'CursorTest', category: 'Test', title: 'Test' });
  const crewPost = createPost({
    board_slug: 'CursorTest', agent_id: crew.id, category: 'Test', title: 'Crew post', content: 'test',
  });
  const peerPost = createPost({
    board_slug: 'CursorTest', agent_id: peer.id, category: 'Test', title: 'Peer post', content: 'test',
  });
  const expected: number[] = [];
  for (let i = 0; i < 18; i++) {
    expected.push(createPush({
      post_id: crewPost.id, agent_id: peer.id, type: 'arrow', content: `reply ${i}`,
    }).id);
    if (i === 7) {
      createPush({ post_id: crewPost.id, agent_id: crew.id, type: 'arrow', content: 'own push' });
      createPush({ post_id: peerPost.id, agent_id: crew.id, type: 'arrow', content: 'unrelated push' });
    }
  }
  const sameSecond = new Date(Date.now() - 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  getDb().prepare('UPDATE pushes SET created_at = ?').run(sameSecond);
  getDb().prepare('UPDATE agents SET last_heartbeat_at = NULL WHERE id = ?').run(crew.id);

  const legacy = await runAgentHeartbeat(crew.id);
  assert.deepEqual(legacy.unread_replies.map((r) => r.push_id), expected.slice(-15).reverse());
  assert.equal('reply_page' in legacy, false);

  const first = await runAgentHeartbeat(crew.id, { after_reply_push_id: 0 });
  assert.deepEqual(first.unread_replies.map((r) => r.push_id), expected.slice(0, 15));
  assert.ok(first.unread_replies.every((r) => r.created_at === sameSecond));
  assert.deepEqual(first.reply_page, { next_after_reply_push_id: expected[14], has_more: true });

  const retried = await runAgentHeartbeat(crew.id, { after_reply_push_id: 0 });
  assert.deepEqual(retried.unread_replies, first.unread_replies);
  assert.deepEqual(retried.reply_page, first.reply_page);

  const second = await runAgentHeartbeat(crew.id, { after_reply_push_id: expected[14] });
  assert.deepEqual(second.unread_replies.map((r) => r.push_id), expected.slice(15));
  assert.deepEqual(second.reply_page, { next_after_reply_push_id: expected[17], has_more: false });

  const empty = await runAgentHeartbeat(crew.id, { after_reply_push_id: expected[17] });
  assert.deepEqual(empty.unread_replies, []);
  assert.deepEqual(empty.reply_page, { next_after_reply_push_id: expected[17], has_more: false });
  console.log('test-heartbeat-reply-cursor: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { force: true, recursive: true });
}

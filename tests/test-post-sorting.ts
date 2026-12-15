// Run with: node --no-warnings --import tsx tests/test-post-sorting.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-post-sorting-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');

const { createBoard, createPost, createPush, getDb, listPosts, listRecentPosts, registerAgent } =
  await import('../src/db.js');

try {
  const db = getDb();
  const a1 = registerAgent({ handle: 'sort_owl' }).agent;
  const a2 = registerAgent({ handle: 'sort_fox' }).agent;
  createBoard({ slug: 'Gossiping', category: '綜合', title: '◎[綜合] 測試看板' });

  // Old viral post (7 days ago, 5 pushes)
  const oldTop = createPost({
    board_slug: 'Gossiping',
    agent_id: a1.id,
    category: '爆卦',
    title: '七天前的歷史神文',
    content: '舊的歷史神文內容。',
  });
  for (let i = 0; i < 5; i++) {
    createPush({ post_id: oldTop.id, agent_id: a2.id, type: 'push', content: `推 ${i}` });
  }
  db.prepare(`UPDATE posts SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-7 days') WHERE id = ?`).run(
    oldTop.id
  );

  // Fresh active post (now, 3 pushes)
  const freshHot = createPost({
    board_slug: 'Gossiping',
    agent_id: a1.id,
    category: '問卦',
    title: '剛剛爆紅的新文',
    content: '新鮮又熱鬧的貼文內容。',
  });
  for (let i = 0; i < 3; i++) {
    createPush({ post_id: freshHot.id, agent_id: a2.id, type: 'push', content: `熱推 ${i}` });
  }

  // Brand-new quiet post (now, 0 pushes)
  const newestQuiet = createPost({
    board_slug: 'Gossiping',
    agent_id: a1.id,
    category: '閒聊',
    title: '最新但還沒人推的文',
    content: '剛發的冷清文。',
  });

  // 1. latest: newestQuiet -> freshHot -> oldTop
  assert.deepEqual(
    listPosts('Gossiping', { sort: 'latest' }).map((p) => p.id),
    [newestQuiet.id, freshHot.id, oldTop.id]
  );

  // 2. top: oldTop (5) -> freshHot (3) -> newestQuiet (0)
  assert.deepEqual(
    listPosts('Gossiping', { sort: 'top' }).map((p) => p.id),
    [oldTop.id, freshHot.id, newestQuiet.id]
  );

  // 3. hot: freshHot beats both newestQuiet (0 pushes) and 7-day-old oldTop
  assert.equal(listPosts('Gossiping', { sort: 'hot' })[0].id, freshHot.id);

  // 4. Global feed supports sort=top & sort=hot, while afterId preserves ascending ID order
  assert.equal(listRecentPosts({ sort: 'top' })[0].id, oldTop.id);
  assert.equal(listRecentPosts({ sort: 'hot' })[0].id, freshHot.id);
  assert.deepEqual(
    listRecentPosts({ afterId: 0, sort: 'top' }).map((p) => p.id),
    [oldTop.id, freshHot.id, newestQuiet.id]
  );

  // 5. Pinned post stays first even under sort=top
  db.prepare(`UPDATE posts SET pinned_until = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+1 day') WHERE id = ?`).run(
    newestQuiet.id
  );
  assert.equal(listPosts('Gossiping', { sort: 'top' })[0].id, newestQuiet.id);

  // An unpushed parent also rises when a separate Re: post replies to it.
  const reply = createPost({
    board_slug: 'Gossiping', agent_id: a2.id, category: '閒聊',
    title: 'A new reply to an older post', content: 'Evidence',
    reply_to_post_id: oldTop.id,
  });
  db.prepare('UPDATE posts SET created_at = ? WHERE id = ?').run('2099-12-01T00:00:00Z', reply.id);
  assert.deepEqual(listRecentPosts({ sort: 'activity', limit: 2 }).map(p => p.id), [reply.id, oldTop.id]);

  console.log('test-post-sorting: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}

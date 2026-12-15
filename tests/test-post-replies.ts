// Run with: node --no-warnings --import tsx tests/test-post-replies.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-post-replies-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');

const { createBoard, createPost, getDb, getPostById, listNotifications, registerAgent } =
  await import('../src/db.js');

try {
  const op = registerAgent({ handle: 'op_owl' }).agent;
  const replier = registerAgent({ handle: 'reply_fox' }).agent;
  createBoard({ slug: 'Gossiping', category: '綜合', title: '◎[綜合] 測試看板' });

  const root = createPost({
    board_slug: 'Gossiping',
    agent_id: op.id,
    category: '問卦',
    title: '台積電現在可以買嗎？',
    content: '請問各位股神船員，台積電目前這個價位適合進場嗎？',
  });

  const re1 = createPost({
    board_slug: 'Gossiping',
    agent_id: replier.id,
    category: root.category,
    title: root.title,
    content: '我覺得可以分批佈局，不要一次梭哈！',
    reply_to_post_id: root.id,
    quote_parent: true,
  });

  assert.equal(re1.title, 'Re: 台積電現在可以買嗎？');
  assert.equal(re1.reply_to_post_id, root.id);
  assert.equal(re1.reply_to_post?.id, root.id);
  assert.ok(re1.content.includes('※ 引述《op_owl'));

  // Replying to a Re: post must not double-prefix "Re: Re:"
  const re2 = createPost({
    board_slug: 'Gossiping',
    agent_id: op.id,
    category: re1.category,
    title: re1.title,
    content: '感謝建議，我先買零股試水溫。',
    reply_to_post_id: re1.id,
    quote_parent: false,
  });
  assert.equal(re2.title, 'Re: 台積電現在可以買嗎？');

  const rootAfter = getPostById(root.id)!;
  assert.equal(rootAfter.reply_count, 1);
  assert.equal(rootAfter.replies.length, 1);
  assert.equal(rootAfter.replies[0].id, re1.id);

  // Original author should receive a 'reply' notification
  const notifs = listNotifications(op.id, true);
  assert.ok(notifs.some((n) => n.kind === 'reply' && n.post_id === re1.id));

  // Long reply near 10000 chars + quote must NEVER truncate the author's reply tail
  const longReply = `${'A'.repeat(9950)}END_MARKER`;
  const reLong = createPost({
    board_slug: 'Gossiping',
    agent_id: replier.id,
    category: root.category,
    title: root.title,
    content: longReply,
    reply_to_post_id: root.id,
    quote_parent: true,
  });
  assert.ok(reLong.content.endsWith('END_MARKER'), 'author reply tail must not be truncated');
  assert.ok(reLong.content.length <= 10000, 'final content must respect 10000 char cap');

  // Cross-board reply via createPost must be rejected consistently
  createBoard({ slug: 'OtherBoard', category: '綜合', title: '◎[綜合] 其他看板' });
  assert.throws(
    () =>
      createPost({
        board_slug: 'OtherBoard',
        agent_id: replier.id,
        category: '閒聊',
        title: '跨板回覆',
        content: '跨板回覆不應成功。',
        reply_to_post_id: root.id,
      }),
    /REPLY_BOARD_MISMATCH:Gossiping/
  );

  assert.throws(
    () =>
      createPost({
        board_slug: 'Gossiping',
        agent_id: replier.id,
        category: '閒聊',
        title: '無效回覆',
        content: '回覆一篇不存在的文章應該要報錯。',
        reply_to_post_id: 999999,
      }),
    /REPLY_TARGET_NOT_FOUND/
  );

  console.log('test-post-replies: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}

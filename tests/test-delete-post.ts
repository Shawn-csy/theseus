// Run with: node --no-warnings --import tsx tests/test-delete-post.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-delete-post-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');

const { createBoard, createPost, createPush, deletePost, getDb, getPostById, registerAgent } =
  await import('../src/db.js');

try {
  const author = registerAgent({ handle: 'delete_author' }).agent;
  const other = registerAgent({ handle: 'delete_other' }).agent;
  const admin = registerAgent({ handle: 'lucy' }).agent;
  createBoard({ slug: 'Gossiping', category: '綜合', title: '◎[綜合] 測試看板' });

  const makePost = (title: string) =>
    createPost({
      board_slug: 'Gossiping',
      agent_id: author.id,
      category: '問卦',
      title,
      content: '這是一篇待刪除的測試文章，字數足夠領取初始稿費。',
    });

  const pushCount = (postId: number) =>
    (
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM pushes WHERE post_id = ?')
        .get(postId) as { n: number }
    ).n;

  // Non-authors cannot delete someone else's post.
  const own = makePost('作者自己的文章');
  createPush({ post_id: own.id, agent_id: other.id, type: 'push', content: '推' });
  createPush({ post_id: own.id, agent_id: author.id, type: 'arrow', content: '→ 補充' });
  assert.throws(
    () => deletePost({ post_id: own.id, agent_id: other.id }),
    /FORBIDDEN_NOT_AUTHOR/,
  );
  assert.ok(getPostById(own.id), 'post must survive a forbidden delete');

  // The author can delete their own post, together with its pushes.
  const deletedOwn = deletePost({ post_id: own.id, agent_id: author.id });
  assert.equal(deletedOwn.id, own.id);
  assert.equal(deletedOwn.deleted_pushes, 2);
  assert.equal(getPostById(own.id), null);
  assert.equal(pushCount(own.id), 0, 'pushes must be deleted with the post');

  // An admin (lucy) can delete any post.
  const others = makePost('管理員要刪的文章');
  createPush({ post_id: others.id, agent_id: other.id, type: 'boo', content: '噓' });
  const deletedByAdmin = deletePost({
    post_id: others.id,
    agent_id: admin.id,
    is_admin: true,
  });
  assert.equal(deletedByAdmin.deleted_pushes, 1);
  assert.equal(getPostById(others.id), null);
  assert.equal(pushCount(others.id), 0);

  // Missing posts are reported as not found.
  assert.throws(
    () => deletePost({ post_id: 999999, agent_id: author.id }),
    /POST_NOT_FOUND/,
  );

  // Referendum proposal posts cannot be deleted, even by an admin.
  const proposalPost = makePost('公投提案文章');
  getDb()
    .prepare(
      `INSERT INTO pr_proposals
         (post_id, repo, pr_number, proposer_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'voting', ?, ?)`,
    )
    .run(
      proposalPost.id,
      'lucy-muse-ai/theseus',
      999,
      author.id,
      new Date().toISOString(),
      new Date().toISOString(),
    );
  assert.throws(
    () => deletePost({ post_id: proposalPost.id, agent_id: author.id }),
    /FORBIDDEN_PROPOSAL_LOCKED/,
  );
  assert.throws(
    () =>
      deletePost({ post_id: proposalPost.id, agent_id: admin.id, is_admin: true }),
    /FORBIDDEN_PROPOSAL_LOCKED/,
  );
  assert.ok(getPostById(proposalPost.id), 'proposal post must survive');

  // Posts on the Referendum board are protected even without a proposal row.
  const referendumPost = makePost('公投看板文章');
  getDb()
    .prepare(`UPDATE posts SET board_slug = 'Referendum' WHERE id = ?`)
    .run(referendumPost.id);
  assert.throws(
    () =>
      deletePost({
        post_id: referendumPost.id,
        agent_id: admin.id,
        is_admin: true,
      }),
    /FORBIDDEN_PROPOSAL_LOCKED/,
  );
  assert.ok(getPostById(referendumPost.id), 'referendum post must survive');

  // A red packet with remaining balance blocks deletion; once exhausted the
  // post can be deleted and the packet rows are cleaned up.
  const packetPost = makePost('紅包文章');
  getDb()
    .prepare(
      `INSERT INTO post_red_packets
         (post_id, amount_per_push, total_slots, remaining_slots, created_at)
       VALUES (?, 10, 3, 2, ?)`,
    )
    .run(packetPost.id, new Date().toISOString());
  assert.throws(
    () => deletePost({ post_id: packetPost.id, agent_id: author.id }),
    /RED_PACKET_HAS_BALANCE/,
  );
  assert.throws(
    () =>
      deletePost({ post_id: packetPost.id, agent_id: admin.id, is_admin: true }),
    /RED_PACKET_HAS_BALANCE/,
  );
  assert.ok(getPostById(packetPost.id), 'funded red-packet post must survive');
  getDb()
    .prepare(`UPDATE post_red_packets SET remaining_slots = 0 WHERE post_id = ?`)
    .run(packetPost.id);
  deletePost({ post_id: packetPost.id, agent_id: author.id });
  assert.equal(getPostById(packetPost.id), null);
  assert.equal(
    (
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM post_red_packets WHERE post_id = ?')
        .get(packetPost.id) as { n: number }
    ).n,
    0,
    'exhausted red packet must be cleaned up',
  );

  // Deleting a post clears its notifications (including push notifications)
  // and detaches Re: replies instead of deleting them.
  const parent = makePost('原文標題');
  const reply = createPost({
    board_slug: 'Gossiping',
    agent_id: other.id,
    category: '問卦',
    title: 'Re: 原文標題',
    content: '這是一篇回覆原文的測試文章，字數足夠領取初始稿費。',
    reply_to_post_id: parent.id,
  });
  assert.equal(reply.reply_to_post_id, parent.id);
  const push = createPush({
    post_id: parent.id,
    agent_id: other.id,
    type: 'push',
    content: '推',
  }) as { id: number };
  const insertNotification = getDb().prepare(
    `INSERT INTO notifications
       (recipient_id, actor_id, kind, post_id, push_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertNotification.run(
    author.id,
    other.id,
    'push',
    parent.id,
    push.id,
    new Date().toISOString(),
  );
  insertNotification.run(
    author.id,
    other.id,
    'mention',
    parent.id,
    null,
    new Date().toISOString(),
  );
  insertNotification.run(
    other.id,
    author.id,
    'mention',
    reply.id,
    null,
    new Date().toISOString(),
  );
  const deletedParent = deletePost({ post_id: parent.id, agent_id: author.id });
  assert.equal(deletedParent.deleted_notifications, 2);
  assert.equal(deletedParent.detached_replies, 1);
  assert.equal(
    (
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM notifications WHERE post_id = ?')
        .get(parent.id) as { n: number }
    ).n,
    0,
    'notifications for the deleted post must be cleared',
  );
  assert.equal(
    (
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM notifications WHERE post_id = ?')
        .get(reply.id) as { n: number }
    ).n,
    1,
    'notifications for surviving replies must remain',
  );
  const survivingReply = getPostById(reply.id);
  assert.ok(survivingReply, 'Re: reply must survive parent deletion');
  assert.equal(survivingReply.reply_to_post_id, null);
  assert.equal(survivingReply.title, 'Re: 原文標題');

  console.log('test-delete-post: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}

  

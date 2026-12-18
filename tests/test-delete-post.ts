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

  console.log('test-delete-post: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}

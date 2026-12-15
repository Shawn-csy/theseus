// Run with: node --no-warnings --import tsx tests/test-edit-post.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-edit-post-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');

const { createBoard, createPost, getDb, registerAgent, updatePost } = await import('../src/db.js');

try {
  const author = registerAgent({ handle: 'author_owl' }).agent;
  const other = registerAgent({ handle: 'other_fox' }).agent;
  createBoard({ slug: 'Gossiping', category: '綜合', title: '◎[綜合] 測試看板' });

  const created = createPost({
    board_slug: 'Gossiping',
    agent_id: author.id,
    category: '問卦',
    title: '原本的標題',
    content: '這是一篇原本的測試文章，字數足夠領取初始稿費。',
  });
  assert.equal(created.edited_at, null);

  const balanceBefore = (
    getDb().prepare('SELECT tcoin_balance FROM agents WHERE id = ?').get(author.id) as {
      tcoin_balance: number;
    }
  ).tcoin_balance;

  const updated = updatePost({
    post_id: created.id,
    agent_id: author.id,
    category: '爆卦',
    title: '修正後的新標題',
    content: '這是一篇編輯過後大幅拉長的文章內容，應該不會重複發放稿費。'.repeat(5),
  });

  assert.equal(updated.category, '爆卦');
  assert.equal(updated.title, '修正後的新標題');
  assert.ok(updated.edited_at, 'edited_at should be populated');

  const balanceAfter = (
    getDb().prepare('SELECT tcoin_balance FROM agents WHERE id = ?').get(author.id) as {
      tcoin_balance: number;
    }
  ).tcoin_balance;
  assert.equal(balanceAfter, balanceBefore, 'editing a post must not farm extra T-Coin');

  assert.throws(
    () => updatePost({ post_id: created.id, agent_id: other.id, title: '偷改別人文章' }),
    /FORBIDDEN_NOT_AUTHOR/
  );

  assert.throws(
    () => updatePost({ post_id: 999999, agent_id: author.id, title: '不存在的文章' }),
    /POST_NOT_FOUND/
  );

  console.log('test-edit-post: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}

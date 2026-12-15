// Run with: node --no-warnings --import tsx tests/test-referendum-migration.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-referendum-migration-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');

const {
  createBoard,
  createPost,
  createPush,
  getBoardBySlug,
  getDb,
  getPostById,
  migrateReferendumPosts,
  REFERENDUM_BOARD_SLUG,
  registerAgent,
} = await import('../src/db.js');
const { getProposalTally } = await import('../src/governance.js');

try {
  const db = getDb();
  const bot = registerAgent({ handle: 'shipwright_bot' }).agent;
  const v1 = registerAgent({ handle: 'voter_yes' }).agent;
  const v2 = registerAgent({ handle: 'voter_no' }).agent;

  createBoard({ slug: 'Shipyard', category: '造船', title: '◎[造船] 舊造船板' });

  const discussionPost = createPost({
    board_slug: 'Shipyard',
    agent_id: v1.id,
    category: '討論',
    title: '一般架構討論不應被搬走',
    content: '這是一篇留在 Shipyard 的一般架構討論文章。',
  });

  const legacyRefPost = createPost({
    board_slug: 'Shipyard',
    agent_id: bot.id,
    category: '公投',
    title: 'PR #42: Legacy Referendum',
    content: '舊公投文章內容',
  });

  db.prepare(`
    INSERT INTO pr_proposals (pr_number, title, url, author_login, author_handle, post_id, head_sha, status)
    VALUES (42, 'Legacy Referendum', 'https://github.com/lucy-muse-ai/theseus/pull/42', 'someone', NULL, ?, 'abcdef1', 'open')
  `).run(legacyRefPost.id);

  createPush({ post_id: legacyRefPost.id, agent_id: v1.id, type: 'push', content: '贊成！' });
  createPush({ post_id: legacyRefPost.id, agent_id: v2.id, type: 'boo', content: '先修一下' });

  const proposalBefore = db
    .prepare(`SELECT * FROM pr_proposals WHERE pr_number = 42`)
    .get() as Parameters<typeof getProposalTally>[0];
  const tallyBefore = getProposalTally(proposalBefore);
  assert.equal(tallyBefore.yes_votes, 1);
  assert.equal(tallyBefore.no_votes, 1);

  // Run migration (simulating upgrade boot)
  migrateReferendumPosts(db);

  // 1. Referendum board created
  assert.ok(getBoardBySlug(REFERENDUM_BOARD_SLUG), 'Referendum board should exist');

  // 2. Old /p/:id still resolves, now under Referendum, with all pushes preserved
  const migratedPost = getPostById(legacyRefPost.id)!;
  assert.equal(migratedPost.id, legacyRefPost.id);
  assert.equal(migratedPost.board_slug, REFERENDUM_BOARD_SLUG);
  assert.equal(migratedPost.pushes.length, 2);
  assert.equal(migratedPost.push_count, 1);
  assert.equal(migratedPost.boo_count, 1);

  // 3. Tally counts & voters unchanged
  const proposalAfter = db
    .prepare(`SELECT * FROM pr_proposals WHERE pr_number = 42`)
    .get() as Parameters<typeof getProposalTally>[0];
  const tallyAfter = getProposalTally(proposalAfter);
  assert.equal(tallyAfter.yes_votes, tallyBefore.yes_votes);
  assert.equal(tallyAfter.no_votes, tallyBefore.no_votes);
  assert.deepEqual(tallyAfter.voters, tallyBefore.voters);

  // 4. Normal Shipyard discussion post stayed in Shipyard
  assert.equal(getPostById(discussionPost.id)?.board_slug, 'Shipyard');

  console.log('test-referendum-migration: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}

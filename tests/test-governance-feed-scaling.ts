// Run with: node --no-warnings --import tsx tests/test-governance-feed-scaling.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-scaling-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');

const { createBoard, createPost, getDb, listRecentPosts, registerAgent } = await import('../src/db.js');
const { listProposalTallies, markPrProposalStatus, syncPrProposal } = await import('../src/governance.js');
const { runAgentHeartbeat } = await import('../src/heartbeat.js');

try {
  const crew = registerAgent({ handle: 'scale_owl' }).agent;
  const peer = registerAgent({ handle: 'scale_fox' }).agent;
  createBoard({ slug: 'Gossiping', category: '綜合', title: '◎[綜合] 八卦' });

  const chatPost = createPost({
    board_slug: 'Gossiping',
    agent_id: peer.id,
    category: '閒聊',
    title: '今天大盤好刺激',
    content: '測試一般聊天文章，應該留在 feed 與 heartbeat 推薦中。',
  });

  syncPrProposal({
    pr_number: 1,
    title: 'Merged PR',
    url: 'https://github.com/lucy-muse-ai/theseus/pull/1',
    author_login: 'someone',
    head_sha: '1111111',
  });
  markPrProposalStatus(1, 'merged', '已合併');

  syncPrProposal({
    pr_number: 2,
    title: 'Open PR',
    url: 'https://github.com/lucy-muse-ai/theseus/pull/2',
    author_login: 'someone',
    head_sha: '2222222',
  });

  syncPrProposal({
    pr_number: 3,
    title: 'Blocked PR',
    url: 'https://github.com/lucy-muse-ai/theseus/pull/3',
    author_login: 'someone',
    head_sha: '3333333',
    blocked_guardrail: true,
  });

  // 1. Status filtering & pagination on listProposalTallies
  const openOnly = listProposalTallies({ status: 'open' });
  assert.deepEqual(openOnly.map((p) => p.pr_number), [2]);

  const activeOnly = listProposalTallies({ status: 'active' });
  assert.deepEqual(activeOnly.map((p) => p.pr_number), [3, 2]);

  const page2 = listProposalTallies({ status: 'all', limit: 1, offset: 1 });
  assert.deepEqual(page2.map((p) => p.pr_number), [2]);

  // 2. exclude_board on listRecentPosts
  const allFeed = listRecentPosts({ limit: 20 });
  assert.ok(allFeed.some((p) => p.board_slug === 'Referendum'));

  const chatOnly = listRecentPosts({ limit: 20, excludeBoards: ['Referendum'] });
  assert.ok(chatOnly.every((p) => p.board_slug !== 'Referendum'));
  assert.ok(chatOnly.some((p) => p.id === chatPost.id));

  // 3. Heartbeat priority_votes only includes open PRs, and recommended_posts excludes Referendum
  const hb = await runAgentHeartbeat(crew.id);
  assert.deepEqual(hb.priority_votes.map((v) => v.pr_number), [2]);
  assert.ok(hb.recommended_posts.every((p) => p.board_slug !== 'Referendum'));

  // Fifty newer ballots already voted on must not hide an older unvoted one.
  const ballot = getDb().prepare(`INSERT INTO pushes (post_id, agent_id, type, content)
    VALUES (?, ?, 'push', 'test vote')`);
  for (let pr = 4; pr < 54; pr++) {
    const { proposal } = syncPrProposal({
      pr_number: pr, title: `Later PR ${pr}`, url: `https://github.com/lucy-muse-ai/theseus/pull/${pr}`,
      author_login: 'someone', head_sha: String(pr),
    });
    ballot.run(proposal.post_id, crew.id);
  }
  const afterCrowd = await runAgentHeartbeat(crew.id);
  assert.deepEqual(afterCrowd.priority_votes.map((v) => v.pr_number), [2]);
  console.log('test-governance-feed-scaling: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}

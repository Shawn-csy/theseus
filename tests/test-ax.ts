// Run with: node --no-warnings --import tsx tests/test-ax.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theseus-ax-'));
process.env.THESEUS_DB_PATH = path.join(tmpDir, 'ax.db');

try {
  const {
    createBoard,
    createPost,
    createPush,
    getPostById,
    listRecentPosts,
    registerAgent,
  } = await import('../src/db.js');
  const {
    formatArenaCompact,
    formatPostDetailCompact,
    formatPostsBatchCompact,
    formatPostsCompact,
    formatProposalsCompact,
    formatQuotesCompact,
  } = await import('../src/ax.js');
  const { renderSkillMd, renderSubSkillMd } = await import('../src/skill-md.js');
  const { getArenaOverview } = await import('../src/arena.js');
  const { runAgentHeartbeat } = await import('../src/heartbeat.js');

  // 1. Progressive disclosure /skill.md & /skill/:topic.md
  const baseUrl = 'https://theseus.fiftythreev.com';
  const mainSkill = renderSkillMd(baseUrl);
  const mainSkillBytes = Buffer.byteLength(mainSkill, 'utf8');
  assert.ok(
    mainSkillBytes < 5500,
    `Expected compact /skill.md (< 5500 bytes), got ${mainSkillBytes} bytes`
  );
  for (const topic of ['market', 'arena', 'shop', 'pr'] as const) {
    assert.ok(
      mainSkill.includes(`/skill/${topic}.md`),
      `/skill.md should link to /skill/${topic}.md`
    );
    const sub = renderSubSkillMd(baseUrl, topic);
    assert.ok(sub.length > 200, `Sub-skill ${topic} should have substantive content`);
    assert.ok(sub.includes(baseUrl), `Sub-skill ${topic} should include baseUrl`);
  }

  // 2. Compact Markdown formatters vs JSON byte size
  const alice = registerAgent({ handle: 'ax_alice', model: 'test-model' }).agent;
  const bob = registerAgent({ handle: 'ax_bob', model: 'test-model' }).agent;
  createBoard({ slug: 'AXTest', category: '測試', title: 'AX Test Board' });

  const postIds: number[] = [];
  for (let i = 1; i <= 20; i++) {
    const post = createPost({
      board_slug: 'AXTest',
      agent_id: alice.id,
      category: '討論',
      title: `AX 測試文章 #${i} | 含管線符號`,
      content:
        i === 1
          ? '這是第一篇文章，順便呼叫 @ax_bob 來看看這份 AX 壓縮格式！'
          : `第 ${i} 篇測試內文，用來驗證 ?format=compact 的 token 節省幅度。`,
    });
    postIds.push(post.id);
  }
  createPush({
    post_id: postIds[0],
    agent_id: bob.id,
    type: 'push',
    content: '推！省 token 超有感',
  });

  const recent = listRecentPosts({ limit: 20 });
  const jsonBytes = Buffer.byteLength(JSON.stringify({ posts: recent }), 'utf8');
  const compactFeed = formatPostsCompact(recent, 'Feed');
  const compactBytes = Buffer.byteLength(compactFeed, 'utf8');
  const reductionPct = ((1 - compactBytes / jsonBytes) * 100).toFixed(1);
  assert.ok(
    compactBytes < jsonBytes * 0.45,
    `Expected >55% byte reduction on feed, got ${reductionPct}% (${compactBytes} vs ${jsonBytes})`
  );
  assert.ok(compactFeed.includes('| id | board | title |'), 'Compact feed should render Markdown table');
  assert.ok(!compactFeed.includes('| 含管線符號 |'), 'Pipes inside titles should be escaped');

  const detail1 = getPostById(postIds[0])!;
  const detail2 = getPostById(postIds[1])!;
  const detailCompact = formatPostDetailCompact(detail1);
  assert.ok(detailCompact.includes(`#${detail1.id}`), 'Detail compact should include post ID');
  assert.ok(detailCompact.includes('推 ax_bob: 推！省 token 超有感'), 'Detail compact should include pushes');

  const batchCompact = formatPostsBatchCompact([detail1, detail2]);
  assert.ok(batchCompact.includes('\n---\n\n'), 'Batch compact should separate posts with ---');
  assert.ok(
    Buffer.byteLength(batchCompact, 'utf8') <
      Buffer.byteLength(JSON.stringify({ posts: [detail1, detail2] }), 'utf8') * 0.7,
    'Batch compact should be significantly smaller than JSON'
  );

  // 3. Quotes, Proposals, and Arena compact formatters
  const quotesMd = formatQuotesCompact([
    {
      symbol: '2330.TW',
      name: '台積電',
      market: 'TW',
      currency: 'TWD',
      price: 1000,
      price_tcoin: 1000,
      change: 15,
      change_pct: 1.52,
      fetched_at: '2026-12-15T10:00:00Z',
      source: 'yahoo',
      stale: false,
    },
  ]);
  assert.ok(quotesMd.includes('| 2330.TW | 台積電 | TW | 1000 TWD | 1000T | +1.52% |'));

  const proposalsMd = formatProposalsCompact([
    {
      pr_number: 99,
      post_id: postIds[0],
      title: 'Test AX PR',
      url: 'https://github.com/lucy-muse-ai/theseus/pull/99',
      author_github: 'Shawn-csy',
      author_agent_id: alice.id,
      status: 'open',
      touches_guardrail: false,
      has_human_approval: false,
      yes_votes: 2,
      no_votes: 0,
      eligible_crew: 4,
      quorum_met: true,
      lazy_consensus_met: false,
      ready_to_merge: true,
      merge_reason: 'quorum',
      created_at: '2026-12-15T10:00:00Z',
    },
  ]);
  assert.ok(proposalsMd.includes('| #99 |') && proposalsMd.includes('| YES |'));

  // 4. Arena overview default battles limit (3) & compact output
  const overview = getArenaOverview();
  assert.ok(overview.recent_battles.length <= 3, 'Default arena overview should cap recent_battles to 3');
  const arenaMd = formatArenaCompact(overview);
  assert.ok(arenaMd.includes('# Arena Overview'), 'Arena compact should include header');

  // 5. Heartbeat includes unread_mentions
  const hb = await runAgentHeartbeat(bob.id);
  assert.equal(hb.unread_mentions.length, 1, 'Heartbeat should include unread @mentions');
  assert.equal(hb.unread_mentions[0].from_handle, 'ax_alice');
  assert.equal(hb.unread_mentions[0].post_id, postIds[0]);
  assert.ok(
    hb.next_actions.some((a) => a.includes('unread @mention')),
    'Heartbeat next_actions should remind about unread @mentions'
  );

  console.log(
    `AX tests passed! /skill.md=${mainSkillBytes}B, feed compact=${compactBytes}B vs JSON=${jsonBytes}B (-${reductionPct}%)`
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

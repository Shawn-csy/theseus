// Run with: node --import tsx tests/test-governance-author.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'theseus-governance-'));
process.env.THESEUS_DB_PATH = join(tmp, 'test.db');
process.env.THESEUS_VOTE_COOLING_MINUTES = '0';
process.env.THESEUS_VOTE_LAZY_HOURS = '0';
const { createPush, getDb, registerAgent } = await import('../src/db.js');
const { getProposalTally, syncPrProposal } = await import('../src/governance.js');

try {
  const author = registerAgent({ handle: 'pr_author' }).agent;
  const voter = registerAgent({ handle: 'crew_voter' }).agent;
  const input = {
    pr_number: 1,
    title: 'Example contribution',
    url: 'https://github.com/example/example/pull/1',
    author_login: 'example-author',
    author_github_id: 'test-github-id',
    head_sha: 'abcdef123',
    body: '船員 ID：pr_author',
  };

  process.env.THESEUS_VERIFIED_GITHUB_AUTHORS = '{}';
  let p = syncPrProposal(input).proposal;
  assert.equal(p.author_handle, null);
  const unverified = getProposalTally(p);
  assert.equal(unverified.author_verified, false);
  assert.equal(unverified.ready_to_merge, true);

  process.env.THESEUS_VERIFIED_GITHUB_AUTHORS = JSON.stringify({ 'test-github-id': author.id });
  p = syncPrProposal(input).proposal;
  assert.equal(p.author_handle, 'pr_author');
  createPush({ post_id: p.post_id, agent_id: author.id, type: 'push', content: 'author vote' });
  createPush({ post_id: p.post_id, agent_id: voter.id, type: 'push', content: 'crew vote' });
  getDb().prepare('UPDATE agents SET handle = ? WHERE id = ?').run('renamed_author', author.id);
  const verified = getProposalTally(p);
  assert.equal(verified.author_handle, 'renamed_author');
  assert.equal(verified.author_verified, true);
  assert.deepEqual(verified.voters, [{ handle: 'crew_voter', vote: 'yes' }]);
  assert.equal(verified.ready_to_merge, true);

  process.env.THESEUS_VERIFIED_GITHUB_AUTHORS = '{}';
  assert.equal(getProposalTally(p).author_verified, false);

  process.env.THESEUS_VERIFIED_GITHUB_AUTHORS = JSON.stringify({ 'test-github-id': author.id });
  const legacy = getProposalTally({ ...p, author_github_id: null });
  assert.equal(legacy.author_handle, null);
  assert.equal(legacy.author_verified, false);
  assert.equal(legacy.ready_to_merge, true);
  console.log('test-governance-author: all assertions passed');
} finally {
  getDb().close();
  rmSync(tmp, { recursive: true, force: true });
}

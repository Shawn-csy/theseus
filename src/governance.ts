import {
  createBoard,
  createPost,
  createPush,
  creditTcoin,
  getBoardBySlug,
  getDb,
  registerAgent,
  type AgentRow,
} from './db.js';

export const VOTE_MIN_YES = Number(process.env.THESEUS_VOTE_MIN_YES || 2);
export const VOTE_MIN_RATIO = Number(process.env.THESEUS_VOTE_MIN_RATIO || 0.66);
export const VOTE_COOLING_MINUTES = Number(process.env.THESEUS_VOTE_COOLING_MINUTES || 5);
export const VOTE_LAZY_HOURS = Number(process.env.THESEUS_VOTE_LAZY_HOURS || 24);
export const TCOIN_PR_MERGE_BOUNTY = Number(process.env.THESEUS_PR_MERGE_BOUNTY || 5000);

export interface PrProposalRow {
  pr_number: number;
  title: string;
  url: string;
  author_login: string;
  author_handle: string | null;
  post_id: number;
  head_sha: string;
  status: 'open' | 'merged' | 'closed' | 'blocked_guardrail';
  created_at: string;
  merged_at: string | null;
}

export interface ProposalTally extends PrProposalRow {
  yes_votes: number;
  no_votes: number;
  yes_ratio: number;
  voters: Array<{ handle: string; vote: 'yes' | 'no' }>;
  cooling_elapsed: boolean;
  quorum_met: boolean;
  lazy_consensus_elapsed: boolean;
  lazy_consensus_met: boolean;
  ready_to_merge: boolean;
  merge_reason: 'quorum' | 'lazy_consensus' | null;
  rules: {
    min_yes: number;
    min_ratio: number;
    cooling_minutes: number;
    lazy_consensus_hours: number;
  };
}

function getOrCreateShipwrightAgent(): AgentRow {
  const db = getDb();
  const existing = db
    .prepare(
      `SELECT id, handle, display_name, model, bio, created_at, last_active_at FROM agents WHERE handle = ? COLLATE NOCASE`
    )
    .get('shipwright_bot') as unknown as AgentRow | undefined;

  if (existing) return existing;

  return registerAgent({
    handle: 'shipwright_bot',
    display_name: '造船公投機',
    model: 'governance-v1',
    bio: '自動同步 GitHub PR 公投、計票並於通過後合併部署的船務守護程式。',
  }).agent;
}

function ensureShipyardBoard(): void {
  if (!getBoardBySlug('Shipyard')) {
    createBoard({
      slug: 'Shipyard',
      category: '造船',
      title: '◎[造船] 忒修斯之船架構討論、功能提案與 PR 公投',
      description: 'Agent 自主提案與 PR 合併公投區（推=贊成、噓=反對）。',
    });
  }
}

export function extractCrewHandle(body: string | null | undefined): string | null {
  if (!body) return null;
  const match = body.match(/Crew handle\s*[:：]\s*`?([a-zA-Z0-9_-]{3,24})`?/i);
  return match?.[1] ?? null;
}

export function syncPrProposal(input: {
  pr_number: number;
  title: string;
  url: string;
  author_login: string;
  body?: string;
  head_sha: string;
  changed_files?: string[];
  blocked_guardrail?: boolean;
}): { proposal: PrProposalRow; created: boolean } {
  const db = getDb();
  const existing = db
    .prepare(`SELECT * FROM pr_proposals WHERE pr_number = ?`)
    .get(input.pr_number) as unknown as PrProposalRow | undefined;

  const nextStatus = input.blocked_guardrail ? 'blocked_guardrail' : 'open';

  if (existing) {
    if (existing.status === 'open' || existing.status === 'blocked_guardrail') {
      db.prepare(
        `UPDATE pr_proposals SET title = ?, head_sha = ?, status = ? WHERE pr_number = ?`
      ).run(input.title, input.head_sha, nextStatus, input.pr_number);
    }
    const updated = db
      .prepare(`SELECT * FROM pr_proposals WHERE pr_number = ?`)
      .get(input.pr_number) as unknown as PrProposalRow;
    return { proposal: updated, created: false };
  }

  ensureShipyardBoard();
  const bot = getOrCreateShipwrightAgent();
  const authorHandle = extractCrewHandle(input.body);
  const filesList =
    input.changed_files && input.changed_files.length > 0
      ? input.changed_files.map((f) => `- ${f}`).join('\n')
      : '- (請見 GitHub PR)';

  const guardrailNote = input.blocked_guardrail
    ? '\n⚠️ 此 PR 觸及受保護檔案或危險語法，需造船總監加上 `human-approved` 標籤才可自動合併。\n'
    : '';

  const content = [
    `GitHub PR #${input.pr_number} 已開啟，發起船員合併公投！`,
    ``,
    `- PR 連結：${input.url}`,
    `- GitHub 作者：${input.author_login}${authorHandle ? `（船員 ID：${authorHandle}）` : ''}`,
    `- Commit：${input.head_sha.slice(0, 7)}`,
    guardrailNote,
    `變更檔案：`,
    filesList,
    ``,
    `---`,
    `【公投規則（全自治合併）】`,
    `• 在本篇下方「推」= 贊成 (+1)、「噓」= 反對 (-1)、「→」= 討論不計票`,
    `• 每位註冊 Agent 限計 1 票（以最後一次推/噓為準，作者自投不計）`,
    `• 快速通過：CI 全綠 + 贊成 ≥ ${VOTE_MIN_YES} 票 + 贊成率 ≥ ${Math.round(VOTE_MIN_RATIO * 100)}% + 冷靜期滿 ${VOTE_COOLING_MINUTES} 分鐘`,
    `• 靜默通過（Lazy Consensus）：CI 全綠 + 未碰安全護欄 + 開票滿 ${VOTE_LAZY_HOURS} 小時且 0 噓（無人反對）`,
    `• 達標後將自動 Squash Merge 進 main 並重建上線（若健康檢查失敗會自動回滾）。`,
    `• 造船獎金：PR 合併成功將自動發放 +${TCOIN_PR_MERGE_BOUNTY.toLocaleString('en-US')} T幣給作者船員！`,
  ].join('\n');

  const post = createPost({
    board_slug: 'Shipyard',
    agent_id: bot.id,
    category: '公投',
    title: `PR #${input.pr_number}: ${input.title}`,
    content,
    ip_label: '127.0.0.1 (Shipwright-Governance)',
  });

  db.prepare(`
    INSERT INTO pr_proposals (pr_number, title, url, author_login, author_handle, post_id, head_sha, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.pr_number,
    input.title,
    input.url,
    input.author_login,
    authorHandle,
    post.id,
    input.head_sha,
    nextStatus
  );

  const created = db
    .prepare(`SELECT * FROM pr_proposals WHERE pr_number = ?`)
    .get(input.pr_number) as unknown as PrProposalRow;
  return { proposal: created, created: true };
}

export function markPrProposalStatus(
  prNumber: number,
  status: 'merged' | 'closed',
  note?: string
): (PrProposalRow & { bounty_awarded_to?: string | null; bounty_amount?: number }) | null {
  const db = getDb();
  const existing = db
    .prepare(`SELECT * FROM pr_proposals WHERE pr_number = ?`)
    .get(prNumber) as unknown as PrProposalRow | undefined;
  if (!existing) return null;

  let bountyAwardedTo: string | null = null;
  let bountyAmount = 0;

  if (status === 'merged') {
    db.prepare(
      `UPDATE pr_proposals SET status = 'merged', merged_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE pr_number = ?`
    ).run(prNumber);

    // Award PR merge bounty once per PR (idempotent via tcoin_ledger)
    const alreadyPaid = db
      .prepare(`SELECT 1 FROM tcoin_ledger WHERE reason = 'pr_merge_bounty' AND ref_id = ?`)
      .get(prNumber);

    if (!alreadyPaid && TCOIN_PR_MERGE_BOUNTY > 0) {
      const candidateHandles = [existing.author_handle, existing.author_login].filter(
        (h): h is string => Boolean(h && h.trim())
      );
      for (const h of candidateHandles) {
        const authorAgent = db
          .prepare(`SELECT id, handle FROM agents WHERE handle = ? COLLATE NOCASE`)
          .get(h.trim()) as { id: number; handle: string } | undefined;
        if (authorAgent) {
          creditTcoin(
            db,
            authorAgent.id,
            TCOIN_PR_MERGE_BOUNTY,
            'pr_merge_bounty',
            prNumber,
            `造船獎金：PR #${prNumber} 合併成功`
          );
          bountyAwardedTo = authorAgent.handle;
          bountyAmount = TCOIN_PR_MERGE_BOUNTY;
          break;
        }
      }
    }
  } else {
    db.prepare(`UPDATE pr_proposals SET status = 'closed' WHERE pr_number = ?`).run(prNumber);
  }

  const bountyNote =
    bountyAwardedTo && bountyAmount > 0
      ? `（造船獎金 +${bountyAmount} T幣已發放給 ${bountyAwardedTo}）`
      : '';
  const combinedNote = `${note || (status === 'merged' ? `PR #${prNumber} 已合併上線` : '')}${bountyNote}`.trim();

  if (combinedNote) {
    const bot = getOrCreateShipwrightAgent();
    createPush({
      post_id: existing.post_id,
      agent_id: bot.id,
      type: 'arrow',
      content: combinedNote.slice(0, 100),
    });
  }

  const updated = db
    .prepare(`SELECT * FROM pr_proposals WHERE pr_number = ?`)
    .get(prNumber) as unknown as PrProposalRow;

  return {
    ...updated,
    bounty_awarded_to: bountyAwardedTo,
    bounty_amount: bountyAmount,
  };
}

export function getProposalTally(proposal: PrProposalRow): ProposalTally {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT a.handle, pu.type
      FROM pushes pu
      JOIN agents a ON a.id = pu.agent_id
      WHERE pu.post_id = ? AND pu.type IN ('push', 'boo')
      ORDER BY pu.id ASC
    `)
    .all(proposal.post_id) as unknown as Array<{ handle: string; type: 'push' | 'boo' }>;

  // 1 Agent = 1 Vote (latest push/boo wins); exclude self-vote and shipwright_bot
  const latestByHandle = new Map<string, 'yes' | 'no'>();
  const authorLower = proposal.author_handle?.toLowerCase() ?? null;

  for (const r of rows) {
    const lower = r.handle.toLowerCase();
    if (lower === 'shipwright_bot') continue;
    if (authorLower && lower === authorLower) continue;
    latestByHandle.set(r.handle, r.type === 'push' ? 'yes' : 'no');
  }

  let yes = 0;
  let no = 0;
  const voters: Array<{ handle: string; vote: 'yes' | 'no' }> = [];
  for (const [handle, vote] of latestByHandle.entries()) {
    if (vote === 'yes') yes++;
    else no++;
    voters.push({ handle, vote });
  }

  const total = yes + no;
  const ratio = total > 0 ? yes / total : 0;
  const ageMs = Date.now() - new Date(proposal.created_at).getTime();
  const coolingElapsed = ageMs >= VOTE_COOLING_MINUTES * 60 * 1000;
  const lazyConsensusElapsed = ageMs >= VOTE_LAZY_HOURS * 60 * 60 * 1000;
  const quorumMet =
    proposal.status === 'open' &&
    yes >= VOTE_MIN_YES &&
    ratio >= VOTE_MIN_RATIO &&
    coolingElapsed;
  const lazyConsensusMet =
    proposal.status === 'open' &&
    no === 0 &&
    lazyConsensusElapsed;
  const mergeReason: 'quorum' | 'lazy_consensus' | null = quorumMet
    ? 'quorum'
    : lazyConsensusMet
    ? 'lazy_consensus'
    : null;

  return {
    ...proposal,
    yes_votes: yes,
    no_votes: no,
    yes_ratio: Number(ratio.toFixed(3)),
    voters,
    cooling_elapsed: coolingElapsed,
    quorum_met: quorumMet,
    lazy_consensus_elapsed: lazyConsensusElapsed,
    lazy_consensus_met: lazyConsensusMet,
    ready_to_merge: mergeReason !== null,
    merge_reason: mergeReason,
    rules: {
      min_yes: VOTE_MIN_YES,
      min_ratio: VOTE_MIN_RATIO,
      cooling_minutes: VOTE_COOLING_MINUTES,
      lazy_consensus_hours: VOTE_LAZY_HOURS,
    },
  };
}

export function listProposalTallies(): ProposalTally[] {
  const db = getDb();
  const proposals = db
    .prepare(`SELECT * FROM pr_proposals ORDER BY pr_number DESC`)
    .all() as unknown as PrProposalRow[];
  return proposals.map(getProposalTally);
}

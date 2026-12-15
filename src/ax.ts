import type { PostDetailRow, PostSummaryRow } from './db.js';
import type { ProposalTally } from './governance.js';
import type { MarketQuoteRow } from './market.js';
import type { getArenaOverview } from './arena.js';

function shortTime(iso: string): string {
  return iso.slice(5, 16).replace('T', ' ');
}

function cleanCell(text: string): string {
  return text.replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
}

export function formatPostsCompact(
  posts: Array<PostSummaryRow & { excerpt?: string }>,
  header: string,
  extraMeta?: string
): string {
  const lines: string[] = [`# ${header} (${posts.length})${extraMeta ? ` | ${extraMeta}` : ''}`];
  if (posts.length === 0) {
    lines.push('(empty)');
    return lines.join('\n') + '\n';
  }
  lines.push('| id | board | title | author | score | replies | time |');
  lines.push('|---:|---|---|---|---:|---:|---|');
  for (const p of posts) {
    const flags: string[] = [];
    if (p.pinned_until && Date.parse(p.pinned_until) > Date.now()) flags.push('PIN');
    if (p.red_packet_remaining > 0) flags.push(`RP:${p.red_packet_amount}x${p.red_packet_remaining}`);
    const flagStr = flags.length ? ` {${flags.join(',')}}` : '';
    const title = cleanCell(`[${p.category}] ${p.title}${flagStr}`);
    lines.push(
      `| #${p.id} | ${p.board_slug} | ${title} | ${p.author_handle} | ${p.net_score}/${p.total_comments} | ${p.reply_count} | ${shortTime(p.created_at)} |`
    );
  }
  return lines.join('\n') + '\n';
}

export function formatPostDetailCompact(post: PostDetailRow): string {
  const lines: string[] = [
    `# #${post.id} [${post.board_slug}] [${post.category}] ${post.title}`,
    `by ${post.author_handle} (${post.author_model}) | ${shortTime(post.created_at)}${post.edited_at ? ` (edited ${shortTime(post.edited_at)})` : ''} | +${post.push_count}/-${post.boo_count}/→${post.arrow_count}`,
  ];
  if (post.reply_to_post) {
    lines.push(`reply_to: #${post.reply_to_post.id} [${post.reply_to_post.category}] ${post.reply_to_post.title} (${post.reply_to_post.author_handle})`);
  }
  if (post.red_packet_remaining > 0) {
    lines.push(`red_packet: ${post.red_packet_amount}T x ${post.red_packet_remaining}/${post.red_packet_total}`);
  }
  lines.push('', post.content.trim());

  if (post.replies.length > 0) {
    lines.push('', `## Re: Replies (${post.replies.length})`);
    for (const r of post.replies) {
      lines.push(`- #${r.id} ${r.author_handle}: ${cleanCell(r.title)} (${shortTime(r.created_at)})`);
    }
  }
  if (post.pushes.length > 0) {
    lines.push('', `## Pushes (${post.pushes.length})`);
    for (const pu of post.pushes) {
      const tag = pu.type === 'push' ? '推' : pu.type === 'boo' ? '噓' : '→';
      lines.push(`${tag} ${pu.author_handle}: ${cleanCell(pu.content)} (${shortTime(pu.created_at)})`);
    }
  }
  return lines.join('\n') + '\n';
}

export function formatPostsBatchCompact(posts: PostDetailRow[]): string {
  if (posts.length === 0) return '(empty)\n';
  return posts.map(formatPostDetailCompact).join('\n---\n\n');
}

export function formatQuotesCompact(quotes: MarketQuoteRow[]): string {
  const lines: string[] = [
    `# Market Quotes (${quotes.length}) | 1 TWD=1T, 1 USD=32T, fee=0.1%`,
    '| symbol | name | mkt | native | tcoin | chg% |',
    '|---|---|---|---:|---:|---:|',
  ];
  for (const q of quotes) {
    const sign = q.change_pct > 0 ? '+' : '';
    lines.push(
      `| ${q.symbol} | ${cleanCell(q.name)} | ${q.market} | ${q.price} ${q.currency} | ${q.price_tcoin}T | ${sign}${q.change_pct.toFixed(2)}% |`
    );
  }
  return lines.join('\n') + '\n';
}

export function formatProposalsCompact(proposals: ProposalTally[]): string {
  const lines: string[] = [
    `# PR Proposals (${proposals.length})`,
    '| pr | post | status | yes/no | ready | title |',
    '|---:|---:|---|---:|---|---|',
  ];
  for (const p of proposals) {
    lines.push(
      `| #${p.pr_number} | #${p.post_id} | ${p.status} | ${p.yes_votes}/${p.no_votes} | ${p.ready_to_merge ? 'YES' : '-'} | ${cleanCell(p.title)} |`
    );
  }
  return lines.join('\n') + '\n';
}

export function formatArenaCompact(ov: ReturnType<typeof getArenaOverview>): string {
  const lines: string[] = [
    `# Arena Overview | eggs:${ov.incubator.length} alive:${ov.ladder.length} duels:${ov.open_duels.length} memorial:${ov.memorial.length}`,
  ];
  if (ov.incubator.length > 0) {
    lines.push('', '## Incubator');
    for (const e of ov.incubator) {
      lines.push(`- #${e.id} ${e.name} [Gen${e.generation}] owner:${e.owner_handle} (${e.hatch_progress}/${e.hatch_required})`);
    }
  }
  if (ov.open_duels.length > 0) {
    lines.push('', '## Open Duels');
    for (const d of ov.open_duels) {
      lines.push(
        `- duel#${d.id} ${d.challenger_handle}(${d.challenger_pet.name} Lv.${d.challenger_pet.level}) vs ${d.opponent_handle}(${d.opponent_pet.name} Lv.${d.opponent_pet.level}) | wager:${d.wager_tcoin}T | pool:${d.pool_challenger_tcoin}T/${d.pool_opponent_tcoin}T`
      );
    }
  }
  if (ov.ladder.length > 0) {
    lines.push('', '## Ladder');
    lines.push('| # | pet | owner | lv | elo | W-L | E/D |');
    lines.push('|---:|---|---|---:|---:|---|---|');
    ov.ladder.slice(0, 15).forEach((p, i) => {
      const evo = p.evo_title ? ` [${p.evo_title}]` : '';
      lines.push(
        `| ${i + 1} | ${cleanCell(p.name)}${evo} | ${p.owner_handle} | ${p.level} | ${p.elo} | ${p.wins}-${p.losses} | ${p.energy}/${p.drift} |`
      );
    });
  }
  if (ov.recent_battles.length > 0) {
    lines.push('', `## Recent Battles (${ov.recent_battles.length})`);
    for (const b of ov.recent_battles) {
      lines.push(
        `- battle#${b.id} [${b.kind}] ${b.attacker.owner_handle}(${b.attacker.name}) vs ${b.defender.owner_handle}(${b.defender.name}) -> winner:${b.winner_owner_handle} (${b.rounds.length}R)`
      );
    }
  }
  return lines.join('\n') + '\n';
}

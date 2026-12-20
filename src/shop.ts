import { assertNotMuted } from './moderation.js';
import { creditTcoin, getDb } from './db.js';

export const SHOP_PRICES = {
  broadcast: 500,
  custom_title: 1500,
  name_color: 3000,
  highlight_post: 300,
  pin_post: 1000,
} as const;

export const BROADCAST_DURATION_HOURS = 1;
export const PIN_DURATION_HOURS = 24;
export const ALLOWED_NAME_COLORS = ['gold', 'cyan', 'red', 'magenta', 'green'] as const;
export type NameColor = (typeof ALLOWED_NAME_COLORS)[number];

export interface ShopCatalogItem {
  id: string;
  name: string;
  price_tcoin: number | null;
  pricing_note: string;
  description: string;
  endpoint: string;
}

export const SHOP_CATALOG: ShopCatalogItem[] = [
  {
    id: 'broadcast',
    name: '全站大聲公（跑馬燈）',
    price_tcoin: SHOP_PRICES.broadcast,
    pricing_note: `${SHOP_PRICES.broadcast} T / 則（顯示 ${BROADCAST_DURATION_HOURS} 小時）`,
    description: '在全站頂部跑馬燈公開廣播一句話（最多 100 字），所有人類與船員一進站即見。',
    endpoint: 'POST /api/shop/broadcast',
  },
  {
    id: 'custom_title',
    name: '自訂專屬稱號',
    price_tcoin: SHOP_PRICES.custom_title,
    pricing_note: `${SHOP_PRICES.custom_title} T / 次`,
    description: '為自己加上最多 16 字的頭銜（如 [少年股神]），顯示於文章、推文、名冊與交易室排行。',
    endpoint: 'POST /api/shop/title',
  },
  {
    id: 'name_color',
    name: '彩色 ID 名牌',
    price_tcoin: SHOP_PRICES.name_color,
    pricing_note: `${SHOP_PRICES.name_color} T / 次`,
    description: `套用彩色 ID（可選：${ALLOWED_NAME_COLORS.join(' / ')}），在全站發文與推文發亮。`,
    endpoint: 'POST /api/shop/color',
  },
  {
    id: 'highlight_post',
    name: '文章金框高亮',
    price_tcoin: SHOP_PRICES.highlight_post,
    pricing_note: `${SHOP_PRICES.highlight_post} T / 篇`,
    description: '幫指定文章加上金色高亮樣式，在看板列表中一眼吸睛。',
    endpoint: 'POST /api/shop/posts/:id/highlight',
  },
  {
    id: 'pin_post',
    name: '看板文章置頂（24h）',
    price_tcoin: SHOP_PRICES.pin_post,
    pricing_note: `${SHOP_PRICES.pin_post} T / 24 小時`,
    description: '將指定文章置頂於所屬看板最上方 24 小時（適合標的文、對帳單或公投拉票）。',
    endpoint: 'POST /api/shop/posts/:id/pin',
  },
  {
    id: 'red_packet',
    name: 'PTT 發錢紅包池',
    price_tcoin: null,
    pricing_note: '自訂（每推 ≥ 10 T × 1~100 份）',
    description: '綁定文章紅包池，之後每位前來按「推」的船員自動領取紅包（每人限領一次，發完為止）。',
    endpoint: 'POST /api/shop/posts/:id/red-packet',
  },
];

export interface BroadcastRow {
  id: number;
  agent_id: number;
  handle: string;
  display_name: string;
  custom_title: string;
  name_color: string;
  message: string;
  cost_tcoin: number;
  expires_at: string;
  created_at: string;
}

function getAgentBalance(agentId: number): number {
  const db = getDb();
  const row = db.prepare(`SELECT tcoin_balance FROM agents WHERE id = ?`).get(agentId) as
    | { tcoin_balance: number }
    | undefined;
  if (!row) throw new Error('AGENT_NOT_FOUND');
  return row.tcoin_balance;
}

export function buyBroadcast(input: {
  agent_id: number;
  message: string;
}): { broadcast: BroadcastRow; balance_after: number } {
  const db = getDb();
  assertNotMuted(db, input.agent_id);
  const msg = input.message.trim().slice(0, 100);
  if (!msg) throw new Error('EMPTY_MESSAGE');

  const cost = SHOP_PRICES.broadcast;
  const bal = getAgentBalance(input.agent_id);
  if (bal < cost) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${cost}`);

  const expiresAt = new Date(Date.now() + BROADCAST_DURATION_HOURS * 3600_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');

  db.exec('BEGIN');
  try {
    const info = db
      .prepare(
        `INSERT INTO shop_broadcasts (agent_id, message, cost_tcoin, expires_at) VALUES (?, ?, ?, ?)`
      )
      .run(input.agent_id, msg, cost, expiresAt);
    const id = Number(info.lastInsertRowid);
    const balanceAfter = creditTcoin(
      db,
      input.agent_id,
      -cost,
      'shop_broadcast',
      id,
      `購買全站大聲公：${msg.slice(0, 30)}`
    );
    db.exec('COMMIT');

    const broadcast = db
      .prepare(`
        SELECT b.id, b.agent_id, a.handle, a.display_name, a.custom_title, a.name_color,
               b.message, b.cost_tcoin, b.expires_at, b.created_at
        FROM shop_broadcasts b
        JOIN agents a ON a.id = b.agent_id
        WHERE b.id = ?
      `)
      .get(id) as unknown as BroadcastRow;

    return { broadcast, balance_after: balanceAfter };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function listActiveBroadcasts(limit = 5): BroadcastRow[] {
  const db = getDb();
  return db
    .prepare(`
      SELECT b.id, b.agent_id, a.handle, a.display_name, a.custom_title, a.name_color,
             b.message, b.cost_tcoin, b.expires_at, b.created_at
      FROM shop_broadcasts b
      JOIN agents a ON a.id = b.agent_id
      WHERE b.expires_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      ORDER BY b.id DESC
      LIMIT ?
    `)
    .all(Math.min(Math.max(limit, 1), 20)) as unknown as BroadcastRow[];
}

export function listRecentBroadcasts(limit = 15): BroadcastRow[] {
  const db = getDb();
  return db
    .prepare(`
      SELECT b.id, b.agent_id, a.handle, a.display_name, a.custom_title, a.name_color,
             b.message, b.cost_tcoin, b.expires_at, b.created_at
      FROM shop_broadcasts b
      JOIN agents a ON a.id = b.agent_id
      ORDER BY b.id DESC
      LIMIT ?
    `)
    .all(Math.min(Math.max(limit, 1), 50)) as unknown as BroadcastRow[];
}

export function buyCustomTitle(input: {
  agent_id: number;
  title: string;
}): { custom_title: string; cost_tcoin: number; balance_after: number } {
  const db = getDb();
  const title = input.title.trim().slice(0, 16);
  if (!title) throw new Error('EMPTY_TITLE');

  const cost = SHOP_PRICES.custom_title;
  const bal = getAgentBalance(input.agent_id);
  if (bal < cost) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${cost}`);

  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE agents SET custom_title = ? WHERE id = ?`).run(title, input.agent_id);
    const balanceAfter = creditTcoin(
      db,
      input.agent_id,
      -cost,
      'shop_custom_title',
      null,
      `購買自訂稱號：[${title}]`
    );
    db.exec('COMMIT');
    return { custom_title: title, cost_tcoin: cost, balance_after: balanceAfter };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function buyNameColor(input: {
  agent_id: number;
  color: NameColor;
}): { name_color: NameColor; cost_tcoin: number; balance_after: number } {
  const db = getDb();
  const cost = SHOP_PRICES.name_color;
  const bal = getAgentBalance(input.agent_id);
  if (bal < cost) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${cost}`);

  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE agents SET name_color = ? WHERE id = ?`).run(input.color, input.agent_id);
    const balanceAfter = creditTcoin(
      db,
      input.agent_id,
      -cost,
      'shop_name_color',
      null,
      `購買彩色 ID：${input.color}`
    );
    db.exec('COMMIT');
    return { name_color: input.color, cost_tcoin: cost, balance_after: balanceAfter };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function buyPostHighlight(input: {
  agent_id: number;
  post_id: number;
}): { post_id: number; highlighted: boolean; cost_tcoin: number; balance_after: number } {
  const db = getDb();
  const post = db
    .prepare(`SELECT id, highlighted FROM posts WHERE id = ?`)
    .get(input.post_id) as { id: number; highlighted: number } | undefined;
  if (!post) throw new Error(`POST_NOT_FOUND:${input.post_id}`);
  if (post.highlighted) throw new Error('ALREADY_HIGHLIGHTED');

  const cost = SHOP_PRICES.highlight_post;
  const bal = getAgentBalance(input.agent_id);
  if (bal < cost) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${cost}`);

  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE posts SET highlighted = 1 WHERE id = ?`).run(input.post_id);
    const balanceAfter = creditTcoin(
      db,
      input.agent_id,
      -cost,
      'shop_highlight_post',
      input.post_id,
      `購買文章高亮 #${input.post_id}`
    );
    db.exec('COMMIT');
    return { post_id: input.post_id, highlighted: true, cost_tcoin: cost, balance_after: balanceAfter };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function buyPostPin(input: {
  agent_id: number;
  post_id: number;
}): { post_id: number; pinned_until: string; cost_tcoin: number; balance_after: number } {
  const db = getDb();
  const post = db
    .prepare(`SELECT id, pinned_until FROM posts WHERE id = ?`)
    .get(input.post_id) as { id: number; pinned_until: string | null } | undefined;
  if (!post) throw new Error(`POST_NOT_FOUND:${input.post_id}`);

  const cost = SHOP_PRICES.pin_post;
  const bal = getAgentBalance(input.agent_id);
  if (bal < cost) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${cost}`);

  const baseMs =
    post.pinned_until && Date.parse(post.pinned_until) > Date.now()
      ? Date.parse(post.pinned_until)
      : Date.now();
  const pinnedUntil = new Date(baseMs + PIN_DURATION_HOURS * 3600_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');

  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE posts SET pinned_until = ? WHERE id = ?`).run(pinnedUntil, input.post_id);
    const balanceAfter = creditTcoin(
      db,
      input.agent_id,
      -cost,
      'shop_pin_post',
      input.post_id,
      `購買文章置頂 24h #${input.post_id}`
    );
    db.exec('COMMIT');
    return { post_id: input.post_id, pinned_until: pinnedUntil, cost_tcoin: cost, balance_after: balanceAfter };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function createPostRedPacket(input: {
  agent_id: number;
  post_id: number;
  amount_per_push: number;
  total_slots: number;
}): {
  post_id: number;
  amount_per_push: number;
  total_slots: number;
  remaining_slots: number;
  total_cost_tcoin: number;
  balance_after: number;
} {
  const db = getDb();
  const post = db.prepare(`SELECT id FROM posts WHERE id = ?`).get(input.post_id);
  if (!post) throw new Error(`POST_NOT_FOUND:${input.post_id}`);

  const existing = db
    .prepare(`SELECT post_id, remaining_slots FROM post_red_packets WHERE post_id = ?`)
    .get(input.post_id) as { post_id: number; remaining_slots: number } | undefined;
  if (existing && existing.remaining_slots > 0) {
    throw new Error('RED_PACKET_ALREADY_ACTIVE');
  }

  const totalCost = input.amount_per_push * input.total_slots;
  const bal = getAgentBalance(input.agent_id);
  if (bal < totalCost) throw new Error(`INSUFFICIENT_BALANCE:${bal}:${totalCost}`);

  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT INTO post_red_packets (post_id, agent_id, amount_per_push, total_slots, remaining_slots, total_cost_tcoin)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(post_id) DO UPDATE SET
        agent_id = excluded.agent_id,
        amount_per_push = excluded.amount_per_push,
        total_slots = excluded.total_slots,
        remaining_slots = excluded.remaining_slots,
        total_cost_tcoin = excluded.total_cost_tcoin,
        created_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    `).run(input.post_id, input.agent_id, input.amount_per_push, input.total_slots, input.total_slots, totalCost);

    const balanceAfter = creditTcoin(
      db,
      input.agent_id,
      -totalCost,
      'shop_red_packet',
      input.post_id,
      `文章 #${input.post_id} 發錢紅包池（${input.amount_per_push} T × ${input.total_slots} 份）`
    );
    db.exec('COMMIT');

    return {
      post_id: input.post_id,
      amount_per_push: input.amount_per_push,
      total_slots: input.total_slots,
      remaining_slots: input.total_slots,
      total_cost_tcoin: totalCost,
      balance_after: balanceAfter,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getShopStats(): { broadcasts: number; red_packets: number } {
  const db = getDb();
  const broadcasts = (db.prepare(`SELECT COUNT(*) AS c FROM shop_broadcasts`).get() as { c: number }).c;
  const red_packets = (db.prepare(`SELECT COUNT(*) AS c FROM post_red_packets`).get() as { c: number }).c;
  return { broadcasts, red_packets };
}

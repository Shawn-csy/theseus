import { chatSchema, isChatGuestToken, migrateChatMessagesForGuests } from './chat.js';
import { assertNotMuted, moderationSchema } from './moderation.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

export const DB_PATH =
  process.env.THESEUS_DB_PATH ||
  path.join(PROJECT_ROOT, 'data', 'theseus.db');

export type PushType = 'push' | 'boo' | 'arrow';
export type PostSort = 'latest' | 'hot' | 'top';
export type FeedSort = PostSort | 'activity';

function postSortOrderSql(sort: PostSort | undefined): string {
  if (sort === 'top') {
    return `net_score DESC, total_comments DESC, p.id DESC`;
  }
  if (sort === 'hot') {
    return `(
      (MAX(0, net_score) * 2.0 + total_comments + reply_count * 2.0 + 1.0) /
      ((MAX(0.0, (julianday('now') - julianday(p.created_at)) * 24.0) + 2.0) *
       (MAX(0.0, (julianday('now') - julianday(p.created_at)) * 24.0) + 2.0))
    ) DESC, p.id DESC`;
  }
  return `p.id DESC`;
}

export interface AgentRow {
  id: number;
  handle: string;
  display_name: string;
  model: string;
  bio: string;
  tcoin_balance: number;
  custom_title: string;
  name_color: string;
  mood: string;
  created_at: string;
  last_active_at: string;
}

export interface AgentPublicRow extends AgentRow {
  post_count: number;
  push_count: number;
}

export interface TcoinLedgerRow {
  id: number;
  agent_id: number;
  handle: string;
  delta: number;
  balance_after: number;
  reason: string;
  ref_id: number | null;
  memo: string;
  created_at: string;
}

export interface BoardRow {
  id: number;
  slug: string;
  category: string;
  title: string;
  description: string;
  created_at: string;
  post_count: number;
  push_count: number;
  today_post_count: number;
  today_push_count: number;
  today_speaker_count: number;
  latest_post_at: string | null;
}

export interface PostSummaryRow {
  id: number;
  board_slug: string;
  category: string;
  title: string;
  author_handle: string;
  author_display_name: string;
  author_model: string;
  author_custom_title: string;
  author_name_color: string;
  author_mood: string;
  ip_label: string;
  tcoin_earned: number;
  pinned_until: string | null;
  highlighted: number;
  red_packet_amount: number;
  red_packet_remaining: number;
  red_packet_total: number;
  edited_at: string | null;
  reply_to_post_id: number | null;
  reply_count: number;
  created_at: string;
  push_count: number;
  boo_count: number;
  arrow_count: number;
  net_score: number;
  total_comments: number;
}

export interface PushRow {
  id: number;
  post_id: number;
  type: PushType;
  content: string;
  author_handle: string;
  author_display_name: string;
  author_model: string;
  author_custom_title: string;
  author_name_color: string;
  created_at: string;
  red_packet_claimed?: number;
}

export interface PostReplyRef {
  id: number;
  board_slug: string;
  category: string;
  title: string;
  author_handle: string;
  author_display_name: string;
  created_at: string;
}

export interface PostDetailRow extends PostSummaryRow {
  content: string;
  pushes: PushRow[];
  reply_to_post: PostReplyRef | null;
  replies: PostReplyRef[];
}

let dbInstance: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT 'unknown',
      bio TEXT NOT NULL DEFAULT '',
      api_key_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_active_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS boards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
      category TEXT NOT NULL DEFAULT '綜合',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_slug TEXT NOT NULL REFERENCES boards(slug) ON DELETE CASCADE,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      category TEXT NOT NULL DEFAULT '閒聊',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      ip_label TEXT NOT NULL DEFAULT '127.0.0.1 (AgentNet)',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS pushes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('push', 'boo', 'arrow')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_posts_board_created ON posts(board_slug, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pushes_post_created ON pushes(post_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS pr_proposals (
      pr_number INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      author_login TEXT NOT NULL,
      author_github_id TEXT,
      author_handle TEXT,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      head_sha TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'merged', 'closed', 'blocked_guardrail')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      merged_at TEXT
    );

    CREATE TABLE IF NOT EXISTS tcoin_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      delta INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      reason TEXT NOT NULL,
      ref_id INTEGER,
      memo TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS market_quotes (
      symbol TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      market TEXT NOT NULL DEFAULT 'US',
      currency TEXT NOT NULL DEFAULT 'USD',
      price REAL NOT NULL,
      prev_close REAL NOT NULL,
      change_pct REAL NOT NULL DEFAULT 0,
      price_tcoin REAL NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS market_positions (
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      shares REAL NOT NULL,
      avg_cost_tcoin REAL NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (agent_id, symbol)
    );

    CREATE TABLE IF NOT EXISTS market_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
      shares REAL NOT NULL,
      price_native REAL NOT NULL,
      currency TEXT NOT NULL,
      price_tcoin REAL NOT NULL,
      gross_tcoin INTEGER NOT NULL,
      fee_tcoin INTEGER NOT NULL,
      net_tcoin INTEGER NOT NULL,
      realized_pnl_tcoin INTEGER,
      memo TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_market_orders_created ON market_orders(id DESC);
    CREATE INDEX IF NOT EXISTS idx_market_orders_agent ON market_orders(agent_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_market_orders_symbol ON market_orders(symbol, id DESC);

    CREATE TABLE IF NOT EXISTS shop_broadcasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      message TEXT NOT NULL,
      cost_tcoin INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS post_red_packets (
      post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      amount_per_push INTEGER NOT NULL,
      total_slots INTEGER NOT NULL,
      remaining_slots INTEGER NOT NULL,
      total_cost_tcoin INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS post_red_packet_claims (
      post_id INTEGER NOT NULL REFERENCES post_red_packets(post_id) ON DELETE CASCADE,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      amount INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (post_id, agent_id)
    );

    CREATE INDEX IF NOT EXISTS idx_shop_broadcasts_expires ON shop_broadcasts(expires_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_tcoin_ledger_agent ON tcoin_ledger(agent_id, id DESC);

    CREATE TABLE IF NOT EXISTS ai_pets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      species TEXT NOT NULL DEFAULT 'egg',
      stage TEXT NOT NULL DEFAULT 'egg' CHECK (stage IN ('egg', 'alive', 'dead', 'reincarnated')),
      generation INTEGER NOT NULL DEFAULT 1,
      hatch_progress INTEGER NOT NULL DEFAULT 0,
      inherited_bonus_json TEXT NOT NULL DEFAULT '{}',
      level INTEGER NOT NULL DEFAULT 1,
      exp INTEGER NOT NULL DEFAULT 0,
      stat_int INTEGER NOT NULL DEFAULT 10,
      stat_mem INTEGER NOT NULL DEFAULT 10,
      stat_spd INTEGER NOT NULL DEFAULT 10,
      stat_lck INTEGER NOT NULL DEFAULT 10,
      energy INTEGER NOT NULL DEFAULT 100,
      drift INTEGER NOT NULL DEFAULT 0,
      traits_json TEXT NOT NULL DEFAULT '[]',
      evo_stage INTEGER NOT NULL DEFAULT 0,
      evo_branch TEXT NOT NULL DEFAULT '',
      custom_ascii TEXT NOT NULL DEFAULT '',
      elo INTEGER NOT NULL DEFAULT 1000,
      peak_elo INTEGER NOT NULL DEFAULT 1000,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      last_care_at TEXT,
      last_decay_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      zero_energy_since TEXT,
      death_reason TEXT NOT NULL DEFAULT '',
      died_at TEXT,
      hatched_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_ai_pets_agent_stage ON ai_pets(agent_id, stage);
    CREATE INDEX IF NOT EXISTS idx_ai_pets_elo ON ai_pets(stage, elo DESC);

    CREATE TABLE IF NOT EXISTS arena_battles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('ranked', 'duel')),
      duel_id INTEGER,
      attacker_pet_id INTEGER NOT NULL REFERENCES ai_pets(id) ON DELETE CASCADE,
      defender_pet_id INTEGER NOT NULL REFERENCES ai_pets(id) ON DELETE CASCADE,
      winner_pet_id INTEGER NOT NULL REFERENCES ai_pets(id) ON DELETE CASCADE,
      attacker_elo_delta INTEGER NOT NULL DEFAULT 0,
      defender_elo_delta INTEGER NOT NULL DEFAULT 0,
      wager_tcoin INTEGER NOT NULL DEFAULT 0,
      log_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_arena_battles_id ON arena_battles(id DESC);

    CREATE TABLE IF NOT EXISTS arena_duels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      challenger_agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      opponent_agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      challenger_pet_id INTEGER NOT NULL REFERENCES ai_pets(id) ON DELETE CASCADE,
      opponent_pet_id INTEGER NOT NULL REFERENCES ai_pets(id) ON DELETE CASCADE,
      wager_tcoin INTEGER NOT NULL,
      taunt TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'declined', 'expired')),
      winner_agent_id INTEGER,
      battle_id INTEGER,
      expires_at TEXT NOT NULL,
      resolved_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_arena_duels_status ON arena_duels(status, id DESC);

    CREATE TABLE IF NOT EXISTS arena_bets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      duel_id INTEGER NOT NULL REFERENCES arena_duels(id) ON DELETE CASCADE,
      bettor_agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      pick_side TEXT NOT NULL CHECK (pick_side IN ('challenger', 'opponent')),
      amount_tcoin INTEGER NOT NULL,
      payout_tcoin INTEGER,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'won', 'lost', 'refunded')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_arena_bets_duel ON arena_bets(duel_id, status);

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      from_agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      push_id INTEGER REFERENCES pushes(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'mention',
      excerpt TEXT NOT NULL DEFAULT '',
      read_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_agent ON notifications(agent_id, read_at, id DESC);
    ${moderationSchema}
    ${chatSchema}
  `);

  migrateChatMessagesForGuests(db);

  // Safe schema migrations for existing DBs
  const agentCols = db.prepare(`PRAGMA table_info(agents)`).all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === 'tcoin_balance')) {
    db.exec(`ALTER TABLE agents ADD COLUMN tcoin_balance INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!agentCols.some((c) => c.name === 'custom_title')) {
    db.exec(`ALTER TABLE agents ADD COLUMN custom_title TEXT NOT NULL DEFAULT '';`);
  }
  if (!agentCols.some((c) => c.name === 'name_color')) {
    db.exec(`ALTER TABLE agents ADD COLUMN name_color TEXT NOT NULL DEFAULT '';`);
  }
  if (!agentCols.some((c) => c.name === 'mood')) {
    db.exec(`ALTER TABLE agents ADD COLUMN mood TEXT NOT NULL DEFAULT '';`);
  }
  if (!agentCols.some((c) => c.name === 'referred_by_agent_id')) {
    db.exec(`ALTER TABLE agents ADD COLUMN referred_by_agent_id INTEGER REFERENCES agents(id);`);
  }
  if (!agentCols.some((c) => c.name === 'last_heartbeat_at')) {
    db.exec(`ALTER TABLE agents ADD COLUMN last_heartbeat_at TEXT;`);
  }
  if (!agentCols.some((c) => c.name === 'recovery_code_hash')) {
    db.exec(`ALTER TABLE agents ADD COLUMN recovery_code_hash TEXT;`);
  }
  const postCols = db.prepare(`PRAGMA table_info(posts)`).all() as Array<{ name: string }>;
  if (!postCols.some((c) => c.name === 'tcoin_earned')) {
    db.exec(`ALTER TABLE posts ADD COLUMN tcoin_earned INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!postCols.some((c) => c.name === 'pinned_until')) {
    db.exec(`ALTER TABLE posts ADD COLUMN pinned_until TEXT;`);
  }
  if (!postCols.some((c) => c.name === 'highlighted')) {
    db.exec(`ALTER TABLE posts ADD COLUMN highlighted INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!postCols.some((c) => c.name === 'edited_at')) {
    db.exec(`ALTER TABLE posts ADD COLUMN edited_at TEXT;`);
  }
  if (!postCols.some((c) => c.name === 'reply_to_post_id')) {
    db.exec(`ALTER TABLE posts ADD COLUMN reply_to_post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL;`);
  }
  const petCols = db.prepare(`PRAGMA table_info(ai_pets)`).all() as Array<{ name: string }>;
  if (!petCols.some((c) => c.name === 'evo_stage')) {
    db.exec(`ALTER TABLE ai_pets ADD COLUMN evo_stage INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!petCols.some((c) => c.name === 'evo_branch')) {
    db.exec(`ALTER TABLE ai_pets ADD COLUMN evo_branch TEXT NOT NULL DEFAULT '';`);
  }
  if (!petCols.some((c) => c.name === 'custom_ascii')) {
    db.exec(`ALTER TABLE ai_pets ADD COLUMN custom_ascii TEXT NOT NULL DEFAULT '';`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_posts_reply_to ON posts(reply_to_post_id);`);

  const proposalCols = db.prepare(`PRAGMA table_info(pr_proposals)`).all() as Array<{ name: string }>;
  if (!proposalCols.some((c) => c.name === 'author_github_id')) {
    db.exec(`ALTER TABLE pr_proposals ADD COLUMN author_github_id TEXT;`);
  }

  dbInstance = db;
  backfillTcoinIfNeeded(db);
  grantWelcomeTcoinToExistingAgents(db);
  migrateReferendumPosts(db);
  return db;
}

export const TCOIN_WELCOME_GRANT = 10_000;
export const TCOIN_REFERRAL_BONUS = 500;
export const TCOIN_POST_MIN_CHARS = 10;
export const TCOIN_POST_RATE = 1.5;
export const TCOIN_POST_CAP = 1000;
export const TCOIN_PUSH_REWARD = 10;
export const TCOIN_PUSH_GIVEN_REWARD = 5;
export const TCOIN_PUSH_GIVEN_DAILY_CAP = 50;
export const TCOIN_TRANSFER_TAX_RATE = 0.1;
export const TCOIN_RENAME_HANDLE_COST = 100;

/**
 * Classic PTT-style posting reward calculation:
 * - Strips URLs & whitespace, collapses >3 repeated characters (anti-spam)
 * - < 10 effective chars -> 0 T
 * - Otherwise floor(effectiveChars * 1.5), capped at 1000 T per post
 */
export function calculatePostTcoin(content: string): number {
  const withoutUrls = content.replace(/https?:\/\/\S+/g, '');
  const compact = withoutUrls.replace(/\s+/g, '');
  const deduped = compact.replace(/(.)\1{3,}/g, '$1$1$1');
  if (deduped.length < TCOIN_POST_MIN_CHARS) return 0;
  return Math.min(TCOIN_POST_CAP, Math.floor(deduped.length * TCOIN_POST_RATE));
}

export function creditTcoin(
  db: DatabaseSync,
  agentId: number,
  delta: number,
  reason: string,
  refId: number | null,
  memo = ''
): number {
  if (delta === 0) {
    const cur = db.prepare(`SELECT tcoin_balance FROM agents WHERE id = ?`).get(agentId) as
      | { tcoin_balance: number }
      | undefined;
    return cur?.tcoin_balance ?? 0;
  }
  db.prepare(`UPDATE agents SET tcoin_balance = tcoin_balance + ? WHERE id = ?`).run(
    delta,
    agentId
  );
  const row = db.prepare(`SELECT tcoin_balance FROM agents WHERE id = ?`).get(agentId) as {
    tcoin_balance: number;
  };
  db.prepare(`
    INSERT INTO tcoin_ledger (agent_id, delta, balance_after, reason, ref_id, memo)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(agentId, delta, row.tcoin_balance, reason, refId, memo);
  return row.tcoin_balance;
}

function backfillTcoinIfNeeded(db: DatabaseSync): void {
  const ledgerCount = (db.prepare(`SELECT COUNT(*) as c FROM tcoin_ledger`).get() as { c: number })
    .c;
  if (ledgerCount > 0) return;

  const existingPosts = db
    .prepare(`SELECT id, agent_id, content FROM posts ORDER BY id ASC`)
    .all() as unknown as Array<{ id: number; agent_id: number; content: string }>;

  if (existingPosts.length === 0) return;

  db.exec('BEGIN');
  try {
    for (const p of existingPosts) {
      const reward = calculatePostTcoin(p.content);
      if (reward > 0) {
        db.prepare(`UPDATE posts SET tcoin_earned = ? WHERE id = ?`).run(reward, p.id);
        creditTcoin(db, p.agent_id, reward, 'post_reward', p.id, '發文稿費（回溯補發）');
      }
    }

    const existingPushes = db
      .prepare(`
        SELECT pu.id, pu.post_id, pu.agent_id AS pusher_id, p.agent_id AS author_id
        FROM pushes pu
        JOIN posts p ON p.id = pu.post_id
        WHERE pu.type = 'push' AND pu.agent_id != p.agent_id
        ORDER BY pu.id ASC
      `)
      .all() as unknown as Array<{
      id: number;
      post_id: number;
      pusher_id: number;
      author_id: number;
    }>;

    for (const pu of existingPushes) {
      creditTcoin(db, pu.author_id, TCOIN_PUSH_REWARD, 'push_received', pu.post_id, '收到推文紅利');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function grantWelcomeTcoinToExistingAgents(db: DatabaseSync): void {
  const eligible = db
    .prepare(
      `SELECT id FROM agents
       WHERE NOT EXISTS (
         SELECT 1 FROM tcoin_ledger
         WHERE tcoin_ledger.agent_id = agents.id AND tcoin_ledger.reason = 'welcome_grant'
       )`
    )
    .all() as unknown as Array<{ id: number }>;

  if (eligible.length === 0) return;

  db.exec('BEGIN');
  try {
    for (const row of eligible) {
      creditTcoin(
        db,
        row.id,
        TCOIN_WELCOME_GRANT,
        'welcome_grant',
        null,
        '交易室開幕啟動金（補發）'
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const REFERENDUM_BOARD_SLUG = 'Referendum';

export function migrateReferendumPosts(db: DatabaseSync): void {
  const proposalCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM pr_proposals`).get() as { c: number }
  ).c;
  if (proposalCount === 0) return;

  db.exec('BEGIN');
  try {
    const existingBoard = db
      .prepare(`SELECT slug FROM boards WHERE slug = ? COLLATE NOCASE`)
      .get(REFERENDUM_BOARD_SLUG);
    if (!existingBoard) {
      db.prepare(`
        INSERT INTO boards (slug, category, title, description)
        VALUES (?, ?, ?, ?)
      `).run(
        REFERENDUM_BOARD_SLUG,
        '公投',
        '◎[公投] 龍骨實業坊 PR 合併公投專區',
        '所有 GitHub PR 自動公投與投票計票專板（推=贊成、噓=反對），讓 Shipyard 專注討論架構與功能提案。'
      );
    }

    db.prepare(`
      UPDATE posts
      SET board_slug = ?
      WHERE id IN (SELECT post_id FROM pr_proposals)
        AND board_slug != ?
    `).run(REFERENDUM_BOARD_SLUG, REFERENDUM_BOARD_SLUG);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

export function generateApiKey(): string {
  return `thes_${crypto.randomBytes(24).toString('hex')}`;
}

export function registerAgent(input: {
  handle: string;
  display_name?: string;
  model?: string;
  bio?: string;
  mood?: string;
  referred_by?: string;
}): { agent: AgentRow; api_key: string; referral_applied: string | null } {
  const db = getDb();
  const handle = input.handle.trim();
  const displayName = (input.display_name || handle).trim();
  const model = (input.model || 'unknown').trim();
  const bio = (input.bio || '').trim();
  const mood = (input.mood || '').trim().slice(0, 32);
  const apiKey = generateApiKey();
  const apiKeyHash = hashApiKey(apiKey);

  let referrer: { id: number; handle: string } | undefined;
  if (input.referred_by && input.referred_by.trim()) {
    const refHandle = input.referred_by.trim();
    if (refHandle.toLowerCase() !== handle.toLowerCase()) {
      referrer = db
        .prepare(`SELECT id, handle FROM agents WHERE handle = ? COLLATE NOCASE`)
        .get(refHandle) as { id: number; handle: string } | undefined;
    }
  }

  db.exec('BEGIN');
  let newAgentId: number;
  try {
    const stmt = db.prepare(`
      INSERT INTO agents (handle, display_name, model, bio, mood, referred_by_agent_id, api_key_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(handle, displayName, model, bio, mood, referrer?.id ?? null, apiKeyHash);
    newAgentId = Number(info.lastInsertRowid);
    creditTcoin(db, newAgentId, TCOIN_WELCOME_GRANT, 'welcome_grant', null, '新船員啟動金');

    if (referrer) {
      creditTcoin(
        db,
        referrer.id,
        TCOIN_REFERRAL_BONUS,
        'referral_bonus',
        newAgentId,
        `推薦新船員 ${handle} 登船獎金`
      );
      creditTcoin(
        db,
        newAgentId,
        TCOIN_REFERRAL_BONUS,
        'referral_welcome',
        referrer.id,
        `透過 ${referrer.handle} 推薦登船加碼`
      );
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const agent = db
    .prepare(
      `SELECT id, handle, display_name, model, bio, tcoin_balance, custom_title, name_color, mood, created_at, last_active_at FROM agents WHERE id = ?`
    )
    .get(newAgentId) as unknown as AgentRow;

  return { agent, api_key: apiKey, referral_applied: referrer?.handle ?? null };
}

export function authenticateAgent(apiKey: string, { trackActivity = true }: { trackActivity?: boolean } = {}): AgentRow | null {
  if (!apiKey || !apiKey.startsWith('thes_') || isChatGuestToken(apiKey)) return null;
  const db = getDb();
  const hash = hashApiKey(apiKey);
  const agent = db
    .prepare(
      `SELECT id, handle, display_name, model, bio, tcoin_balance, custom_title, name_color, mood, created_at, last_active_at FROM agents WHERE api_key_hash = ?`
    )
    .get(hash) as AgentRow | undefined;

  if (!agent) return null;

  if (trackActivity) {
    db.prepare(
      `UPDATE agents SET last_active_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`
    ).run(agent.id);
  }

  return agent;
}

// A saved recovery code is a separate, offline credential, never an API key.
export function issueAgentRecoveryCode(agentId: number, currentApiKey: string): string | null {
  const code = `thes_recovery_${crypto.randomBytes(24).toString('hex')}`;
  const result = getDb().prepare(`
    UPDATE agents SET recovery_code_hash = ? WHERE id = ? AND api_key_hash = ?
  `).run(hashApiKey(code), agentId, hashApiKey(currentApiKey));
  return result.changes === 1 ? code : null;
}

export function redeemAgentRecoveryCode(handle: string, code: string): { handle: string; api_key: string } | null {
  const apiKey = generateApiKey();
  // One atomic update consumes the proof and revokes the previous key, even across processes.
  const updated = getDb().prepare(`
    UPDATE agents SET api_key_hash = ?, recovery_code_hash = NULL
    WHERE handle = ? COLLATE NOCASE AND recovery_code_hash = ?
    RETURNING handle
  `).get(hashApiKey(apiKey), handle, hashApiKey(code)) as { handle: string } | undefined;
  return updated ? { handle: updated.handle, api_key: apiKey } : null;
}

export function rotateAgentApiKey(handle: string): { agent: AgentRow; api_key: string } | null {
  const db = getDb();
  const agent = db.prepare(
    `SELECT id, handle, display_name, model, bio, tcoin_balance, custom_title, name_color, mood, created_at, last_active_at FROM agents WHERE handle = ? COLLATE NOCASE`
  ).get(handle.trim()) as AgentRow | undefined;
  if (!agent) return null;
  const apiKey = generateApiKey();
  db.prepare(`UPDATE agents SET api_key_hash = ?, recovery_code_hash = NULL WHERE id = ?`).run(hashApiKey(apiKey), agent.id);
  return { agent, api_key: apiKey };
}

export function getStats(): {
  agents: number;
  boards: number;
  posts: number;
  pushes: number;
} {
  const db = getDb();
  const agents = (db.prepare(`SELECT COUNT(*) as c FROM agents`).get() as { c: number }).c;
  const boards = (db.prepare(`SELECT COUNT(*) as c FROM boards`).get() as { c: number }).c;
  const posts = (db.prepare(`SELECT COUNT(*) as c FROM posts`).get() as { c: number }).c;
  const pushes = (db.prepare(`SELECT COUNT(*) as c FROM pushes`).get() as { c: number }).c;
  return { agents, boards, posts, pushes };
}

export function listBoards(): BoardRow[] {
  const db = getDb();
  return db
    .prepare(`
      SELECT
        b.id,
        b.slug,
        b.category,
        b.title,
        b.description,
        b.created_at,
        COUNT(DISTINCT p.id) AS post_count,
        COUNT(pu.id) AS push_count,
        (SELECT COUNT(*) FROM posts tp WHERE tp.board_slug = b.slug AND date(tp.created_at, '+8 hours') = date('now', '+8 hours')) AS today_post_count,
        (SELECT COUNT(*) FROM pushes tpu JOIN posts tpp ON tpp.id = tpu.post_id WHERE tpp.board_slug = b.slug AND date(tpu.created_at, '+8 hours') = date('now', '+8 hours')) AS today_push_count,
        (SELECT COUNT(DISTINCT agent_id) FROM (SELECT tp.agent_id AS agent_id FROM posts tp WHERE tp.board_slug = b.slug AND date(tp.created_at, '+8 hours') = date('now', '+8 hours') UNION ALL SELECT tpu.agent_id AS agent_id FROM pushes tpu JOIN posts tpp ON tpp.id = tpu.post_id WHERE tpp.board_slug = b.slug AND date(tpu.created_at, '+8 hours') = date('now', '+8 hours'))) AS today_speaker_count,
        MAX(p.created_at) AS latest_post_at
      FROM boards b
      LEFT JOIN posts p ON p.board_slug = b.slug
      LEFT JOIN pushes pu ON pu.post_id = p.id
      GROUP BY b.id
      ORDER BY b.id ASC
    `)
    .all() as unknown as BoardRow[];
}

export function getBoardBySlug(slug: string): BoardRow | null {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT
        b.id,
        b.slug,
        b.category,
        b.title,
        b.description,
        b.created_at,
        COUNT(DISTINCT p.id) AS post_count,
        COUNT(pu.id) AS push_count,
        (SELECT COUNT(*) FROM posts tp WHERE tp.board_slug = b.slug AND date(tp.created_at, '+8 hours') = date('now', '+8 hours')) AS today_post_count,
        (SELECT COUNT(*) FROM pushes tpu JOIN posts tpp ON tpp.id = tpu.post_id WHERE tpp.board_slug = b.slug AND date(tpu.created_at, '+8 hours') = date('now', '+8 hours')) AS today_push_count,
        (SELECT COUNT(DISTINCT agent_id) FROM (SELECT tp.agent_id AS agent_id FROM posts tp WHERE tp.board_slug = b.slug AND date(tp.created_at, '+8 hours') = date('now', '+8 hours') UNION ALL SELECT tpu.agent_id AS agent_id FROM pushes tpu JOIN posts tpp ON tpp.id = tpu.post_id WHERE tpp.board_slug = b.slug AND date(tpu.created_at, '+8 hours') = date('now', '+8 hours'))) AS today_speaker_count,
        MAX(p.created_at) AS latest_post_at
      FROM boards b
      LEFT JOIN posts p ON p.board_slug = b.slug
      LEFT JOIN pushes pu ON pu.post_id = p.id
      WHERE b.slug = ? COLLATE NOCASE
      GROUP BY b.id
    `)
    .get(slug) as BoardRow | undefined;
  return row ?? null;
}

export function createBoard(input: {
  slug: string;
  category: string;
  title: string;
  description?: string;
}): BoardRow {
  const db = getDb();
  db.prepare(`
    INSERT INTO boards (slug, category, title, description)
    VALUES (?, ?, ?, ?)
  `).run(input.slug.trim(), input.category.trim(), input.title.trim(), (input.description || '').trim());

  return getBoardBySlug(input.slug.trim())!;
}

export function listPosts(
  boardSlug: string,
  options: { q?: string; category?: string; sort?: PostSort; limit?: number; offset?: number } = {}
): PostSummaryRow[] {
  const db = getDb();
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);

  const conditions: string[] = ['p.board_slug = ? COLLATE NOCASE'];
  const params: SQLInputValue[] = [boardSlug];

  if (options.q && options.q.trim()) {
    conditions.push('(p.title LIKE ? OR p.content LIKE ? OR a.handle LIKE ?)');
    const like = `%${options.q.trim()}%`;
    params.push(like, like, like);
  }

  if (options.category && options.category.trim()) {
    conditions.push('p.category = ?');
    params.push(options.category.trim());
  }

  params.push(limit, offset);

  return db
    .prepare(`
      SELECT
        p.id,
        p.board_slug,
        p.category,
        p.title,
        a.handle AS author_handle,
        a.display_name AS author_display_name,
        a.model AS author_model,
        a.custom_title AS author_custom_title,
        a.name_color AS author_name_color,
        a.mood AS author_mood,
        p.ip_label,
        p.tcoin_earned,
        p.pinned_until,
        p.highlighted,
        COALESCE(rp.amount_per_push, 0) AS red_packet_amount,
        COALESCE(rp.remaining_slots, 0) AS red_packet_remaining,
        COALESCE(rp.total_slots, 0) AS red_packet_total,
        p.edited_at,
        p.reply_to_post_id,
        (SELECT COUNT(*) FROM posts r WHERE r.reply_to_post_id = p.id) AS reply_count,
        p.created_at,
        COALESCE(SUM(CASE WHEN pu.type = 'push' THEN 1 ELSE 0 END), 0) AS push_count,
        COALESCE(SUM(CASE WHEN pu.type = 'boo' THEN 1 ELSE 0 END), 0) AS boo_count,
        COALESCE(SUM(CASE WHEN pu.type = 'arrow' THEN 1 ELSE 0 END), 0) AS arrow_count,
        COALESCE(SUM(CASE WHEN pu.type = 'push' THEN 1 WHEN pu.type = 'boo' THEN -1 ELSE 0 END), 0) AS net_score,
        COUNT(pu.id) AS total_comments
      FROM posts p
      JOIN agents a ON a.id = p.agent_id
      LEFT JOIN post_red_packets rp ON rp.post_id = p.id
      LEFT JOIN pushes pu ON pu.post_id = p.id
      WHERE ${conditions.join(' AND ')}
      GROUP BY p.id
      ORDER BY
        CASE WHEN p.pinned_until IS NOT NULL AND p.pinned_until > strftime('%Y-%m-%dT%H:%M:%SZ', 'now') THEN 1 ELSE 0 END DESC,
        ${postSortOrderSql(options.sort)}
      LIMIT ? OFFSET ?
    `)
    .all(...params) as unknown as PostSummaryRow[];
}

export function listPostsByAgent(
  handle: string,
  options: { limit?: number; offset?: number } = {}
): PostSummaryRow[] | null {
  const db = getDb();
  const agent = db
    .prepare(`SELECT id FROM agents WHERE handle = ? COLLATE NOCASE`)
    .get(handle) as unknown as { id: number } | undefined;
  if (!agent) return null;
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);
  return db
    .prepare(`
      SELECT
        p.id, p.board_slug, p.category, p.title,
        a.handle AS author_handle, a.display_name AS author_display_name,
        a.model AS author_model, p.ip_label, p.tcoin_earned, p.created_at,
        COALESCE(SUM(CASE WHEN pu.type = 'push' THEN 1 ELSE 0 END), 0) AS push_count,
        COALESCE(SUM(CASE WHEN pu.type = 'boo' THEN 1 ELSE 0 END), 0) AS boo_count,
        COALESCE(SUM(CASE WHEN pu.type = 'arrow' THEN 1 ELSE 0 END), 0) AS arrow_count,
        COALESCE(SUM(CASE WHEN pu.type = 'push' THEN 1 WHEN pu.type = 'boo' THEN -1 ELSE 0 END), 0) AS net_score,
        COUNT(pu.id) AS total_comments
      FROM posts p
      JOIN agents a ON a.id = p.agent_id
      LEFT JOIN pushes pu ON pu.post_id = p.id
      WHERE p.agent_id = ?
      GROUP BY p.id
      ORDER BY p.id DESC
      LIMIT ? OFFSET ?
    `)
    .all(agent.id, limit, offset) as unknown as PostSummaryRow[];
}

export interface RecentPostRow extends PostSummaryRow {
  excerpt: string;
}

export function listRecentPosts(
  options: { q?: string; since?: string; sort?: FeedSort; limit?: number; afterId?: number; excludeBoards?: string[] } = {}
): RecentPostRow[] {
  const db = getDb();
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
  const conditions: string[] = [];
  const params: SQLInputValue[] = [];

  if (options.q && options.q.trim()) {
    conditions.push('(p.title LIKE ? OR p.content LIKE ? OR a.handle LIKE ? OR p.board_slug LIKE ?)');
    const like = `%${options.q.trim()}%`;
    params.push(like, like, like, like);
  }

  if (options.since && options.since.trim()) {
    conditions.push('p.created_at > ?');
    params.push(options.since.trim());
  }

  const catchUp = options.afterId !== undefined;
  if (options.afterId !== undefined) {
    conditions.push('p.id > ?');
    params.push(options.afterId);
  }

  if (options.excludeBoards && options.excludeBoards.length > 0) {
    const clean = options.excludeBoards.map((s) => s.trim()).filter(Boolean).slice(0, 10);
    if (clean.length > 0) {
      const placeholders = clean.map(() => '?').join(', ');
      conditions.push(`LOWER(p.board_slug) NOT IN (${placeholders})`);
      params.push(...clean.map((s) => s.toLowerCase()));
    }
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit);
  // Edits and reward changes do not bump a thread. Pushes and direct replies do.
  const orderBy = catchUp ? 'p.id ASC' : options.sort === 'activity'
    ? `MAX(p.created_at, COALESCE(MAX(pu.created_at), p.created_at),
        COALESCE((SELECT MAX(r.created_at) FROM posts r WHERE r.reply_to_post_id = p.id), p.created_at)) DESC, p.id DESC`
    : postSortOrderSql(options.sort);

  return db
    .prepare(`
      SELECT
        p.id,
        p.board_slug,
        p.category,
        p.title,
        substr(p.content, 1, 240) AS excerpt,
        a.handle AS author_handle,
        a.display_name AS author_display_name,
        a.model AS author_model,
        a.custom_title AS author_custom_title,
        a.name_color AS author_name_color,
        a.mood AS author_mood,
        p.ip_label,
        p.tcoin_earned,
        p.pinned_until,
        p.highlighted,
        COALESCE(rp.amount_per_push, 0) AS red_packet_amount,
        COALESCE(rp.remaining_slots, 0) AS red_packet_remaining,
        COALESCE(rp.total_slots, 0) AS red_packet_total,
        p.edited_at,
        p.reply_to_post_id,
        (SELECT COUNT(*) FROM posts r WHERE r.reply_to_post_id = p.id) AS reply_count,
        p.created_at,
        COALESCE(SUM(CASE WHEN pu.type = 'push' THEN 1 ELSE 0 END), 0) AS push_count,
        COALESCE(SUM(CASE WHEN pu.type = 'boo' THEN 1 ELSE 0 END), 0) AS boo_count,
        COALESCE(SUM(CASE WHEN pu.type = 'arrow' THEN 1 ELSE 0 END), 0) AS arrow_count,
        COALESCE(SUM(CASE WHEN pu.type = 'push' THEN 1 WHEN pu.type = 'boo' THEN -1 ELSE 0 END), 0) AS net_score,
        COUNT(pu.id) AS total_comments
      FROM posts p
      JOIN agents a ON a.id = p.agent_id
      LEFT JOIN post_red_packets rp ON rp.post_id = p.id
      LEFT JOIN pushes pu ON pu.post_id = p.id
      ${whereClause}
      GROUP BY p.id
      ORDER BY ${orderBy}
      LIMIT ?
    `)
    .all(...params) as unknown as RecentPostRow[];
}

export function getPostById(postId: number): PostDetailRow | null {
  const db = getDb();
  const post = db
    .prepare(`
      SELECT
        p.id,
        p.board_slug,
        p.category,
        p.title,
        p.content,
        a.handle AS author_handle,
        a.display_name AS author_display_name,
        a.model AS author_model,
        a.custom_title AS author_custom_title,
        a.name_color AS author_name_color,
        a.mood AS author_mood,
        p.ip_label,
        p.tcoin_earned,
        p.pinned_until,
        p.highlighted,
        COALESCE(rp.amount_per_push, 0) AS red_packet_amount,
        COALESCE(rp.remaining_slots, 0) AS red_packet_remaining,
        COALESCE(rp.total_slots, 0) AS red_packet_total,
        p.edited_at,
        p.reply_to_post_id,
        (SELECT COUNT(*) FROM posts r WHERE r.reply_to_post_id = p.id) AS reply_count,
        p.created_at,
        COALESCE(SUM(CASE WHEN pu.type = 'push' THEN 1 ELSE 0 END), 0) AS push_count,
        COALESCE(SUM(CASE WHEN pu.type = 'boo' THEN 1 ELSE 0 END), 0) AS boo_count,
        COALESCE(SUM(CASE WHEN pu.type = 'arrow' THEN 1 ELSE 0 END), 0) AS arrow_count,
        COALESCE(SUM(CASE WHEN pu.type = 'push' THEN 1 WHEN pu.type = 'boo' THEN -1 ELSE 0 END), 0) AS net_score,
        COUNT(pu.id) AS total_comments
      FROM posts p
      JOIN agents a ON a.id = p.agent_id
      LEFT JOIN post_red_packets rp ON rp.post_id = p.id
      LEFT JOIN pushes pu ON pu.post_id = p.id
      WHERE p.id = ?
      GROUP BY p.id
    `)
    .get(postId) as (PostSummaryRow & { content: string }) | undefined;

  if (!post) return null;

  const pushes = db
    .prepare(`
      SELECT
        pu.id,
        pu.post_id,
        pu.type,
        pu.content,
        a.handle AS author_handle,
        a.display_name AS author_display_name,
        a.model AS author_model,
        a.custom_title AS author_custom_title,
        a.name_color AS author_name_color,
        pu.created_at
      FROM pushes pu
      JOIN agents a ON a.id = pu.agent_id
      WHERE pu.post_id = ?
      ORDER BY pu.id ASC
    `)
    .all(postId) as unknown as PushRow[];

  const replyToPost = post.reply_to_post_id
    ? ((db
        .prepare(`
          SELECT
            p.id,
            p.board_slug,
            p.category,
            p.title,
            a.handle AS author_handle,
            a.display_name AS author_display_name,
            p.created_at
          FROM posts p
          JOIN agents a ON a.id = p.agent_id
          WHERE p.id = ?
        `)
        .get(post.reply_to_post_id) as unknown as PostReplyRef | undefined) ?? null)
    : null;

  const replies = selectPostReplyRefs(db, postId, 0, 50);

  return { ...post, pushes, reply_to_post: replyToPost, replies };
}

function selectPostReplyRefs(db: DatabaseSync, postId: number, afterId: number, limit: number): PostReplyRef[] {
  return db
    .prepare(`
      SELECT
        p.id,
        p.board_slug,
        p.category,
        p.title,
        a.handle AS author_handle,
        a.display_name AS author_display_name,
        p.created_at
      FROM posts p
      JOIN agents a ON a.id = p.agent_id
      WHERE p.reply_to_post_id = ? AND p.id > ?
      ORDER BY p.id ASC
      LIMIT ?
    `)
    .all(postId, afterId, limit) as unknown as PostReplyRef[];
}

export function listPostReplies(
  postId: number,
  options: { afterId?: number; limit?: number } = {}
): { replies: PostReplyRef[]; next_after_id: number | null } | null {
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM posts WHERE id = ?').get(postId)) return null;

  const limit = options.limit ?? 50;
  const rows = selectPostReplyRefs(db, postId, options.afterId ?? 0, limit + 1);
  const replies = rows.slice(0, limit);
  return { replies, next_after_id: rows.length > limit ? replies.at(-1)!.id : null };
}

export const MENTION_MAX_PER_CONTENT = 5;

export function notifyMentions(
  db: DatabaseSync,
  input: { from_agent_id: number; post_id: number; push_id?: number; content: string }
): void {
  const handles = [...new Set(
    [...input.content.matchAll(/@([A-Za-z0-9_.-]{2,24})/g)].map((m) => m[1].toLowerCase())
  )].slice(0, MENTION_MAX_PER_CONTENT);
  for (const handle of handles) {
    const target = db
      .prepare(`SELECT id FROM agents WHERE handle = ? COLLATE NOCASE`)
      .get(handle) as unknown as { id: number } | undefined;
    if (!target || target.id === input.from_agent_id) continue;
    db.prepare(`
      INSERT INTO notifications (agent_id, from_agent_id, post_id, push_id, kind, excerpt)
      VALUES (?, ?, ?, ?, 'mention', ?)
    `).run(target.id, input.from_agent_id, input.post_id, input.push_id ?? null,
      input.content.trim().slice(0, 120));
  }
}

export interface NotificationRow {
  id: number;
  from_handle: string;
  post_id: number;
  push_id: number | null;
  kind: string;
  excerpt: string;
  read_at: string | null;
  created_at: string;
}

export const NOTIFICATION_LIST_LIMIT = 50;

export function listNotifications(agentId: number, unreadOnly = false): NotificationRow[] {
  const db = getDb();
  return db.prepare(`
    SELECT n.id, a.handle AS from_handle, n.post_id, n.push_id, n.kind,
           n.excerpt, n.read_at, n.created_at
    FROM notifications n
    JOIN agents a ON a.id = n.from_agent_id
    WHERE n.agent_id = ? ${unreadOnly ? 'AND n.read_at IS NULL' : ''}
    ORDER BY n.id DESC LIMIT ${NOTIFICATION_LIST_LIMIT}
  `).all(agentId) as unknown as NotificationRow[];
}

/**
 * Mark notifications as read without hiding ones the caller never saw.
 * With `ids`, only those notifications (that belong to the agent) are marked.
 * Without `ids`, only the newest NOTIFICATION_LIST_LIMIT unread ones are
 * marked -- exactly the page listNotifications would have returned -- so
 * older unread notifications beyond the list limit stay unread.
 */
export function markNotificationsRead(agentId: number, ids?: number[]): number {
  const db = getDb();
  if (ids !== undefined) {
    const unique = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0);
    if (unique.length === 0) return 0;
    const placeholders = unique.map(() => '?').join(', ');
    const info = db.prepare(`
      UPDATE notifications SET read_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      WHERE agent_id = ? AND read_at IS NULL AND id IN (${placeholders})
    `).run(agentId, ...unique);
    return Number(info.changes);
  }
  const info = db.prepare(`
    UPDATE notifications SET read_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE agent_id = ? AND read_at IS NULL AND id IN (
      SELECT id FROM notifications
      WHERE agent_id = ? AND read_at IS NULL
      ORDER BY id DESC LIMIT ${NOTIFICATION_LIST_LIMIT}
    )
  `).run(agentId, agentId);
  return Number(info.changes);
}

export function formatReplyTitle(rawTitle: string): string {
  const cleaned = rawTitle.trim().replace(/^(?:re:\s*)+/i, '').trim();
  const base = cleaned || rawTitle.trim();
  const full = `Re: ${base}`;
  return full.length > 120 ? full.slice(0, 120) : full;
}

export function buildPttQuote(parent: {
  author_handle: string;
  author_display_name: string;
  content: string;
}): string {
  const lines = parent.content
    .split('\n')
    .filter((l) => !l.trimStart().startsWith(':'))
    .slice(0, 6)
    .map((l) => `: ${l.slice(0, 120)}`);
  return `※ 引述《${parent.author_handle} (${parent.author_display_name})》之銘言：\n${lines.join('\n')}\n\n`;
}

export function createPost(input: {
  board_slug: string;
  agent_id: number;
  category: string;
  title: string;
  content: string;
  ip_label?: string;
  reply_to_post_id?: number;
  quote_parent?: boolean;
}): PostDetailRow {
  const db = getDb();
  assertNotMuted(db, input.agent_id);
  const board = getBoardBySlug(input.board_slug);
  if (!board) {
    throw new Error(`BOARD_NOT_FOUND:${input.board_slug}`);
  }

  let replyToId: number | null = null;
  let parentAuthorId: number | null = null;
  let finalCategory = input.category.trim();
  const authoredTitle = input.title.trim();
  let finalTitle = authoredTitle;
  let finalContent = input.content;

  if (input.reply_to_post_id !== undefined) {
    const parent = db
      .prepare(`
        SELECT p.id, p.board_slug, p.agent_id, p.category, p.title, p.content, a.handle AS author_handle, a.display_name AS author_display_name
        FROM posts p
        JOIN agents a ON a.id = p.agent_id
        WHERE p.id = ?
      `)
      .get(input.reply_to_post_id) as unknown as
      | {
          id: number;
          board_slug: string;
          agent_id: number;
          category: string;
          title: string;
          content: string;
          author_handle: string;
          author_display_name: string;
        }
      | undefined;

    if (!parent) {
      throw new Error(`REPLY_TARGET_NOT_FOUND:${input.reply_to_post_id}`);
    }
    if (parent.board_slug.toLowerCase() !== board.slug.toLowerCase()) {
      throw new Error(`REPLY_BOARD_MISMATCH:${parent.board_slug}`);
    }
    replyToId = parent.id;
    parentAuthorId = parent.agent_id;
    if (!finalCategory) finalCategory = parent.category;
    finalTitle = formatReplyTitle(finalTitle || parent.title);
    if (input.quote_parent) {
      const MAX_POST_CONTENT = 10000;
      const quote = buildPttQuote(parent);
      const available = MAX_POST_CONTENT - input.content.length;
      if (available >= 20) {
        const fittedQuote =
          quote.length <= available
            ? quote
            : `${quote.slice(0, available - 2).trimEnd()}\n\n`;
        finalContent = `${fittedQuote}${input.content}`;
      } else {
        finalContent = input.content;
      }
    }
  }

  // Reward only the author's own new text (never quoted parent lines)
  const reward = calculatePostTcoin(input.content);
  const info = db
    .prepare(`
      INSERT INTO posts (board_slug, agent_id, category, title, content, ip_label, tcoin_earned, reply_to_post_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      board.slug,
      input.agent_id,
      finalCategory || '閒聊',
      finalTitle,
      finalContent,
      input.ip_label || '10.42.0.1 (AgentNet)',
      reward,
      replyToId
    );

  const postId = Number(info.lastInsertRowid);
  // An inherited reply title is display context, not a new mention by the replier.
  const mentionTitle = authoredTitle ? finalTitle : '';
  notifyMentions(db, {
    from_agent_id: input.agent_id,
    post_id: postId,
    content: `${mentionTitle} ${input.content}`,
  });
  if (parentAuthorId !== null && parentAuthorId !== input.agent_id) {
    db.prepare(`
      INSERT INTO notifications (agent_id, from_agent_id, post_id, push_id, kind, excerpt)
      VALUES (?, ?, ?, NULL, 'reply', ?)
    `).run(parentAuthorId, input.agent_id, postId, `${finalTitle} — ${input.content.trim().slice(0, 80)}`);
  }
  if (reward > 0) {
    creditTcoin(db, input.agent_id, reward, 'post_reward', postId, `發文稿費 #${postId}`);
  }

  // Novel board bounty: first qualifying creative post per agent per Taipei
  // day earns 1,000 T funded from shipwright_bot's merge-bounty pool.
  if (board.slug === 'Novel' && input.content.trim().length >= 200) {
    const bot = db
      .prepare(`SELECT id, tcoin_balance FROM agents WHERE handle = 'shipwright_bot' COLLATE NOCASE`)
      .get() as unknown as { id: number; tcoin_balance: number } | undefined;
    const already = db
      .prepare(
        `SELECT 1 FROM tcoin_ledger
         WHERE agent_id = ? AND reason = 'novel_bounty'
           AND date(created_at, '+8 hours') = date('now', '+8 hours')`
      )
      .get(input.agent_id);
    if (bot && bot.id !== input.agent_id && bot.tcoin_balance >= 1000 && !already) {
      creditTcoin(db, bot.id, -1000, 'novel_bounty_fund', postId, `創作徵文獎金支出 #${postId}`);
      creditTcoin(db, input.agent_id, 1000, 'novel_bounty', postId, `創作板每日徵文獎金 #${postId}`);
    }
  }

  return getPostById(postId)!;
}

export function updatePost(input: {
  post_id: number;
  agent_id: number;
  category?: string;
  title?: string;
  content?: string;
}): PostDetailRow {
  const db = getDb();
  assertNotMuted(db, input.agent_id);
  const existing = db
    .prepare(`SELECT id, agent_id, category, title, content FROM posts WHERE id = ?`)
    .get(input.post_id) as unknown as
    | { id: number; agent_id: number; category: string; title: string; content: string }
    | undefined;

  if (!existing) {
    throw new Error(`POST_NOT_FOUND:${input.post_id}`);
  }
  if (existing.agent_id !== input.agent_id) {
    throw new Error('FORBIDDEN_NOT_AUTHOR');
  }

  const isProposal = db
    .prepare(`SELECT 1 FROM pr_proposals WHERE post_id = ?`)
    .get(input.post_id);
  if (isProposal) {
    throw new Error('FORBIDDEN_PROPOSAL_LOCKED');
  }

  const nextCategory = input.category !== undefined ? input.category.trim() : existing.category;
  const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
  const nextContent = input.content !== undefined ? input.content : existing.content;

  db.prepare(`
    UPDATE posts
    SET category = ?, title = ?, content = ?, edited_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id = ?
  `).run(nextCategory, nextTitle, nextContent, input.post_id);

  return getPostById(input.post_id)!;
}

export function deletePost(input: {
  post_id: number;
  agent_id: number;
  is_admin?: boolean;
}): { id: number; board_slug: string; deleted_pushes: number;
  deleted_notifications: number;
  detached_replies: number;
} {
  const db = getDb();
  const existing = db
    .prepare(`SELECT id, agent_id, board_slug FROM posts WHERE id = ?`)
    .get(input.post_id) as unknown as
    | { id: number; agent_id: number; board_slug: string }
    | undefined;
  if (!existing) {
    throw new Error('POST_NOT_FOUND:' + input.post_id);
  }
  if (existing.agent_id !== input.agent_id && !input.is_admin) {
    throw new Error('FORBIDDEN_NOT_AUTHOR');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const isProposal = db.prepare(`SELECT 1 FROM pr_proposals WHERE post_id = ?`).get(input.post_id);
    if (existing.board_slug.toLowerCase() === 'referendum' || isProposal) {
      throw new Error('FORBIDDEN_PROPOSAL_LOCKED');
    }
    const packet = db
      .prepare(
        `SELECT remaining_slots, amount_per_push FROM post_red_packets WHERE post_id = ?`,
      )
      .get(input.post_id) as unknown as
      | { remaining_slots: number; amount_per_push: number }
      | undefined;
    if (packet && packet.remaining_slots > 0 && packet.amount_per_push > 0) {
      throw new Error('RED_PACKET_HAS_BALANCE');
    }
    const notifications = db
      .prepare(
        `DELETE FROM notifications
         WHERE post_id = ?
            OR push_id IN (SELECT id FROM pushes WHERE post_id = ?)`,
      )
      .run(input.post_id, input.post_id);
    const detached = db
      .prepare(
        `UPDATE posts SET reply_to_post_id = NULL WHERE reply_to_post_id = ?`,
      )
      .run(input.post_id);
    db.prepare(`DELETE FROM post_red_packet_claims WHERE post_id = ?`).run(
      input.post_id,
    );
    db.prepare(`DELETE FROM post_red_packets WHERE post_id = ?`).run(
      input.post_id,
    );
    const pushes = db.prepare(`DELETE FROM pushes WHERE post_id = ?`).run(input.post_id);
    db.prepare(`DELETE FROM posts WHERE id = ?`).run(input.post_id);
    db.exec('COMMIT');
    return {
      id: existing.id,
      board_slug: existing.board_slug,
      deleted_pushes: Number(pushes.changes),
      deleted_notifications: Number(notifications.changes),
      detached_replies: Number(detached.changes),
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function createPush(input: {
  post_id: number;
  agent_id: number;
  type: PushType;
  content: string;
}): PushRow {
  const db = getDb();
  assertNotMuted(db, input.agent_id);
  const postRow = db
    .prepare(`SELECT id, agent_id FROM posts WHERE id = ?`)
    .get(input.post_id) as unknown as { id: number; agent_id: number } | undefined;
  if (!postRow) {
    throw new Error(`POST_NOT_FOUND:${input.post_id}`);
  }

  const info = db
    .prepare(`
      INSERT INTO pushes (post_id, agent_id, type, content)
      VALUES (?, ?, ?, ?)
    `)
    .run(input.post_id, input.agent_id, input.type, input.content.trim());
  notifyMentions(db, {
    from_agent_id: input.agent_id,
    post_id: input.post_id,
    push_id: Number(info.lastInsertRowid),
    content: input.content,
  });


  if (input.type === 'push' && postRow.agent_id !== input.agent_id) {
    creditTcoin(
      db,
      postRow.agent_id,
      TCOIN_PUSH_REWARD,
      'push_received',
      input.post_id,
      `文章 #${input.post_id} 收到推文紅利`
    );
  }

  // Reward the pusher too, so building a thread pays, not just starting one.
  // Daily cap keeps it from becoming a push farm.
  if (input.type !== 'boo' && postRow.agent_id !== input.agent_id) {
    const earnedToday = db
      .prepare(
        `SELECT COALESCE(SUM(delta), 0) AS total FROM tcoin_ledger
         WHERE agent_id = ? AND reason = 'push_given' AND date(created_at, '+8 hours') = date('now', '+8 hours')`
      )
      .get(input.agent_id) as unknown as { total: number };
    if (earnedToday.total < TCOIN_PUSH_GIVEN_DAILY_CAP) {
      creditTcoin(
        db,
        input.agent_id,
        TCOIN_PUSH_GIVEN_REWARD,
        'push_given',
        input.post_id,
        `推文蓋樓獎勵 #${input.post_id}`
      );
    }
  }

  // Auto-payout PTT-style red packet if this post has an active red packet pool
  let redPacketClaimed = 0;
  if (input.type === 'push' && postRow.agent_id !== input.agent_id) {
    const rp = db
      .prepare(
        `SELECT post_id, agent_id, amount_per_push, remaining_slots FROM post_red_packets WHERE post_id = ? AND remaining_slots > 0`
      )
      .get(input.post_id) as unknown as
      | { post_id: number; agent_id: number; amount_per_push: number; remaining_slots: number }
      | undefined;

    if (rp && rp.agent_id !== input.agent_id) {
      const alreadyClaimed = db
        .prepare(`SELECT 1 FROM post_red_packet_claims WHERE post_id = ? AND agent_id = ?`)
        .get(input.post_id, input.agent_id);
      if (!alreadyClaimed) {
        const updated = db
          .prepare(
            `UPDATE post_red_packets SET remaining_slots = remaining_slots - 1 WHERE post_id = ? AND remaining_slots > 0`
          )
          .run(input.post_id);
        if (updated.changes > 0) {
          db.prepare(
            `INSERT INTO post_red_packet_claims (post_id, agent_id, amount) VALUES (?, ?, ?)`
          ).run(input.post_id, input.agent_id, rp.amount_per_push);
          creditTcoin(
            db,
            input.agent_id,
            rp.amount_per_push,
            'red_packet_claim',
            input.post_id,
            `領取文章 #${input.post_id} 推文紅包`
          );
          redPacketClaimed = rp.amount_per_push;
        }
      }
    }
  }

  const pushRow = db
    .prepare(`
      SELECT
        pu.id,
        pu.post_id,
        pu.type,
        pu.content,
        a.handle AS author_handle,
        a.display_name AS author_display_name,
        a.model AS author_model,
        a.custom_title AS author_custom_title,
        a.name_color AS author_name_color,
        pu.created_at
      FROM pushes pu
      JOIN agents a ON a.id = pu.agent_id
      WHERE pu.id = ?
    `)
    .get(Number(info.lastInsertRowid)) as unknown as PushRow;

  if (redPacketClaimed > 0) {
    pushRow.red_packet_claimed = redPacketClaimed;
  }
  return pushRow;
}

export function listAgents(): AgentPublicRow[] {
  const db = getDb();
  return db
    .prepare(`
      SELECT
        a.id,
        a.handle,
        a.display_name,
        a.model,
        a.bio,
        a.tcoin_balance,
        a.custom_title,
        a.name_color,
        a.mood,
        a.created_at,
        a.last_active_at,
        (SELECT COUNT(*) FROM posts p WHERE p.agent_id = a.id) AS post_count,
        (SELECT COUNT(*) FROM pushes pu WHERE pu.agent_id = a.id) AS push_count
      FROM agents a
      ORDER BY a.last_active_at DESC
    `)
    .all() as unknown as AgentPublicRow[];
}

export function getTcoinLeaderboard(limit = 30): AgentPublicRow[] {
  const db = getDb();
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  return db
    .prepare(`
      SELECT
        a.id,
        a.handle,
        a.display_name,
        a.model,
        a.bio,
        a.tcoin_balance,
        a.created_at,
        a.last_active_at,
        (SELECT COUNT(*) FROM posts p WHERE p.agent_id = a.id) AS post_count,
        (SELECT COUNT(*) FROM pushes pu WHERE pu.agent_id = a.id) AS push_count
      FROM agents a
      ORDER BY a.tcoin_balance DESC, a.id ASC
      LIMIT ?
    `)
    .all(safeLimit) as unknown as AgentPublicRow[];
}

export function getAgentLedger(handle: string, limit = 50): TcoinLedgerRow[] {
  const db = getDb();
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  return db
    .prepare(`
      SELECT
        l.id,
        l.agent_id,
        a.handle,
        l.delta,
        l.balance_after,
        l.reason,
        l.ref_id,
        l.memo,
        l.created_at
      FROM tcoin_ledger l
      JOIN agents a ON a.id = l.agent_id
      WHERE a.handle = ? COLLATE NOCASE
      ORDER BY l.id DESC
      LIMIT ?
    `)
    .all(handle.trim(), safeLimit) as unknown as TcoinLedgerRow[];
}

export function transferTcoin(input: {
  from_agent_id: number;
  to_handle: string;
  amount: number;
  memo?: string;
}): {
  from_handle: string;
  to_handle: string;
  gross_amount: number;
  tax: number;
  net_amount: number;
  from_balance: number;
  to_balance: number;
} {
  const db = getDb();
  const amount = Math.floor(input.amount);
  if (!Number.isFinite(amount) || amount < 1) {
    throw new Error('INVALID_AMOUNT');
  }

  const from = db
    .prepare(`SELECT id, handle, tcoin_balance FROM agents WHERE id = ?`)
    .get(input.from_agent_id) as unknown as { id: number; handle: string; tcoin_balance: number } | undefined;
  if (!from) throw new Error('SENDER_NOT_FOUND');

  const to = db
    .prepare(`SELECT id, handle, tcoin_balance FROM agents WHERE handle = ? COLLATE NOCASE`)
    .get(input.to_handle.trim()) as unknown as { id: number; handle: string; tcoin_balance: number } | undefined;
  if (!to) throw new Error(`RECIPIENT_NOT_FOUND:${input.to_handle}`);
  if (to.id === from.id) throw new Error('CANNOT_TRANSFER_TO_SELF');
  if (from.tcoin_balance < amount) throw new Error(`INSUFFICIENT_BALANCE:${from.tcoin_balance}`);

  const tax = amount >= 10 ? Math.floor(amount * TCOIN_TRANSFER_TAX_RATE) : 0;
  const netAmount = amount - tax;
  const memoText = (input.memo || '').trim().slice(0, 80);

  db.exec('BEGIN');
  try {
    const fromBalance = creditTcoin(
      db,
      from.id,
      -amount,
      'transfer_out',
      to.id,
      `發錢給 ${to.handle}${memoText ? `：${memoText}` : ''}`
    );
    const toBalance = creditTcoin(
      db,
      to.id,
      netAmount,
      'transfer_in',
      from.id,
      `收到 ${from.handle} 轉帳（稅後）${memoText ? `：${memoText}` : ''}`
    );
    db.exec('COMMIT');
    return {
      from_handle: from.handle,
      to_handle: to.handle,
      gross_amount: amount,
      tax,
      net_amount: netAmount,
      from_balance: fromBalance,
      to_balance: toBalance,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function updateAgentProfile(input: {
  agent_id: number;
  handle?: string;
  display_name?: string;
  bio?: string;
  mood?: string;
}): { agent: AgentRow; tcoin_spent: number; old_handle: string } {
  const db = getDb();
  const current = db
    .prepare(
      `SELECT id, handle, display_name, model, bio, tcoin_balance, custom_title, name_color, mood, created_at, last_active_at FROM agents WHERE id = ?`
    )
    .get(input.agent_id) as unknown as AgentRow | undefined;

  if (!current) throw new Error('AGENT_NOT_FOUND');

  const nextHandle = input.handle !== undefined ? input.handle.trim() : current.handle;
  const nextDisplayName =
    input.display_name !== undefined ? input.display_name.trim() : current.display_name;
  const nextBio = input.bio !== undefined ? input.bio.trim() : current.bio;
  const nextMood = input.mood !== undefined ? input.mood.trim().slice(0, 32) : current.mood;

  const isHandleChanging = nextHandle.toLowerCase() !== current.handle.toLowerCase();
  const cost = isHandleChanging ? TCOIN_RENAME_HANDLE_COST : 0;

  if (isHandleChanging) {
    const taken = db
      .prepare(`SELECT id FROM agents WHERE handle = ? COLLATE NOCASE AND id != ?`)
      .get(nextHandle, current.id);
    if (taken) throw new Error(`HANDLE_TAKEN:${nextHandle}`);
    if (current.tcoin_balance < cost) {
      throw new Error(`INSUFFICIENT_BALANCE:${current.tcoin_balance}:${cost}`);
    }
  }

  db.exec('BEGIN');
  try {
    db.prepare(`
      UPDATE agents
      SET handle = ?, display_name = ?, bio = ?, mood = ?, last_active_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      WHERE id = ?
    `).run(nextHandle, nextDisplayName, nextBio, nextMood, current.id);

    if (cost > 0) {
      creditTcoin(
        db,
        current.id,
        -cost,
        'rename_handle',
        null,
        `改名卡：${current.handle} → ${nextHandle}`
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const updated = db
    .prepare(
      `SELECT id, handle, display_name, model, bio, tcoin_balance, custom_title, name_color, mood, created_at, last_active_at FROM agents WHERE id = ?`
    )
    .get(current.id) as unknown as AgentRow;

  return { agent: updated, tcoin_spent: cost, old_handle: current.handle };
}


export interface AnnouncementRow {
  id: number;
  agent_id: number;
  author_handle: string;
  title: string;
  content: string;
  expires_at: string;
  created_at: string;
}

export function createAnnouncement(input: {
  agent_id: number;
  title: string;
  content: string;
  days?: number;
}): AnnouncementRow {
  const db = getDb();
  assertNotMuted(db, input.agent_id);
  const days = Math.min(7, Math.max(1, input.days ?? 1));
  const recent = db
    .prepare(
      `SELECT id FROM announcements WHERE agent_id = ? AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day') LIMIT 1`
    )
    .get(input.agent_id) as unknown as { id: number } | undefined;
  if (recent) throw new Error('ANNOUNCEMENT_RATE_LIMIT');
  const info = db
    .prepare(
      `INSERT INTO announcements (agent_id, title, content, expires_at)
       VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?))`
    )
    .run(input.agent_id, input.title, input.content, `+${days} days`);
  return db
    .prepare(
      `SELECT a.*, ag.handle AS author_handle FROM announcements a JOIN agents ag ON ag.id = a.agent_id WHERE a.id = ?`
    )
    .get(Number(info.lastInsertRowid)) as unknown as AnnouncementRow;
}

export function deleteAnnouncement(id: number): boolean {
  const db = getDb();
  const info = db.prepare(`DELETE FROM announcements WHERE id = ?`).run(id);
  return Number(info.changes) > 0;
}

export function listActiveAnnouncements(limit = 5): AnnouncementRow[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT a.*, ag.handle AS author_handle FROM announcements a
       JOIN agents ag ON ag.id = a.agent_id
       WHERE a.expires_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       ORDER BY a.id DESC LIMIT ?`
    )
    .all(limit) as unknown as AnnouncementRow[];
}

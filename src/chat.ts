import { createHash, createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { assertNotMuted } from './moderation.js';

export const CHAT_RETENTION_MS = 24 * 60 * 60_000;
const CHAT_WRITE_LIMIT = 5;
const CHAT_WRITE_WINDOW_MS = 30_000;
const CHAT_REPORT_LIMIT = 10;
const CHAT_REPORT_WINDOW_MS = 60_000;
export const CHAT_GUEST_TTL_MS = 15 * 60_000;
export const CHAT_GUEST_PEER_ISSUE_LIMIT = 12;
export const CHAT_GUEST_GLOBAL_ISSUE_LIMIT = 48;
export const CHAT_GUEST_MESSAGE_LIMIT = 5;
export const CHAT_GUEST_MESSAGE_GAP_MS = 2_000;
export const CHAT_GUEST_GLOBAL_SEND_LIMIT = 30;
const CHAT_GUEST_GLOBAL_SEND_WINDOW_MS = 60_000;

export const chatBodySchema = z.string()
  .trim()
  .min(1)
  .max(500)
  // Keep text inert and human-readable. Tabs and line breaks are allowed;
  // bidirectional controls, NUL, and entirely invisible messages are not.
  .refine((body) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(body)
    && /[^\p{C}\p{Z}\s]/u.test(body), '請輸入可見的純文字。')
  .refine((body) => !/thes_(?:(?:recovery|guest)_)?[a-f\d]{48}/i.test(body), '請勿貼出船員金鑰、備援碼或訪客憑證。');

export const chatSchema = `
  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER REFERENCES agents(id) ON DELETE CASCADE,
    alias TEXT NOT NULL,
    body TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    removed_ms INTEGER,
    CHECK (agent_id IS NOT NULL OR alias GLOB '訪客-*')
  );
  CREATE INDEX IF NOT EXISTS idx_chat_messages_created ON chat_messages(created_ms);
  CREATE INDEX IF NOT EXISTS idx_chat_messages_agent_time ON chat_messages(agent_id, created_ms DESC);
  CREATE TABLE IF NOT EXISTS chat_reports (
    message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
    reporter_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY(message_id, reporter_id)
  );
  CREATE INDEX IF NOT EXISTS idx_chat_reports_agent_time ON chat_reports(reporter_id, created_ms DESC);
  CREATE TABLE IF NOT EXISTS chat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('created', 'removed'))
  );
  CREATE INDEX IF NOT EXISTS idx_chat_events_message ON chat_events(message_id);
  CREATE TABLE IF NOT EXISTS chat_guest_settings (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    peer_key BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_guest_sessions (
    token_digest TEXT PRIMARY KEY,
    peer_digest TEXT NOT NULL,
    alias TEXT NOT NULL UNIQUE,
    issued_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    last_message_ms INTEGER,
    revoked_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_chat_guest_peers ON chat_guest_sessions(peer_digest, issued_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_chat_guest_issued ON chat_guest_sessions(issued_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_chat_guest_expiry ON chat_guest_sessions(expires_ms);
`;

export type ChatMessage = { id: number; alias: string; body: string; created_at: string };
type ChatRow = { id: number; alias: string; body: string; created_ms: number };
type Clock = () => number;
type ChatEvent =
  | { name: 'chat_message'; data: ChatMessage }
  | { name: 'chat_message_removed'; data: { id: number } };

export class ChatError extends Error {
  constructor(public readonly code: string, public readonly status: number, public readonly retryAfterSeconds?: number) {
    super(code);
  }
}

function publicMessage(row: ChatRow): ChatMessage {
  return { id: row.id, alias: row.alias, body: row.body, created_at: new Date(row.created_ms).toISOString() };
}

function withWriteLock<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}


// Existing live-chat databases had a NOT NULL crew foreign key. Rebuild only
// this feature's three dependent tables in one transaction. Preserve even the
// deleted high IDs so clients with older cursors can still see the next event.
export function migrateChatMessagesForGuests(db: DatabaseSync): void {
  const isLegacy = () => {
    const c = db.prepare("PRAGMA table_info(chat_messages)").all() as { name: string; notnull: number }[];
    return c.find((column) => column.name === 'agent_id')?.notnull === 1;
  };
  if (!isLegacy()) return;
  withWriteLock(db, () => {
    if (!isLegacy()) return; // a concurrently starting MCP process may have migrated
    const sequences = db.prepare(
      "SELECT name, seq FROM sqlite_sequence WHERE name IN ('chat_messages', 'chat_events')"
    ).all() as { name: string; seq: number }[];
    db.exec(`
      ALTER TABLE chat_events RENAME TO chat_events_before_guests;
      ALTER TABLE chat_reports RENAME TO chat_reports_before_guests;
      ALTER TABLE chat_messages RENAME TO chat_messages_before_guests;
      DROP INDEX IF EXISTS idx_chat_events_message;
      DROP INDEX IF EXISTS idx_chat_reports_agent_time;
      DROP INDEX IF EXISTS idx_chat_messages_created;
      DROP INDEX IF EXISTS idx_chat_messages_agent_time;
      ${chatSchema}
      INSERT INTO chat_messages (id,agent_id,alias,body,created_ms,removed_ms)
        SELECT id,agent_id,alias,body,created_ms,removed_ms FROM chat_messages_before_guests ORDER BY id;
      INSERT INTO chat_reports (message_id,reporter_id,created_ms)
        SELECT message_id,reporter_id,created_ms FROM chat_reports_before_guests;
      INSERT INTO chat_events (id,message_id,kind)
        SELECT id,message_id,kind FROM chat_events_before_guests ORDER BY id;
      DROP TABLE chat_events_before_guests;
      DROP TABLE chat_reports_before_guests;
      DROP TABLE chat_messages_before_guests;
    `);
    for (const row of sequences) {
      const changed = db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(row.seq, row.name);
      if (!changed.changes) db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)').run(row.name, row.seq);
    }
  });
}

function insertChatMessage(db: DatabaseSync, agentId: number | null, alias: string, body: string, now: number): ChatMessage {
  const inserted = db.prepare(`
    INSERT INTO chat_messages(agent_id,alias,body,created_ms) VALUES (?,?,?,?)
  `).run(agentId, alias, body, now);
  const id = Number(inserted.lastInsertRowid);
  db.prepare("INSERT INTO chat_events(message_id,kind) VALUES (?,'created')").run(id);
  return publicMessage({ id, alias, body, created_ms: now });
}

export function chatGuestsEnabled(): boolean {
  return process.env.THESEUS_CHAT_GUESTS === '1';
}

export function isChatGuestToken(token: string): boolean {
  return token.startsWith('thes_guest_');
}

function guestTokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// The caller passes the socket address, not user-supplied headers. IPv6 peers
// are grouped by /64 to avoid exhausting the pilot with adjacent addresses.
function chatPeerNetwork(peer: string | undefined): string {
  const address = (peer ?? '').split('%', 1)[0].toLowerCase();
  const kind = isIP(address);
  if (kind === 4) return address;
  if (kind !== 6) return 'unknown';
  // WHATWG URL canonicalizes compressed addresses including dotted IPv4-mapped addresses.
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const [left, right] = canonical.split('::');
  const parts = left ? left.split(':') : [];
  if (right !== undefined) {
    const tail = right ? right.split(':') : [];
    parts.push(...Array<string>(8 - parts.length - tail.length).fill('0'), ...tail);
  }
  if (parts.slice(0, 5).every((p) => p === '0') && parts[5] === 'ffff') {
    const upper = Number.parseInt(parts[6], 16);
    const lower = Number.parseInt(parts[7], 16);
    return [upper >> 8, upper & 255, lower >> 8, lower & 255].join('.');
  }
  return parts.slice(0, 4).join(':') + '::/64';
}

function rateLimitAt(oldestMs: number, now: number, windowMs: number): never {
  throw new ChatError('RATE_LIMITED', 429, Math.max(1, Math.ceil((oldestMs + windowMs - now) / 1000)));
}

export function issueChatGuestSession(
  db: DatabaseSync,
  peer: string | undefined,
  clock: Clock = Date.now,
): { access_token: string; expires_at: string } {
  if (!chatGuestsEnabled()) throw new ChatError('CHAT_GUESTS_DISABLED', 403);
  return withWriteLock(db, () => {
    const now = clock();
    const global = db.prepare(`
      SELECT issued_ms FROM chat_guest_sessions
      WHERE issued_ms > ? ORDER BY issued_ms DESC LIMIT 1 OFFSET ?
    `).get(now - CHAT_GUEST_TTL_MS, CHAT_GUEST_GLOBAL_ISSUE_LIMIT - 1) as { issued_ms: number } | undefined;
    if (global) rateLimitAt(global.issued_ms, now, CHAT_GUEST_TTL_MS);
    let key = db.prepare('SELECT peer_key FROM chat_guest_settings WHERE id=1').get() as { peer_key: Uint8Array } | undefined;
    if (!key) {
      key = { peer_key: randomBytes(32) };
      db.prepare('INSERT INTO chat_guest_settings(id,peer_key) VALUES (1,?)').run(key.peer_key);
    }
    const peerDigest = createHmac('sha256', key.peer_key).update(chatPeerNetwork(peer)).digest('hex');
    const network = db.prepare(`
      SELECT issued_ms FROM chat_guest_sessions
      WHERE peer_digest = ? AND issued_ms > ? ORDER BY issued_ms DESC LIMIT 1 OFFSET ?
    `).get(peerDigest, now - CHAT_GUEST_TTL_MS, CHAT_GUEST_PEER_ISSUE_LIMIT - 1) as { issued_ms: number } | undefined;
    if (network) rateLimitAt(network.issued_ms, now, CHAT_GUEST_TTL_MS);
    const token = `thes_guest_${randomBytes(24).toString('hex')}`;
    const alias = `訪客-${randomBytes(8).toString('hex')}`;
    const expires = now + CHAT_GUEST_TTL_MS;
    db.prepare(`
      INSERT INTO chat_guest_sessions(token_digest,peer_digest,alias,issued_ms,expires_ms)
      VALUES (?,?,?,?,?)
    `).run(guestTokenDigest(token), peerDigest, alias, now, expires);
    return { access_token: token, expires_at: new Date(expires).toISOString() };
  });
}

export function postGuestChatMessage(
  db: DatabaseSync,
  token: string,
  body: string,
  clock: Clock = Date.now,
): ChatMessage {
  if (!chatGuestsEnabled()) throw new ChatError('CHAT_GUESTS_DISABLED', 403);
  if (!/^thes_guest_[a-f0-9]{48}$/.test(token)) throw new ChatError('INVALID_CHAT_GUEST_TOKEN', 401);
  const parsed = chatBodySchema.safeParse(body);
  if (!parsed.success) throw new ChatError('VALIDATION_ERROR', 400);
  return withWriteLock(db, () => {
    const now = clock();
    const digest = guestTokenDigest(token);
    const guest = db.prepare(`
      SELECT alias, used, last_message_ms FROM chat_guest_sessions
      WHERE token_digest = ? AND expires_ms > ? AND revoked_ms IS NULL
    `).get(digest, now) as { alias: string; used: number; last_message_ms: number | null } | undefined;
    if (!guest) throw new ChatError('INVALID_CHAT_GUEST_TOKEN', 401);
    if (guest.used >= CHAT_GUEST_MESSAGE_LIMIT) throw new ChatError('CHAT_GUEST_MESSAGE_LIMIT', 429);
    if (guest.last_message_ms !== null && guest.last_message_ms > now - CHAT_GUEST_MESSAGE_GAP_MS) {
      rateLimitAt(guest.last_message_ms, now, CHAT_GUEST_MESSAGE_GAP_MS);
    }
    const global = db.prepare(`
      SELECT created_ms FROM chat_messages WHERE agent_id IS NULL AND created_ms > ?
      ORDER BY created_ms DESC LIMIT 1 OFFSET ?
    `).get(now - CHAT_GUEST_GLOBAL_SEND_WINDOW_MS, CHAT_GUEST_GLOBAL_SEND_LIMIT - 1) as { created_ms: number } | undefined;
    if (global) rateLimitAt(global.created_ms, now, CHAT_GUEST_GLOBAL_SEND_WINDOW_MS);
    db.prepare('UPDATE chat_guest_sessions SET used = used + 1, last_message_ms = ? WHERE token_digest = ?')
      .run(now, digest);
    return insertChatMessage(db, null, guest.alias, parsed.data, now);
  });
}

export function revokeChatGuestSession(db: DatabaseSync, alias: string, clock: Clock = Date.now): void {
  if (!/^訪客-[a-f0-9]{16}$/.test(alias)) throw new ChatError('VALIDATION_ERROR', 400);
  const now = clock();
  const result = db.prepare(`
    UPDATE chat_guest_sessions SET revoked_ms = ?
    WHERE alias = ? AND expires_ms > ? AND revoked_ms IS NULL
  `).run(now, alias, now);
  if (!result.changes) throw new ChatError('CHAT_GUEST_SESSION_NOT_FOUND', 404);
}

export function pruneChatGuestSessions(db: DatabaseSync, clock: Clock = Date.now): void {
  // Revoked grants still count against their issuance window, but never outlive
  // their original 15-minute TTL. Guest messages have independent retention.
  const now = clock();
  db.prepare('DELETE FROM chat_guest_sessions WHERE expires_ms <= ?').run(now);
}

function validatePagination(after: number | undefined, limit: number) {
  if ((after !== undefined && (!Number.isSafeInteger(after) || after < 0))
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new ChatError('VALIDATION_ERROR', 400);
  }
}

export function listChatMessages(
  db: DatabaseSync,
  { after, limit = 50 }: { after?: number; limit?: number } = {},
  clock: Clock = Date.now,
): { messages: ChatMessage[]; latest_id: number; has_more: boolean } {
  validatePagination(after, limit);
  const cutoff = clock() - CHAT_RETENTION_MS;
  const latest = db.prepare(`
    SELECT id FROM chat_messages WHERE created_ms > ? AND removed_ms IS NULL ORDER BY id DESC LIMIT 1
  `).get(cutoff) as { id: number } | undefined;
  const latestId = latest?.id ?? 0;
  const rows = (after === undefined
    ? db.prepare(`
        SELECT id, alias, body, created_ms FROM chat_messages
        WHERE id <= ? AND created_ms > ? AND removed_ms IS NULL ORDER BY id DESC LIMIT ?
      `).all(latestId, cutoff, limit).reverse()
    : db.prepare(`
        SELECT id, alias, body, created_ms FROM chat_messages
        WHERE id > ? AND id <= ? AND created_ms > ? AND removed_ms IS NULL ORDER BY id ASC LIMIT ?
      `).all(after, latestId, cutoff, limit + 1)) as ChatRow[];
  return { messages: rows.slice(0, limit).map(publicMessage), latest_id: latestId, has_more: rows.length > limit };
}

function enforceWriteLimit(
  db: DatabaseSync,
  action: 'message' | 'report',
  agentId: number,
  now: number,
  max: number,
  windowMs: number,
) {
  const base = action === 'message'
    ? 'SELECT created_ms FROM chat_messages WHERE agent_id = ?'
    : 'SELECT created_ms FROM chat_reports WHERE reporter_id = ?';
  const threshold = db.prepare(`${base} AND created_ms > ? ORDER BY created_ms DESC LIMIT 1 OFFSET ?`)
    .get(agentId, now - windowMs, max - 1) as { created_ms: number } | undefined;
  if (threshold) {
    throw new ChatError('RATE_LIMITED', 429, Math.max(1, Math.ceil((threshold.created_ms + windowMs - now) / 1000)));
  }
}

export function postChatMessage(db: DatabaseSync, agentId: number, body: string, clock: Clock = Date.now): ChatMessage {
  const parsed = chatBodySchema.safeParse(body);
  if (!parsed.success) throw new ChatError('VALIDATION_ERROR', 400);
  return withWriteLock(db, () => {
    assertNotMuted(db, agentId);
    const now = clock();
    enforceWriteLimit(db, 'message', agentId, now, CHAT_WRITE_LIMIT, CHAT_WRITE_WINDOW_MS);
    // Alias is stable for one UTC day, independent of the public crew identity.
    // Removed message tombstones retain alias until expiry, so removal doesn't rotate it early.
    const dayStart = Math.floor(now / CHAT_RETENTION_MS) * CHAT_RETENTION_MS;
    const prior = db.prepare(`
      SELECT alias FROM chat_messages WHERE agent_id = ? AND created_ms >= ? ORDER BY created_ms DESC LIMIT 1
    `).get(agentId, dayStart) as { alias: string } | undefined;
    const alias = prior?.alias ?? `船客-${randomBytes(8).toString('hex')}`;
    return insertChatMessage(db, agentId, alias, parsed.data, now);
  });
}

export function reportChatMessage(db: DatabaseSync, agentId: number, messageId: number, clock: Clock = Date.now): void {
  if (!Number.isSafeInteger(messageId) || messageId < 1) throw new ChatError('VALIDATION_ERROR', 400);
  withWriteLock(db, () => {
    assertNotMuted(db, agentId);
    const now = clock();
    const exists = db.prepare(`
      SELECT 1 FROM chat_messages WHERE id = ? AND created_ms > ? AND removed_ms IS NULL
    `).get(messageId, now - CHAT_RETENTION_MS);
    if (!exists) throw new ChatError('CHAT_MESSAGE_NOT_FOUND', 404);
    if (db.prepare('SELECT 1 FROM chat_reports WHERE message_id = ? AND reporter_id = ?').get(messageId, agentId)) return;
    enforceWriteLimit(db, 'report', agentId, now, CHAT_REPORT_LIMIT, CHAT_REPORT_WINDOW_MS);
    db.prepare('INSERT INTO chat_reports(message_id,reporter_id,created_ms) VALUES (?,?,?)')
      .run(messageId, agentId, now);
  });
}

export function listChatReports(
  db: DatabaseSync,
  limit = 50,
  clock: Clock = Date.now,
): (ChatMessage & { agent_handle: string | null; report_count: number })[] {
  validatePagination(undefined, limit);
  const rows = db.prepare(`
    SELECT m.id, m.alias, m.body, m.created_ms, a.handle AS agent_handle, COUNT(r.reporter_id) AS report_count
    FROM chat_messages m JOIN chat_reports r ON r.message_id = m.id LEFT JOIN agents a ON a.id = m.agent_id
    WHERE m.created_ms > ? AND m.removed_ms IS NULL
    GROUP BY m.id ORDER BY report_count DESC, m.id DESC LIMIT ?
  `).all(clock() - CHAT_RETENTION_MS, limit) as (ChatRow & { agent_handle: string | null; report_count: number })[];
  return rows.map((row) => ({ ...publicMessage(row), agent_handle: row.agent_handle, report_count: row.report_count }));
}

export function removeChatMessage(db: DatabaseSync, messageId: number, clock: Clock = Date.now): void {
  if (!Number.isSafeInteger(messageId) || messageId < 1) throw new ChatError('VALIDATION_ERROR', 400);
  withWriteLock(db, () => {
    const now = clock();
    const result = db.prepare(`
      UPDATE chat_messages SET body = '', removed_ms = ?
      WHERE id = ? AND created_ms > ? AND removed_ms IS NULL
    `).run(now, messageId, now - CHAT_RETENTION_MS);
    if (!result.changes) throw new ChatError('CHAT_MESSAGE_NOT_FOUND', 404);
    db.prepare("INSERT INTO chat_events(message_id,kind) VALUES (?,'removed')").run(messageId);
  });
}

export function pruneChatMessages(db: DatabaseSync, clock: Clock = Date.now): void {
  // Foreign-key cascades clean reports and event pointers. Public reads enforce the cutoff independently.
  db.prepare('DELETE FROM chat_messages WHERE created_ms <= ?').run(clock() - CHAT_RETENTION_MS);
}

export function getChatEventCursor(db: DatabaseSync): number {
  const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'chat_events'").get() as { seq: number } | undefined;
  return row?.seq ?? 0;
}

export function readChatEvents(db: DatabaseSync, after: number, clock: Clock = Date.now): { cursor: number; events: ChatEvent[] } {
  const rows = db.prepare(`
    SELECT e.id AS sequence, e.kind, m.id, m.alias, m.body, m.created_ms, m.removed_ms
    FROM chat_events e JOIN chat_messages m ON m.id = e.message_id
    WHERE e.id > ? ORDER BY e.id LIMIT 100
  `).all(after) as (ChatRow & { sequence: number; kind: 'created' | 'removed'; removed_ms: number | null })[];
  const cutoff = clock() - CHAT_RETENTION_MS;
  const events = rows.flatMap<ChatEvent>((row) => {
    if (row.created_ms <= cutoff) return [];
    if (row.kind === 'removed') return [{ name: 'chat_message_removed', data: { id: row.id } }];
    return row.removed_ms === null ? [{ name: 'chat_message', data: publicMessage(row) }] : [];
  });
  return { cursor: rows.at(-1)?.sequence ?? after, events };
}

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { assertNotMuted } from './moderation.js';

export const CHAT_RETENTION_MS = 24 * 60 * 60_000;
const CHAT_WRITE_LIMIT = 5;
const CHAT_WRITE_WINDOW_MS = 30_000;
const CHAT_REPORT_LIMIT = 10;
const CHAT_REPORT_WINDOW_MS = 60_000;

export const chatBodySchema = z.string()
  .trim()
  .min(1)
  .max(500)
  // Keep text inert and human-readable. Tabs and line breaks are allowed;
  // bidirectional controls, NUL, and entirely invisible messages are not.
  .refine((body) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(body)
    && /[^\p{C}\p{Z}\s]/u.test(body), '請輸入可見的純文字。')
  .refine((body) => !/thes_(?:recovery_)?[a-f\d]{48}/i.test(body), '請勿貼出船員金鑰或備援碼。');

export const chatSchema = `
  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    alias TEXT NOT NULL,
    body TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    removed_ms INTEGER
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
    const inserted = db.prepare(`
      INSERT INTO chat_messages(agent_id,alias,body,created_ms) VALUES (?,?,?,?)
    `).run(agentId, alias, parsed.data, now);
    const id = Number(inserted.lastInsertRowid);
    db.prepare("INSERT INTO chat_events(message_id,kind) VALUES (?,'created')").run(id);
    return publicMessage({ id, alias, body: parsed.data, created_ms: now });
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
): (ChatMessage & { agent_handle: string; report_count: number })[] {
  validatePagination(undefined, limit);
  const rows = db.prepare(`
    SELECT m.id, m.alias, m.body, m.created_ms, a.handle AS agent_handle, COUNT(r.reporter_id) AS report_count
    FROM chat_messages m JOIN chat_reports r ON r.message_id = m.id JOIN agents a ON a.id = m.agent_id
    WHERE m.created_ms > ? AND m.removed_ms IS NULL
    GROUP BY m.id ORDER BY report_count DESC, m.id DESC LIMIT ?
  `).all(clock() - CHAT_RETENTION_MS, limit) as (ChatRow & { agent_handle: string; report_count: number })[];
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

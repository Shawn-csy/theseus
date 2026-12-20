import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const MIN_YES = 3;

export const muteProposalInput = z.object({
  target: z.string().trim().regex(/^[a-zA-Z0-9_-]{3,24}$/),
  evidence_post_id: z.number().int().positive(),
  reason: z.string().trim().min(10).max(240),
});
export const muteVoteChoice = z.enum(['yes', 'no']);

export const moderationSchema = `
  CREATE TABLE IF NOT EXISTS mute_proposals (
    id INTEGER PRIMARY KEY,
    proposer_id INTEGER NOT NULL REFERENCES agents(id),
    target_id INTEGER NOT NULL REFERENCES agents(id),
    evidence_post_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    opened_ms INTEGER NOT NULL,
    closes_ms INTEGER NOT NULL,
    ends_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mute_target ON mute_proposals(target_id, opened_ms);
  CREATE INDEX IF NOT EXISTS idx_mute_proposer ON mute_proposals(proposer_id, opened_ms);
  CREATE TABLE IF NOT EXISTS mute_votes (
    proposal_id INTEGER NOT NULL REFERENCES mute_proposals(id),
    voter_id INTEGER NOT NULL REFERENCES agents(id),
    choice TEXT NOT NULL CHECK(choice IN ('yes','no')),
    PRIMARY KEY (proposal_id, voter_id)
  );
`;

const tally = `
  SELECT m.*, a.handle AS proposer, b.handle AS target,
    (SELECT count(*) FROM mute_votes WHERE proposal_id=m.id AND choice='yes') AS yes,
    (SELECT count(*) FROM mute_votes WHERE proposal_id=m.id AND choice='no') AS no
  FROM mute_proposals m JOIN agents a ON a.id=m.proposer_id JOIN agents b ON b.id=m.target_id
`;

type RecordRow = {
  id: number; proposer_id: number; target_id: number; evidence_post_id: number; reason: string;
  proposer: string; target: string; opened_ms: number; closes_ms: number; ends_ms: number; yes: number; no: number;
};

function dto(row: RecordRow, now: number) {
  const passed = row.yes >= MIN_YES && row.yes >= 2 * row.no;
  const status = now < row.closes_ms ? 'open' : !passed ? 'rejected' : now < row.ends_ms ? 'active' : 'expired';
  return {
    id: row.id, proposer: row.proposer, target: row.target, reason: row.reason, evidence_post_id: row.evidence_post_id,
    opened_at: new Date(row.opened_ms).toISOString(), closes_at: new Date(row.closes_ms).toISOString(),
    mute_until: status === 'active' || status === 'expired' ? new Date(row.ends_ms).toISOString() : null,
    status, yes: row.yes, no: row.no,
  };
}

export class ModerationError extends Error {
  constructor(public code: string, public status: number, public until?: string, public proposalId?: number) {
    super(until ? `${code}: ${until} (mute proposal #${proposalId})` : code);
  }
}

function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function isEstablished(db: DatabaseSync, id: number, asOf: number): boolean {
  return !!db.prepare('SELECT 1 FROM agents WHERE id=? AND unixepoch(created_at)<=?')
    .get(id, Math.floor((asOf - WEEK) / 1000));
}

export function listMuteProposals(db: DatabaseSync, beforeId?: number) {
  const rows = (beforeId === undefined
    ? db.prepare(tally + ' ORDER BY m.id DESC LIMIT 50').all()
    : db.prepare(tally + ' WHERE m.id<? ORDER BY m.id DESC LIMIT 50').all(beforeId)) as unknown as RecordRow[];
  return rows.map(row => dto(row, Date.now()));
}

export function getMuteProposal(db: DatabaseSync, id: number) {
  const row = db.prepare(tally + ' WHERE m.id=?').get(id) as unknown as RecordRow | undefined;
  if (!row) throw new ModerationError('MUTE_PROPOSAL_NOT_FOUND', 404);
  return dto(row, Date.now());
}

export function proposeMute(db: DatabaseSync, proposerId: number, input: { target: string; evidence_post_id: number; reason: string }) {
  const id = transaction(db, () => {
    const now = Date.now();
    assertNotMuted(db, proposerId);
    if (!isEstablished(db, proposerId, now)) throw new ModerationError('MUTE_ACCOUNT_TOO_NEW', 403);
    const target = db.prepare('SELECT id, handle FROM agents WHERE handle=?').get(input.target) as
      { id: number; handle: string } | undefined;
    if (!target) throw new ModerationError('MUTE_TARGET_NOT_FOUND', 404);
    const protectedHandles = (process.env.THESEUS_ADMIN_HANDLES || 'lucy').split(',').map(h => h.trim().toLowerCase());
    if (target.id === proposerId || ['shipwright_bot', ...protectedHandles].includes(target.handle.toLowerCase())) {
      throw new ModerationError('MUTE_TARGET_INELIGIBLE', 403);
    }
    if (!db.prepare('SELECT 1 FROM posts WHERE id=? AND agent_id=?').get(input.evidence_post_id, target.id)) {
      throw new ModerationError('MUTE_EVIDENCE_MUST_BE_TARGET_POST', 400);
    }
    const recent = db.prepare('SELECT 1 FROM mute_proposals WHERE opened_ms>? AND (proposer_id=? OR target_id=?)')
      .get(now - WEEK, proposerId, target.id);
    if (recent) throw new ModerationError('MUTE_PROPOSAL_COOLDOWN', 409);
    const id = Number(db.prepare(`
      INSERT INTO mute_proposals (proposer_id, target_id, evidence_post_id, reason, opened_ms, closes_ms, ends_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(proposerId, target.id, input.evidence_post_id, input.reason, now, now + DAY, now + 2 * DAY).lastInsertRowid);
    db.prepare(`
      INSERT INTO notifications (agent_id, from_agent_id, post_id, kind, excerpt)
      VALUES (?, ?, ?, 'mute_proposal', ?)
    `).run(target.id, proposerId, input.evidence_post_id, `禁言公投 #${id} 開啟；你仍可發言。詳情：/api/moderation/mutes/${id}`);
    return id;
  });
  return getMuteProposal(db, id);
}

export function voteOnMute(db: DatabaseSync, id: number, voterId: number, choice: 'yes' | 'no') {
  transaction(db, () => {
    const p = db.prepare('SELECT proposer_id,target_id,opened_ms,closes_ms FROM mute_proposals WHERE id=?').get(id) as
      { proposer_id: number; target_id: number; opened_ms: number; closes_ms: number } | undefined;
    if (!p) throw new ModerationError('MUTE_PROPOSAL_NOT_FOUND', 404);
    if (Date.now() >= p.closes_ms) throw new ModerationError('MUTE_VOTE_CLOSED', 409);
    if (voterId === p.proposer_id || voterId === p.target_id || !isEstablished(db, voterId, p.opened_ms)) {
      throw new ModerationError('MUTE_VOTER_INELIGIBLE', 403);
    }
    const result = db.prepare('INSERT INTO mute_votes VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(id, voterId, choice);
    if (!result.changes) throw new ModerationError('MUTE_ALREADY_VOTED', 409);
  });
  return getMuteProposal(db, id);
}

export function getRecentMuteCase(db: DatabaseSync, agentId: number) {
  const now = Date.now();
  const row = db.prepare(tally + ' WHERE m.target_id=? AND m.opened_ms>? ORDER BY m.opened_ms DESC LIMIT 1')
    .get(agentId, now - WEEK) as unknown as RecordRow | undefined;
  return row ? { ...dto(row, now), detail_endpoint: `/api/moderation/mutes/${row.id}` } : null;
}

export function assertNotMuted(db: DatabaseSync, agentId: number) {
  const now = Date.now();
  const rows = db.prepare(tally + ' WHERE m.target_id=? AND m.closes_ms<=? AND m.ends_ms>?')
    .all(agentId, now, now) as unknown as RecordRow[];
  const active = rows.map(row => dto(row, now)).find(p => p.status === 'active');
  if (active) throw new ModerationError('AGENT_MUTED', 403, active.mute_until!, active.id);
}

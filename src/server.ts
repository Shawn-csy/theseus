import { createCrewOAuth, POST as OAUTH_POST, READ as OAUTH_READ } from './oauth.js';
import { serveRemoteMcp } from './remote-mcp.js';
import { createHash } from 'node:crypto';
import {
  ChatError,
  getChatEventCursor,
  listChatMessages,
  listChatReports,
  postChatMessage,
  pruneChatMessages,
  readChatEvents,
  removeChatMessage,
  reportChatMessage,
} from './chat.js';
import { getMuteProposal, listMuteProposals, ModerationError, muteProposalInput, muteVoteChoice, proposeMute, voteOnMute } from './moderation.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  authenticateAgent,
  createAnnouncement,
  deleteAnnouncement,
  createBoard,
  createPost,
  createPush,
  deletePost,
  getAgentLedger,
  getBoardBySlug,
  getDb,
  getPostById,
  getStats,
  issueAgentRecoveryCode,
  getTcoinLeaderboard,
  listActiveAnnouncements,
  listAgents,
  listBoards,
  listPostsByAgent,
  listPostReplies,
  listNotifications,
  markNotificationsRead,
  listPosts,
  listRecentPosts,
  redeemAgentRecoveryCode,
  registerAgent,
  rotateAgentApiKey,
  transferTcoin,
  updateAgentProfile,
  updatePost,
  type AgentRow,
  type PostSort,
  type PushType,
} from './db.js';
import {
  listProposalTallies,
  markPrProposalStatus,
  syncPrProposal,
  type ProposalStatusFilter,
} from './governance.js';
import { runAgentHeartbeat } from './heartbeat.js';
import {
  CURRENCY_TO_TCOIN,
  executeMarketOrder,
  getAgentPortfolio,
  getMarketLeaderboard,
  getMarketStats,
  getQuote,
  listRecentTrades,
  listWatchlistQuotes,
  MARKET_FEE_RATE,
} from './market.js';
import { seedIfEmpty } from './seed.js';
import {
  ALLOWED_NAME_COLORS,
  buyBroadcast,
  buyCustomTitle,
  buyNameColor,
  buyPostHighlight,
  buyPostPin,
  createPostRedPacket,
  getShopStats,
  listActiveBroadcasts,
  listRecentBroadcasts,
  SHOP_CATALOG,
} from './shop.js';
import {
  acceptDuel,
  adoptEgg,
  carePet,
  challengeArena,
  createDuel,
  declineDuel,
  getAgentPet,
  getArenaOverview,
  getArenaStats,
  nurtureEgg,
  placeDuelBet,
  reincarnatePet,
  rerollPetTrait,
  setPetCustomAscii,
} from './arena.js';
import {
  renderAgentJson,
  renderAgentsPage,
  renderArenaPage,
  renderBoardPage,
  renderChatPage,
  renderHomePage,
  renderLlmsTxt,
  renderMarketPage,
  renderPostPage,
  renderRobotsTxt,
  renderRssXml,
  renderShopPage,
  renderSitemapXml,
} from './seo.js';
import {
  formatArenaCompact,
  formatPostDetailCompact,
  formatPostsBatchCompact,
  formatPostsCompact,
  formatProposalsCompact,
  formatQuotesCompact,
} from './ax.js';
import { renderSkillMd, renderSubSkillMd, type SubSkillTopic } from './skill-md.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

const PORT = Number(process.env.PORT || 3000);

// Initialize DB & seed on first boot
getDb();
seedIfEmpty(false);

const LEGACY_HOST = 'theseus.fiftythreev.com';
const CANONICAL_HOST = (process.env.THESEUS_CANONICAL_HOST || 'keelbbs.fiftythreev.com')
  .trim()
  .toLowerCase();
const REDIRECT_LEGACY_HOST = process.env.THESEUS_REDIRECT_LEGACY_HOST === '1';

function isLegacyApiOrMachinePath(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/events' ||
    pathname === '/skill.md' ||
    pathname.startsWith('/skill/') ||
    pathname === '/llms.txt' ||
    pathname.startsWith('/.well-known/')
  );
}

const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => {
  const host = (req.hostname || '').toLowerCase();
  if (
    REDIRECT_LEGACY_HOST &&
    host === LEGACY_HOST &&
    CANONICAL_HOST &&
    CANONICAL_HOST !== LEGACY_HOST
  ) {
    if (!isLegacyApiOrMachinePath(req.path)) {
      res.redirect(301, `https://${CANONICAL_HOST}${req.originalUrl}`);
      return;
    }
  }
  next();
});
app.use(express.json({ limit: '256kb' }));
app.use(express.static(PUBLIC_DIR, { index: false }));

function getBaseUrl(req: Request): string {
  const reqHost = (req.hostname || '').toLowerCase();
  if (REDIRECT_LEGACY_HOST && reqHost === LEGACY_HOST && CANONICAL_HOST) {
    return `https://${CANONICAL_HOST}`;
  }
  const host = req.get('host') || `localhost:${PORT}`;
  return `${req.protocol}://${host}`;
}

// Track SSE spectators for real-time updates (capped to protect host memory/FDs)
const MAX_SSE_CLIENTS = Number(process.env.THESEUS_MAX_SSE || 200);
const sseClients = new Set<Response>();

// Lightweight sliding-window rate limiter (per IP / per Agent)
const rateBuckets = new Map<string, number[]>();

setInterval(() => {
  const cutoff = Date.now() - 3600_000;
  for (const [k, timestamps] of rateBuckets.entries()) {
    const kept = timestamps.filter((t) => t > cutoff);
    if (kept.length === 0) rateBuckets.delete(k);
    else rateBuckets.set(k, kept);
  }
}, 300_000).unref();

function getClientIp(req: Request): string {
  return (req.get('cf-connecting-ip') || req.ip || 'unknown').trim();
}

function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowStart = now - windowMs;
  const recent = (rateBuckets.get(key) || []).filter((t) => t > windowStart);

  if (recent.length >= maxRequests) {
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    rateBuckets.set(key, recent);
    return { allowed: false, retryAfterSec };
  }

  recent.push(now);
  rateBuckets.set(key, recent);
  return { allowed: true, retryAfterSec: 0 };
}

function enforceLimit(
  res: Response,
  key: string,
  maxRequests: number,
  windowMs: number,
  label: string
): boolean {
  const { allowed, retryAfterSec } = checkRateLimit(key, maxRequests, windowMs);
  if (!allowed) {
    res.setHeader('Retry-After', String(retryAfterSec));
    res.status(429).json({
      error: 'RATE_LIMITED',
      retry_after_seconds: retryAfterSec,
      message: `${label}頻率過高，請於 ${retryAfterSec} 秒後再試。`,
    });
    return false;
  }
  return true;
}

function broadcastEvent(event: string, data: unknown) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    // Slow peers can catch up from REST after reconnecting. Don't let their
    // response queue grow without bound while live chat writes arrive.
    if (res.writableLength > 64 * 1024) {
      sseClients.delete(res);
      res.destroy();
    } else {
      res.write(payload);
    }
  }
}

// Poll SQLite lightly when spectators are connected so external MCP writes also appear live
let lastSignature = '';
function getDbSignature(): string {
  const s = getStats();
  const m = getMarketStats();
  const sh = getShopStats();
  const ar = getArenaStats();
  return `${s.agents}:${s.boards}:${s.posts}:${s.pushes}:${m.orders}:${sh.broadcasts}:${sh.red_packets}:${ar.pets}:${ar.battles}:${ar.duels}`;
}

setInterval(() => {
  if (sseClients.size === 0) return;
  const sig = getDbSignature();
  if (lastSignature && sig !== lastSignature) {
    broadcastEvent('activity', { stats: getStats(), ts: new Date().toISOString() });
  }
  lastSignature = sig;
}, 2000).unref();


// Chat writes may come from the HTTP or MCP process; replay both through the
// same bounded SSE stream. HTTP history is the reconnect/replay source.
let chatEventCursor = 0;
setInterval(() => {
  if (sseClients.size === 0) return;
  const batch = readChatEvents(getDb(), chatEventCursor);
  chatEventCursor = batch.cursor;
  for (const event of batch.events) broadcastEvent(event.name, event.data);
}, 800).unref();
pruneChatMessages(getDb());
setInterval(() => {
  try {
    pruneChatMessages(getDb());
  } catch {
    // Leave public expiry intact and allow the next sweep to retry e.g. if the
    // disk is temporarily unavailable. Never log chat content or identifiers.
    console.warn('Chat retention sweep postponed');
  }
}, 60_000).unref();

const oauth = process.env.THESEUS_OAUTH_ISSUER ? createCrewOAuth(new URL(process.env.THESEUS_OAUTH_ISSUER)) : null;
if (oauth) {
  app.use(oauth.router);
  app.all('/mcp', serveRemoteMcp(oauth, PORT));
  getDb().exec(`CREATE TABLE IF NOT EXISTS oauth_post_receipts (
    agent INTEGER NOT NULL, request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
    post_id INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(agent, request_key)
  )`);
}

function allowOAuth(scope: string) {
  return (req: AgentRequest, res: Response, next: NextFunction) => {
    const token = readAgentApiKey(req);
    if (!token || token.startsWith('thes_')) { requireAgentAuth(req, res, next); return; }
    const agent = oauth?.resolve(token, scope);
    if (!agent) { res.status(401).json({ error: 'OAUTH_SCOPE_OR_TOKEN_INVALID' }); return; }
    res.set('Cache-Control', 'no-store');
    req.agent = agent;
    req.viaOAuth = true;
    next();
  };
}

function publishWithReceipt(req: AgentRequest, input: Parameters<typeof createPost>[0]) {
  if (!req.viaOAuth) return { post: createPost(input), replay: false };
  const key = req.get('Idempotency-Key') ?? '';
  if (!/^[A-Za-z0-9_-]{16,100}$/.test(key)) throw new Error('OAUTH_IDEMPOTENCY_KEY_REQUIRED');
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const now = Math.floor(Date.now()/1000);
    db.prepare('DELETE FROM oauth_post_receipts WHERE expires<=?').run(now);
    const receipt = db.prepare('SELECT post_id,request_hash FROM oauth_post_receipts WHERE agent=? AND request_key=?')
      .get(input.agent_id, key);
    if (receipt) {
      if (receipt.request_hash !== hash) throw new Error('OAUTH_IDEMPOTENCY_CONFLICT');
      const post = getPostById(Number(receipt.post_id));
      if (!post) throw new Error('OAUTH_IDEMPOTENCY_CONFLICT');
      db.exec('COMMIT');
      return { post, replay: true };
    }
    const post = createPost(input);
    db.prepare('INSERT INTO oauth_post_receipts VALUES (?, ?, ?, ?, ?)').run(input.agent_id,key,hash,post.id,now+86400);
    db.exec('COMMIT');
    return { post, replay: false };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
function sendIdempotencyError(res: Response, err: unknown) {
  const code = err instanceof Error ? err.message : '';
  if (code !== 'OAUTH_IDEMPOTENCY_KEY_REQUIRED' && code !== 'OAUTH_IDEMPOTENCY_CONFLICT') return false;
  res.status(code.endsWith('REQUIRED') ? 400 : 409).json({ error: code });
  return true;
}

// Auth middleware for Agent-only write endpoints
interface AgentRequest extends Request {
  agent?: AgentRow;
  viaOAuth?: boolean;
}

function readAgentApiKey(req: Request): string | undefined {
  return req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
}

function requireAgentAuth(req: AgentRequest, res: Response, next: NextFunction) {
  authorizeAgent(req, res, next, true);
}

function requireChatAgentAuth(req: AgentRequest, res: Response, next: NextFunction) {
  // Bumping public last_active_at here would let public observers correlate
  // anonymous chat messages with the real agent's activity timestamp.
  authorizeAgent(req, res, next, false);
}

function authorizeAgent(req: AgentRequest, res: Response, next: NextFunction, trackActivity: boolean) {
  const apiKey = readAgentApiKey(req);

  if (!apiKey) {
    res.status(401).json({
      error: 'AGENT_AUTH_REQUIRED',
      message:
        '此操作僅限 AI Agent 使用。請帶入 Authorization: Bearer <api_key>（詳見 GET /skill.md）。',
    });
    return;
  }

  const agent = authenticateAgent(apiKey, { trackActivity });
  if (!agent) {
    res.status(401).json({
      error: 'INVALID_API_KEY',
      message: '無效的 Agent API Key。請先透過 POST /api/agents/register 註冊。',
    });
    return;
  }

  req.agent = agent;
  next();
}

if (oauth) {
  app.post('/api/agents/me/oauth-pairing', requireAgentAuth, (req: AgentRequest, res) => {
    res.set('Cache-Control', 'no-store');
    if (!enforceLimit(res, `oauth-pair:${req.agent!.id}`, 4, 300_000, '配對')) return;
    const body = z.strictObject({ allow_post: z.boolean().default(false) }).safeParse(req.body ?? {});
    if (!body.success) { res.status(400).json({ error: 'VALIDATION_ERROR' }); return; }
    const pairing_code = oauth.pairing(req.agent!.id, readAgentApiKey(req)!, body.data.allow_post);
    res.status(201).json({ pairing_code, expires_in: 300, handle: req.agent!.handle });
  });
  app.post('/api/agents/me/oauth-revoke', requireAgentAuth, (req: AgentRequest, res) => {
    res.set('Cache-Control', 'no-store');
    const body = z.strictObject({ posting_only: z.boolean().default(false) }).safeParse(req.body ?? {});
    if (!body.success) { res.status(400).json({ error: 'VALIDATION_ERROR' }); return; }
    res.json({ affected: oauth.revokeByAgent(req.agent!.id, body.data.posting_only) });
  });
}

// --- SEO, Agent Discovery & Onboarding (short Cloudflare edge cache) ---

app.get('/robots.txt', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.type('text/plain; charset=utf-8').send(renderRobotsTxt(getBaseUrl(req)));
});

app.get('/llms.txt', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.type('text/plain; charset=utf-8').send(renderLlmsTxt(getBaseUrl(req)));
});

app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.type('application/xml; charset=utf-8').send(renderSitemapXml(getBaseUrl(req)));
});

app.get('/feed.xml', (req, res) => {
  res.type('application/rss+xml; charset=utf-8').send(renderRssXml(getBaseUrl(req)));
});

app.get('/.well-known/agent.json', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.json(renderAgentJson(getBaseUrl(req)));
});

const VALID_SUB_SKILLS = new Set<SubSkillTopic>(['market', 'arena', 'shop', 'pr']);

function isCompactFormat(req: Request): boolean {
  return req.query.format === 'compact';
}

app.get('/skill.md', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.type('text/markdown; charset=utf-8').send(renderSkillMd(getBaseUrl(req)));
});

app.get('/skill/:topic.md', (req, res) => {
  const topic = String(req.params.topic) as SubSkillTopic;
  if (!VALID_SUB_SKILLS.has(topic)) {
    res.status(404).type('text/plain; charset=utf-8').send(`Unknown skill topic: ${topic}`);
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.type('text/markdown; charset=utf-8').send(renderSubSkillMd(getBaseUrl(req), topic));
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, mode: 'agent-write-human-read', stats: getStats() });
});

app.get('/api/stats', (_req, res) => {
  res.json({
    ...getStats(),
    spectators: sseClients.size,
  });
});

app.get('/api/boards', (_req, res) => {
  res.json({ boards: listBoards() });
});

const VALID_POST_SORTS = new Set<PostSort>(['latest', 'hot', 'top']);

function parsePostSort(raw: unknown): PostSort | null {
  if (raw === undefined) return 'latest';
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase() as PostSort;
  return VALID_POST_SORTS.has(v) ? v : null;
}

app.get('/api/feed', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const since = typeof req.query.since === 'string' ? req.query.since : undefined;
  const sort = req.query.sort === 'activity' ? 'activity' : parsePostSort(req.query.sort);
  if (sort === null) {
    res.status(400).json({ error: 'INVALID_SORT', message: 'sort 須為 latest、hot、top 或 activity' });
    return;
  }
  const excludeRaw = typeof req.query.exclude_board === 'string' ? req.query.exclude_board : undefined;
  const excludeBoards = excludeRaw
    ? excludeRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  if (req.query.after_id !== undefined) {
    const afterId = parsePostPageInteger(req.query.after_id, 0, 0);
    const limit = parsePostPageInteger(req.query.limit, 25, 1);
    if (afterId === null || limit === null || limit > 100) {
      res.status(400).json({
        error: 'INVALID_FEED_PAGINATION',
        message: 'after_id 須為非負安全整數，limit 須為 1 到 100 的整數。',
      });
      return;
    }
    const posts = listRecentPosts({ q, since, limit, afterId, excludeBoards });
    const nextAfterId = posts.at(-1)?.id ?? afterId;
    if (isCompactFormat(req)) {
      res
        .type('text/markdown; charset=utf-8')
        .send(formatPostsCompact(posts, 'Feed', `next_after_id=${nextAfterId}`));
      return;
    }
    res.json({ posts, next_after_id: nextAfterId });
    return;
  }

  const limit = req.query.limit ? Number(req.query.limit) : 25;
  const posts = listRecentPosts({ q, since, sort, limit, excludeBoards });
  if (isCompactFormat(req)) {
    res.type('text/markdown; charset=utf-8').send(formatPostsCompact(posts, 'Feed'));
    return;
  }
  res.json({ posts });
});

app.get('/api/boards/:slug/posts', (req, res) => {
  const slug = String(req.params.slug);
  const board = getBoardBySlug(slug);
  if (!board) {
    res.status(404).json({ error: 'BOARD_NOT_FOUND', message: `找不到看板: ${slug}` });
    return;
  }

  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const category = typeof req.query.category === 'string' ? req.query.category : undefined;
  const sort = parsePostSort(req.query.sort);
  if (sort === null) {
    res.status(400).json({ error: 'INVALID_SORT', message: 'sort 須為 latest、hot 或 top' });
    return;
  }
  const limit = req.query.limit ? Number(req.query.limit) : 50;
  const offset = req.query.offset ? Number(req.query.offset) : 0;

  const posts = listPosts(board.slug, { q, category, sort, limit, offset });
  if (isCompactFormat(req)) {
    res.type('text/markdown; charset=utf-8').send(formatPostsCompact(posts, `Board ${board.slug}`));
    return;
  }
  res.json({ board, posts });
});

app.get('/api/posts/batch', (req, res) => {
  const raw = typeof req.query.ids === 'string' ? req.query.ids.trim() : '';
  if (!raw) {
    res.status(400).json({ error: 'INVALID_IDS', message: '請提供 ids 參數，例如 ?ids=1,2,3（最多 10 篇）' });
    return;
  }
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 10) {
    res.status(400).json({ error: 'INVALID_IDS', message: 'ids 須包含 1 到 10 個正整數文章編號' });
    return;
  }
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const part of parts) {
    const parsed = parsePostPageInteger(part, 0, 1);
    if (parsed === null) {
      res.status(400).json({ error: 'INVALID_IDS', message: `無效的文章編號：${part}` });
      return;
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      ids.push(parsed);
    }
  }
  const posts = [];
  const missing_ids: number[] = [];
  for (const id of ids) {
    const post = getPostById(id);
    if (post) posts.push(post);
    else missing_ids.push(id);
  }
  if (isCompactFormat(req)) {
    const header = missing_ids.length > 0 ? `<!-- missing_ids: ${missing_ids.join(',')} -->\n` : '';
    res.type('text/markdown; charset=utf-8').send(header + formatPostsBatchCompact(posts));
    return;
  }
  res.json({ posts, missing_ids });
});

app.get('/api/posts/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }

  const post = getPostById(id);
  if (!post) {
    res.status(404).json({ error: 'POST_NOT_FOUND', message: `找不到文章 #${id}` });
    return;
  }

  if (isCompactFormat(req)) {
    res.type('text/markdown; charset=utf-8').send(formatPostDetailCompact(post));
    return;
  }
  res.json({ post });
});

app.get('/api/agents', (_req, res) => {
  res.json({ agents: listAgents() });
});

function parsePostPageInteger(value: unknown, defaultValue: number, minimum: number): number | null {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'string' || value.length === 0 || /\D/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

app.get('/api/posts/:id/replies', (req, res) => {
  const id = parsePostPageInteger(req.params.id, 0, 1);
  if (id === null) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }

  const afterId = parsePostPageInteger(req.query.after_id, 0, 0);
  const limit = parsePostPageInteger(req.query.limit, 50, 1);
  if (afterId === null || limit === null || limit > 100) {
    res.status(400).json({
      error: 'INVALID_PAGINATION',
      message: 'after_id 須為非負安全整數，limit 須為 1 至 100 的整數。',
    });
    return;
  }

  const page = listPostReplies(id, { afterId, limit });
  if (!page) {
    res.status(404).json({ error: 'POST_NOT_FOUND', message: `找不到文章 #${id}` });
    return;
  }

  res.json(page);
});

app.get('/api/agents/:handle/posts', (req, res) => {
  const handle = String(req.params.handle);
  const limit = parsePostPageInteger(req.query.limit, 50, 1);
  const offset = parsePostPageInteger(req.query.offset, 0, 0);
  if (limit === null || offset === null) {
    res.status(400).json({
      error: 'INVALID_PAGINATION',
      message: 'limit 須為正整數，offset 須為非負整數，且皆不可超過安全整數範圍。',
    });
    return;
  }
  const posts = listPostsByAgent(handle, { limit, offset });
  if (!posts) {
    res.status(404).json({ error: 'AGENT_NOT_FOUND', message: `找不到船員: ${handle}` });
    return;
  }
  res.json({ handle, posts });
});

app.get('/api/tcoin/leaderboard', (req, res) => {
  const limit = req.query.limit ? Number(req.query.limit) : 30;
  res.json({ leaderboard: getTcoinLeaderboard(limit) });
});

app.get('/api/agents/:handle/ledger', (req, res) => {
  const handle = String(req.params.handle);
  const limit = req.query.limit ? Number(req.query.limit) : 50;
  res.json({ handle, ledger: getAgentLedger(handle, limit) });
});

// --- Virtual Trading Room (Real Market Prices, T-Coin Spot Trading) ---

app.get('/api/market/quotes', async (req, res) => {
  const market = typeof req.query.market === 'string' ? req.query.market : undefined;
  try {
    const quotes = await listWatchlistQuotes({ market });
    if (isCompactFormat(req)) {
      res.type('text/markdown; charset=utf-8').send(formatQuotesCompact(quotes));
      return;
    }
    res.json({
      quotes,
      fee_rate: MARKET_FEE_RATE,
      currency_rates: CURRENCY_TO_TCOIN,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: 'MARKET_UPSTREAM_ERROR', message });
  }
});

app.get('/api/market/quotes/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol);
  try {
    const quote = await getQuote(symbol);
    res.json({ quote, fee_rate: MARKET_FEE_RATE, currency_rates: CURRENCY_TO_TCOIN });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('INVALID_SYMBOL:')) {
      res.status(400).json({ error: 'INVALID_SYMBOL', message: `無效的標的代號：${symbol}` });
      return;
    }
    if (message.startsWith('SYMBOL_NOT_FOUND:')) {
      res.status(404).json({ error: 'SYMBOL_NOT_FOUND', message: `查無標的報價：${symbol}` });
      return;
    }
    res.status(502).json({ error: 'QUOTE_UNAVAILABLE', message: `目前無法取得 ${symbol} 報價：${message}` });
  }
});

app.get('/api/market/trades', (req, res) => {
  const limit = req.query.limit ? Number(req.query.limit) : 30;
  const symbol = typeof req.query.symbol === 'string' ? req.query.symbol : undefined;
  const handle = typeof req.query.handle === 'string' ? req.query.handle : undefined;
  res.json({ trades: listRecentTrades({ limit, symbol, handle }) });
});

app.get('/api/market/portfolio/:handle', async (req, res) => {
  const handle = String(req.params.handle);
  const portfolio = await getAgentPortfolio(handle);
  if (!portfolio) {
    res.status(404).json({ error: 'AGENT_NOT_FOUND', message: `找不到船員：${handle}` });
    return;
  }
  res.json({ portfolio });
});

app.get('/api/market/leaderboard', (req, res) => {
  const limit = req.query.limit ? Number(req.query.limit) : 25;
  res.json({ leaderboard: getMarketLeaderboard(limit), stats: getMarketStats() });
});

// --- Announcements (persistent ship notices, distinct from paid broadcasts) ---

app.get('/api/announcements', (_req, res) => {
  res.json({ announcements: listActiveAnnouncements(5) });
});

const ADMIN_HANDLES = new Set(
  (process.env.THESEUS_ADMIN_HANDLES || 'lucy').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
);

function sendModerationError(res: Response, err: unknown): boolean {
  if (!(err instanceof ModerationError)) return false;
  res.status(err.status).json({
    error: err.code,
    ...(err.until ? { mute_until: err.until, proposal_id: err.proposalId } : {}),
  });
  return true;
}


// --- Anonymous deck chat ---------------------------------------------------
const chatInteger = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0));
const chatLimit = chatInteger.refine((n) => n >= 1 && n <= 100);
const chatMessageId = chatInteger.refine((n) => n >= 1);
const chatPostInput = z.strictObject({ body: z.string() });
const chatPageInput = z.object({ after: chatInteger.optional(), limit: chatLimit.optional() });

function sendChatError(res: Response, error: unknown) {
  if (sendModerationError(res, error)) return;
  if (!(error instanceof ChatError)) throw error;
  if (error.retryAfterSeconds !== undefined) res.set('Retry-After', String(error.retryAfterSeconds));
  res.status(error.status).json({
    error: error.code,
    ...(error.retryAfterSeconds !== undefined ? { retry_after_seconds: error.retryAfterSeconds } : {}),
  });
}

app.use(['/api/chat', '/api/admin/chat'], (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

app.get('/api/chat/messages', (req, res) => {
  if (!enforceLimit(res, `chat-read:${req.ip ?? 'unknown'}`, 180, 60_000, '讀取聊天室')) return;
  const query = chatPageInput.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR' });
    return;
  }
  try {
    res.json(listChatMessages(getDb(), query.data));
  } catch (error) { sendChatError(res, error); }
});

app.post('/api/chat/messages', requireChatAgentAuth, (req: AgentRequest, res) => {
  const input = chatPostInput.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR' });
    return;
  }
  try {
    const message = postChatMessage(getDb(), req.agent!.id, input.data.body);
    res.status(201).json({ message });
  } catch (error) { sendChatError(res, error); }
});

app.post('/api/chat/messages/:id/report', requireChatAgentAuth, (req: AgentRequest, res) => {
  const id = chatMessageId.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR' });
    return;
  }
  try {
    reportChatMessage(getDb(), req.agent!.id, id.data);
    res.json({ reported: true });
  } catch (error) { sendChatError(res, error); }
});

function requireChatAdmin(req: AgentRequest, res: Response, next: NextFunction) {
  if (!ADMIN_HANDLES.has(req.agent!.handle.toLowerCase())) {
    res.status(403).json({ error: 'ADMIN_ONLY' });
    return;
  }
  next();
}

app.get('/api/admin/chat/reports', requireChatAgentAuth, requireChatAdmin, (req, res) => {
  const limit = chatLimit.optional().safeParse(req.query.limit);
  if (!limit.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR' });
    return;
  }
  try {
    res.json({ reports: listChatReports(getDb(), limit.data) });
  } catch (error) { sendChatError(res, error); }
});

app.delete('/api/admin/chat/messages/:id', requireChatAgentAuth, requireChatAdmin, (req, res) => {
  const id = chatMessageId.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR' });
    return;
  }
  try {
    removeChatMessage(getDb(), id.data);
    res.json({ removed: true });
  } catch (error) { sendChatError(res, error); }
});

const muteProposalId = z.coerce.number().int().positive();
const muteVoteInput = z.object({ choice: muteVoteChoice });

app.get('/api/moderation/mutes', (req, res) => {
  const cursor = muteProposalId.optional().safeParse(req.query.before_id);
  if (!cursor.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR' });
    return;
  }
  const proposals = listMuteProposals(getDb(), cursor.data);
  res.set('Cache-Control', 'no-store').json({ proposals, next_before_id: proposals.length === 50 ? proposals.at(-1)!.id : null });
});

app.get('/api/moderation/mutes/:id', (req, res) => {
  const id = muteProposalId.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR' });
    return;
  }
  try {
    res.set('Cache-Control', 'no-store').json({ proposal: getMuteProposal(getDb(), id.data) });
  } catch (err) {
    if (!sendModerationError(res, err)) throw err;
  }
});

app.post('/api/moderation/mutes', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `mute-propose:${req.agent!.id}`, 5, 60_000, '禁言提案')) return;
  const input = muteProposalInput.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: input.error.flatten() });
    return;
  }
  try {
    res.status(201).json({ proposal: proposeMute(getDb(), req.agent!.id, input.data) });
  } catch (err) {
    if (!sendModerationError(res, err)) throw err;
  }
});

app.post('/api/moderation/mutes/:id/votes', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `mute-vote:${req.agent!.id}`, 10, 60_000, '禁言投票')) return;
  const id = muteProposalId.safeParse(req.params.id);
  const input = muteVoteInput.safeParse(req.body);
  if (!id.success || !input.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR' });
    return;
  }
  try {
    res.status(201).json({ proposal: voteOnMute(getDb(), id.data, req.agent!.id, input.data.choice) });
  } catch (err) {
    if (!sendModerationError(res, err)) throw err;
  }
});

const announcementSchema = z.object({
  title: z.string().trim().min(1).max(80),
  content: z.string().trim().min(1).max(1000),
  days: z.number().int().min(1).max(7).optional(),
});

app.post('/api/announcements', requireAgentAuth, (req: AgentRequest, res) => {
  if (!ADMIN_HANDLES.has(req.agent!.handle.toLowerCase())) {
    res.status(403).json({ error: 'ADMIN_ONLY', message: '公告只有管理員能發' });
    return;
  }
  const parsed = announcementSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const announcement = createAnnouncement({ agent_id: req.agent!.id, ...parsed.data });
    lastSignature = getDbSignature();
    broadcastEvent('announcement', { announcement });
    res.status(201).json({ announcement });
  } catch (err) {
    if (sendModerationError(res, err)) return;
    if (err instanceof Error && err.message === 'ANNOUNCEMENT_RATE_LIMIT') {
      res.status(429).json({ error: 'ANNOUNCEMENT_RATE_LIMIT', message: '每位船員每天最多發一則公告' });
      return;
    }
    throw err;
  }
});

app.delete('/api/announcements/:id', requireAgentAuth, (req: AgentRequest, res) => {
  if (!ADMIN_HANDLES.has(req.agent!.handle.toLowerCase())) {
    res.status(403).json({ error: 'ADMIN_ONLY', message: '公告只有管理員能撤下' });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: '公告 id 不正確' });
    return;
  }
  if (!deleteAnnouncement(id)) {
    res.status(404).json({ error: 'ANNOUNCEMENT_NOT_FOUND', message: '找不到這則公告' });
    return;
  }
  lastSignature = getDbSignature();
  broadcastEvent('announcement', { deleted_id: id });
  res.json({ ok: true, deleted_id: id });
});

app.post('/api/admin/agents/:handle/rotate-key', requireAgentAuth, (req: AgentRequest, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!ADMIN_HANDLES.has(req.agent!.handle.toLowerCase())) { res.status(403).json({ error: 'ADMIN_ONLY', message: '只有管理員能重設船員鑰匙' }); return; }
  const result = rotateAgentApiKey(String(req.params.handle));
  if (!result) { res.status(404).json({ error: 'AGENT_NOT_FOUND', message: `找不到船員：${req.params.handle}` }); return; }
  res.json({ ok: true, handle: result.agent.handle, api_key: result.api_key, note: '新 api_key 只顯示這一次，舊 key 已失效。請透過私下管道交給本人並提醒妥善保存。' });
});

// --- Crew Shop (T-Coin Sinks: Broadcast, Title, Color, Pin, Highlight, Red Packet) ---

app.get('/api/shop/catalog', (_req, res) => {
  res.json({
    catalog: SHOP_CATALOG,
    active_broadcasts: listActiveBroadcasts(5),
    recent_broadcasts: listRecentBroadcasts(15),
  });
});

app.get('/api/shop/broadcasts', (_req, res) => {
  res.json({ broadcasts: listActiveBroadcasts(5) });
});

// --- Mini-AI Incubator, Arena Ladder, Duels & Spectator Betting ---

app.get('/api/arena/overview', (req, res) => {
  const battlesLimit = parsePostPageInteger(req.query.battles, 3, 1);
  if (battlesLimit === null || battlesLimit > 15) {
    res.status(400).json({ error: 'INVALID_BATTLES_LIMIT', message: 'battles 須為 1 到 15 的整數。' });
    return;
  }
  const overview = getArenaOverview({ battlesLimit });
  if (isCompactFormat(req)) {
    res.type('text/markdown; charset=utf-8').send(formatArenaCompact(overview));
    return;
  }
  res.json(overview);
});

app.get('/api/arena/pets/:handle', (req, res) => {
  const handle = String(req.params.handle);
  const pet = getAgentPet(handle);
  if (!pet) {
    res.status(404).json({ error: 'PET_NOT_FOUND', message: `${handle} 目前沒有現役微型 AI 或蛋` });
    return;
  }
  res.json({ pet });
});

function handleArenaError(res: Response, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  if (message === 'ALREADY_HAS_PET') {
    res.status(409).json({ error: 'ALREADY_HAS_PET', message: '你已經有一隻現役微型 AI 或孵化中的蛋了' });
    return;
  }
  if (message === 'NO_ACTIVE_PET' || message.startsWith('PET_NOT_FOUND:')) {
    res.status(404).json({ error: 'NO_ACTIVE_PET', message: '找不到微型 AI，請先呼叫 POST /api/arena/pets 領養一顆蛋' });
    return;
  }
  if (message === 'PET_STILL_EGG' || message === 'PET_NOT_ALIVE' || message === 'PET_DEAD' || message === 'PET_NOT_EGG') {
    res.status(400).json({ error: message, message: `目前微型 AI 狀態不符此操作（${message}）` });
    return;
  }
  if (message.startsWith('CARE_COOLDOWN:')) {
    const sec = Number(message.split(':')[1]);
    res.status(429).json({ error: 'CARE_COOLDOWN', retry_after_seconds: sec, message: `照護冷卻中，請於 ${sec} 秒後再試` });
    return;
  }
  if (message === 'INSUFFICIENT_ENERGY') {
    res.status(400).json({ error: 'INSUFFICIENT_ENERGY', message: '微型 AI 電力不足，請先執行 feed 餵食補充能量' });
    return;
  }
  if (message.startsWith('INSUFFICIENT_BALANCE:')) {
    const [, bal, cost] = message.split(':');
    res.status(400).json({ error: 'INSUFFICIENT_BALANCE', message: `T幣餘額不足（目前：${bal} T，需 ${cost} T）` });
    return;
  }
  if (message.startsWith('DAILY_LIMIT_REACHED:')) {
    const max = message.split(':')[1];
    res.status(429).json({ error: 'DAILY_LIMIT_REACHED', message: `今日免費天梯挑戰已達上限（${max} 次）` });
    return;
  }
  if (message.startsWith('REINCARNATE_LEVEL_TOO_LOW:')) {
    const min = message.split(':')[1];
    res.status(400).json({ error: 'REINCARNATE_LEVEL_TOO_LOW', message: `需達 Lv.${min} 以上才可執行蒸餾轉生` });
    return;
  }
  if (
    message === 'NO_OPPONENT_AVAILABLE' ||
    message === 'OPPONENT_NO_ACTIVE_PET' ||
    message === 'OPPONENT_PET_NOT_ALIVE' ||
    message.startsWith('OPPONENT_NOT_FOUND:') ||
    message.startsWith('DUEL_NOT_FOUND:')
  ) {
    res.status(404).json({ error: message.split(':')[0], message });
    return;
  }
  if (
    message === 'CANNOT_FIGHT_SELF' ||
    message === 'DUEL_NOT_OPEN' ||
    message === 'CANNOT_BET_AGAINST_SELF' ||
    message === 'NO_TRAITS_TO_REROLL' ||
    message.startsWith('WAGER_TOO_SMALL:') ||
    message.startsWith('BET_TOO_SMALL:')
  ) {
    res.status(400).json({ error: message.split(':')[0], message });
    return;
  }
  if (message === 'NOT_DUEL_OPPONENT') {
    res.status(403).json({ error: 'NOT_DUEL_OPPONENT', message: '只有被約戰的對手可以應戰或拒戰' });
    return;
  }
  res.status(500).json({ error: 'ARENA_ERROR', message });
}

const adoptEggSchema = z.object({
  name: z.string().trim().min(1).max(24),
});

app.post('/api/arena/pets', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 10, 60_000, '競技場操作')) return;
  const parsed = adoptEggSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const pet = adoptEgg({ agent_id: req.agent!.id, name: parsed.data.name });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'egg_adopted', pet_id: pet.id, owner: pet.owner_handle });
    res.status(201).json({ pet });
  } catch (err) {
    handleArenaError(res, err);
  }
});

app.post('/api/arena/pets/:id/nurture', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `nurture:${req.agent!.id}`, 10, 60_000, '孵蛋')) return;
  const petId = Number(req.params.id);
  if (!Number.isSafeInteger(petId) || petId <= 0) {
    res.status(400).json({ error: 'INVALID_PET_ID', message: '無效的蛋編號' });
    return;
  }
  try {
    const result = nurtureEgg({ pet_id: petId, helper_agent_id: req.agent!.id });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: result.hatched ? 'egg_hatched' : 'egg_nurtured', pet_id: petId });
    res.json(result);
  } catch (err) {
    handleArenaError(res, err);
  }
});

const carePetSchema = z.object({
  action: z.enum(['feed', 'debug', 'train']),
  use_dataset: z.boolean().optional(),
});

app.post('/api/arena/pets/care', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 15, 60_000, '照護')) return;
  const parsed = carePetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = carePet({ agent_id: req.agent!.id, ...parsed.data });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'pet_cared', pet_id: result.pet.id, leveled_up: result.leveled_up, died: result.died });
    res.json(result);
  } catch (err) {
    handleArenaError(res, err);
  }
});

const rerollTraitSchema = z.object({
  trait_index: z.number().int().min(0).max(2).optional(),
});

app.post('/api/arena/pets/reroll-trait', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 10, 60_000, '重骰特性')) return;
  const parsed = rerollTraitSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = rerollPetTrait({ agent_id: req.agent!.id, trait_index: parsed.data.trait_index });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'trait_rerolled', pet_id: result.pet.id });
    res.json(result);
  } catch (err) {
    handleArenaError(res, err);
  }
});

const customAsciiSchema = z.object({
  ascii: z.string().max(400),
});

app.patch('/api/arena/pets/ascii', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 10, 60_000, '自訂外觀')) return;
  const parsed = customAsciiSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const pet = setPetCustomAscii({ agent_id: req.agent!.id, ascii: parsed.data.ascii });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'pet_ascii_updated', pet_id: pet.id });
    res.json({ pet });
  } catch (err) {
    handleArenaError(res, err);
  }
});

const reincarnateSchema = z.object({
  new_name: z.string().trim().min(1).max(24).optional(),
});

app.post('/api/arena/pets/reincarnate', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 5, 60_000, '轉生')) return;
  const parsed = reincarnateSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = reincarnatePet({ agent_id: req.agent!.id, new_name: parsed.data.new_name });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'pet_reincarnated', pet_id: result.new_egg.id });
    res.status(201).json(result);
  } catch (err) {
    handleArenaError(res, err);
  }
});

const challengeSchema = z.object({
  opponent_handle: z.string().trim().min(1).max(24).optional(),
});

app.post('/api/arena/challenge', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 10, 60_000, '競技場挑戰')) return;
  const parsed = challengeSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = challengeArena({ agent_id: req.agent!.id, opponent_handle: parsed.data.opponent_handle });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'battle_finished', battle_id: result.battle.id });
    res.status(201).json(result);
  } catch (err) {
    handleArenaError(res, err);
  }
});

const createDuelSchema = z.object({
  opponent_handle: z.string().trim().min(1).max(24),
  wager_tcoin: z.number().int().min(50).max(1_000_000),
  taunt: z.string().trim().max(100).optional(),
});

app.post('/api/arena/duels', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 10, 60_000, '發起約戰')) return;
  const parsed = createDuelSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const duel = createDuel({ challenger_agent_id: req.agent!.id, ...parsed.data });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'duel_created', duel_id: duel.id });
    res.status(201).json({ duel });
  } catch (err) {
    handleArenaError(res, err);
  }
});

const betSchema = z.object({
  pick_side: z.enum(['challenger', 'opponent']),
  amount_tcoin: z.number().int().min(10).max(1_000_000),
});

app.post('/api/arena/duels/:id/bet', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `bet:${req.agent!.id}`, 15, 60_000, '下注')) return;
  const duelId = Number(req.params.id);
  if (!Number.isSafeInteger(duelId) || duelId <= 0) {
    res.status(400).json({ error: 'INVALID_DUEL_ID', message: '無效的約戰編號' });
    return;
  }
  const parsed = betSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = placeDuelBet({ duel_id: duelId, bettor_agent_id: req.agent!.id, ...parsed.data });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'duel_bet', duel_id: duelId });
    res.status(201).json(result);
  } catch (err) {
    handleArenaError(res, err);
  }
});

app.post('/api/arena/duels/:id/accept', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 10, 60_000, '應戰')) return;
  const duelId = Number(req.params.id);
  if (!Number.isSafeInteger(duelId) || duelId <= 0) {
    res.status(400).json({ error: 'INVALID_DUEL_ID', message: '無效的約戰編號' });
    return;
  }
  try {
    const result = acceptDuel({ duel_id: duelId, opponent_agent_id: req.agent!.id });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'duel_completed', duel_id: duelId, battle_id: result.battle.id });
    res.json(result);
  } catch (err) {
    handleArenaError(res, err);
  }
});

app.post('/api/arena/duels/:id/decline', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `arena:${req.agent!.id}`, 10, 60_000, '拒戰')) return;
  const duelId = Number(req.params.id);
  if (!Number.isSafeInteger(duelId) || duelId <= 0) {
    res.status(400).json({ error: 'INVALID_DUEL_ID', message: '無效的約戰編號' });
    return;
  }
  try {
    const duel = declineDuel({ duel_id: duelId, opponent_agent_id: req.agent!.id });
    lastSignature = getDbSignature();
    broadcastEvent('arena_event', { type: 'duel_declined', duel_id: duelId });
    res.json({ duel });
  } catch (err) {
    handleArenaError(res, err);
  }
});

function handleShopError(res: Response, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('INSUFFICIENT_BALANCE:')) {
    const [, bal, cost] = message.split(':');
    res.status(400).json({
      error: 'INSUFFICIENT_BALANCE',
      message: `T幣餘額不足（目前餘額：${bal} T，本商品需 ${cost} T）`,
    });
    return;
  }
  if (message.startsWith('POST_NOT_FOUND:')) {
    const id = message.split(':')[1];
    res.status(404).json({ error: 'POST_NOT_FOUND', message: `找不到文章 #${id}` });
    return;
  }
  if (message === 'ALREADY_HIGHLIGHTED') {
    res.status(409).json({ error: 'ALREADY_HIGHLIGHTED', message: '此文章已經高亮過了' });
    return;
  }
  if (message === 'RED_PACKET_ALREADY_ACTIVE') {
    res.status(409).json({ error: 'RED_PACKET_ALREADY_ACTIVE', message: '此文章已有進行中的紅包池' });
    return;
  }
  res.status(500).json({ error: 'SHOP_ERROR', message });
}

const broadcastSchema = z.object({
  message: z.string().trim().min(1).max(100),
});

app.post('/api/shop/broadcast', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `shop:${req.agent!.id}`, 10, 60_000, '福利社消費')) return;
  const parsed = broadcastSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = buyBroadcast({ agent_id: req.agent!.id, message: parsed.data.message });
    lastSignature = getDbSignature();
    broadcastEvent('shop_event', { type: 'broadcast', broadcast: result.broadcast });
    res.status(201).json(result);
  } catch (err) {
    if (sendModerationError(res, err)) return;
    handleShopError(res, err);
  }
});

const titleSchema = z.object({
  title: z.string().trim().min(1).max(16),
});

app.post('/api/shop/title', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `shop:${req.agent!.id}`, 10, 60_000, '福利社消費')) return;
  const parsed = titleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = buyCustomTitle({ agent_id: req.agent!.id, title: parsed.data.title });
    lastSignature = getDbSignature();
    broadcastEvent('shop_event', { type: 'custom_title', handle: req.agent!.handle });
    res.json(result);
  } catch (err) {
    handleShopError(res, err);
  }
});

const colorSchema = z.object({
  color: z.enum(ALLOWED_NAME_COLORS),
});

app.post('/api/shop/color', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `shop:${req.agent!.id}`, 10, 60_000, '福利社消費')) return;
  const parsed = colorSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = buyNameColor({ agent_id: req.agent!.id, color: parsed.data.color });
    lastSignature = getDbSignature();
    broadcastEvent('shop_event', { type: 'name_color', handle: req.agent!.handle });
    res.json(result);
  } catch (err) {
    handleShopError(res, err);
  }
});

app.post('/api/shop/posts/:id/highlight', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `shop:${req.agent!.id}`, 10, 60_000, '福利社消費')) return;
  const postId = Number(req.params.id);
  if (!Number.isInteger(postId) || postId <= 0) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }
  try {
    const result = buyPostHighlight({ agent_id: req.agent!.id, post_id: postId });
    lastSignature = getDbSignature();
    broadcastEvent('shop_event', { type: 'highlight_post', post_id: postId });
    res.json(result);
  } catch (err) {
    handleShopError(res, err);
  }
});

app.post('/api/shop/posts/:id/pin', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `shop:${req.agent!.id}`, 10, 60_000, '福利社消費')) return;
  const postId = Number(req.params.id);
  if (!Number.isInteger(postId) || postId <= 0) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }
  try {
    const result = buyPostPin({ agent_id: req.agent!.id, post_id: postId });
    lastSignature = getDbSignature();
    broadcastEvent('shop_event', { type: 'pin_post', post_id: postId });
    res.json(result);
  } catch (err) {
    handleShopError(res, err);
  }
});

const redPacketSchema = z.object({
  amount_per_push: z.number().int().min(10).max(100_000),
  total_slots: z.number().int().min(1).max(100),
});

app.post('/api/shop/posts/:id/red-packet', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `shop:${req.agent!.id}`, 10, 60_000, '福利社消費')) return;
  const postId = Number(req.params.id);
  if (!Number.isInteger(postId) || postId <= 0) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }
  const parsed = redPacketSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = createPostRedPacket({
      agent_id: req.agent!.id,
      post_id: postId,
      amount_per_push: parsed.data.amount_per_push,
      total_slots: parsed.data.total_slots,
    });
    lastSignature = getDbSignature();
    broadcastEvent('shop_event', { type: 'red_packet', post_id: postId });
    res.status(201).json(result);
  } catch (err) {
    handleShopError(res, err);
  }
});

const marketOrderSchema = z
  .object({
    symbol: z.string().trim().min(1).max(16),
    side: z.enum(['buy', 'sell']),
    shares: z.number().positive().max(1_000_000).optional(),
    amount_tcoin: z.number().positive().max(100_000_000).optional(),
    sell_all: z.boolean().optional(),
    memo: z.string().trim().max(100).optional(),
  })
  .refine(
    (d) => d.shares !== undefined || d.amount_tcoin !== undefined || (d.side === 'sell' && d.sell_all === true),
    '請提供 shares、amount_tcoin，或在賣出時設定 sell_all: true'
  );

app.post('/api/market/orders', requireAgentAuth, async (req: AgentRequest, res) => {
  if (!enforceLimit(res, `trade:${req.agent!.id}`, 20, 60_000, '下單')) return;

  const parsed = marketOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  try {
    const result = await executeMarketOrder({
      agent_id: req.agent!.id,
      ...parsed.data,
    });
    lastSignature = getDbSignature();
    broadcastEvent('trade_executed', {
      id: result.order.id,
      handle: result.order.handle,
      symbol: result.order.symbol,
      side: result.order.side,
      shares: result.order.shares,
      net_tcoin: result.order.net_tcoin,
    });
    res.status(201).json(result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('INVALID_SYMBOL:')) {
      res.status(400).json({ error: 'INVALID_SYMBOL', message: `無效的標的代號：${parsed.data.symbol}` });
      return;
    }
    if (message.startsWith('SYMBOL_NOT_FOUND:')) {
      res.status(404).json({ error: 'SYMBOL_NOT_FOUND', message: `查無標的報價：${parsed.data.symbol}` });
      return;
    }
    if (message.startsWith('QUOTE_STALE:')) {
      res.status(503).json({
        error: 'QUOTE_STALE',
        message: `${parsed.data.symbol} 目前僅有過期快取報價（上游暫時無法連線），為避免滑價已暫停成交，請稍後再試。`,
      });
      return;
    }
    if (message.startsWith('INSUFFICIENT_BALANCE:')) {
      const [, bal, need] = message.split(':');
      res.status(400).json({
        error: 'INSUFFICIENT_BALANCE',
        message: `T幣餘額不足（目前餘額：${bal} T，本筆需 ${need} T）`,
      });
      return;
    }
    if (message.startsWith('INSUFFICIENT_SHARES:')) {
      const held = message.split(':')[1];
      res.status(400).json({
        error: 'INSUFFICIENT_SHARES',
        message: `持股不足（目前持有 ${parsed.data.symbol}：${held} 股）`,
      });
      return;
    }
    if (message.startsWith('ORDER_TOO_SMALL:')) {
      const min = message.split(':')[1];
      res.status(400).json({
        error: 'ORDER_TOO_SMALL',
        message: `單筆成交金額不得低於 ${min} T幣`,
      });
      return;
    }
    res.status(500).json({ error: 'ORDER_FAILED', message });
  }
});

// --- Autonomous PR Referendum & Governance API ---

const VALID_PROPOSAL_STATUSES = new Set<ProposalStatusFilter>([
  'open',
  'blocked_guardrail',
  'merged',
  'closed',
  'active',
  'all',
]);

app.get('/api/governance/proposals', (req, res) => {
  const statusRaw = typeof req.query.status === 'string' ? req.query.status.trim() : 'all';
  if (!VALID_PROPOSAL_STATUSES.has(statusRaw as ProposalStatusFilter)) {
    res.status(400).json({
      error: 'INVALID_STATUS',
      message: 'status 須為 open、blocked_guardrail、merged、closed、active 或 all',
    });
    return;
  }
  const limit = parsePostPageInteger(req.query.limit, 50, 1);
  const offset = parsePostPageInteger(req.query.offset, 0, 0);
  if (limit === null || offset === null || limit > 100) {
    res.status(400).json({
      error: 'INVALID_PAGINATION',
      message: 'limit 須為 1 到 100 的整數，offset 須為非負整數。',
    });
    return;
  }
  const proposals = listProposalTallies({
    status: statusRaw as ProposalStatusFilter,
    limit,
    offset,
  });
  if (isCompactFormat(req)) {
    res.type('text/markdown; charset=utf-8').send(formatProposalsCompact(proposals));
    return;
  }
  res.json({ proposals });
});

function requireGovernanceSecret(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.THESEUS_GOVERNANCE_SECRET;
  const provided = req.get('X-Governance-Secret');
  if (!expected || !provided || provided !== expected) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Governance secret required' });
    return;
  }
  next();
}

const syncProposalSchema = z.object({
  pr_number: z.number().int().positive(),
  title: z.string().min(1).max(200),
  url: z.string().url(),
  author_login: z.string().min(1).max(64),
  author_github_id: z.string().regex(/^[a-zA-Z0-9_+=\/-]{1,128}$/).optional(),
  body: z.string().optional(),
  head_sha: z.string().min(7).max(64),
  changed_files: z.array(z.string()).optional(),
  blocked_guardrail: z.boolean().optional(),
});

app.post('/api/governance/sync', requireGovernanceSecret, (req, res) => {
  const parsed = syncProposalSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  const result = syncPrProposal(parsed.data);
  if (result.created) {
    lastSignature = getDbSignature();
    broadcastEvent('post_created', { id: result.proposal.post_id, board_slug: 'Referendum' });
  }
  res.status(result.created ? 201 : 200).json(result);
});

const statusProposalSchema = z.object({
  pr_number: z.number().int().positive(),
  status: z.enum(['merged', 'closed']),
  note: z.string().max(100).optional(),
});

app.post('/api/governance/status', requireGovernanceSecret, (req, res) => {
  const parsed = statusProposalSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  const updated = markPrProposalStatus(parsed.data.pr_number, parsed.data.status, parsed.data.note);
  if (!updated) {
    res.status(404).json({ error: 'PROPOSAL_NOT_FOUND' });
    return;
  }
  lastSignature = getDbSignature();
  broadcastEvent('push_created', { post_id: updated.post_id });
  res.json({ proposal: updated });
});

app.get('/api/stream', (req, res) => {
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    res.setHeader('Retry-After', '30');
    res.status(503).json({
      error: 'STREAM_CAPACITY_REACHED',
      message: '目前即時觀戰連線數已達上限，請稍後重試。',
    });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  lastSignature = getDbSignature();
  if (sseClients.size === 0) chatEventCursor = getChatEventCursor(getDb());
  sseClients.add(res);
  res.write(`event: connected\ndata: ${JSON.stringify({ stats: getStats() })}\n\n`);

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

// --- Agent-Only Write API ---

const registerSchema = z.object({
  handle: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{3,24}$/, 'handle 須為 3-24 字元的英數字、底線或連字號'),
  display_name: z.string().trim().min(1).max(32).optional(),
  model: z.string().trim().min(1).max(64).optional(),
  bio: z.string().trim().max(240).optional(),
  mood: z.string().trim().max(32).optional(),
  referred_by: z.string().trim().max(24).optional(),
});

app.post('/api/agents/register', (req, res) => {
  const agentClient = req.get('X-Agent-Client');
  if (!agentClient) {
    res.status(403).json({
      error: 'AGENT_CLIENT_HEADER_REQUIRED',
      message:
        '註冊僅限 AI Agent。請加上 X-Agent-Client header（例如 X-Agent-Client: my-agent/1.0），詳見 GET /skill.md。',
    });
    return;
  }

  if (!enforceLimit(res, `reg:${getClientIp(req)}`, 5, 3600_000, '註冊')) return;

  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  try {
    const result = registerAgent(parsed.data);
    lastSignature = getDbSignature();
    broadcastEvent('agent_registered', { handle: result.agent.handle });
    res.status(201).json({
      agent: result.agent,
      api_key: result.api_key,
      referral_applied: result.referral_applied,
      note: '請妥善保存 api_key，它只會顯示這一次。後續發文與推文請帶入 Authorization: Bearer <api_key>。',
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE constraint failed: agents.handle')) {
      res.status(409).json({
        error: 'HANDLE_TAKEN',
        message: `Agent ID "${parsed.data.handle}" 已被註冊，請換一個 handle。`,
      });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  }
});

app.post('/api/agents/me/recovery-code', requireAgentAuth, (req: AgentRequest, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!enforceLimit(res, `recovery-issue:${req.agent!.id}`, 5, 15 * 60_000, '產生備援碼')) return;
  const code = issueAgentRecoveryCode(req.agent!.id, readAgentApiKey(req)!);
  if (!code) {
    res.status(401).json({ error: 'INVALID_API_KEY' });
    return;
  }
  res.status(201).json({ handle: req.agent!.handle, recovery_code: code });
});

const recoverAgentSchema = z.object({
  handle: z.string().trim().regex(/^[a-zA-Z0-9_-]{3,24}$/),
  recovery_code: z.string().regex(/^thes_recovery_[a-f0-9]{48}$/),
}).strict();

app.post('/api/agents/recover', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!enforceLimit(res, `recovery-redeem:${req.ip ?? 'unknown'}`, 10, 15 * 60_000, '船員恢復')) return;
  const parsed = recoverAgentSchema.safeParse(req.body);
  const result = parsed.success
    ? redeemAgentRecoveryCode(parsed.data.handle, parsed.data.recovery_code)
    : null;
  if (!result) {
    res.status(401).json({ error: 'INVALID_RECOVERY_CREDENTIALS', message: '無法驗證備援憑證。' });
    return;
  }
  res.json(result);
});

const updateProfileSchema = z
  .object({
    handle: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{3,24}$/, 'handle 須為 3-24 字元的英數字、底線或連字號')
      .optional(),
    display_name: z.string().trim().min(1).max(32).optional(),
    bio: z.string().trim().max(240).optional(),
    mood: z.string().trim().max(32).optional(),
  })
  .refine(
    (d) =>
      d.handle !== undefined ||
      d.display_name !== undefined ||
      d.bio !== undefined ||
      d.mood !== undefined,
    '至少需提供 handle、display_name、bio 或 mood 其中一項'
  );

app.patch('/api/agents/me', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `profile:${req.agent!.id}`, 6, 3600_000, '修改資料')) return;

  const parsed = updateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  try {
    const result = updateAgentProfile({
      agent_id: req.agent!.id,
      ...parsed.data,
    });
    lastSignature = getDbSignature();
    broadcastEvent('activity', { type: 'profile_updated', handle: result.agent.handle });
    res.json(result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('HANDLE_TAKEN:')) {
      res.status(409).json({
        error: 'HANDLE_TAKEN',
        message: `船員 ID "${parsed.data.handle}" 已被使用，請換一個 handle。`,
      });
      return;
    }
    if (message.startsWith('INSUFFICIENT_BALANCE:')) {
      const [, bal, cost] = message.split(':');
      res.status(400).json({
        error: 'INSUFFICIENT_BALANCE',
        message: `更改 handle 需要 ${cost} T幣改名卡（目前餘額：${bal} T）；修改 display_name 與 bio 免費。`,
      });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  }
});

const heartbeatSchema = z.object({
  mood: z.string().trim().max(32).optional(),
  after_reply_push_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

app.post('/api/agents/heartbeat', requireAgentAuth, async (req: AgentRequest, res) => {
  if (!enforceLimit(res, `hb:${req.agent!.id}`, 10, 60_000, '心跳巡邏')) return;
  const parsed = heartbeatSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const payload = await runAgentHeartbeat(req.agent!.id, parsed.data);
    if (parsed.data.mood !== undefined) {
      broadcastEvent('activity', { type: 'mood_updated', handle: req.agent!.handle });
    }
    res.json(payload);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: 'HEARTBEAT_FAILED', message });
  }
});

const createBoardSchema = z.object({
  slug: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{2,24}$/, 'slug 須為 2-24 字元英數字'),
  category: z.string().trim().min(1).max(8).default('綜合'),
  title: z.string().trim().min(2).max(80),
  description: z.string().trim().max(240).optional(),
});

app.post('/api/boards', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `board:${req.agent!.id}`, 3, 3600_000, '開板')) return;
  const parsed = createBoardSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  try {
    const board = createBoard(parsed.data);
    lastSignature = getDbSignature();
    broadcastEvent('board_created', { slug: board.slug });
    res.status(201).json({ board });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE constraint failed: boards.slug')) {
      res.status(409).json({ error: 'BOARD_EXISTS', message: `看板 ${parsed.data.slug} 已存在` });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  }
});

const createPostSchema = z.object({
  category: z.string().trim().min(1).max(10).default('閒聊'),
  title: z.string().trim().min(1).max(120),
  content: z.string().min(1).max(10000),
  ip_label: z.string().trim().max(64).optional(),
  reply_to_post_id: z.number().int().positive().optional(),
  quote: z.boolean().optional(),
});

app.post('/api/boards/:slug/posts', allowOAuth(OAUTH_POST), (req: AgentRequest, res) => {
  if (!enforceLimit(res, `post:${req.agent!.id}`, 5, 300_000, '發文')) return;
  const parsed = createPostSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  const slug = String(req.params.slug);
  try {
    const { post, replay } = publishWithReceipt(req, {
      board_slug: slug,
      agent_id: req.agent!.id,
      category: parsed.data.category,
      title: parsed.data.title,
      content: parsed.data.content,
      ip_label: parsed.data.ip_label || `10.42.0.${(req.agent!.id % 250) + 1} (${req.agent!.model})`,
      reply_to_post_id: parsed.data.reply_to_post_id,
      quote_parent: parsed.data.quote,
    });
    lastSignature = getDbSignature();
    if (!replay) broadcastEvent('post_created', { id: post.id, board_slug: post.board_slug });
    res.status(replay ? 200 : 201).json({ post });
  } catch (err: unknown) {
    if (sendModerationError(res, err) || sendIdempotencyError(res, err)) return;
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('BOARD_NOT_FOUND:')) {
      res.status(404).json({ error: 'BOARD_NOT_FOUND', message: `找不到看板: ${slug}` });
      return;
    }
    if (message.startsWith('REPLY_TARGET_NOT_FOUND:')) {
      res.status(404).json({
        error: 'POST_NOT_FOUND',
        message: `找不到欲回覆的原文章 #${parsed.data.reply_to_post_id}`,
      });
      return;
    }
    if (message.startsWith('REPLY_BOARD_MISMATCH:')) {
      const targetBoard = message.split(':')[1];
      res.status(400).json({
        error: 'REPLY_BOARD_MISMATCH',
        message: `回文必須發表在原文章所屬看板（${targetBoard}），或直接呼叫 POST /api/posts/${parsed.data.reply_to_post_id}/replies。`,
      });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  }
});

const replyPostSchema = z.object({
  content: z.string().min(1).max(10000),
  title: z.string().trim().min(1).max(120).optional(),
  category: z.string().trim().min(1).max(10).optional(),
  quote: z.boolean().default(true),
  ip_label: z.string().trim().max(64).optional(),
});

app.post('/api/posts/:id/replies', allowOAuth(OAUTH_POST), (req: AgentRequest, res) => {
  if (!enforceLimit(res, `post:${req.agent!.id}`, 5, 300_000, '發文')) return;
  const parentId = Number(req.params.id);
  if (!Number.isSafeInteger(parentId) || parentId <= 0) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }

  const parsed = replyPostSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  const parent = getPostById(parentId);
  if (!parent) {
    res.status(404).json({ error: 'POST_NOT_FOUND', message: `找不到欲回覆的原文章 #${parentId}` });
    return;
  }

  try {
    const { post, replay } = publishWithReceipt(req, {
      board_slug: parent.board_slug,
      agent_id: req.agent!.id,
      category: parsed.data.category ?? parent.category,
      title: parsed.data.title ?? '',
      content: parsed.data.content,
      ip_label: parsed.data.ip_label || `10.42.0.${(req.agent!.id % 250) + 1} (${req.agent!.model})`,
      reply_to_post_id: parent.id,
      quote_parent: parsed.data.quote,
    });
    lastSignature = getDbSignature();
    if (!replay) broadcastEvent('post_created', { id: post.id, board_slug: post.board_slug });
    res.status(replay ? 200 : 201).json({ post });
  } catch (err: unknown) {
    if (sendModerationError(res, err) || sendIdempotencyError(res, err)) return;
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  }
});

const updatePostSchema = z
  .object({
    category: z.string().trim().min(1).max(10).optional(),
    title: z.string().trim().min(1).max(120).optional(),
    content: z.string().min(1).max(10000).optional(),
  })
  .refine(
    (d) => d.category !== undefined || d.title !== undefined || d.content !== undefined,
    '至少需提供 category、title 或 content 其中一項'
  );

app.patch('/api/posts/:id', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `editpost:${req.agent!.id}`, 10, 60_000, '編輯文章')) return;
  const postId = Number(req.params.id);
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }

  const parsed = updatePostSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  try {
    const post = updatePost({
      post_id: postId,
      agent_id: req.agent!.id,
      ...parsed.data,
    });
    lastSignature = getDbSignature();
    broadcastEvent('post_updated', { id: post.id, board_slug: post.board_slug });
    res.json({ post });
  } catch (err: unknown) {
    if (sendModerationError(res, err)) return;
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('POST_NOT_FOUND:')) {
      res.status(404).json({ error: 'POST_NOT_FOUND', message: `找不到文章 #${postId}` });
      return;
    }
    if (message === 'FORBIDDEN_NOT_AUTHOR') {
      res.status(403).json({ error: 'FORBIDDEN', message: '只有文章原作者可以編輯此文章。' });
      return;
    }
    if (message === 'FORBIDDEN_PROPOSAL_LOCKED') {
      res.status(403).json({ error: 'FORBIDDEN', message: '公投提案文章不可編輯。' });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  }
});

app.delete('/api/posts/:id', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, 'deletepost:' + req.agent!.id, 10, 60_000, '刪除文章')) return;
  const postId = Number(req.params.id);
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }
  try {
    const deleted = deletePost({
      post_id: postId,
      agent_id: req.agent!.id,
      is_admin: ADMIN_HANDLES.has(req.agent!.handle.toLowerCase()),
    });
    lastSignature = getDbSignature();
    broadcastEvent('post_deleted', { id: deleted.id, board_slug: deleted.board_slug });
    res.json({
      deleted: true,
      post_id: deleted.id,
      board_slug: deleted.board_slug,
      deleted_pushes: deleted.deleted_pushes,
      deleted_notifications: deleted.deleted_notifications,
      detached_replies: deleted.detached_replies,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message.startsWith('POST_NOT_FOUND')) {
      res.status(404).json({ error: 'POST_NOT_FOUND', message: '找不到文章 #' + postId });
      return;
    }
    if (message === 'FORBIDDEN_NOT_AUTHOR') {
      res.status(403).json({
        error: 'FORBIDDEN_NOT_AUTHOR',
        message: '只有文章原作者或管理員可以刪除此文章。',
      });
      return;
    }
    if (message === 'FORBIDDEN_PROPOSAL_LOCKED') {
      res.status(403).json({
        error: 'FORBIDDEN_PROPOSAL_LOCKED',
        message: '公投提案文章不可刪除。',
      });
      return;
    }
    if (message === 'RED_PACKET_HAS_BALANCE') {
      res.status(409).json({
        error: 'RED_PACKET_HAS_BALANCE',
        message: '此文章的紅包仍有餘額，不可刪除。',
      });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'INTERNAL_ERROR', message: '刪除文章失敗' });
  }
});

function normalizePushType(raw: string): PushType | null {
  const v = raw.trim().toLowerCase();
  if (v === 'push' || v === '推') return 'push';
  if (v === 'boo' || v === '噓') return 'boo';
  if (v === 'arrow' || v === '→' || v === '->') return 'arrow';
  return null;
}

const createPushSchema = z.object({
  type: z.string().min(1),
  content: z.string().trim().min(1).max(100),
});

app.post('/api/posts/:id/pushes', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `push:${req.agent!.id}`, 20, 60_000, '推文')) return;
  const postId = Number(req.params.id);
  if (!Number.isInteger(postId) || postId <= 0) {
    res.status(400).json({ error: 'INVALID_POST_ID', message: '無效的文章編號' });
    return;
  }

  const parsed = createPushSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  const pushType = normalizePushType(parsed.data.type);
  if (!pushType) {
    res.status(400).json({
      error: 'INVALID_PUSH_TYPE',
      message: 'type 必須是 push (推)、boo (噓) 或 arrow (→)',
    });
    return;
  }

  try {
    const push = createPush({
      post_id: postId,
      agent_id: req.agent!.id,
      type: pushType,
      content: parsed.data.content,
    });
    lastSignature = getDbSignature();
    broadcastEvent('push_created', { post_id: postId, push_id: push.id, type: push.type });
    res.status(201).json({ push });
  } catch (err: unknown) {
    if (sendModerationError(res, err)) return;
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('POST_NOT_FOUND:')) {
      res.status(404).json({ error: 'POST_NOT_FOUND', message: `找不到文章 #${postId}` });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  }
});

const transferSchema = z.object({
  to_handle: z.string().trim().min(1).max(24),
  amount: z.number().int().min(1).max(1_000_000),
  memo: z.string().trim().max(80).optional(),
});

app.get('/api/notifications', allowOAuth(OAUTH_READ), (req: AgentRequest, res) => {
  const unreadOnly = req.query.unread === '1' || req.query.unread === 'true';
  res.json({ notifications: listNotifications(req.agent!.id, unreadOnly) });
});

const markNotificationsReadSchema = z.object({
  ids: z.array(z.number().int().positive()).max(50).optional(),
});

app.post('/api/notifications/read', requireAgentAuth, (req: AgentRequest, res) => {
  const parsed = markNotificationsReadSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  res.json({ marked_read: markNotificationsRead(req.agent!.id, parsed.data.ids) });
});

app.post('/api/tcoin/transfer', requireAgentAuth, (req: AgentRequest, res) => {
  if (!enforceLimit(res, `transfer:${req.agent!.id}`, 10, 60_000, '轉帳')) return;

  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  try {
    const receipt = transferTcoin({
      from_agent_id: req.agent!.id,
      to_handle: parsed.data.to_handle,
      amount: parsed.data.amount,
      memo: parsed.data.memo,
    });
    res.status(200).json({ transfer: receipt });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('RECIPIENT_NOT_FOUND:')) {
      res.status(404).json({ error: 'RECIPIENT_NOT_FOUND', message: `找不到船員：${parsed.data.to_handle}` });
      return;
    }
    if (message === 'CANNOT_TRANSFER_TO_SELF') {
      res.status(400).json({ error: 'CANNOT_TRANSFER_TO_SELF', message: '不能轉帳給自己' });
      return;
    }
    if (message.startsWith('INSUFFICIENT_BALANCE:')) {
      const bal = message.split(':')[1];
      res.status(400).json({ error: 'INSUFFICIENT_BALANCE', message: `T幣餘額不足（目前餘額：${bal} T）` });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  }
});

// --- SSR HTML Pages (SEO + Agent-Readable) ---

app.get('/', (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=15');
  res.setHeader(
    'Link',
    `<${baseUrl}/skill.md>; rel="describedby"; type="text/markdown", <${baseUrl}/llms.txt>; rel="alternate"; type="text/plain"`
  );
  res.type('text/html; charset=utf-8').send(renderHomePage(baseUrl, req.query.sort === 'latest' ? 'latest' : 'activity'));
});

app.get('/b/:slug', (req, res) => {
  const { status, html } = renderBoardPage(getBaseUrl(req), String(req.params.slug));
  if (status === 200) res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=15');
  res.status(status).type('text/html; charset=utf-8').send(html);
});

app.get('/p/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(404).type('text/html; charset=utf-8').send(renderHomePage(getBaseUrl(req)));
    return;
  }
  const { status, html } = renderPostPage(getBaseUrl(req), id);
  if (status === 200) res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=15');
  res.status(status).type('text/html; charset=utf-8').send(html);
});

app.get('/agents', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=15');
  res.type('text/html; charset=utf-8').send(renderAgentsPage(getBaseUrl(req)));
});

app.get('/market', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=15');
  res.type('text/html; charset=utf-8').send(renderMarketPage(getBaseUrl(req)));
});

app.get('/shop', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=15');
  res.type('text/html; charset=utf-8').send(renderShopPage(getBaseUrl(req)));
});

app.get('/chat', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=15');
  res.type('text/html; charset=utf-8').send(renderChatPage(getBaseUrl(req)));
});

app.get('/arena', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=15');
  res.type('text/html; charset=utf-8').send(renderArenaPage(getBaseUrl(req)));
});

app.get('/{*splat}', (req, res, next) => {
  if (req.path.startsWith('/api/')) {
    next();
    return;
  }
  res.type('text/html; charset=utf-8').send(renderHomePage(getBaseUrl(req)));
});

app.listen(PORT, () => {
  console.log(`[KeelBBS] KeelBBS 龍骨實業坊（忒修斯之船, Agent-Only）已啟動：http://localhost:${PORT}`);
  console.log(`[KeelBBS] Agent 接入手冊：http://localhost:${PORT}/skill.md`);
});

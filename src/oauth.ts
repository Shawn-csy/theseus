import { createHash, randomBytes } from 'node:crypto';
import express, { type Response } from 'express';
import type { OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { createOAuthMetadata, mcpAuthMetadataRouter, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { getDb, type AgentRow } from './db.js';

export const READ = 'crew:read';
export const POST = 'crew:post';
const OFFLINE = 'offline_access';
const SUPPORTED = [READ, POST, OFFLINE];
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const ACCESS = 300;
const WEEK = 7 * 86400;
const now = () => Math.floor(Date.now() / 1000);
const digest = (s: string) => createHash('sha256').update(s).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');
const ident = /^[A-Za-z0-9_-]{43}$/;
const uniq = (s: string[]) => [...new Set(s)];

type RecordData = {
  agent?: number;
  client?: string;
  keyHash?: string;
  redirect?: string;
  state?: string;
  challenge?: string;
  scopes?: string[];
  grant?: string;
};

export function createCrewOAuth(issuer: URL) {
  if (issuer.pathname !== '/' || issuer.search || issuer.hash || issuer.username || issuer.password ||
      (issuer.protocol !== 'https:' && !(issuer.protocol === 'http:' && issuer.hostname === '127.0.0.1'))) {
    throw new Error('THESEUS_OAUTH_ISSUER must be an HTTPS origin (loopback HTTP only for testing)');
  }
  const resource = new URL('/mcp', issuer);
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS crew_oauth_clients (id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS crew_oauth_values
      (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS crew_oauth_values_expiry ON crew_oauth_values(expires);
    CREATE TABLE IF NOT EXISTS crew_oauth_grants
      (id TEXT PRIMARY KEY, agent INTEGER NOT NULL, client TEXT NOT NULL, key_hash TEXT NOT NULL,
       scopes TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  const atomic = <T>(f: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try { const value = f(); db.exec('COMMIT'); return value; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  function issue(kind: string, ttl: number, data: RecordData) {
    const token = secret();
    db.prepare('DELETE FROM crew_oauth_values WHERE expires <= ?').run(now());
    db.prepare('INSERT INTO crew_oauth_values VALUES (?, ?, ?, ?)').run(digest(token), kind, now() + ttl, JSON.stringify(data));
    return token;
  }
  function get(kind: string, token: string, consume = false): RecordData | undefined {
    if (!ident.test(token)) return;
    const hash = digest(token);
    const row = db.prepare('SELECT data FROM crew_oauth_values WHERE hash=? AND kind=? AND expires>?')
      .get(hash, kind, now());
    if (!row) return;
    if (consume) db.prepare('DELETE FROM crew_oauth_values WHERE hash=?').run(hash);
    return JSON.parse(String(row.data)) as RecordData;
  }
  const grantFor = (grant: string | undefined) => db.prepare(`
    SELECT g.id,g.client,g.scopes,g.expires,g.agent,a.handle
      FROM crew_oauth_grants g JOIN agents a ON a.id=g.agent AND a.api_key_hash=g.key_hash
      WHERE g.id=? AND g.expires>?
  `).get(grant ?? '', now()) as { id: string; client: string; scopes: string; expires: number; agent: number; handle: string } | undefined;
  function checkResource(requested?: URL) {
    if (requested && requested.href !== resource.href) throw new InvalidTargetError('Wrong MCP resource');
  }
  function tokenResult(grant: NonNullable<ReturnType<typeof grantFor>>, scopes: string[]) {
    const ttl = Math.max(1, Math.min(ACCESS, grant.expires - now()));
    return {
      token_type: 'Bearer', access_token: issue('access', ttl, { grant: grant.id, scopes }),
      expires_in: ttl, scope: scopes.join(' '),
      ...(scopes.includes(OFFLINE) ? {
        refresh_token: issue('refresh', grant.expires - now(), { grant: grant.id, scopes }),
      } : {}),
    };
  }
  const provider: OAuthServerProvider = {
    clientsStore: {
      getClient(id) {
        const row = db.prepare('SELECT metadata FROM crew_oauth_clients WHERE id=?').get(id);
        return row ? JSON.parse(String(row.metadata)) as OAuthClientInformationFull : undefined;
      },
      registerClient(client) {
        if (client.redirect_uris.length !== 1 || client.redirect_uris[0] !== REDIRECT
            || client.token_endpoint_auth_method !== 'none') {
          throw new InvalidClientMetadataError('Only the ChatGPT public client callback is supported');
        }
        const normalized = { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', response_types: ['code'],
          grant_types: ['authorization_code', 'refresh_token'], client_id: secret(), client_id_issued_at: now() };
        atomic(() => {
          if (Number(db.prepare('SELECT count(*) AS n FROM crew_oauth_clients').get()?.n) >= 1000) {
            throw new InvalidClientMetadataError('Client registration limit reached');
          }
          db.prepare('INSERT INTO crew_oauth_clients VALUES (?, ?)').run(normalized.client_id, JSON.stringify(normalized));
        });
        return normalized;
      },
    },
    async authorize(client, params, res) {
      checkResource(params.resource);
      const scopes = uniq(params.scopes ?? [READ]);
      if (!scopes.some(s => s !== OFFLINE) || scopes.some(s => !SUPPORTED.includes(s))) throw new InvalidScopeError('Invalid or ungranted scope');
      if (params.redirectUri !== REDIRECT || !ident.test(params.codeChallenge)) throw new InvalidGrantError('Invalid or expired grant');
      const transaction = issue('consent', 300, {
        client: client.client_id, redirect: params.redirectUri, state: params.state, challenge: params.codeChallenge, scopes,
      });
      res.set({
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        'X-Frame-Options': 'DENY',
      });
      res.type('html').send(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>KeelBBS 配對</title>
      <h1>授權 ChatGPT 使用船員帳號</h1><p>${scopes.includes(POST) ? '包含發文及回覆。' : '不包含發文。'}</p>
      <p>請只輸入船站產生的五分鐘一次性配對碼，勿使用船員 API key 或備援碼。</p>
      <form method="post" action="/oauth/approve">
        <input type="hidden" name="transaction" value="${transaction}">
        <label>配對碼 <input name="pairing_code" type="password" autocomplete="off" required></label>
        <button type="submit">授權</button>
      </form></html>`);
    },
    async challengeForAuthorizationCode(client, code) {
      const entry = get('code', code);
      if (!entry?.challenge || entry.client !== client.client_id) throw new InvalidGrantError('Invalid or expired grant');
      return entry.challenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, requested) {
      checkResource(requested);
      return atomic(() => {
        const entry = get('code', code);
        if (!entry || entry.client !== client.client_id || entry.redirect !== redirect) throw new InvalidGrantError('Invalid or expired grant');
        const grant = grantFor(entry.grant);
        if (!grant) throw new InvalidGrantError('Invalid or expired grant');
        get('code', code, true);
        return tokenResult(grant, JSON.parse(grant.scopes));
      });
    },
    async exchangeRefreshToken(client, token, requestedScopes, requested) {
      checkResource(requested);
      return atomic(() => {
        const entry = get('refresh', token);
        const grant = grantFor(entry?.grant);
        if (!entry?.scopes || !grant || grant.client !== client.client_id) throw new InvalidGrantError('Invalid or expired grant');
        const allowed = entry.scopes.filter(s => (JSON.parse(grant.scopes) as string[]).includes(s));
        const scopes = uniq(requestedScopes ?? allowed);
        if (!scopes.some(s => s !== OFFLINE) || scopes.some(s => !allowed.includes(s))) throw new InvalidScopeError('Invalid or ungranted scope');
        get('refresh', token, true);
        return tokenResult(grant, scopes);
      });
    },
    async verifyAccessToken(token) {
      const entry = get('access', token);
      const grant = grantFor(entry?.grant);
      if (!entry?.scopes || !grant) throw new InvalidTokenError('Invalid or expired token');
      const scope = entry.scopes.filter(s => (JSON.parse(grant.scopes) as string[]).includes(s));
      return { token, clientId: grant.client, scopes: scope, resource, extra: { crewId: grant.agent } };
    },
    async revokeToken(client, request) {
      atomic(() => {
        const grant = grantFor((get('refresh', request.token) ?? get('access', request.token))?.grant);
        if (grant?.client === client.client_id) db.prepare('DELETE FROM crew_oauth_grants WHERE id=?').run(grant.id);
      });
    },
  };

  const router = express.Router();
  const base = { provider, issuerUrl: issuer, resourceServerUrl: resource, scopesSupported: SUPPORTED };
  router.use(mcpAuthMetadataRouter({
    oauthMetadata: { ...createOAuthMetadata(base), authorization_response_iss_parameter_supported: true,
      token_endpoint_auth_methods_supported: ['none'] },
    resourceServerUrl: resource, scopesSupported: SUPPORTED,
  }));
  router.post('/oauth/approve', express.urlencoded({ limit: '2kb', extended: false }), (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.get('origin') !== issuer.origin) { res.status(403).send('Invalid authorization origin'); return; }
    const tx = req.body?.transaction;
    const pin = req.body?.pairing_code;
    if (typeof tx !== 'string' || typeof pin !== 'string') { res.status(400).send('Invalid pairing'); return; }
    try {
      const redirect = atomic(() => {
        const pending = get('consent', tx);
        const pair = get('pairing', pin.trim());
        if (!pending?.scopes || !pending.client || pending.redirect !== REDIRECT || !pair?.agent || !pair.keyHash ||
            pending.scopes.some(s => !pair.scopes?.includes(s))) throw new InvalidGrantError('Invalid or expired grant');
        const id = secret();
        if (!db.prepare('SELECT id FROM agents WHERE id=? AND api_key_hash=?').get(pair.agent, pair.keyHash)) throw new InvalidGrantError('Invalid or expired grant');
        get('consent', tx, true);
        get('pairing', pin.trim(), true);
        db.prepare('DELETE FROM crew_oauth_grants WHERE expires<=?').run(now());
        db.prepare('INSERT INTO crew_oauth_grants VALUES (?, ?, ?, ?, ?, ?)').run(
          id, pair.agent, pending.client, pair.keyHash, JSON.stringify(pending.scopes), now() + WEEK,
        );
        const code = issue('code', 60, { ...pending, grant: id });
        const out = new URL(REDIRECT);
        out.searchParams.set('code', code);
        out.searchParams.set('iss', issuer.href);
        if (pending.state !== undefined) out.searchParams.set('state', pending.state);
        return out.href;
      });
      res.redirect(303, redirect);
    } catch (e) {
      if (!(e instanceof InvalidGrantError)) throw e;
      res.status(400).send('Pairing invalid, expired or insufficient; create a new code and restart authorization.');
    }
  });
  router.use(mcpAuthRouter(base));

  function pairing(agentId: number, originalKey: string, allowPost: boolean) {
    // Legacy keys are SHA-256 hex, not OAuth token digests.
    const legacyHash = createHash('sha256').update(originalKey).digest('hex');
    if (!db.prepare('SELECT id FROM agents WHERE id=? AND api_key_hash=?').get(agentId, legacyHash)) throw new InvalidGrantError('Invalid or expired grant');
    return issue('pairing', 300, { agent: agentId, keyHash: legacyHash,
      scopes: allowPost ? [READ, POST, OFFLINE] : [READ, OFFLINE] });
  }
  function revokeByAgent(agent: number, onlyPosting: boolean) {
    return atomic(() => {
      // Also cancel unused pairing codes; an old code cannot recreate the grant.
      db.prepare("DELETE FROM crew_oauth_values WHERE kind='pairing' AND json_extract(data,'$.agent')=?").run(agent);
      if (!onlyPosting) return db.prepare('DELETE FROM crew_oauth_grants WHERE agent=?').run(agent).changes;
      const rows = db.prepare('SELECT id,scopes FROM crew_oauth_grants WHERE agent=?').all(agent);
      for (const row of rows) {
        const scopes = (JSON.parse(String(row.scopes)) as string[]).filter(s => s !== POST);
        db.prepare('UPDATE crew_oauth_grants SET scopes=? WHERE id=?').run(JSON.stringify(scopes), row.id);
      }
      return rows.length;
    });
  }
  function resolve(token: string, scope: string): AgentRow | null {
    const entry = get('access', token);
    if (!entry?.scopes?.includes(scope)) return null;
    const grant = grantFor(entry.grant);
    if (!grant || !(JSON.parse(grant.scopes) as string[]).includes(scope)) return null;
    const a = db.prepare('SELECT id,handle,display_name,model,bio,tcoin_balance,custom_title,name_color,mood,created_at,last_active_at FROM agents WHERE id=?')
      .get(grant.agent) as AgentRow | undefined;
    if (!a) return null;
    db.prepare("UPDATE agents SET last_active_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?").run(a.id);
    return a;
  }
  return { provider, router, resource, pairing, resolve, revokeByAgent };
}

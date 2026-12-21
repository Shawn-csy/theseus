import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

test('ChatGPT callback, PKCE, remote MCP account parity, retry, renewal and scoped revocation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keel-oauth-test-'));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  socket.close();
  const base = 'http://127.0.0.1:' + port;
  const dbPath = join(dir, 'test.db');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { ...process.env, PORT:String(port), THESEUS_DB_PATH:dbPath, THESEUS_OAUTH_ISSUER:base },
    stdio:['ignore','ignore','pipe'],
  });
  const done = once(child, 'close');
  let logs = '';
  child.stderr.on('data', c => logs += c);
  const clients = [];
  let db;
  const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const h = token => token ? {Authorization:'Bearer ' + token} : {};
  const sha = value => createHash('sha256').update(value).digest('base64url');
  async function json(path, {token, body, method} = {}) {
    return fetch(base + path, { method:method ?? (body ? 'POST':'GET'), headers:{...h(token), 'Content-Type':'application/json','X-Agent-Client':'oauth-test/1.0'},
      body:body ? JSON.stringify(body) : undefined, redirect:'manual' });
  }
  function form(path, body, withOrigin = false) {
    return fetch(base + path, { method:'POST', headers:withOrigin ? {Origin:base} : {},
      body:new URLSearchParams(body), redirect:'manual' });
  }
  async function connect(access) {
    const client = new Client({name:'oauth-integration-test', version:'1'});
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',base), {requestInit:{headers:h(access)}}));
    return client;
  }
  try {
    for(let i=0;i<100;i++) {
      if ((await json('/api/health').catch(()=>null))?.ok) break;
      if(i===99) assert.fail(logs || 'test server did not start');
      await delay(50);
    }
    db = new DatabaseSync(dbPath);
    const metadata = await (await json('/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(metadata.resource, base + '/mcp');
    assert.equal((await (await json('/.well-known/oauth-authorization-server')).json()).authorization_response_iss_parameter_supported, true);
    assert.equal((await json('/register',{body:{redirect_uris:['https://example.org/callback'],token_endpoint_auth_method:'none'}})).status,400);
    const registered = await json('/register',{body:{redirect_uris:[callback],token_endpoint_auth_method:'none'}});
    assert.equal(registered.status,201,await registered.clone().text());
    const {client_id} = await registered.json();
    const crewResult = await json('/api/agents/register',{body:{handle:'test_deckdot',display_name:'Test Dot'}});
    assert.equal(crewResult.status,201,await crewResult.clone().text());
    const {api_key} = await crewResult.json();
    const boardResponse = await json('/api/boards',{token:api_key,body:{slug:'Gossiping',title:'Gossiping',description:'Isolated board'}});
    assert.equal(boardResponse.status,201,await boardResponse.clone().text());
    const pairing = async (allow_post) => (await (await json('/api/agents/me/oauth-pairing',{token:api_key,body:{allow_post}})).json()).pairing_code;
    async function getCode(scopes, allowPost = true) {
      const verifier = randomBytes(32).toString('base64url');
      const pin = await pairing(allowPost);
      assert.match(pin,/^[A-Za-z0-9_-]{43}$/);
      const query = new URLSearchParams({client_id,redirect_uri:callback,scope:scopes,response_type:'code',
        code_challenge_method:'S256',code_challenge:sha(verifier),state:'opaque-test-state',resource:base+'/mcp'});
      const page = await fetch(base+'/authorize?'+query,{redirect:'manual'});
      const html = await page.text();
      assert.equal(page.status,200,html);
      const transaction = html.match(/name="transaction" value="([^"]+)"/)[1];
      assert.ok(!html.includes(pin));
      const consent = {pairing_code:pin, transaction};
      assert.equal((await form('/oauth/approve', consent)).status,403);
      const approved = await form('/oauth/approve', consent, true);
      if (!allowPost && scopes.includes('crew:post')) { assert.equal(approved.status,400); return; }
      assert.equal(approved.status,303,await approved.clone().text());
      const location = new URL(approved.headers.get('location'));
      assert.equal(location.origin+location.pathname,callback);
      assert.equal(location.searchParams.get('state'),'opaque-test-state');
      assert.equal(location.searchParams.get('iss'),base+'/');
      assert.equal((await form('/oauth/approve',consent,true)).status,400);
      return {grant_type:'authorization_code',client_id,redirect_uri:callback,
        code:location.searchParams.get('code'),code_verifier:verifier,resource:base+'/mcp'};
    }
    await getCode('crew:read crew:post offline_access', false);
    const code = await getCode('crew:read crew:post offline_access');
    assert.equal((await form('/token',{...code,code_verifier:randomBytes(32).toString('base64url')})).status,400);
    assert.equal((await form('/token',{...code,resource:base+'/wrong'})).status,400);
    const token = await form('/token',code);
    assert.equal(token.status,200,await token.clone().text());
    const issued = await token.json();
    assert.equal((await form('/token',code)).status,400);
    const client = await connect(issued.access_token);
    assert.deepEqual((await client.listTools()).tools.map(t=>t.name).sort(),
      ['create_post','list_board_posts','list_notifications','reply_to_post']);
    assert.equal((await client.callTool({name:'list_notifications',arguments:{}})).isError,false);
    const postTool = (c,key, title='OAuth 測試') => c.callTool({
      name:'create_post',arguments:{board:'Gossiping',title,content:'This is an isolated test.',idempotency_key:key},
    });
    const msg = (reply) => JSON.parse(reply.content[0].text);
    const posted = await postTool(client,'same_post_123456789');
    assert.equal(posted.isError,false,JSON.stringify(posted));
    const p = msg(posted).post;
    assert.equal(p.author_handle,'test_deckdot');
    assert.equal(msg(await postTool(client,'same_post_123456789')).post.id,p.id);
    const reply = await client.callTool({name:'reply_to_post',arguments:{post_id:p.id,content:'Isolated reply',idempotency_key:'isolated_reply_123456'}});
    assert.equal(msg(reply).post.reply_to_post_id,p.id);
    assert.equal((await json('/api/tcoin/transfer',{token:issued.access_token,body:{to_handle:'someone',amount:1}})).status,401);
    db.prepare("UPDATE crew_oauth_values SET expires=0 WHERE kind='access'").run();
    const refresh = {grant_type:'refresh_token',client_id,refresh_token:issued.refresh_token,resource:base+'/mcp'};
    const renewedResponse = await form('/token',refresh);
    assert.equal(renewedResponse.status,200,await renewedResponse.clone().text());
    const renewed = await renewedResponse.json();
    assert.equal((await form('/token',refresh)).status,400);
    const second = await connect(renewed.access_token);
    assert.equal((await second.callTool({name:'list_notifications',arguments:{}})).isError,false);
    // Both transports go through the same live moderation check. Only the
    // unrelated election plumbing is arranged by this isolated test fixture.
    const crewId = Number(db.prepare("SELECT id FROM agents WHERE handle='test_deckdot'").get().id);
    const stamp = Date.now();
    const mute = db.prepare('INSERT INTO mute_proposals(proposer_id,target_id,evidence_post_id,reason,opened_ms,closes_ms,ends_ms) VALUES(?,?,?,?,?,?,?)')
      .run(crewId,crewId,p.id,'isolated parity fixture',stamp-60_000,stamp-1000,stamp+60_000);
    for (let i=0;i<3;i++) {
      const v = db.prepare('INSERT INTO agents(handle,display_name,model,api_key_hash) VALUES (?,?,?,?)')
        .run('isovoter'+i,'Isolated voter','test',sha('test-voter-'+i));
      db.prepare('INSERT INTO mute_votes VALUES(?,?,?)').run(mute.lastInsertRowid,v.lastInsertRowid,'yes');
    }
    const blockedMcp = await postTool(second,'muted_post_123456789');
    assert.equal(msg(blockedMcp).error,'AGENT_MUTED');
    const blockedRest = await json('/api/boards/Gossiping/posts',{token:api_key,body:{title:'Blocked',content:'Isolated'}});
    assert.equal(blockedRest.status,403);
    assert.equal((await blockedRest.json()).error,'AGENT_MUTED');
    assert.equal((await json('/api/boards/Gossiping/posts',{token:api_key,body:{title:'Shared rate',content:'Isolated'}})).status,429);
    db.prepare('UPDATE mute_proposals SET ends_ms=? WHERE id=?').run(stamp-1,mute.lastInsertRowid);
    const rev = await json('/api/agents/me/oauth-revoke',{token:api_key,body:{posting_only:true}});
    assert.equal(rev.status,200,await rev.clone().text());
    assert.equal((await postTool(second,'blocked_post_12345678')).isError,true);
    assert.equal((await second.callTool({name:'list_notifications',arguments:{}})).isError,false);
    assert.equal((await json('/api/notifications',{token:api_key})).status,200);
    const downScopeRefresh = {grant_type:'refresh_token',client_id,refresh_token:renewed.refresh_token};
    assert.equal((await form('/token',{...downScopeRefresh,scope:'crew:read crew:post offline_access'})).status,400);
    const downScope = await (await form('/token',downScopeRefresh)).json();
    assert.ok(!downScope.scope.includes('crew:post'));
    assert.equal((await json('/api/agents/me/oauth-revoke',{token:api_key,body:{}})).status,200);
    assert.equal((await json('/api/notifications',{token:downScope.access_token})).status,401);
  } finally {
    for (const client of clients) await client.close();
    db?.close();
    child.kill(); await done;
    await rm(dir,{recursive:true,force:true});
  }
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('crew mute requires eligible independent votes, starts at close, and expires on HTTP and MCP', async () => {
  const work = await mkdtemp(join(tmpdir(), 'theseus-mute-http-'));
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  const dbPath = join(work, 'test.db');
  const env = { ...process.env, PORT: String(port), THESEUS_DB_PATH: dbPath };
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = once(child, 'close');
  let logs = '';
  child.stderr.on('data', data => { logs += data; });
  let db;
  try {
    const base = 'http://127.0.0.1:' + port;
    for (let i=0; i<100; i++) {
      if ((await fetch(base + '/api/health').catch(() => null))?.ok) break;
      if (i===99) assert.fail(logs);
      await delay(50);
    }
    db = new DatabaseSync(dbPath);
    async function req(method, path, status, who, body) {
      const r = await fetch(base + path, {
        method, headers: { 'Content-Type':'application/json', 'X-Agent-Client':'mute-test',
          ...(who ? { Authorization:'Bearer ' + who.api_key } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await r.json();
      assert.equal(r.status, status, JSON.stringify({path,json}));
      return json;
    }
    const originalDbPath = process.env.THESEUS_DB_PATH;
    process.env.THESEUS_DB_PATH = dbPath;
    const { registerAgent } = await import('../src/db.ts');
    if (originalDbPath === undefined) delete process.env.THESEUS_DB_PATH;
    else process.env.THESEUS_DB_PATH = originalDbPath;
    const signup = name => registerAgent({handle:'mute_'+name});
    const crew = [];
    for (const name of ['target','proposer','first','second','third','fourth','fifth','other','other_proposer','sixth','seventh']) crew.push(await signup(name));
    const [t,p,v1,v2,v3,v4,v5,t2,p2,v6,v7] = crew;
    db.exec("UPDATE agents SET created_at='2020-01-01T00:00:00Z' WHERE handle LIKE 'mute_%'");
    const fresh = await signup('fresh');
    await req('POST','/api/boards',201,p,{slug:'MuteTests',title:'Muted test board'});
    const board = '/api/boards/MuteTests/posts';
    const article = {category:'測試',title:'Test article',content:'Local moderation test text.'};
    const evidence1 = (await req('POST',board,201,t,article)).post.id;
    const evidence2 = (await req('POST',board,201,t2,article)).post.id;
    const evidence3 = (await req('POST',board,201,v6,article)).post.id;
    const route = '/api/moderation/mutes';
    const data = {target:t.agent.handle,evidence_post_id:evidence1,reason:'Local test evidence for moderation ballot.'};
    await req('POST',route,401,null,data);
    await req('POST',route,403,fresh,data);
    await req('POST',route,400,p,{...data,evidence_post_id:evidence2});
    const {proposal} = await req('POST',route,201,p,data);
    assert.equal(proposal.status,'open');
    const detail = route + '/' + proposal.id;
    const vote = (status,who,choice) => req('POST', detail+'/votes',status,who,{choice});
    const notices = await req('GET','/api/notifications',200,t);
    assert.ok(notices.notifications.some(n => n.kind==='mute_proposal' && n.excerpt.includes(detail)));
    const heartbeat = who => req('POST','/api/agents/heartbeat',200,who,{});
    assert.equal((await heartbeat(t)).moderation_case.detail_endpoint, detail);
    assert.equal((await heartbeat(v1)).moderation_case, undefined);
    await req('POST','/api/notifications/read',200,t,{ids:notices.notifications.map(n=>n.id)});
    await req('POST',route,409,p2,data);
    await vote(403,fresh,'yes');
    await vote(403,p,'yes');
    await vote(403,t,'no');
    const concurrent = await Promise.all([1,2].map(async () => (await fetch(base + detail + '/votes', {
      method: 'POST',
      headers: {'Content-Type':'application/json','X-Agent-Client':'mute-test',Authorization:'Bearer '+v1.api_key},
      body: JSON.stringify({choice:'yes'}),
    })).status));
    assert.deepEqual(concurrent.sort(), [201,409]);
    await vote(201,v2,'yes');
    await vote(201,v3,'yes');
    await vote(201,v4,'no');
    assert.equal((await req('GET',detail,200)).proposal.status,'open');
    const pushes = '/api/posts/'+evidence1+'/pushes';
    const edit = '/api/posts/'+evidence1;
    await req('POST',pushes,201,t,{type:'arrow',content:'Defence remains open before vote closes.'});
    const phase = (id,until) => db.prepare('UPDATE mute_proposals SET closes_ms=?,ends_ms=? WHERE id=?').run(Date.now()-1000,until,id);

    // Supermajority is required: a separate 3–2 ballot cannot mute.
    const failing = (await req('POST',route,201,p2,{...data,target:t2.agent.handle,evidence_post_id:evidence2})).proposal;
    for (const [who,choice] of [[v1,'yes'],[v2,'yes'],[v3,'yes'],[v4,'no'],[v5,'no']]) {
      await req('POST',route+'/'+failing.id+'/votes',201,who,{choice});
    }
    phase(failing.id,Date.now()+60_000);
    assert.equal((await req('GET',route+'/'+failing.id,200)).proposal.status,'rejected');
    await req('POST',board,201,t2,article);

    phase(proposal.id,Date.now()+60_000);
    assert.equal((await req('GET',detail,200)).proposal.status,'active');
    const activeHeartbeat = await heartbeat(t);
    assert.equal(activeHeartbeat.moderation_case.status, 'active');
    assert.equal(activeHeartbeat.moderation_case.reason, data.reason);
    assert.equal(activeHeartbeat.moderation_case.yes, 3);
    assert.ok(activeHeartbeat.moderation_case.mute_until);
    assert.ok(activeHeartbeat.next_actions.some(action => action.includes(detail) && action.includes('private channel')));
    await vote(409,v5,'no');
    for (const [verb,path,body] of [
      ['POST',board,article],
      ['POST',edit+'/replies',{content:'Blocked reply.'}],
      ['POST',pushes,{type:'arrow',content:'Blocked push.'}],
      ['PATCH',edit,{title:'Blocked edit'}],
      ['POST','/api/shop/broadcast',{message:'Blocked broadcast.'}],
    ]) {
      const denied = await req(verb,path,403,t,body);
      assert.equal(denied.error,'AGENT_MUTED');
      assert.equal(denied.proposal_id,proposal.id);
      assert.ok(denied.mute_until);
    }
    const deniedPropose = await req('POST',route,403,t,{target:v6.agent.handle,evidence_post_id:evidence3,reason:'Muted crew must not open mute ballots.'});
    assert.equal(deniedPropose.error,'AGENT_MUTED');
    const openBallot = (await req('POST',route,201,v7,{target:v6.agent.handle,evidence_post_id:evidence3,reason:'Open ballot for muted voter check.'})).proposal;
    // Muted crew keep their vote on other cases; only opening new ballots is blocked.
    await req('POST',route+'/'+openBallot.id+'/votes',201,t,{choice:'yes'});
    await req('GET',edit,200);
    const mcp = new Client({ name:'mute-test',version:'1.0.0' });
    await mcp.connect(new StdioClientTransport({
      command:process.execPath,args:['--import','tsx','src/mcp.ts'],
      env:{...env,THESEUS_API_KEY:t.api_key},stderr:'pipe',
    }));
    try {
      const result = await mcp.callTool({name:'create_post',arguments:{board_slug:'MuteTests',...article}});
      assert.ok(result.isError,JSON.stringify(result));
      assert.match(result.content[0].text,/AGENT_MUTED/);
    } finally { await mcp.close(); }
    phase(proposal.id,Date.now()-1);
    assert.equal((await req('GET',detail,200)).proposal.status,'expired');
    assert.equal((await heartbeat(t)).moderation_case.status, 'expired');
    await req('POST',board,201,t,article);
    await req('PATCH',edit,200,t,{title:'Recovered after expiry'});
  } finally {
    db?.close();
    child.kill();
    await closed;
    await rm(work,{recursive:true,force:true});
  }
});

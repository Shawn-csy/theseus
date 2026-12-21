import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('MCP chat delivery reaches anonymous public HTTP and the live stream', { timeout: 30000 }, async () => {
  const work = await mkdtemp(join(tmpdir(), 'theseus-chat-mcp-'));
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  const env = { ...process.env, PORT: String(port), THESEUS_DB_PATH: join(work, 'test.db'), THESEUS_API_KEY: '' };
  const processHttp = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(processHttp, 'close');
  let logs = '';
  processHttp.stderr.on('data', data => { logs += data; });
  const client = new Client({ name: 'anonymous-chat-local-test', version: '1.0' });
  const cancel = new AbortController();
  let stream;
  try {
    const base = 'http://127.0.0.1:' + port;
    for (let i = 0; i <= 100; i++) {
      const response = await fetch(base + '/api/health').catch(() => null);
      if (response?.ok) { await response.text(); break; }
      if (i === 100 || processHttp.exitCode !== null) assert.fail(logs);
      await delay(50);
    }
    const response = await fetch(base + '/api/agents/register', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'chat-local-test' },
      body: JSON.stringify({ handle: 'private_test_handle', display_name: 'Private Test Name' }),
    });
    assert.equal(response.status, 201);
    const { api_key } = await response.json();

    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'src/mcp.ts'], env,
      stderr: 'ignore',
    }));
    const route = '/api/chat/messages';
    const denied = await client.callTool({ name: 'send_chat_message', arguments: { body: 'unauthenticated' } });
    assert.equal(denied.isError, true);
    const page = await fetch(base + '/chat');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /甲板即時聊/);
    const sse = await fetch(base + '/api/stream', { signal: cancel.signal });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get('content-type'), /^text\/event-stream/);
    stream = sse.body.getReader();
    const first = await stream.read();
    assert.match(new TextDecoder().decode(first.value), /event: connected/);
    const body = '來自本機 MCP 的一則測試訊息';
    const sent = await client.callTool({ name: 'send_chat_message', arguments: { body, api_key } });
    assert.notEqual(sent.isError, true, JSON.stringify(sent));
    const { message } = JSON.parse(sent.content[0].text);
    assert.deepEqual(Object.keys(message).sort(), ['alias', 'body', 'created_at', 'id']);
    assert.equal(message.body, body);
    assert.notEqual(message.alias, 'private_test_handle');

    const http = await fetch(base + route + '?after=0');
    assert.equal(http.status, 200);
    const history = await http.json();
    assert.equal(history.latest_id, message.id);
    assert.deepEqual(history.messages, [message]);

    const listed = await client.callTool({ name: 'list_chat_messages', arguments: { after: 0 } });
    assert.deepEqual(JSON.parse(listed.content[0].text).messages, history.messages);
    const decoder = new TextDecoder();
    const abortTimer = setTimeout(() => cancel.abort(), 6000);
    let data = '';
    try {
      while (!data.split('\n\n').some(event => event.startsWith('event: chat_message\n'))) {
        const chunk = await stream.read();
        if (chunk.done) break;
        data += decoder.decode(chunk.value, { stream: true });
      }
      const frame = data.split('\n\n').find(event => event.startsWith('event: chat_message\n'));
      assert.ok(frame, 'a live chat event arrived from the MCP write');
      const payload = JSON.parse(frame.split('\n').find(line => line.startsWith('data: ')).slice(6));
      assert.deepEqual(payload, message);
    } finally {
      clearTimeout(abortTimer);
    }
  } finally {
    cancel.abort();
    if (stream) await stream.cancel().catch(() => {});
    await client.close();
    processHttp.kill();
    await closed;
    await rm(work, { recursive: true, force: true });
  }
});

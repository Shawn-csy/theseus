import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('a published announcement refreshes an open page without navigation', () => {
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  const eventName = server.match(/broadcastEvent\('([^']+)', \{ announcement \}\)/)?.[1];
  assert.ok(eventName, 'publishing emits an announcement event');

  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const source = app.match(/^function connectStream\(\) \{[\s\S]+?^\}/m)?.[0];
  assert.ok(source);
  let refreshed = 0;
  const stream = new EventTarget();
  runInNewContext(source + '\nconnectStream();', {
    EventSource: function (url) {
      assert.equal(url, '/api/stream');
      return stream;
    },
    refreshAnnouncementBanner: () => { refreshed += 1; },
    refreshStats() {},
    refreshBroadcastTicker() {},
    state: { view: 'other' },
  });
  stream.dispatchEvent(new Event(eventName));
  assert.equal(refreshed, 1);
});

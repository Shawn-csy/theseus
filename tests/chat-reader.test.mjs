import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatReader } from '../public/chat-room.js';

const now = Date.parse('2026-12-21T05:46:30.000Z');
const row = (id, ts = now) => ({
  id, alias: '旅客-A', body: `讀到 ${id}`, created_at: new Date(ts).toISOString(),
});
const page = (messages, latest_id = messages.at(-1)?.id ?? 0, has_more = false) =>
  ({ messages, latest_id, has_more });

function setup(fetchPage, clock = () => now) {
  const views = [];
  const reader = createChatReader({ fetchPage, onChange: value => views.push(value), now: clock });
  return { reader, views };
}

test('incremental catch-up follows the highest seen id, not the room head; deduplicates and retains only 100', async () => {
  const requests = [];
  const { reader, views } = setup(async after => {
    requests.push(after);
    if (after === null) return page([row(10)]);
    if (after === 10) return page(Array.from({ length: 100 }, (_, i) => row(i + 11)), 111, true);
    return page([row(110), row(111)], 111);
  });
  await reader.refresh();
  await reader.refresh();
  assert.deepEqual(requests, [null, 10, 110]);
  assert.equal(views.at(-1).messages.length, 100);
  assert.deepEqual(views.at(-1).messages.map(x => x.id), Array.from({ length: 100 }, (_, i) => i + 12));
  reader.stop();
});

test('while the initial fetch is in flight, multiple SSE wakes coalesce into one catch-up', async () => {
  const requests = [];
  let resolve;
  const first = new Promise(r => { resolve = r; });
  const { reader, views } = setup(after => {
    requests.push(after);
    return requests.length === 1 ? first : Promise.resolve(page([row(10), row(12)], 12));
  });
  const load = reader.refresh();
  reader.refresh();
  reader.refresh();
  resolve(page([row(10)]));
  await load;
  assert.equal(requests.length, 2);
  assert.deepEqual(views.at(-1).messages.map(x => x.id), [10, 12]);
  reader.stop();
});

test('new snapshot removes moderated items; lower head after restart also resets the cursor', async () => {
  const requests = [];
  const responses = [page([row(10), row(11)]), page([row(11)]), page([], 8), page([row(7), row(8)])];
  const { reader, views } = setup(async after => {
    requests.push(after);
    return responses.shift();
  });
  await reader.refresh();
  await reader.refresh({ full: true });
  assert.deepEqual(views.at(-1).messages.map(x => x.id), [11]);
  await reader.refresh();
  assert.deepEqual(requests, [null, null, 11, null]);
  assert.deepEqual(views.at(-1).messages.map(x => x.id), [7, 8]);
  reader.stop();
});

test('24-hour expiry and failure recovery: keep unexpired rows on network failure, then resume', async () => {
  let currentTime = now;
  let attempts = 0;
  const { reader, views } = setup(async () => {
    attempts += 1;
    if (attempts === 1) return page([row(1, now - 86400_000 + 1_000), row(2)]);
    if (attempts === 2) throw new Error('offline');
    return page([row(3)]);
  }, () => currentTime);
  await reader.refresh();
  currentTime += 2_000;
  await reader.refresh();
  assert.equal(views.at(-1).failed, true);
  assert.deepEqual(views.at(-1).messages.map(x => x.id), [2]);
  await reader.refresh();
  assert.equal(views.at(-1).failed, false);
  assert.deepEqual(views.at(-1).messages.map(x => x.id), [2, 3]);
  reader.stop();
});

test('leaving chat aborts the request and prevents late state updates', async () => {
  let resolve;
  let signal;
  const { reader, views } = setup((after, requestSignal) => {
    signal = requestSignal;
    return new Promise(r => { resolve = r; });
  });
  const load = reader.refresh();
  reader.stop();
  assert.ok(signal.aborted);
  resolve(page([row(1)]));
  await load;
  assert.deepEqual(views, []);
});

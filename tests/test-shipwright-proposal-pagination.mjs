import assert from 'node:assert/strict';
import { loadActiveProposals } from '../scripts/shipwright-proposals.mjs';

const rows = Array.from({ length: 125 }, (_, i) => ({
  pr_number: 200 - i,
  status: i === 124 ? 'blocked_guardrail' : 'open',
}));
const offsets = [];
const result = await loadActiveProposals(async (method, route) => {
  const query = new URL(route, 'http://localhost').searchParams;
  assert.equal(method, 'GET');
  assert.equal(query.get('status'), 'active');
  const limit = Number(query.get('limit'));
  const offset = Number(query.get('offset'));
  offsets.push(offset);
  return { proposals: rows.slice(offset, offset + limit) };
});
assert.deepEqual(offsets, [0, 100]);
assert.deepEqual(result, rows);

let legacyCalls = 0;
const legacyRows = [{ pr_number: 999, status: 'merged' }, ...rows];
const legacy = await loadActiveProposals(async () => {
  assert.ok(++legacyCalls <= 2, 'must stop if the old API repeats the same page');
  return { proposals: legacyRows };
});
assert.deepEqual(legacy, rows);
console.log('test-shipwright-proposal-pagination: all assertions passed');

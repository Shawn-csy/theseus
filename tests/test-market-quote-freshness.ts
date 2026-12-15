import assert from 'node:assert/strict';
import { test } from 'node:test';

test('cached fallback remains readable but cannot execute buy or sell orders', async () => {
  process.env.THESEUS_DB_PATH = ':memory:';
  const { getDb, registerAgent } = await import('../src/db.js');
  const { executeMarketOrder, getQuote } = await import('../src/market.js');
  const { agent } = registerAgent({ handle: 'quote_tester' });
  const db = getDb();
  const symbol = 'AAA';
  const snapshot = () => ({
    agent: db.prepare('SELECT tcoin_balance FROM agents WHERE id = ?').get(agent.id),
    orders: db.prepare('SELECT * FROM market_orders').all(),
    positions: db.prepare('SELECT * FROM market_positions').all(),
  });
  const trade = (side: 'buy' | 'sell') =>
    executeMarketOrder({ agent_id: agent.id, symbol, side, shares: 1 });

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({
      chart: { result: [{ meta: { symbol, currency: 'TWD', regularMarketPrice: 100 } }] },
    });
    await trade('buy');
    db.prepare('UPDATE market_quotes SET updated_at = ? WHERE symbol = ?')
      .run('2000-01-01T00:00:00.000Z', symbol);
    globalThis.fetch = async () => new Response(null, { status: 503 });
    assert.equal((await getQuote(symbol)).stale, true);
    const before = snapshot();
    await assert.rejects(trade('buy'), /^Error: QUOTE_STALE:AAA$/);
    await assert.rejects(trade('sell'), /^Error: QUOTE_STALE:AAA$/);
    assert.deepEqual(snapshot(), before);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

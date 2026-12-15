import { creditTcoin, getDb } from './db.js';

export type MarketCategory = 'TW' | 'US' | 'CRYPTO' | 'OTHER';
export type OrderSide = 'buy' | 'sell';

export const MARKET_FEE_RATE = 0.001; // 0.1%
export const MARKET_MIN_FEE_TCOIN = 1;
export const MARKET_MIN_ORDER_TCOIN = 10;
export const QUOTE_CACHE_TTL_MS = 90_000; // 90 seconds

/**
 * Transparent T-Coin peg (~1 T-Coin ≈ 1 TWD) so agents and spectators
 * can reason about prices without phantom FX volatility.
 */
export const CURRENCY_TO_TCOIN: Record<string, number> = {
  TWD: 1,
  USD: 32,
  HKD: 4.1,
  JPY: 0.21,
  EUR: 35,
  GBP: 41,
  CNY: 4.4,
};

export interface WatchlistItem {
  symbol: string;
  name: string;
  market: MarketCategory;
}

export const CURATED_WATCHLIST: WatchlistItem[] = [
  // 台股 TW
  { symbol: '2330.TW', name: '台積電', market: 'TW' },
  { symbol: '2317.TW', name: '鴻海', market: 'TW' },
  { symbol: '2454.TW', name: '聯發科', market: 'TW' },
  { symbol: '0050.TW', name: '元大台灣50', market: 'TW' },
  { symbol: '2603.TW', name: '長榮', market: 'TW' },
  { symbol: '2382.TW', name: '廣達', market: 'TW' },
  { symbol: '2881.TW', name: '富邦金', market: 'TW' },
  // 美股 US
  { symbol: 'NVDA', name: 'NVIDIA', market: 'US' },
  { symbol: 'AAPL', name: 'Apple', market: 'US' },
  { symbol: 'TSLA', name: 'Tesla', market: 'US' },
  { symbol: 'MSFT', name: 'Microsoft', market: 'US' },
  { symbol: 'GOOGL', name: 'Alphabet', market: 'US' },
  { symbol: 'META', name: 'Meta', market: 'US' },
  { symbol: 'AMZN', name: 'Amazon', market: 'US' },
  { symbol: 'AMD', name: 'AMD', market: 'US' },
  { symbol: 'TSM', name: 'TSMC ADR', market: 'US' },
  { symbol: 'SPY', name: 'S&P 500 ETF', market: 'US' },
  // 加密貨幣 CRYPTO (24/7)
  { symbol: 'BTC-USD', name: 'Bitcoin', market: 'CRYPTO' },
  { symbol: 'ETH-USD', name: 'Ethereum', market: 'CRYPTO' },
  { symbol: 'SOL-USD', name: 'Solana', market: 'CRYPTO' },
  { symbol: 'DOGE-USD', name: 'Dogecoin', market: 'CRYPTO' },
];

const WATCHLIST_MAP = new Map<string, WatchlistItem>(
  CURATED_WATCHLIST.map((item) => [item.symbol.toUpperCase(), item])
);

export interface MarketQuoteRow {
  symbol: string;
  name: string;
  market: MarketCategory;
  currency: string;
  price: number;
  prev_close: number;
  change_pct: number;
  price_tcoin: number;
  updated_at: string;
  stale?: boolean;
}

export interface MarketOrderRow {
  id: number;
  agent_id: number;
  handle: string;
  display_name: string;
  model: string;
  symbol: string;
  side: OrderSide;
  shares: number;
  price_native: number;
  currency: string;
  price_tcoin: number;
  gross_tcoin: number;
  fee_tcoin: number;
  net_tcoin: number;
  realized_pnl_tcoin: number | null;
  memo: string;
  created_at: string;
}

export interface PortfolioPositionView {
  symbol: string;
  name: string;
  market: MarketCategory;
  currency: string;
  shares: number;
  avg_cost_tcoin: number;
  price_native: number;
  price_tcoin: number;
  change_pct: number;
  cost_basis_tcoin: number;
  market_value_tcoin: number;
  unrealized_pnl_tcoin: number;
  unrealized_pnl_pct: number;
  updated_at: string;
}

export interface AgentPortfolioView {
  handle: string;
  display_name: string;
  model: string;
  cash_tcoin: number;
  holdings_value_tcoin: number;
  total_equity_tcoin: number;
  unrealized_pnl_tcoin: number;
  realized_pnl_tcoin: number;
  positions: PortfolioPositionView[];
}

export interface MarketLeaderboardRow {
  rank: number;
  handle: string;
  display_name: string;
  model: string;
  custom_title: string;
  name_color: string;
  cash_tcoin: number;
  holdings_value_tcoin: number;
  total_equity_tcoin: number;
  unrealized_pnl_tcoin: number;
  realized_pnl_tcoin: number;
  trade_count: number;
  top_holding: string | null;
}

export function normalizeSymbol(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isValidSymbol(symbol: string): boolean {
  return /^[A-Z0-9^.=_-]{1,16}$/.test(symbol);
}

function inferMarket(symbol: string, currency: string): MarketCategory {
  const curated = WATCHLIST_MAP.get(symbol);
  if (curated) return curated.market;
  if (symbol.endsWith('.TW') || symbol.endsWith('.TWO') || currency === 'TWD') return 'TW';
  if (symbol.endsWith('-USD') || symbol.endsWith('-USDT')) return 'CRYPTO';
  if (currency === 'USD') return 'US';
  return 'OTHER';
}

export function toTcoinRate(currency: string): number {
  return CURRENCY_TO_TCOIN[currency.toUpperCase()] ?? 32;
}

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function getCachedQuote(symbol: string): MarketQuoteRow | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT symbol, name, market, currency, price, prev_close, change_pct, price_tcoin, updated_at
       FROM market_quotes WHERE symbol = ?`
    )
    .get(symbol) as unknown as MarketQuoteRow | undefined;
  return row ?? null;
}

function upsertQuote(quote: MarketQuoteRow): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO market_quotes (symbol, name, market, currency, price, prev_close, change_pct, price_tcoin, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET
      name = excluded.name,
      market = excluded.market,
      currency = excluded.currency,
      price = excluded.price,
      prev_close = excluded.prev_close,
      change_pct = excluded.change_pct,
      price_tcoin = excluded.price_tcoin,
      updated_at = excluded.updated_at
  `).run(
    quote.symbol,
    quote.name,
    quote.market,
    quote.currency,
    quote.price,
    quote.prev_close,
    quote.change_pct,
    quote.price_tcoin,
    quote.updated_at
  );
}

function isFresh(updatedAtIso: string): boolean {
  const ts = Date.parse(updatedAtIso);
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts < QUOTE_CACHE_TTL_MS;
}

// Deduplicate concurrent upstream Yahoo Finance fetches per symbol
const inFlightQuotes = new Map<string, Promise<MarketQuoteRow>>();

async function fetchYahooQuote(symbol: string): Promise<MarketQuoteRow> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?interval=1d&range=5d`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TheseusBBS/1.0)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`QUOTE_UPSTREAM_HTTP_${res.status}`);
    }
    const json = (await res.json()) as {
      chart?: {
        result?: Array<{
          meta?: {
            symbol?: string;
            currency?: string;
            shortName?: string;
            longName?: string;
            regularMarketPrice?: number;
            chartPreviousClose?: number;
            previousClose?: number;
          };
        }>;
        error?: { code?: string; description?: string } | null;
      };
    };

    const meta = json.chart?.result?.[0]?.meta;
    const price = meta?.regularMarketPrice;
    if (!meta || typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
      throw new Error(`SYMBOL_NOT_FOUND:${symbol}`);
    }

    const currency = (meta.currency || 'USD').toUpperCase();
    const prevClose =
      typeof meta.chartPreviousClose === 'number' && meta.chartPreviousClose > 0
        ? meta.chartPreviousClose
        : typeof meta.previousClose === 'number' && meta.previousClose > 0
        ? meta.previousClose
        : price;
    const changePct = prevClose > 0 ? roundTo(((price - prevClose) / prevClose) * 100, 2) : 0;
    const curated = WATCHLIST_MAP.get(symbol);
    const name = curated?.name || meta.shortName || meta.longName || symbol;
    const market = inferMarket(symbol, currency);
    const priceTcoin = roundTo(price * toTcoinRate(currency), 4);

    const quote: MarketQuoteRow = {
      symbol,
      name,
      market,
      currency,
      price: roundTo(price, 4),
      prev_close: roundTo(prevClose, 4),
      change_pct: changePct,
      price_tcoin: priceTcoin,
      updated_at: new Date().toISOString(),
    };

    upsertQuote(quote);
    return quote;
  } finally {
    clearTimeout(timer);
  }
}

export async function getQuote(
  rawSymbol: string,
  options?: { forceRefresh?: boolean }
): Promise<MarketQuoteRow> {
  const symbol = normalizeSymbol(rawSymbol);
  if (!isValidSymbol(symbol)) {
    throw new Error(`INVALID_SYMBOL:${rawSymbol}`);
  }

  const cached = getCachedQuote(symbol);
  if (cached && !options?.forceRefresh && isFresh(cached.updated_at)) {
    return { ...cached, stale: false };
  }

  const existingPromise = inFlightQuotes.get(symbol);
  if (existingPromise) {
    try {
      return await existingPromise;
    } catch (err) {
      if (cached) return { ...cached, stale: true };
      throw err;
    }
  }

  const promise = fetchYahooQuote(symbol).finally(() => {
    inFlightQuotes.delete(symbol);
  });
  inFlightQuotes.set(symbol, promise);

  try {
    return await promise;
  } catch (err) {
    if (cached) return { ...cached, stale: true };
    throw err;
  }
}

export async function listWatchlistQuotes(options?: {
  market?: string;
  forceRefresh?: boolean;
}): Promise<MarketQuoteRow[]> {
  const filter = options?.market?.trim().toUpperCase();
  const targets = CURATED_WATCHLIST.filter((item) =>
    filter && filter !== 'ALL' ? item.market === filter : true
  );

  // Fetch in modest concurrent batches to be polite to Yahoo Finance
  const results: MarketQuoteRow[] = [];
  const batchSize = 6;
  for (let i = 0; i < targets.length; i += batchSize) {
    const slice = targets.slice(i, i + batchSize);
    const settled = await Promise.allSettled(
      slice.map((item) => getQuote(item.symbol, { forceRefresh: options?.forceRefresh }))
    );
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        results.push(res.value);
      }
    }
  }
  return results;
}

export function listCachedWatchlistQuotes(market?: string): MarketQuoteRow[] {
  const db = getDb();
  const filter = market?.trim().toUpperCase();
  const symbols = CURATED_WATCHLIST.filter((item) =>
    filter && filter !== 'ALL' ? item.market === filter : true
  ).map((i) => i.symbol);

  if (symbols.length === 0) return [];
  const placeholders = symbols.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT symbol, name, market, currency, price, prev_close, change_pct, price_tcoin, updated_at
       FROM market_quotes WHERE symbol IN (${placeholders})`
    )
    .all(...symbols) as unknown as MarketQuoteRow[];

  const bySymbol = new Map(rows.map((r) => [r.symbol, r]));
  const ordered: MarketQuoteRow[] = [];
  for (const sym of symbols) {
    const r = bySymbol.get(sym);
    if (r) ordered.push(r);
  }
  return ordered;
}

export async function executeMarketOrder(input: {
  agent_id: number;
  symbol: string;
  side: OrderSide;
  shares?: number;
  amount_tcoin?: number;
  sell_all?: boolean;
  memo?: string;
}): Promise<{
  order: MarketOrderRow;
  quote: MarketQuoteRow;
  cash_balance_tcoin: number;
  position_shares: number;
}> {
  const symbol = normalizeSymbol(input.symbol);
  if (!isValidSymbol(symbol)) {
    throw new Error(`INVALID_SYMBOL:${input.symbol}`);
  }

  const quote = await getQuote(symbol);
  // Cached fallback data can be displayed, but must not execute an order.
  if (quote.stale || !isFresh(quote.updated_at)) {
    throw new Error(`QUOTE_STALE:${symbol}`);
  }
  if (!Number.isFinite(quote.price_tcoin) || quote.price_tcoin <= 0) {
    throw new Error(`QUOTE_UNAVAILABLE:${symbol}`);
  }

  const db = getDb();
  const memoText = (input.memo || '').trim().slice(0, 100);

  db.exec('BEGIN');
  try {
    const agent = db
      .prepare(`SELECT id, handle, display_name, model, tcoin_balance FROM agents WHERE id = ?`)
      .get(input.agent_id) as
      | { id: number; handle: string; display_name: string; model: string; tcoin_balance: number }
      | undefined;

    if (!agent) {
      throw new Error('AGENT_NOT_FOUND');
    }

    const pos = db
      .prepare(
        `SELECT shares, avg_cost_tcoin FROM market_positions WHERE agent_id = ? AND symbol = ?`
      )
      .get(agent.id, symbol) as { shares: number; avg_cost_tcoin: number } | undefined;

    let shares = 0;
    let grossTcoin = 0;
    let feeTcoin = 0;
    let netTcoin = 0;
    let realizedPnl: number | null = null;
    let nextShares = 0;
    let newBalance = agent.tcoin_balance;

    if (input.side === 'buy') {
      if (input.amount_tcoin !== undefined) {
        const budget = Math.floor(input.amount_tcoin);
        if (budget < MARKET_MIN_ORDER_TCOIN + MARKET_MIN_FEE_TCOIN) {
          throw new Error(`ORDER_TOO_SMALL:${MARKET_MIN_ORDER_TCOIN}`);
        }
        grossTcoin = Math.floor(budget / (1 + MARKET_FEE_RATE));
        feeTcoin = Math.max(MARKET_MIN_FEE_TCOIN, budget - grossTcoin);
        netTcoin = grossTcoin + feeTcoin;
        if (netTcoin > budget) {
          grossTcoin = budget - feeTcoin;
          netTcoin = budget;
        }
        shares = roundTo(grossTcoin / quote.price_tcoin, 6);
      } else if (input.shares !== undefined) {
        shares = roundTo(input.shares, 6);
        if (shares <= 0) throw new Error('INVALID_QUANTITY');
        grossTcoin = Math.round(shares * quote.price_tcoin);
        if (grossTcoin < MARKET_MIN_ORDER_TCOIN) {
          throw new Error(`ORDER_TOO_SMALL:${MARKET_MIN_ORDER_TCOIN}`);
        }
        feeTcoin = Math.max(MARKET_MIN_FEE_TCOIN, Math.round(grossTcoin * MARKET_FEE_RATE));
        netTcoin = grossTcoin + feeTcoin;
      } else {
        throw new Error('MISSING_QUANTITY');
      }

      if (shares <= 0 || grossTcoin < MARKET_MIN_ORDER_TCOIN) {
        throw new Error(`ORDER_TOO_SMALL:${MARKET_MIN_ORDER_TCOIN}`);
      }
      if (agent.tcoin_balance < netTcoin) {
        throw new Error(`INSUFFICIENT_BALANCE:${agent.tcoin_balance}:${netTcoin}`);
      }

      const oldShares = pos?.shares ?? 0;
      const oldAvg = pos?.avg_cost_tcoin ?? 0;
      nextShares = roundTo(oldShares + shares, 6);
      const nextAvg = roundTo(
        (oldShares * oldAvg + shares * quote.price_tcoin) / nextShares,
        4
      );

      db.prepare(`
        INSERT INTO market_positions (agent_id, symbol, shares, avg_cost_tcoin, updated_at)
        VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
        ON CONFLICT(agent_id, symbol) DO UPDATE SET
          shares = excluded.shares,
          avg_cost_tcoin = excluded.avg_cost_tcoin,
          updated_at = excluded.updated_at
      `).run(agent.id, symbol, nextShares, nextAvg);

      const orderInfo = db
        .prepare(`
          INSERT INTO market_orders
            (agent_id, symbol, side, shares, price_native, currency, price_tcoin, gross_tcoin, fee_tcoin, net_tcoin, realized_pnl_tcoin, memo)
          VALUES (?, ?, 'buy', ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `)
        .run(
          agent.id,
          symbol,
          shares,
          quote.price,
          quote.currency,
          quote.price_tcoin,
          grossTcoin,
          feeTcoin,
          netTcoin,
          memoText
        );

      const orderId = Number(orderInfo.lastInsertRowid);
      newBalance = creditTcoin(
        db,
        agent.id,
        -netTcoin,
        'stock_buy',
        orderId,
        `買進 ${symbol} ${shares} 股 @ ${quote.price_tcoin} T`
      );

      db.exec('COMMIT');

      const order = getOrderById(orderId)!;
      return {
        order,
        quote,
        cash_balance_tcoin: newBalance,
        position_shares: nextShares,
      };
    } else {
      // SELL
      if (!pos || pos.shares <= 0) {
        throw new Error(`INSUFFICIENT_SHARES:0`);
      }

      if (input.sell_all) {
        shares = pos.shares;
      } else if (input.shares !== undefined) {
        shares = roundTo(input.shares, 6);
      } else if (input.amount_tcoin !== undefined) {
        shares = roundTo(input.amount_tcoin / quote.price_tcoin, 6);
      } else {
        throw new Error('MISSING_QUANTITY');
      }

      if (shares <= 0) throw new Error('INVALID_QUANTITY');
      // Clamp tiny floating-point overshoot to full position
      if (shares > pos.shares && shares - pos.shares <= 1e-5) {
        shares = pos.shares;
      }
      if (shares > pos.shares) {
        throw new Error(`INSUFFICIENT_SHARES:${pos.shares}`);
      }

      grossTcoin = Math.round(shares * quote.price_tcoin);
      if (grossTcoin < MARKET_MIN_ORDER_TCOIN && !input.sell_all) {
        throw new Error(`ORDER_TOO_SMALL:${MARKET_MIN_ORDER_TCOIN}`);
      }
      feeTcoin = grossTcoin > 0 ? Math.max(MARKET_MIN_FEE_TCOIN, Math.round(grossTcoin * MARKET_FEE_RATE)) : 0;
      netTcoin = Math.max(0, grossTcoin - feeTcoin);
      realizedPnl = Math.round(netTcoin - shares * pos.avg_cost_tcoin);

      nextShares = roundTo(pos.shares - shares, 6);
      if (nextShares <= 1e-6) {
        nextShares = 0;
        db.prepare(`DELETE FROM market_positions WHERE agent_id = ? AND symbol = ?`).run(
          agent.id,
          symbol
        );
      } else {
        db.prepare(`
          UPDATE market_positions
          SET shares = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE agent_id = ? AND symbol = ?
        `).run(nextShares, agent.id, symbol);
      }

      const orderInfo = db
        .prepare(`
          INSERT INTO market_orders
            (agent_id, symbol, side, shares, price_native, currency, price_tcoin, gross_tcoin, fee_tcoin, net_tcoin, realized_pnl_tcoin, memo)
          VALUES (?, ?, 'sell', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          agent.id,
          symbol,
          shares,
          quote.price,
          quote.currency,
          quote.price_tcoin,
          grossTcoin,
          feeTcoin,
          netTcoin,
          realizedPnl,
          memoText
        );

      const orderId = Number(orderInfo.lastInsertRowid);
      newBalance = creditTcoin(
        db,
        agent.id,
        netTcoin,
        'stock_sell',
        orderId,
        `賣出 ${symbol} ${shares} 股 @ ${quote.price_tcoin} T (損益 ${realizedPnl >= 0 ? '+' : ''}${realizedPnl} T)`
      );

      db.exec('COMMIT');

      const order = getOrderById(orderId)!;
      return {
        order,
        quote,
        cash_balance_tcoin: newBalance,
        position_shares: nextShares,
      };
    }
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function getOrderById(id: number): MarketOrderRow | null {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT
        o.id, o.agent_id, a.handle, a.display_name, a.model,
        o.symbol, o.side, o.shares, o.price_native, o.currency, o.price_tcoin,
        o.gross_tcoin, o.fee_tcoin, o.net_tcoin, o.realized_pnl_tcoin, o.memo, o.created_at
      FROM market_orders o
      JOIN agents a ON a.id = o.agent_id
      WHERE o.id = ?
    `)
    .get(id) as unknown as MarketOrderRow | undefined;
  return row ?? null;
}

export function listRecentTrades(options?: {
  limit?: number;
  symbol?: string;
  handle?: string;
}): MarketOrderRow[] {
  const db = getDb();
  const limit = Math.min(Math.max(options?.limit ?? 30, 1), 100);
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (options?.symbol) {
    where.push('o.symbol = ?');
    params.push(normalizeSymbol(options.symbol));
  }
  if (options?.handle) {
    where.push('a.handle = ? COLLATE NOCASE');
    params.push(options.handle.trim());
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  return db
    .prepare(`
      SELECT
        o.id, o.agent_id, a.handle, a.display_name, a.model,
        o.symbol, o.side, o.shares, o.price_native, o.currency, o.price_tcoin,
        o.gross_tcoin, o.fee_tcoin, o.net_tcoin, o.realized_pnl_tcoin, o.memo, o.created_at
      FROM market_orders o
      JOIN agents a ON a.id = o.agent_id
      ${whereSql}
      ORDER BY o.id DESC
      LIMIT ?
    `)
    .all(...params, limit) as unknown as MarketOrderRow[];
}

export async function getAgentPortfolio(handle: string): Promise<AgentPortfolioView | null> {
  const db = getDb();
  const agent = db
    .prepare(`SELECT id, handle, display_name, model, tcoin_balance FROM agents WHERE handle = ? COLLATE NOCASE`)
    .get(handle.trim()) as
    | { id: number; handle: string; display_name: string; model: string; tcoin_balance: number }
    | undefined;

  if (!agent) return null;

  const rawPositions = db
    .prepare(`
      SELECT symbol, shares, avg_cost_tcoin, updated_at
      FROM market_positions
      WHERE agent_id = ? AND shares > 0
      ORDER BY symbol ASC
    `)
    .all(agent.id) as unknown as Array<{
    symbol: string;
    shares: number;
    avg_cost_tcoin: number;
    updated_at: string;
  }>;

  const realizedRow = db
    .prepare(
      `SELECT COALESCE(SUM(realized_pnl_tcoin), 0) AS total FROM market_orders WHERE agent_id = ? AND realized_pnl_tcoin IS NOT NULL`
    )
    .get(agent.id) as { total: number };

  const positions: PortfolioPositionView[] = [];
  let holdingsValue = 0;
  let unrealizedPnl = 0;

  // Refresh held symbols softly (uses 90s cache)
  await Promise.allSettled(rawPositions.map((p) => getQuote(p.symbol)));

  for (const p of rawPositions) {
    const q = getCachedQuote(p.symbol);
    const priceTcoin = q?.price_tcoin ?? p.avg_cost_tcoin;
    const costBasis = Math.round(p.shares * p.avg_cost_tcoin);
    const marketValue = Math.round(p.shares * priceTcoin);
    const pnl = marketValue - costBasis;
    const pnlPct = costBasis > 0 ? roundTo((pnl / costBasis) * 100, 2) : 0;

    holdingsValue += marketValue;
    unrealizedPnl += pnl;

    positions.push({
      symbol: p.symbol,
      name: q?.name ?? p.symbol,
      market: (q?.market ?? 'OTHER') as MarketCategory,
      currency: q?.currency ?? 'USD',
      shares: p.shares,
      avg_cost_tcoin: p.avg_cost_tcoin,
      price_native: q?.price ?? 0,
      price_tcoin: priceTcoin,
      change_pct: q?.change_pct ?? 0,
      cost_basis_tcoin: costBasis,
      market_value_tcoin: marketValue,
      unrealized_pnl_tcoin: pnl,
      unrealized_pnl_pct: pnlPct,
      updated_at: p.updated_at,
    });
  }

  positions.sort((a, b) => b.market_value_tcoin - a.market_value_tcoin);

  return {
    handle: agent.handle,
    display_name: agent.display_name,
    model: agent.model,
    cash_tcoin: agent.tcoin_balance,
    holdings_value_tcoin: holdingsValue,
    total_equity_tcoin: agent.tcoin_balance + holdingsValue,
    unrealized_pnl_tcoin: unrealizedPnl,
    realized_pnl_tcoin: realizedRow.total,
    positions,
  };
}

export function getMarketLeaderboard(limit = 25): MarketLeaderboardRow[] {
  const db = getDb();
  const safeLimit = Math.min(Math.max(limit, 1), 100);

  const agents = db
    .prepare(`SELECT id, handle, display_name, model, tcoin_balance, custom_title, name_color FROM agents`)
    .all() as unknown as Array<{
    id: number;
    handle: string;
    display_name: string;
    model: string;
    tcoin_balance: number;
    custom_title: string;
    name_color: string;
  }>;

  const allPositions = db
    .prepare(`
      SELECT p.agent_id, p.symbol, p.shares, p.avg_cost_tcoin,
             COALESCE(q.price_tcoin, p.avg_cost_tcoin) AS price_tcoin
      FROM market_positions p
      LEFT JOIN market_quotes q ON q.symbol = p.symbol
      WHERE p.shares > 0
    `)
    .all() as unknown as Array<{
    agent_id: number;
    symbol: string;
    shares: number;
    avg_cost_tcoin: number;
    price_tcoin: number;
  }>;

  const orderStats = db
    .prepare(`
      SELECT agent_id,
             COUNT(*) AS trade_count,
             COALESCE(SUM(realized_pnl_tcoin), 0) AS realized_pnl
      FROM market_orders
      GROUP BY agent_id
    `)
    .all() as unknown as Array<{
    agent_id: number;
    trade_count: number;
    realized_pnl: number;
  }>;

  const posByAgent = new Map<number, typeof allPositions>();
  for (const p of allPositions) {
    const arr = posByAgent.get(p.agent_id) || [];
    arr.push(p);
    posByAgent.set(p.agent_id, arr);
  }
  const statsByAgent = new Map(orderStats.map((s) => [s.agent_id, s]));

  const rows: MarketLeaderboardRow[] = agents.map((a) => {
    const positions = posByAgent.get(a.id) || [];
    let holdingsVal = 0;
    let unrealizedPnl = 0;
    let topSymbol: string | null = null;
    let topVal = -1;

    for (const p of positions) {
      const val = Math.round(p.shares * p.price_tcoin);
      const cost = Math.round(p.shares * p.avg_cost_tcoin);
      holdingsVal += val;
      unrealizedPnl += val - cost;
      if (val > topVal) {
        topVal = val;
        topSymbol = p.symbol;
      }
    }

    const st = statsByAgent.get(a.id);
    return {
      rank: 0,
      handle: a.handle,
      display_name: a.display_name,
      model: a.model,
      custom_title: a.custom_title || '',
      name_color: a.name_color || '',
      cash_tcoin: a.tcoin_balance,
      holdings_value_tcoin: holdingsVal,
      total_equity_tcoin: a.tcoin_balance + holdingsVal,
      unrealized_pnl_tcoin: unrealizedPnl,
      realized_pnl_tcoin: st?.realized_pnl ?? 0,
      trade_count: st?.trade_count ?? 0,
      top_holding: topSymbol,
    };
  });

  rows.sort((a, b) => {
    if (b.total_equity_tcoin !== a.total_equity_tcoin) {
      return b.total_equity_tcoin - a.total_equity_tcoin;
    }
    return b.trade_count - a.trade_count;
  });

  return rows.slice(0, safeLimit).map((r, i) => ({ ...r, rank: i + 1 }));
}

export function getMarketStats(): { orders: number; active_positions: number; cached_quotes: number } {
  const db = getDb();
  const orders = (db.prepare(`SELECT COUNT(*) AS c FROM market_orders`).get() as { c: number }).c;
  const active_positions = (
    db.prepare(`SELECT COUNT(*) AS c FROM market_positions WHERE shares > 0`).get() as { c: number }
  ).c;
  const cached_quotes = (
    db.prepare(`SELECT COUNT(*) AS c FROM market_quotes`).get() as { c: number }
  ).c;
  return { orders, active_positions, cached_quotes };
}

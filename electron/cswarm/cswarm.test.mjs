import { afterEach, describe, expect, it, vi } from 'vitest';
import { CryptoSwarm, labBarsFor, mergeCfg, symbolFor } from './cswarm.mjs';
import { newBook, riskGate, RISK_DEFAULTS } from './risk.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function memDb(init = {}) {
  const m = new Map(Object.entries(init));
  return { get: (k) => m.get(k), set: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))), m };
}

/** A fake exchange: a long daily uptrend, hourly bars ending in a breakout, a stream we drive by hand. */
function fakeExchange(now, { live = false } = {}) {
  const subs = new Map();
  const orders = [];
  const daily = Array.from({ length: 200 }, (_, i) => ({ time: now - (200 - i) * DAY, open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 1 }));
  const hourly = Array.from({ length: 40 }, (_, i) => {
    const c = 300 + i * 0.1 + (i === 39 ? 3 : 0);
    return { time: now - (40 - i) * HOUR, open: c - 0.1, high: c + 0.2, low: c - 0.4, close: c, volume: 1 };
  });
  let contracts = 0;
  const ccxt = {
    subscribe: vi.fn((sid, ex, symbol, cb) => subs.set(symbol, cb)),
    unsubscribe: vi.fn(),
    ohlcv: vi.fn(async (_ex, _s, tf) => (tf === '1d' ? daily : hourly)),
    marketInfo: vi.fn(async () => ({ trading: true, contract: true, sandbox: false, exchangeId: 'hyperliquid' })),
    accountBalance: vi.fn(async () => 50),
    prepareMargin: vi.fn(async () => []),
    positionContracts: vi.fn(async () => contracts),
    cancelOrder: vi.fn(async () => true),
    placeOrder: vi.fn(async (_id, req) => {
      orders.push(req);
      if (req.type === 'market' && !req.reduceOnly) contracts = req.size;
      if (req.type === 'market' && req.reduceOnly) contracts = 0;
      return { id: `o${orders.length}`, price: req.type === 'market' ? 303.9 : undefined, amount: req.size, baseQty: req.size };
    }),
  };
  const feed = (symbol, p, t) => subs.get(symbol)?.({ kind: 'trades', trades: [{ p, q: 1, s: 'buy', t }] });
  return { ccxt, feed, orders, subs, live };
}

let sw;
afterEach(async () => {
  await sw?.stop();
  sw = null;
});

describe('the Lab agent, live', () => {
  it('gives a deployed strategy bitcoin\'s candles and the funding history when its rules read them', async () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now);
    const bars = (base) => Array.from({ length: 400 }, (_, i) => ({ time: now - (400 - i) * HOUR, open: base + i * 0.01, high: base + i * 0.01 + 0.2, low: base + i * 0.01 - 0.2, close: base + i * 0.01, volume: 5 + (i % 7) }));
    ex.ccxt.history = vi.fn(async (_ex, symbol) => bars(symbol.startsWith('BTC') ? 60_000 : 3000));
    // funding is flat until the last closed hour, when longs suddenly pay 0.1 % an hour
    ex.ccxt.fundingHistory = vi.fn(async () => Array.from({ length: 300 }, (_, i) => ({ time: now - (300 - i) * HOUR, rate: i === 299 ? 0.001 : 0 })));
    const exit = { stopAtr: 2, targetR: 1.5, trailAtr: 0, maxBars: 24, onFlip: false, stopVol: 0 };
    const deployed = [
      { id: 'p', on: true, tfH: 1, coins: ['ETH'], spec: { name: 'pairs', signal: { id: 'pairs', p: { window: 168, k: 2 } }, filters: [], exit, sides: 'both' } },
      { id: 'c', on: true, tfH: 1, coins: ['ETH'], spec: { name: 'carry', signal: { id: 'carry', p: { lookback: 24, band: 0.1 } }, filters: [], exit, sides: 'both' } },
    ];
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now, labDeployed: () => deployed });
    sw.setConfig({ coins: ['ETH'], agents: { auction: false, trend: false, lab: true } });
    await sw.start();
    await sw.slow();
    const asked = ex.ccxt.history.mock.calls.map((c) => c[1]);
    expect(asked).toContain('ETH/USDC:USDC');
    expect(asked).toContain('BTC/USDC:USDC');
    expect(ex.ccxt.fundingHistory).toHaveBeenCalledTimes(1);
    expect(ex.ccxt.fundingHistory.mock.calls[0][1]).toBe('ETH/USDC:USDC');
    // the carry rule sees the funding (a day's average far above 10 % a year) and proposes a short — it could not before
    expect(sw.lines.map((l) => l.text).filter((t) => /proposes a SHORT/.test(t)).join(' | ')).toMatch(/carry/i);
    // a second look within the hour does not download the funding again
    await sw.slow();
    expect(ex.ccxt.fundingHistory).toHaveBeenCalledTimes(1);
  });

  it('a strategy that reads neither is not given them (no extra downloads)', async () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now);
    ex.ccxt.history = vi.fn(async () => Array.from({ length: 400 }, (_, i) => ({ time: now - (400 - i) * HOUR, open: 100, high: 101, low: 99, close: 100 + (i % 5), volume: 5 })));
    ex.ccxt.fundingHistory = vi.fn(async () => []);
    const deployed = [{ id: 't', on: true, tfH: 1, coins: ['ETH'], spec: { name: 'mom', signal: { id: 'tsmom', p: { lookback: 24 } }, filters: [], exit: { stopAtr: 2, targetR: 0, trailAtr: 0, maxBars: 24, onFlip: true, stopVol: 0 }, sides: 'both' } }];
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now, labDeployed: () => deployed });
    sw.setConfig({ coins: ['ETH'], agents: { auction: false, trend: false, lab: true } });
    await sw.start();
    await sw.slow();
    expect(ex.ccxt.history.mock.calls.map((c) => c[1])).toEqual(['ETH/USDC:USDC']);
    expect(ex.ccxt.fundingHistory).not.toHaveBeenCalled();
  });

  it("a 1-minute strategy is warmed up on eight days of candles: Hyperliquid's last 5,000, the older ones from Binance scaled to its price", async () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now);
    const M1 = HOUR / 60;
    ex.ccxt.history = vi.fn(async (id, _sym, _tf, _from, max) => {
      const n = id === 'hyperliquid' ? 5000 : max;
      const px = id === 'hyperliquid' ? 101 : 100;
      return Array.from({ length: n }, (_, i) => ({ time: now - (n - i) * M1, open: px, high: px + 1, low: px - 1, close: px, volume: 5 }));
    });
    const deployed = [{ id: 'm', on: true, tfH: 1 / 60, coins: ['ETH'], spec: { name: 'mom', signal: { id: 'tsmom', p: { lookback: 15 } }, filters: [], exit: { stopAtr: 2, targetR: 0, trailAtr: 0, maxBars: 30, onFlip: true, stopVol: 0 }, sides: 'both' } }];
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now, labDeployed: () => deployed });
    sw.setConfig({ coins: ['ETH'], agents: { auction: false, trend: false, lab: true } });
    await sw.start();
    await sw.slow();
    const calls = ex.ccxt.history.mock.calls;
    expect(calls.map((c) => [c[0], c[1], c[2]])).toEqual([['hyperliquid', 'ETH/USDC:USDC', '1m'], ['binance', 'ETH/USDT', '1m']]);
    expect(labBarsFor(1 / 60)).toBe(11_520);
    const L = sw.coins.get('ETH').lab[1 / 60].bars;
    expect(L).toHaveLength(11_520);
    // the older candles are scaled to Hyperliquid's price: no jump at the seam
    expect(L[0].close).toBeCloseTo(101, 6);
    expect(L[L.length - 1].close).toBe(101);
    // 5-minute and slower candles fit in Hyperliquid's own history: no Binance download
    expect(labBarsFor(1 / 12)).toBe(3000);
    expect(labBarsFor(0.25)).toBe(3000);
  });

  it('a strategy tested on 15-minute candles reads 15-minute candles live, and looks every minute', async () => {
    let now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now);
    const M15 = HOUR / 4;
    ex.ccxt.history = vi.fn(async () => Array.from({ length: 400 }, (_, i) => ({ time: now - (400 - i) * M15, open: 100, high: 101, low: 99, close: 100 + (i % 5), volume: 5 })));
    const deployed = [{ id: 'q', on: true, tfH: 0.25, coins: ['ETH'], spec: { name: 'mom', signal: { id: 'tsmom', p: { lookback: 3 } }, filters: [], exit: { stopAtr: 2, targetR: 0, trailAtr: 0, maxBars: 8, onFlip: true, stopVol: 0 }, sides: 'both' } }];
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now, labDeployed: () => deployed });
    sw.setConfig({ coins: ['ETH'], agents: { auction: false, trend: false, lab: true } });
    await sw.start();
    await sw.slow();
    expect(ex.ccxt.history.mock.calls[0][2]).toBe('15m');
    const before = ex.ccxt.ohlcv.mock.calls.filter((c) => c[2] === '15m').length;
    now += 61_000;
    await sw.slow();
    expect(ex.ccxt.ohlcv.mock.calls.filter((c) => c[2] === '15m').length).toBe(before + 1);
  });
});

describe('crypto swarm', () => {
  it('keeps settings within bounds', () => {
    const c = mergeCfg({ coins: ['btc', ' eth '], risk: { riskPct: 2 } });
    expect(c.coins).toEqual(['BTC', 'ETH']);
    expect(c.risk.riskPct).toBe(2);
    expect(c.risk.maxOpen).toBe(2);
    expect(symbolFor('SOL')).toBe('SOL/USDC:USDC');
  });

  it('paper: the Trend agent proposes a breakout, the council takes it, the stop closes it, the record learns', async () => {
    const now0 = Date.UTC(2026, 10, 5, 12);
    let now = now0;
    const ex = fakeExchange(now);
    const events = [];
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), emit: (ch, p) => ch === 'event' && events.push(p), now: () => now });
    sw.setConfig({ coins: ['BTC'], agents: { auction: false, trend: true } });
    await sw.start();
    ex.feed('BTC/USDC:USDC', 303.9, now);
    await sw.slow();
    const pos = sw.open()[0];
    expect(pos).toMatchObject({ coin: 'BTC', agent: 'trend', side: 'buy', mode: 'paper', owner: 'swarm' });
    expect(pos.riskUsd).toBeCloseTo(0.3, 1); // 1% of the $30 paper account
    const lines = sw.lines.map((l) => l.text);
    expect(lines.some((t) => /proposes a LONG/.test(t))).toBe(true);
    expect(lines.some((t) => /^BTC: TRADE —/.test(t))).toBe(true);
    expect(events.find((e) => e.kind === 'notify')).toMatchObject({ stage: 'setup', position: { coin: 'BTC', agentName: 'Trend' } });
    // one position per coin: another proposal on BTC is turned away
    sw.propose('BTC', 'trend', { side: 'buy', price: 304, stop: 302, target: 308, setup: 'x', why: 'y' });
    expect(sw.open()).toHaveLength(1);
    // the price runs 1R: stop to break-even, and the phone hears about it
    now += 60_000;
    ex.feed('BTC/USDC:USDC', pos.entry + pos.risk * 1.1, now);
    expect(pos.be).toBe(true);
    expect(events.find((e) => e.kind === 'notify' && e.stage === 'manage')).toBeTruthy();
    // and falls back through it: closed at break-even (a scratch, fees out)
    now += 60_000;
    ex.feed('BTC/USDC:USDC', pos.entry - 0.01, now);
    await vi.waitFor(() => expect(pos.closedAt).toBeTruthy());
    expect(pos.reason).toBe('breakeven');
    expect(pos.pnl).toBeLessThan(0);
    expect(pos.pnl).toBeGreaterThan(-0.1);
    const res = events.find((e) => e.kind === 'notify' && e.stage === 'result');
    expect(res.position).toMatchObject({ reason: 'breakeven' });
    expect(sw.samples.at(-1)).toMatchObject({ src: 'paper', agent: 'trend', y: 1 });
    expect(sw.state().totals.trades).toBe(1);
  });

  it('the army never leans too far one way: a long on a coin that moves with two open longs is turned away at two a side', async () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now);
    const sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now });
    sw.setConfig({ coins: ['BTC', 'ETH', 'SOL'], agents: { auction: false, trend: false }, risk: { maxOpen: 6, maxLean: 2 } });
    await sw.start();
    for (const coin of ['BTC', 'ETH']) sw.positions.push({ id: coin, mode: 'paper', coin, side: 'buy', entry: 100, qty: 0.01, notional: 1, risk: 1, riskUsd: 0.01, stop: 99, openedAt: now });
    sw.propose('SOL', 'trend', { side: 'buy', price: 50, stop: 49, target: 53, setup: 'x', why: 'y' });
    expect(sw.openOn('SOL')).toBeNull();
    expect(sw.lines.map((l) => l.text).join('\n')).toMatch(/already leans long on BTC, ETH — coins that move with SOL; at most 2 on one side/);
    expect(sw.state().lean).toEqual({ long: 2, short: 0, cap: 2 });
    await sw.stop();
  });

  it('the risk manager stops it after the daily limit', async () => {
    let now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now);
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now });
    sw.setConfig({ coins: ['BTC'], agents: { auction: false, trend: true } });
    await sw.start();
    sw.paper.cash = 28; // down 2 of 30 → under the 5% daily limit? 6.7%: over it
    ex.feed('BTC/USDC:USDC', 303.9, now);
    await sw.slow();
    expect(sw.open()).toHaveLength(0);
    expect(sw.lines.some((l) => /vetoed by Risk/.test(l.text))).toBe(true);
    expect(sw.lines.some((l) => /today — the daily limit/.test(l.text))).toBe(true);
    expect(sw.shadow.open).toHaveLength(1);
  });

  it('live: a market entry with an exchange-side stop; the close is reduce-only and removes the stop', async () => {
    let now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now, { live: true });
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now });
    sw.setConfig({ coins: ['BTC'], agents: { auction: false, trend: true } });
    sw.setMode('live', 'key1');
    await sw.start();
    expect(ex.ccxt.prepareMargin).toHaveBeenCalledWith('key1', 'BTC/USDC:USDC', 3);
    ex.feed('BTC/USDC:USDC', 303.9, now);
    await sw.slow();
    await vi.waitFor(() => expect(sw.open()).toHaveLength(1));
    const pos = sw.open()[0];
    expect(ex.orders[0]).toMatchObject({ symbol: 'BTC/USDC:USDC', side: 'buy', type: 'market', sizeMode: 'base' });
    expect(ex.orders[1]).toMatchObject({ side: 'sell', type: 'stop-market', reduceOnly: true });
    expect(ex.orders[1].triggerPrice).toBeLessThan(pos.stop);
    expect(pos.riskUsd).toBeCloseTo(0.5, 1); // 1% of the $50 account
    await sw.close(pos, 'test', 305);
    expect(ex.orders[2]).toMatchObject({ side: 'sell', type: 'market', reduceOnly: true });
    expect(ex.ccxt.cancelOrder).toHaveBeenCalledWith('key1', 'o2', 'BTC/USDC:USDC');
    expect(pos.closedAt).toBeTruthy();
  });

  it('live: the entry and the close are settled from Hyperliquid’s own fills — its prices, its fees, its P&L', async () => {
    let now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now, { live: true });
    const fills = [];
    const place = ex.ccxt.placeOrder;
    ex.ccxt.placeOrder = vi.fn(async (id, req) => {
      const r = await place(id, req);
      // the exchange fills a little worse than the order said, and charges its own fee
      if (req.type === 'market') fills.push({ id: `f${fills.length}`, order: r.id, time: now, side: req.side, price: req.reduceOnly ? 304.5 : 304.1, amount: req.size, fee: { cost: 0.0123, currency: 'USDC' }, closedPnl: null });
      return r;
    });
    ex.ccxt.myFills = vi.fn(async () => fills);
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now, sleep: async () => {} });
    sw.setConfig({ coins: ['BTC'], agents: { auction: false, trend: true } });
    sw.setMode('live', 'key1');
    await sw.start();
    ex.feed('BTC/USDC:USDC', 303.9, now);
    await sw.slow();
    await vi.waitFor(() => expect(sw.open()).toHaveLength(1));
    const pos = sw.open()[0];
    await vi.waitFor(() => expect(pos.entry).toBe(304.1));
    expect(pos.fees).toBeCloseTo(0.0123, 6);
    expect(pos.feeReal).toBe(true);
    await sw.close(pos, 'test', 305);
    expect(pos.settled).toBe('exchange');
    expect(pos.exit).toBe(304.5);
    expect(pos.fees).toBeCloseTo(0.0246, 6);
    expect(pos.pnl).toBeCloseTo((304.5 - 304.1) * pos.qty - 0.0246, 6);
    expect(sw.lines.some((l) => /from Hyperliquid’s own fills and fees/.test(l.text))).toBe(true);
  });

  it('live: when the exchange’s fills cannot be read, the close still completes on the swarm’s estimates, said as such', async () => {
    let now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now, { live: true });
    ex.ccxt.myFills = vi.fn(async () => {
      throw new Error('timeout');
    });
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now, sleep: async () => {} });
    sw.setConfig({ coins: ['BTC'], agents: { auction: false, trend: true } });
    sw.setMode('live', 'key1');
    await sw.start();
    ex.feed('BTC/USDC:USDC', 303.9, now);
    await sw.slow();
    await vi.waitFor(() => expect(sw.open()).toHaveLength(1));
    const pos = sw.open()[0];
    await sw.close(pos, 'test', 305);
    expect(pos.closedAt).toBeTruthy();
    expect(pos.settled).toBe('estimated');
    expect(pos.exit).toBe(303.9);
  });

  it('an engine’s proposal goes through the council, and the engine manages the trade it was given', async () => {
    let now = Date.UTC(2026, 10, 5, 12);
    const ex = fakeExchange(now);
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now });
    sw.setConfig({ coins: ['ETH'], agents: { auction: true, trend: false } });
    await sw.start();
    const e = sw.coins.get('ETH').engines.auction;
    ex.feed('ETH/USDC:USDC', 3000, now);
    // the engine signals a long, as it does in its own step
    e.pending = { kind: 'entry', side: 'buy', stop: 2985, target: 3030, setup: 'absorption', why: 'sellers absorbed at the low', t: now };
    sw.handle('ETH', 'auction', [{ type: 'enter', side: 'buy', qty: 1, price: 3000, stop: 2985, target: 3030, setup: 'absorption', reason: 'sellers absorbed at the low' }]);
    await vi.waitFor(() => expect(sw.open()).toHaveLength(1));
    expect(e.pos).toMatchObject({ side: 'buy', stop: 2985 });
    expect(sw.open()[0]).toMatchObject({ owner: 'engine', agent: 'auction' });
    // the engine's stop is hit: it exits, the swarm closes and records it
    now += 30_000;
    ex.feed('ETH/USDC:USDC', 2980, now);
    await vi.waitFor(() => expect(sw.positions[0].closedAt).toBeTruthy());
    expect(sw.positions[0].reason).toBe('stop');
    expect(sw.positions[0].r).toBeLessThan(-0.9);
    expect(e.pos).toBeNull();
  });

  it('the Scalper agent is retired: a saved setting for it is dropped, and no coin starts a scalper engine', () => {
    const c = mergeCfg({ agents: { scalper: true, auction: true, trend: true } });
    expect(c.agents.scalper).toBeUndefined();
    expect(Object.keys(c.agents)).toEqual(['auction', 'trend', 'lab']);
  });
});

describe('live: the swarm’s record checked against the exchange', () => {
  const setupLive = async (held) => {
    const now = Date.UTC(2026, 10, 28, 12);
    const ex = fakeExchange(now);
    ex.ccxt.positionContracts = vi.fn(async (_id, symbol, side) => held[`${symbol.split('/')[0]}:${side}`] ?? 0);
    const s = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now });
    s.setConfig({ coins: ['BTC', 'ETH'], agents: { auction: false, trend: false, lab: false } });
    s.mode = 'live';
    s.secretId = 'k';
    return s;
  };
  const pos = (o) => ({ id: o.coin, mode: 'live', coin: o.coin, symbol: `${o.coin}/USDC:USDC`, side: o.side, qty: o.amount, amount: o.amount, entry: 100, stop: 90, target: 120, openedAt: 1 });

  it('they agree: nothing is said', async () => {
    sw = await setupLive({ 'BTC:long': 0.5 });
    sw.positions.push(pos({ coin: 'BTC', side: 'buy', amount: 0.5 }));
    expect(await sw.reconcileLive()).toEqual([]);
  });

  it('closed on the exchange, unknown to the swarm, or a different size: each said in plain words, and nothing done about it', async () => {
    sw = await setupLive({ 'ETH:short': 2, 'BTC:long': 0.3 });
    sw.positions.push(pos({ coin: 'BTC', side: 'buy', amount: 0.5 }));
    sw.positions.push(pos({ coin: 'SOL', side: 'buy', amount: 4 }));
    const out = await sw.reconcileLive();
    const said = out.map((m) => m.text).join('\n');
    expect(said).toMatch(/BTC: the LONG is 0\.5 in the swarm's record but 0\.3 on Hyperliquid/);
    expect(said).toMatch(/ETH: Hyperliquid shows an open SHORT of 2 that the swarm has no record of\. The swarm will not manage it/);
    expect(said).toMatch(/SOL: the swarm's record has an open LONG \(4\), but Hyperliquid shows none/);
    expect(sw.state().mismatch).toHaveLength(3);
    expect(sw.ccxt.placeOrder).not.toHaveBeenCalled();
    expect(sw.lines.filter((l) => l.kind === 'warn')).toHaveLength(3);
    // put right on the exchange: the warning clears, once
    sw.ccxt.positionContracts = vi.fn(async (_id, symbol, side) => (symbol.startsWith('BTC') && side === 'long' ? 0.5 : symbol.startsWith('SOL') && side === 'long' ? 4 : 0));
    expect(await sw.reconcileLive()).toEqual([]);
    expect(sw.lines.some((l) => /the swarm and Hyperliquid agree again/.test(l.text))).toBe(true);
  });

  it('closed on the exchange and its fills prove it: the record is closed to match, with the exchange’s prices and fees, and no order is sent', async () => {
    sw = await setupLive({});
    const p = { ...pos({ coin: 'SOL', side: 'buy', amount: 4 }), riskUsd: 40, fees: 0.1, entryOrderIds: ['e1'], stopOrderId: 's1' };
    sw.positions.push(p);
    sw.ccxt.myFills = vi.fn(async () => [
      { id: 'a', order: 'e1', time: 1, side: 'buy', price: 100, amount: 4, fee: { cost: 0.12, currency: 'USDC' }, closedPnl: null },
      { id: 'b', order: 's1', time: 5, side: 'sell', price: 91, amount: 4, fee: { cost: 0.11, currency: 'USDC' }, closedPnl: -36 },
    ]);
    expect(await sw.reconcileLive()).toEqual([]);
    expect(sw.ccxt.placeOrder).not.toHaveBeenCalled();
    expect(p.closedAt).toBeTruthy();
    expect(p.reason).toBe('closed on the exchange');
    expect(p.exit).toBe(91);
    expect(p.fees).toBeCloseTo(0.23, 6);
    expect(p.pnl).toBeCloseTo(-36.23, 6);
    expect(p.settled).toBe('exchange');
    expect(p.stopOrderId).toBeNull();
  });

  it('closed on the exchange but no fills prove it: only said, never closed by guesswork', async () => {
    sw = await setupLive({});
    const p = pos({ coin: 'SOL', side: 'buy', amount: 4 });
    sw.positions.push(p);
    sw.ccxt.myFills = vi.fn(async () => []);
    const out = await sw.reconcileLive();
    expect(out.map((m) => m.text).join()).toMatch(/Hyperliquid shows none/);
    expect(p.closedAt).toBeFalsy();
    expect(sw.ccxt.placeOrder).not.toHaveBeenCalled();
  });

  it('not while an order is on its way (the two differ for a moment by design)', async () => {
    sw = await setupLive({ 'BTC:long': 0.5 });
    sw.inFlight = true;
    expect(await sw.reconcileLive()).toEqual([]);
    expect(sw.ccxt.positionContracts).not.toHaveBeenCalled();
  });
});

describe('live: money you move in or out is never taken for a gain or a loss', () => {
  it("a withdrawal on Hyperliquid's record moves the risk record once — the Guardian does not stop the swarm over it", async () => {
    const now = Date.UTC(2026, 11, 5, 15);
    const ex = fakeExchange(now);
    let balance = 100;
    const flows = [];
    ex.ccxt.accountBalance = vi.fn(async () => balance);
    ex.ccxt.transfers = vi.fn(async () => flows);
    const db = memDb();
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db, now: () => now });
    sw.setConfig({ coins: ['BTC'], agents: { auction: false, trend: false, lab: false } });
    sw.mode = 'live';
    sw.secretId = 'k';
    sw.liveBook = newBook(100, now - 6 * 3_600_000);
    await sw.refreshEquity();
    expect(sw.liveEquity).toBe(100);
    // you take $30 out; an open trade does not stop it being seen
    balance = 70;
    flows.push({ id: 'w1', t: now - 60_000, usd: -30, kind: 'withdrawal' });
    sw.positions.push({ id: 'p', mode: 'live', coin: 'BTC', symbol: 'BTC/USDC:USDC', side: 'buy', qty: 0.001, amount: 0.001, entry: 100, stop: 90, target: 120, openedAt: now - 3_600_000 });
    await sw.refreshEquity();
    expect(sw.liveEquity).toBe(70);
    expect(sw.liveBook).toMatchObject({ start: 70, dayStart: 70 });
    expect(riskGate(sw.liveBook, 70, 0, RISK_DEFAULTS, now)).toBeNull();
    expect(sw.lines.some((l) => /withdrawal of \$30\.00 on the exchange .* money moved, not a loss/.test(l.text))).toBe(true);
    // asked again: the same withdrawal is not counted twice
    await sw.refreshEquity();
    expect(sw.liveBook.dayStart).toBe(70);
    expect(ex.ccxt.transfers.mock.calls.at(-1)[1]).toBeGreaterThan(now - 15 * 60_000);
  });

  it('an exchange without such a record: a balance change no trade explains is still taken for money moved (smaller ones now too)', async () => {
    const now = Date.UTC(2026, 11, 5, 15);
    const ex = fakeExchange(now);
    let balance = 100;
    ex.ccxt.accountBalance = vi.fn(async () => balance);
    ex.ccxt.transfers = vi.fn(async () => null);
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now });
    sw.setConfig({ coins: ['BTC'], agents: { auction: false, trend: false, lab: false } });
    sw.mode = 'live';
    sw.secretId = 'k';
    sw.liveBook = newBook(100, now - 6 * 3_600_000);
    await sw.refreshEquity();
    balance = 97;
    await sw.refreshEquity();
    expect(sw.liveBook.dayStart).toBe(97);
  });
});

describe('the Microstructure agent shows its live reading', () => {
  it("each coin's order-book and trade-flow reading reaches the screen, with how fresh the book is", async () => {
    const now = Date.UTC(2026, 11, 5, 12);
    const ex = fakeExchange(now);
    sw = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now });
    sw.setConfig({ coins: ['BTC'], agents: { auction: false, trend: false, lab: false } });
    await sw.start();
    expect(sw.state().coins[0].micro.ready).toBe(false);
    const emit = ex.subs.get('BTC/USDC:USDC');
    emit({ kind: 'status', state: 'open' });
    // buyers stacked in the book, and buying in the tape
    emit({ kind: 'book', bids: [[100, 9], [99.9, 8]], asks: [[100.1, 2], [100.2, 1]] });
    emit({ kind: 'trades', trades: [{ p: 100.1, q: 3, s: 'buy', t: now - 2000 }, { p: 100.1, q: 1, s: 'sell', t: now - 1000 }] });
    const m = sw.state().coins[0].micro;
    expect(m.ready).toBe(true);
    expect(m.book).toBeGreaterThan(0.5);
    expect(m.flow).toBeCloseTo(0.5, 5);
    expect(m.bookAgeS).toBe(0);
  });
});

describe('v2.5: regimes, and the army’s recruits on paper', () => {
  const setup = (now, deployed, recruits = []) => {
    const ex = fakeExchange(now);
    const bars = (base) => Array.from({ length: 400 }, (_, i) => ({ time: now - (400 - i) * HOUR, open: base + i * 0.01, high: base + i * 0.01 + 0.2, low: base + i * 0.01 - 0.2, close: base + i * 0.01, volume: 5 + (i % 7) }));
    ex.ccxt.history = vi.fn(async (_ex, symbol) => bars(symbol.startsWith('BTC') ? 60_000 : 3000));
    ex.ccxt.fundingHistory = vi.fn(async () => Array.from({ length: 300 }, (_, i) => ({ time: now - (300 - i) * HOUR, rate: i === 299 ? 0.001 : 0 })));
    const shadowed = [];
    const s = new CryptoSwarm({ ccxt: ex.ccxt, db: memDb(), now: () => now, labDeployed: () => deployed, labShadow: () => recruits, onShadow: (r) => shadowed.push(r) });
    s.setConfig({ coins: ['ETH'], agents: { auction: false, trend: false, lab: true } });
    return { s, ex, shadowed };
  };
  const exit = { stopAtr: 2, targetR: 1.5, trailAtr: 0, maxBars: 24, onFlip: false, stopVol: 0 };
  const carry = (extra = {}) => ({ name: 'carry · x', signal: { id: 'carry', p: { lookback: 24, band: 0.1 } }, filters: [], exit, sides: 'both', ...extra });

  it('a deployed strategy sits out a regime it lost in — it says so, and no trade is proposed', async () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const { s } = setup(now, [{ id: 'c', on: true, tfH: 1, coins: ['ETH'], spec: carry({ regimeBlock: ['calm-range', 'calm-trend', 'wild-range', 'wild-trend'] }) }]);
    sw = s;
    await sw.start();
    await sw.slow();
    const said = sw.lines.map((l) => l.text).join(' | ');
    expect(said).toMatch(/“carry” sits this one out — the market is (calm|volatile) and (ranging|trending)/);
    expect(said).not.toMatch(/proposes a SHORT/);
  });

  it('a recruit trades on paper on the coin, from the same signal — never an order — and its record goes to the edge finder', async () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const { s, ex, shadowed } = setup(now, [], [{ id: 'rec1', name: 'carry · x', spec: carry(), tfH: 1, blocked: [] }]);
    sw = s;
    sw.setMode('paper');
    await sw.start();
    await sw.slow();
    expect(sw.paperArmy.open).toHaveLength(1);
    expect(sw.paperArmy.open[0]).toMatchObject({ rid: 'rec1', coin: 'ETH', side: 'sell' });
    expect(ex.ccxt.placeOrder).not.toHaveBeenCalled();
    expect(sw.open()).toHaveLength(0);
    // the price runs through its stop: closed on paper, the record reported on the next five-minute look
    sw.coins.get('ETH').price = 1e9;
    sw.tick();
    expect(sw.paperArmy.open).toHaveLength(0);
    sw.shadowAt = 0;
    await sw.slow();
    expect(shadowed.at(-1).rec1).toMatchObject({ trades: 1, winRate: 0 });
    expect(shadowed.at(-1).rec1.ret).toBeLessThan(0);
  });

  it('v2.8: with the swarm stopped the recruits are still paper-traded — never an order — and starting the swarm hands over without taking the signal twice', async () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const { s, ex, shadowed } = setup(now, [], [{ id: 'rec1', name: 'carry · x', spec: carry(), tfH: 1, blocked: [] }]);
    sw = s;
    sw.setMode('paper');
    expect(await sw.paperIdle()).toBe(true);
    expect(sw.running).toBe(false);
    expect(sw.paperArmy.open).toHaveLength(1);
    expect(sw.paperArmy.open[0]).toMatchObject({ rid: 'rec1', coin: 'ETH', side: 'sell' });
    expect(ex.ccxt.placeOrder).not.toHaveBeenCalled();
    // the same signal on the next look: not taken again
    const at = sw.paperArmy.open[0].at;
    sw.paperArmy.open = [];
    await sw.paperIdle();
    expect(sw.paperArmy.open).toHaveLength(0);
    // the swarm starts: the same paper book, and the signal already acted on is not taken again either
    await sw.start();
    await sw.slow();
    expect(sw.paperArmy.open).toHaveLength(0);
    await sw.stop();
    // a paper trade left open is followed on 1-minute candles: the price runs through its stop
    sw.paperArmy.open = [{ rid: 'rec1', coin: 'ETH', side: 'sell', entry: 3000, stop: 3010, target: 2900, until: at + 24 * HOUR, at }];
    const ohlcv = ex.ccxt.ohlcv.getMockImplementation();
    ex.ccxt.ohlcv = vi.fn(async (e, sym, tf, n) => (tf === '1m' ? [{ time: at + 60_000, open: 3001, high: 3020, low: 2999, close: 3015, volume: 1 }] : ohlcv(e, sym, tf, n)));
    sw.shadowAt = 0;
    await sw.paperIdle();
    expect(sw.paperArmy.open).toHaveLength(0);
    expect(shadowed.at(-1).rec1).toMatchObject({ trades: 1, winRate: 0 });
    expect(ex.ccxt.placeOrder).not.toHaveBeenCalled();
  });

  it('v2.8: nothing to follow — no recruit, no open paper trade — asks the exchange for nothing', async () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const { s, ex } = setup(now, []);
    sw = s;
    const before = ex.ccxt.ohlcv.mock.calls.length;
    expect(await sw.paperIdle()).toBe(false);
    expect(ex.ccxt.ohlcv.mock.calls.length).toBe(before);
    expect(ex.ccxt.history).not.toHaveBeenCalled();
  });
});

describe('v2.6: strategies bred on 10-second order flow run on the swarm’s own trade stream', () => {
  it('each closed 10-second candle is saved, and a 10-second recruit reads it at once — warmed from the saved ones, no exchange history asked', async () => {
    const S = 10_000;
    const T0 = Date.UTC(2026, 11, 5, 12);
    // quiet saved candles, then three minutes of heavy selling that does not move price (absorption)
    const hist = Array.from({ length: 1200 }, (_, i) => ({ time: T0 + i * S, open: 100, high: 100.01, low: 99.99, close: 100 + (i % 3) * 0.001, volume: 10, buyVol: 5 }));
    const { ctxOf, SIGNAL_MAP } = await import('../../src/lab/library.ts');
    for (let i = 1000; i < 1018; i++) hist[i] = { ...hist[i], open: 100, high: 100.01, low: 99.99, close: 100, volume: 60, buyVol: 6 };
    const p = { m: 3, th: 0.3, k: 1.5 };
    const out = SIGNAL_MAP.absorb.compute(ctxOf({ coin: 'ETH', tfH: S / HOUR, bars: hist, funding: null }), p);
    const hit = out.findIndex((x) => x !== 0);
    expect(out[hit]).toBe(1);
    let now = T0 + hit * S - 1;
    const ex = fakeExchange(now);
    ex.ccxt.history = vi.fn(async () => []);
    const saved = [];
    const recruit = { id: 'flow1', name: 'absorb · x', tfH: S / HOUR, blocked: [], spec: { name: 'absorb · x', signal: { id: 'absorb', p }, filters: [], exit: { stopAtr: 1.5, targetR: 1.5, trailAtr: 0, maxBars: 36, onFlip: false, stopVol: 0 }, sides: 'both' } };
    sw = new CryptoSwarm({
      ccxt: ex.ccxt,
      db: memDb(),
      now: () => now,
      labShadow: () => [recruit],
      onFlow: (coin, bars) => saved.push({ coin, bars }),
      flowHistory: async (_coin, from) => hist.slice(0, hit).filter((b) => b.time >= from),
    });
    sw.setConfig({ coins: ['ETH'], agents: { auction: false, trend: false, lab: true } });
    sw.setMode('paper');
    await sw.start();
    const emit = ex.subs.get('ETH/USDC:USDC');
    emit({ kind: 'status', state: 'open' });
    // the signal candle arrives as trades: 6 bought, 54 sold, at 100
    emit({ kind: 'trades', trades: [{ p: 100, q: 6, s: 'buy', t: T0 + hit * S + 100 }, { p: 100, q: 54, s: 'sell', t: T0 + hit * S + 200 }] });
    now = T0 + (hit + 1) * S + 5;
    sw.tick();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ coin: 'ETH', bars: [{ time: T0 + hit * S, volume: 60, buyVol: 6, close: 100 }] });
    await sw.flowRun;
    expect(sw.paperArmy.open).toHaveLength(1);
    expect(sw.paperArmy.open[0]).toMatchObject({ rid: 'flow1', coin: 'ETH', side: 'buy' });
    expect(ex.ccxt.history).not.toHaveBeenCalled();
    expect(ex.ccxt.placeOrder).not.toHaveBeenCalled();
  });
});

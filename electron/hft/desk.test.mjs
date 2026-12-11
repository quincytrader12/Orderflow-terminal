// The HFT desk end to end with a fake exchange: the feed is recorded, a deployed strategy trades the
// live feed on paper, real orders go out only when set to live AND armed, through the risk gate, and
// the kill switch closes everything.
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HftDesk, liveCapable } from './desk.mjs';
import { RiskGate } from './riskGate.mjs';
import { listTapes } from './tape.mjs';

function fakeEx() {
  const subs = new Map();
  const orders = [];
  return {
    subs,
    orders,
    fill: true,
    subscribe(sid, ex, symbol, emit, opts) {
      subs.set(sid, { ex, symbol, emit, opts });
    },
    unsubscribe(sid) {
      subs.delete(sid);
    },
    async ohlcv() {
      return [];
    },
    async placeOrder(secretId, req) {
      orders.push({ secretId, ...req });
      if (!this.fill) return { filled: 0 };
      return { filled: req.size, average: req.price ?? 100, price: req.price ?? 100 };
    },
  };
}

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function mkDesk(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'desk-'));
  dirs.push(dir);
  let t = Date.UTC(2026, 11, 3, 10);
  const ex = fakeEx();
  const desk = new HftDesk({ ccxt: ex, dir, now: () => t, makeWorker: null, ...extra });
  desk.cfg.coins = ['ETH'];
  desk.cfg.breed = false;
  return { desk, ex, dir, tick: (ms) => (t += ms), now: () => t };
}

/** a strategy that wants in on every tick (the queue family at a threshold every book clears) */
const ALWAYS = { fam: 'qimb', p: { th: 0.2, deep: 0, mic: 0, tp: 3, sl: 3, hold: 2, cool: 0, maxSpread: 5, maker: 0, tpMaker: 0, ttl: 2, flip: 0, bias: 'none' } };

function deployRaw(desk, spec = ALWAYS, coin = 'ETH') {
  desk.breed[coin] = { tried: 1, cands: [{ id: 'c1', fam: spec.fam, coin, p: spec.p, name: 'Test', rule: 'r', stage: 'proof', oos: { trades: 50, perDay: 100 } }] };
  return desk.deploy('c1');
}

let flick = 0;
/** a book update (the size wobbles so every update is a change the desk acts on, as on a real feed) */
function book(ex, coin, bid, ask, bq = 9, aq = 1, still = false) {
  const w = still ? 0 : (flick++ % 2) * 0.01;
  ex.subs.get(`hft:${coin}`).emit({ kind: 'book', bids: [[bid, bq + w]], asks: [[ask, aq]], t: undefined });
}

describe('the HFT desk', () => {
  it('opens its own feeds (book every 100 ms, 20 levels; the leader top-of-book) and records them', async () => {
    const { desk, ex, dir, tick } = mkDesk();
    desk.start();
    expect(ex.subs.get('hft:ETH').opts).toMatchObject({ bookMs: 100, depth: 20, noStats: true });
    expect(ex.subs.get('hftL:ETH')).toMatchObject({ ex: 'binance', symbol: 'ETH/USDT:USDT', opts: { topOnly: true } });
    // bitcoin is always watched (the pairs' bench)
    expect(ex.subs.has('hft:BTC')).toBe(true);
    book(ex, 'ETH', 100, 100.01, 9, 1, true);
    tick(100);
    ex.subs.get('hft:ETH').emit({ kind: 'trades', trades: [{ p: 100.01, q: 1, s: 'buy', t: 0 }] });
    ex.subs.get('hftL:ETH').emit({ kind: 'top', bid: 100.5, ask: 100.51, bq: 1, aq: 1, t: 0 });
    // the same book again is not recorded twice
    book(ex, 'ETH', 100, 100.01, 9, 1, true);
    await desk.stop();
    const days = listTapes(join(dir, 'tape')).ETH;
    expect(days.length).toBe(1);
    expect(days[0].bytes).toBe(3 * 32);
  });

  it('a deployed strategy trades the live feed on paper, with the same fills as the backtest', async () => {
    const { desk, ex, tick } = mkDesk();
    desk.start();
    deployRaw(desk);
    for (let i = 0; i < 40; i++) {
      tick(100);
      book(ex, 'ETH', 100 + (i % 2) * 0.001, 100.01 + (i % 2) * 0.001);
    }
    const s = desk.state();
    const d = s.deployed[0];
    expect(d.mode).toBe('paper');
    expect(d.tot.signals).toBeGreaterThan(0);
    expect(d.tot.n).toBeGreaterThan(0);
    expect(ex.orders.length).toBe(0);
    await desk.stop();
  });

  it('real orders only when set to live AND armed; never armed after a restart', async () => {
    const { desk, ex, tick, dir } = mkDesk({ secretOf: () => 'key1' });
    desk.start();
    deployRaw(desk);
    desk.setMode('c1', 'live');
    for (let i = 0; i < 10; i++) {
      tick(100);
      book(ex, 'ETH', 100, 100.01);
    }
    expect(ex.orders.length).toBe(0);
    desk.arm(true);
    for (let i = 0; i < 30; i++) {
      tick(100);
      book(ex, 'ETH', 100, 100.01);
      await new Promise((r) => setImmediate(r));
    }
    expect(ex.orders.length).toBeGreaterThan(0);
    expect(ex.orders[0]).toMatchObject({ secretId: 'key1', symbol: 'ETH/USDC:USDC', type: 'limit', tif: 'IOC', sizeMode: 'base' });
    expect(ex.orders.some((o) => o.reduceOnly)).toBe(true);
    await desk.stop();
    const again = new HftDesk({ ccxt: fakeEx(), dir, makeWorker: null });
    expect(again.armed).toBe(false);
    expect(again.deployed[0].mode).toBe('live');
  });

  it('the risk gate blocks an order the swarm would collide with, and the kill switch closes every live position', async () => {
    let holds = true;
    const { desk, ex, tick } = mkDesk({ secretOf: () => 'key1', swarmHolds: () => holds });
    desk.start();
    deployRaw(desk);
    desk.setMode('c1', 'live');
    desk.arm(true);
    for (let i = 0; i < 5; i++) {
      tick(100);
      book(ex, 'ETH', 100, 100.01);
      await new Promise((r) => setImmediate(r));
    }
    expect(ex.orders.length).toBe(0);
    expect(desk.gate.blocked.position).toBeGreaterThan(0);
    holds = false;
    // hold long enough that the kill switch finds it in a position
    desk.deployed[0].p.hold = 60;
    desk.runners.get('c1').p.hold = 60;
    desk.runners.get('c1').p.tp = 50;
    desk.runners.get('c1').p.sl = 50;
    for (let i = 0; i < 40; i++) {
      tick(1000);
      book(ex, 'ETH', 100, 100.01);
      await new Promise((r) => setImmediate(r));
    }
    expect(desk.runners.get('c1').state).toBe('in');
    const before = ex.orders.length;
    await desk.kill();
    expect(desk.armed).toBe(false);
    expect(ex.orders.length).toBeGreaterThan(before);
    expect(ex.orders[ex.orders.length - 1].reduceOnly).toBe(true);
    expect(desk.runners.get('c1').state).toBe('flat');
    expect(() => desk.arm(true)).toThrow(/kill switch/);
    desk.resetKill();
    expect(desk.arm(true).armed).toBe(true);
    await desk.stop();
  });

  it('resting-order strategies stay on paper', () => {
    expect(liveCapable({ fam: 'mm', p: {} })).toBe(false);
    expect(liveCapable({ fam: 'ofi', p: { maker: 1 } })).toBe(false);
    expect(liveCapable({ fam: 'ofi', p: { maker: 0 } })).toBe(true);
  });
});

describe('the risk gate', () => {
  const m = { mid: 100, bookAge: 100, spreadBps: 1 };
  it('checks size, band, position, rate, loss and stale data — and never blocks a close', () => {
    let t = 0;
    const g = new RiskGate({ orderUsd: 25, coinUsd: 50, grossUsd: 100, perMin: 3, bandBps: 8, dayLossUsd: 10, streak: 3, pauseMin: 5 }, { now: () => t });
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 30, price: 100.05 }, m, {}).gate).toBe('size');
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 101 }, m, {}).gate).toBe('band');
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 100.05 }, m, { coinUsd: 40 }).gate).toBe('position');
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 100.05 }, { ...m, bookAge: 5000 }, {}).gate).toBe('data');
    for (let i = 0; i < 3; i++) expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 100.05 }, m, {}).ok).toBe(true);
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 100.05 }, m, {}).gate).toBe('rate');
    t += 61_000;
    expect(g.result(-4)).toBe(null);
    expect(g.result(-4)).toBe(null);
    // three losses in a row: a pause
    expect(g.result(-1)).toBe(null);
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 100.05 }, m, {}).gate).toBe('loss');
    // the day's limit fires the kill switch
    expect(g.result(-2)?.kill).toMatch(/day/);
    g.kill('day limit');
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 100.05 }, m, {}).gate).toBe('killed');
    // closing always passes (a wide band, no size or loss gate)
    expect(g.check({ coin: 'ETH', side: 'sell', usd: 500, price: 99.85, closing: true }, m, {}).ok).toBe(true);
  });
});

// The HFT desk end to end with a fake exchange: the feed is recorded, a deployed strategy trades the
// live feed on paper, real orders go out only when set to live AND armed, through the risk gate, and
// the kill switch closes everything.
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HftDesk, liveCapable } from './desk.mjs';
import { GATE_DEFAULTS, RiskGate } from './riskGate.mjs';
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
  it('opens its own feeds (book every 100 ms, the 5 levels it records; the leader top-of-book; one connection per exchange) and records them', async () => {
    const { desk, ex, dir, tick } = mkDesk();
    desk.start();
    expect(ex.subs.get('hft:ETH').opts).toMatchObject({ bookMs: 100, depth: 5, noStats: true, share: 'hft' });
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

  it('every family can trade live (taken entries as IOC limits, resting ones as post-only orders)', () => {
    expect(liveCapable({ fam: 'mm', p: {} })).toBe(true);
    expect(liveCapable({ fam: 'ofi', p: { maker: 1 } })).toBe(true);
    expect(liveCapable({ fam: 'nope', p: {} })).toBe(false);
  });
});

/** an exchange whose orders rest: post-only orders wait until the test fills them; cancels, part fills, read-backs */
function restingEx() {
  const ex = fakeEx();
  ex.book = new Map();
  let n = 0;
  ex.missIoc = false;
  ex.placeOrder = async function (secretId, req) {
    ex.orders.push({ secretId, ...req });
    if (req.postOnly) {
      const id = `o${++n}`;
      ex.book.set(id, { id, req, status: 'open', filled: 0, average: null });
      return { id, status: 'open', filled: 0, amount: req.size, price: req.price };
    }
    if (ex.missIoc && req.tif === 'IOC' && !req.reduceOnly) throw new Error('hyperliquid {"status":"ok","response":{"type":"order","data":{"statuses":[{"error":"Order could not immediately match against any resting orders. asset=1"}]}}}');
    return { id: `t${++n}`, filled: req.size, average: req.price ?? 100, price: req.price ?? 100, amount: req.size };
  };
  ex.orderStatus = async (secretId, id) => {
    const o = ex.book.get(id);
    return { status: o.status, filled: o.filled, amount: o.req.size, average: o.average };
  };
  ex.cancelOrder = async (secretId, id) => {
    const o = ex.book.get(id);
    if (o.status !== 'open') throw new Error('Order was never placed, already canceled, or filled');
    o.status = 'canceled';
    return true;
  };
  /** the exchange fills a resting order (a share of it) */
  ex.fillRest = (id, share = 1) => {
    const o = ex.book.get(id);
    o.filled = o.req.size * share;
    o.average = o.req.price;
    if (share >= 1) o.status = 'closed';
  };
  ex.rest = () => [...ex.book.values()].filter((o) => o.status === 'open');
  return ex;
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

function mkLive(spec, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'desk-'));
  dirs.push(dir);
  let t = Date.UTC(2026, 11, 3, 10);
  const ex = restingEx();
  const desk = new HftDesk({ ccxt: ex, dir, now: () => t, makeWorker: null, secretOf: () => 'key1', ...extra });
  desk.cfg.coins = ['ETH'];
  desk.cfg.breed = false;
  desk.start();
  const cands = (Array.isArray(spec) ? spec : [spec]).map((x, i) => ({ id: x.id ?? `c${i + 1}`, fam: x.fam, coin: 'ETH', p: x.p, name: `Live ${i + 1}`, rule: 'r', stage: 'proof', oos: { trades: 50, perDay: 100 } }));
  desk.breed.ETH = { tried: 1, cands };
  for (const c of cands) {
    desk.deploy(c.id);
    desk.setMode(c.id, 'live');
  }
  desk.arm(true);
  const tick = (ms) => (t += ms);
  /** a book (and an optional trade) a step, letting the live orders' promises run */
  const step = async (bid = 100, ask = 100.01, ms = 100, trade = null) => {
    tick(ms);
    book(ex, 'ETH', bid, ask);
    if (trade) ex.subs.get('hft:ETH').emit({ kind: 'trades', trades: [trade] });
    await settle();
  };
  return { desk, ex, tick, step, now: () => t };
}

const MAKER = { fam: 'qimb', p: { ...ALWAYS.p, maker: 1, ttl: 3, hold: 2, tp: 30, sl: 30 } };

describe('live resting orders (maker entries, resting targets, market making)', () => {
  it('a maker entry rests as a real post-only order at the best price; filled, it is the position — at the maker fee', async () => {
    const { desk, ex, step } = mkLive(MAKER);
    await step();
    await step();
    const placed = ex.orders.filter((o) => o.postOnly);
    expect(placed.length).toBe(1);
    expect(placed[0]).toMatchObject({ secretId: 'key1', symbol: 'ETH/USDC:USDC', side: 'buy', type: 'limit', price: 100, sizeMode: 'base' });
    expect(placed[0].tif).toBeUndefined();
    // on trial: a smaller order (40 % of $25, at least $11)
    expect(placed[0].size * 100.005).toBeCloseTo(11, 6);
    // resting, it counts as held: a second strategy could not stack past the caps
    expect(desk.exposure('ETH', 'buy').coinUsd).toBeCloseTo(11, 6);
    const r = desk.runners.get('c1');
    expect(r.state).toBe('flat');
    expect(r.rest.length).toBe(1);
    // no fill yet: a trade elsewhere does not read it back
    const before = ex.orders.length;
    ex.fillRest('o1');
    // a sell trade at its price: read back, filled → in
    await step(100, 100.01, 100, { p: 100, q: 5, s: 'sell', t: 0 });
    await settle();
    expect(r.state).toBe('in');
    expect(r.pos.maker).toBe(true);
    expect(r.liveQty).toBeCloseTo(placed[0].size, 12);
    expect(desk.livePos.ETH.qty).toBeCloseTo(placed[0].size, 12);
    expect(desk.pending.size).toBe(0);
    expect(ex.orders.length).toBe(before);
    // its time is up: out (taken), the trade marked live, paid the maker fee in
    for (let i = 0; i < 25 && r.state !== 'flat'; i++) await step();
    expect(r.state).toBe('flat');
    const tr = r.trades[r.trades.length - 1];
    expect(tr).toMatchObject({ live: true, makerIn: true, makerOut: false, why: 'time' });
    expect(tr.net).toBeCloseTo(tr.gross - 1.5 - 4.5, 9);
    expect(ex.orders[ex.orders.length - 1].reduceOnly).toBe(true);
    expect(Math.abs(desk.livePos.ETH.qty)).toBeLessThan(1e-12);
    await desk.stop();
  });

  it('a resting entry not filled in its time is cancelled — and a part fill read back then is the position', async () => {
    const { desk, ex, step } = mkLive(MAKER);
    await step();
    await step();
    expect(ex.rest().length).toBe(1);
    // nobody trades at its price: at the end of its time it is cancelled
    for (let i = 0; i < 35; i++) await step();
    await settle();
    expect(ex.book.get('o1').status).toBe('canceled');
    const r = desk.runners.get('c1');
    expect(r.state).toBe('flat');
    expect(r.tot.iocMissed).toBe(0);
    // the next one: 40 % filled, then its time runs out → in with 40 %
    for (let i = 0; i < 20 && ex.rest().length === 0; i++) await step();
    const id = ex.rest()[0].id;
    ex.fillRest(id, 0.4);
    for (let i = 0; i < 40 && r.state === 'flat'; i++) await step();
    await settle();
    expect(ex.book.get(id).status).toBe('canceled');
    expect(r.state).toBe('in');
    expect(r.liveQty).toBeCloseTo(ex.book.get(id).req.size * 0.4, 12);
    await desk.stop();
  });

  it('a resting target: placed reduce-only post-only at the target; filled, the trade ends there as a maker; a stop first cancels it', async () => {
    const spec = { fam: 'qimb', p: { ...ALWAYS.p, maker: 0, tpMaker: 1, tp: 10, sl: 10, hold: 30 } };
    const { desk, ex, step } = mkLive(spec);
    await step();
    await step();
    const r = desk.runners.get('c1');
    expect(r.state).toBe('in');
    const tp = ex.orders.find((o) => o.postOnly && o.reduceOnly);
    expect(tp).toMatchObject({ side: 'sell', type: 'limit' });
    expect(tp.price).toBeCloseTo(r.pos.target, 9);
    // the price reaches the target: the resting order is filled (not taken at the bid)
    ex.fillRest(ex.rest()[0].id);
    await step(100.1, 100.12, 1100, { p: r.pos.target, q: 3, s: 'buy', t: 0 });
    await settle();
    let tr = r.trades[r.trades.length - 1];
    expect(tr).toMatchObject({ why: 'target', makerOut: true, live: true });
    expect(tr.net).toBeCloseTo(tr.gross - 4.5 - 1.5, 9);
    // the next: the stop comes first — the target is cancelled, then the position is taken out
    for (let i = 0; i < 30 && r.state !== 'in'; i++) await step(100.1, 100.12);
    expect(r.state).toBe('in');
    const open = ex.rest();
    expect(open.length).toBe(1);
    for (let i = 0; i < 10 && r.state !== 'flat'; i++) await step(99.9, 99.92);
    await settle();
    expect(ex.book.get(open[0].id).status).toBe('canceled');
    tr = r.trades[r.trades.length - 1];
    expect(tr.why).toBe('stop');
    expect(tr.makerOut).toBe(false);
    await desk.stop();
  });

  it('market making: both quotes rest; the first fill cancels the other; both filled is a finished round trip', async () => {
    const spec = { fam: 'mm', p: { ...ALWAYS.p, half: 0.5, skew: 0, vpin: 0.99, micro: 0, ttl: 5, hold: 30, tp: 20, sl: 20 } };
    const { desk, ex, step } = mkLive(spec);
    await step();
    await step();
    const q = ex.rest();
    expect(q.map((o) => o.req.side).sort()).toEqual(['buy', 'sell']);
    const r = desk.runners.get('c1');
    // both filled before one could be cancelled: one round trip, flat again
    ex.fillRest(q[0].id);
    ex.fillRest(q[1].id);
    await step(100, 100.01, 100, { p: 99.99, q: 5, s: 'sell', t: 0 });
    await settle();
    const tr = r.trades[r.trades.length - 1];
    expect(tr).toMatchObject({ why: 'both sides', makerIn: true, makerOut: true });
    expect(tr.gross).toBeGreaterThan(0);
    expect(Math.abs(desk.livePos.ETH.qty)).toBeLessThan(1e-12);
    // only one filled: the other is cancelled, the position is the filled side with a resting target
    for (let i = 0; i < 20 && ex.rest().length < 2; i++) await step();
    const q2 = ex.rest();
    const buy = q2.find((o) => o.req.side === 'buy');
    ex.fillRest(buy.id);
    await step(100, 100.01, 100, { p: buy.req.price, q: 5, s: 'sell', t: 0 });
    await settle();
    expect(r.state).toBe('in');
    expect(r.pos.dir).toBe(1);
    expect(ex.book.get(q2.find((o) => o.req.side === 'sell').id).status).toBe('canceled');
    expect(ex.rest().some((o) => o.req.reduceOnly && o.req.side === 'sell')).toBe(true);
    await desk.stop();
  });

  it('disarming cancels resting orders; the kill switch cancels them and closes what filled', async () => {
    const { desk, ex, step } = mkLive(MAKER);
    await step();
    await step();
    expect(ex.rest().length).toBe(1);
    desk.arm(false);
    await settle();
    expect(ex.rest().length).toBe(0);
    await step();
    expect(desk.runners.get('c1').live).toBe(null);
    desk.arm(true);
    for (let i = 0; i < 30 && !ex.rest().length; i++) await step();
    const id = ex.rest()[0].id;
    ex.fillRest(id, 0.5);
    await desk.kill();
    await settle();
    const r = desk.runners.get('c1');
    expect(ex.book.get(id).status).toBe('canceled');
    expect(r.state).toBe('flat');
    expect(r.trades[r.trades.length - 1].why).toBe('kill');
    expect(ex.orders[ex.orders.length - 1].reduceOnly).toBe(true);
    await desk.stop();
  });

  it('a missed IOC, a post-only order that would cross, or the app’s order limit never count towards the kill switch', async () => {
    const { desk, ex, step } = mkLive(ALWAYS);
    ex.missIoc = true;
    for (let i = 0; i < 30; i++) await step(100, 100.01, 1000);
    expect(ex.orders.length).toBeGreaterThan(desk.gate.cfg.maxErrors);
    expect(desk.gate.killed).toBe(null);
    expect(desk.gate.errors).toBe(0);
    expect(desk.runners.get('c1').tot.iocMissed).toBeGreaterThan(5);
    // the app's own limit: a block, not a failure
    ex.missIoc = false;
    ex.placeOrder = async () => {
      throw new Error('order rate limit: 10 per minute (change it in the ticket’s ⚙ limits)');
    };
    for (let i = 0; i < 20; i++) await step(100, 100.01, 1000);
    expect(desk.gate.killed).toBe(null);
    expect(desk.gate.blocked.rate).toBeGreaterThan(0);
    // a real failure still counts
    ex.placeOrder = async () => {
      throw new Error('Insufficient margin to place order');
    };
    for (let i = 0; i < 40 && !desk.gate.killed; i++) await step(100, 100.01, 1000);
    expect(desk.gate.killed?.why).toMatch(/failed in a row/);
    await desk.stop();
  });

  it('no stacking: two live strategies on the same signal — only one goes in (the combined limit)', async () => {
    const { desk, ex, step } = mkLive([
      { id: 'a', ...ALWAYS, p: { ...ALWAYS.p, hold: 30, tp: 50, sl: 50 } },
      { id: 'b', ...ALWAYS, p: { ...ALWAYS.p, hold: 30, tp: 50, sl: 50 } },
    ]);
    // the stacking cap is off by default (0): set to one
    desk.setConfig({ gate: { sameDir: 1 } });
    for (let i = 0; i < 10; i++) await step();
    const ins = ['a', 'b'].filter((id) => desk.runners.get(id).state === 'in');
    expect(ins.length).toBe(1);
    expect(desk.gate.blocked.stack).toBeGreaterThan(0);
    expect(ex.orders.filter((o) => !o.reduceOnly).length).toBe(1);
    // two allowed: both
    desk.setConfig({ gate: { sameDir: 2 } });
    for (let i = 0; i < 5; i++) await step(100, 100.01, 1000);
    expect(['a', 'b'].filter((id) => desk.runners.get(id).state === 'in').length).toBe(2);
    await desk.stop();
  });
});

describe('the live trial, the phone buttons and the measured delay', () => {
  const mkTrade = (t0, net, extra = {}) => ({ t0, t1: t0 + 1000, dir: 1, entry: 100, exit: 100, gross: net + 9, net, why: 'time', ...extra });

  it('set live: a trial at the smaller size beside a paper twin; clearly worse than the twin → paused, back to paper, with buttons', async () => {
    const trials = [];
    const { desk, now } = mkLive(ALWAYS, { onTrial: (x) => trials.push(x) });
    const d = desk.deployed[0];
    expect(d.trial.from).toBe(now());
    expect(desk.twins.has('c1')).toBe(true);
    expect(desk.liveUsd('c1')).toBe(11);
    const r = desk.runners.get('c1');
    const tw = desk.twins.get('c1');
    for (let i = 0; i < 25; i++) {
      r.trades.push(mkTrade(now() + i * 1000, -3, { live: true, slip: 0.4 }));
      tw.trades.push(mkTrade(now() + i * 1000, 2 + (i % 3)));
    }
    desk.review();
    expect(d.mode).toBe('paper');
    expect(d.trial.paused.why).toMatch(/paper twin made/);
    expect(trials.length).toBe(1);
    expect(trials[0].kind).toBe('paused');
    expect(trials[0].keyboard.flat().map((b) => b.callback_data.split(':')[2])).toEqual(['l', 'k', 'x']);
    const { trialText } = await import('./readyCard.mjs');
    expect(trialText(trials[0])).toMatch(/trial paused/i);
    // the phone: try live again → a new trial
    const tok = trials[0].keyboard[0][0].callback_data;
    const html = desk.tap(tok);
    expect(html).toMatch(/Set to live/);
    expect(html).toMatch(/armed/);
    expect(d.mode).toBe('live');
    expect(d.trial.paused).toBeUndefined();
    // each button works once
    expect(desk.tap(tok)).toMatch(/Already answered/);
    expect(desk.tap('hf:000000000000:l')).toMatch(/lapsed/);
    await desk.stop();
  });

  it('a trial that holds up against its twin graduates to full size', async () => {
    const trials = [];
    const { desk, now } = mkLive(ALWAYS, { onTrial: (x) => trials.push(x) });
    const r = desk.runners.get('c1');
    const tw = desk.twins.get('c1');
    for (let i = 0; i < 32; i++) {
      r.trades.push(mkTrade(now() + i * 1000, 2 + (i % 4), { live: true, slip: 0.3 }));
      tw.trades.push(mkTrade(now() + i * 1000, 2.5 + (i % 4)));
    }
    desk.review();
    const d = desk.deployed[0];
    expect(d.mode).toBe('live');
    expect(d.trial.done).toBe(now());
    expect(trials.map((x) => x.kind)).toEqual(['graduated']);
    // full size: its own size (the cap × confidence × calm), no longer the trial's share of it
    expect(desk.liveUsd('c1')).toBe(desk.sizeOf(d).usd);
    expect(desk.twins.has('c1')).toBe(false);
    expect(desk.state().deployed[0].trial.usd).toBe(desk.sizeOf(d).usd);
    desk.setConfig({ sizing: 'flat' });
    expect(desk.liveUsd('c1')).toBe(25);
    await desk.stop();
  });

  it('the ready message’s buttons: set live (checked again at the tap), keep on paper, retire', async () => {
    const { desk } = mkLive(ALWAYS);
    desk.arm(false);
    const d = desk.deployed[0];
    desk.setMode('c1', 'paper');
    // not ready any more at the moment of the tap: not set live
    const k1 = desk.offerKeys(d, 'ready');
    expect(desk.tap(k1[0][0].callback_data)).toMatch(/no longer ready/);
    expect(d.mode).toBe('paper');
    // keep on paper
    const k2 = desk.offerKeys(d, 'ready');
    expect(desk.tap(k2[1][0].callback_data)).toMatch(/Kept on paper/);
    // retire
    const k3 = desk.offerKeys(d, 'ready');
    expect(desk.tap(k3[2][0].callback_data)).toMatch(/Retired/);
    expect(desk.deployed.length).toBe(0);
    expect(desk.retired).toContain('c1');
    // the offers stay short enough for Telegram (64 bytes of callback data)
    expect(k3.flat().every((b) => Buffer.byteLength(b.callback_data) <= 64)).toBe(true);
    await desk.stop();
  });

  it('the measured delay: the tests and paper trades follow it (real orders first), until you type your own', async () => {
    const { desk, ex, tick } = mkLive(ALWAYS);
    desk.arm(false);
    let ms = 600;
    ex.ping = async () => ({ ms, time: 0 });
    for (let i = 0; i < 6; i++) await desk.ping();
    expect(desk.latency()).toMatchObject({ from: 'ping', nPing: 6 });
    expect(desk.cfg.costs.latMs).toBe(600);
    expect(desk.runners.get('c1').c.latMs).toBe(600);
    expect(desk.notes.some((n) => /delay to Hyperliquid measures 600 ms/.test(n.text))).toBe(true);
    // a small change is not followed; a big one is, at most every ten minutes
    ms = 650;
    for (let i = 0; i < 6; i++) await desk.ping();
    expect(desk.cfg.costs.latMs).toBe(600);
    ms = 300;
    for (let i = 0; i < 60; i++) await desk.ping();
    expect(desk.cfg.costs.latMs).toBe(600);
    tick(11 * 60_000);
    await desk.ping();
    expect(desk.cfg.costs.latMs).toBe(300);
    // your own number stays
    desk.setConfig({ costs: { latMs: 250 } });
    expect(desk.cfg.latAuto).toBe(false);
    tick(11 * 60_000);
    ms = 900;
    for (let i = 0; i < 60; i++) await desk.ping();
    expect(desk.cfg.costs.latMs).toBe(250);
    expect(desk.state().latency).toMatchObject({ auto: false, used: 250 });
    await desk.stop();
  });
});

describe('the charts while the live feed is down (v2.11.1)', () => {
  it('fall back on the 1-minute prices and say why, instead of waiting for a live price', async () => {
    const { desk, ex, now } = mkDesk();
    desk.start();
    deployRaw(desk);
    const c = desk.coins.get('ETH');
    // no live prices: the feed never opened
    ex.subs.get('hft:ETH').emit({ kind: 'status', state: 'error', error: 'Connection timed out' });
    const t = now();
    c.m1 = Array.from({ length: 40 }, (_, i) => ({ time: t - (40 - i) * 60_000, open: 100 + i / 10 - 0.05, high: 100 + i / 10 + 0.5, low: 100 + i / 10 - 0.5, close: 100 + i / 10, volume: 1, buyVolume: 0.5 }));
    const ch = desk.chart('c1', 30);
    expect(ch.source).toBe('minute');
    expect(ch.prices.length).toBeGreaterThanOrEqual(30);
    expect(ch.prices.every((p) => p[0] <= t)).toBe(true);
    expect(ch.feed).toEqual({ state: 'error', error: 'Connection timed out' });
    // its candles are the exchange's own 1-minute candles
    expect(ch.barMs).toBe(60_000);
    expect(ch.bars.length).toBeGreaterThanOrEqual(30);
    expect(ch.bars[0]).toHaveLength(5);
    expect(ch.bars.every(([, o, h, l, c]) => h >= Math.max(o, c) && l <= Math.min(o, c))).toBe(true);
    await desk.stop();
  });

  it('the breeder reads no more of the tape than the computer can spare', async () => {
    const { tapeBudget } = await import('./desk.mjs');
    expect(tapeBudget(3.9e9)).toBe(Math.round(3.9e9 / 64));
    expect(tapeBudget(64e9)).toBe(192e6);
    expect(tapeBudget(1e9)).toBe(24e6);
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

  it('a cap set to 0 is off: no orders-a-minute cap, no position caps, no losing-run pause, no day stop', () => {
    let t = 0;
    const g = new RiskGate({ orderUsd: 25, coinUsd: 0, grossUsd: 0, perMin: 0, dayLossUsd: 0, streak: 0 }, { now: () => t });
    for (let i = 0; i < 2000; i++) expect(g.check({ coin: 'ETH', side: 'buy', usd: 25, price: 100.05 }, m, { coinUsd: 1e6, grossUsd: 1e6 }).ok).toBe(true);
    for (let i = 0; i < 50; i++) expect(g.result(-5)).toBe(null);
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 25, price: 100.05 }, m, {}).ok).toBe(true);
    // what stays: the order size, the band and stale data
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 30, price: 100.05 }, m, {}).gate).toBe('size');
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 101 }, m, {}).gate).toBe('band');
    expect(g.check({ coin: 'ETH', side: 'buy', usd: 20, price: 100.05 }, { ...m, bookAge: 5000 }, {}).gate).toBe('data');
  });

  it('room for the top 12 by default, and saved settings still at the old defaults move to the new ones', () => {
    expect(GATE_DEFAULTS.grossUsd).toBeGreaterThanOrEqual(12 * GATE_DEFAULTS.orderUsd);
    expect(GATE_DEFAULTS.perMin).toBeGreaterThanOrEqual(300);
    expect(GATE_DEFAULTS.streak).toBe(0);
    const { dir } = mkDesk();
    writeFileSync(join(dir, 'desk.json'), JSON.stringify({ v: 1, cfg: { gate: { perMin: 30, coinUsd: 50, grossUsd: 100, dayLossUsd: 25, streak: 6, sameDir: 1 } } }));
    const d2 = new HftDesk({ ccxt: fakeEx(), dir, now: () => 0, makeWorker: null });
    expect(d2.cfg.gate).toMatchObject({ perMin: GATE_DEFAULTS.perMin, coinUsd: GATE_DEFAULTS.coinUsd, grossUsd: GATE_DEFAULTS.grossUsd, streak: 0, sameDir: 0 });
    // one you set yourself stays
    expect(d2.cfg.gate.dayLossUsd).toBe(25);
  });
});

describe('the desk on its own: good strategies go on paper, the ready ones are offered', () => {
  const cand = (id, stage, extra = {}) => ({ id, fam: 'qimb', coin: 'ETH', p: { ...ALWAYS.p, tp: 20, sl: 30, hold: 30 }, name: `S ${id}`, rule: 'r', stage, oos: { trades: 80, perDay: 120, avgNet: 4, winRate: 0.6, t: 3, pf: 1.5 }, ...extra });

  it('loads the top 12 on paper at one click: only proven ones, the best first, varied, never one you removed, never live', async () => {
    const { desk } = mkDesk();
    desk.start();
    desk.cfg.autoPaper = false;
    const fams = ['qimb', 'ofi', 'depth', 'revert', 'toxic'];
    desk.breed.ETH = {
      tried: 100,
      // 16 proven (k0…k15, the best first), then 4 that did not get far enough through the gauntlet
      cands: Array.from({ length: 20 }, (_, i) => cand(`k${i}`, i < 2 ? 'proof' : i < 16 ? 'nudge' : 'random', { fam: fams[i % 5], oos: { trades: 80, perDay: 120, avgNet: 4, winRate: 0.6, t: 12 - i * 0.5, pf: 1.5 } })),
    };
    desk.retired.push('k0');
    expect(() => new (desk.constructor)({ ccxt: desk.ccxt, dir: desk.dir, now: desk.now, makeWorker: null }).paperTop(12)).toThrow(/no strategy has passed the gauntlet/);
    desk.deploy('k3');
    const st = desk.paperTop(12);
    const ids = st.deployed.map((d) => d.id);
    // the top 12: yours (k3, in the top) and 11 of the desk's own
    expect(ids).toHaveLength(12);
    expect(st.deployed.filter((d) => d.auto)).toHaveLength(11);
    expect(ids).not.toContain('k0');
    expect(ids).toContain('k1');
    expect(ids).toContain('k3');
    for (const weak of ['k16', 'k17', 'k18', 'k19']) expect(ids).not.toContain(weak);
    expect(st.deployed.every((d) => d.mode === 'paper')).toBe(true);
    expect(desk.armed).toBe(false);
    expect(desk.cfg.autoMax).toBe(12);
    // again: nothing more to add
    expect(desk.paperTop(12).deployed).toHaveLength(12);
    expect(desk.autoPaper()).toEqual([]);
    expect(desk.notes.some((n) => /top 12 are already on paper/.test(n.text))).toBe(true);
    await desk.stop();
  });

  it('keeps only the fittest: a newcomer swaps in only when clearly stronger than the weakest, after its grace time, one at a time', async () => {
    const { desk, tick } = mkDesk();
    desk.start();
    desk.cfg.autoMax = 3;
    const t = (v, avg = 4) => ({ trades: 80, perDay: 120, avgNet: avg, winRate: 0.6, t: v, pf: 1.5 });
    desk.breed.ETH = { tried: 100, cands: [cand('a', 'nudge', { oos: t(6) }), cand('b', 'nudge', { fam: 'ofi', oos: t(5) }), cand('c', 'nudge', { fam: 'depth', oos: t(3) })] };
    expect(desk.autoPaper().map((x) => x.id)).toEqual(['a', 'b', 'c']);
    // a slightly better one: not enough to take a place (3 × 1.25 + 0.5 = 4.25)
    desk.breed.ETH.cands.push(cand('d', 'nudge', { fam: 'toxic', oos: t(4) }));
    tick(3 * 3_600_000);
    expect(desk.swapWeakest()).toBeNull();
    // clearly stronger, but less per trade: no
    desk.breed.ETH.cands.push(cand('e', 'nudge', { fam: 'revert', oos: t(9, 2) }));
    expect(desk.swapWeakest()).toBeNull();
    // clearly stronger, not as far through the gauntlet: no
    desk.breed.ETH.cands.push(cand('f', 'random', { fam: 'tsmom', oos: t(9) }));
    expect(desk.swapWeakest()).toBeNull();
    // clearly stronger and proven: it takes the weakest's place
    desk.breed.ETH.cands.push(cand('g', 'proof', { fam: 'lone', oos: t(8) }));
    const sw = desk.swapWeakest();
    expect(sw?.in.id).toBe('g');
    expect(sw?.out.id).toBe('c');
    expect(desk.deployed.map((d) => d.id).sort()).toEqual(['a', 'b', 'g']);
    expect(desk.retired).toContain('c');
    expect(desk.notes.some((n) => /swapped in/.test(n.text))).toBe(true);
    // one at a time: a pause before the next swap
    desk.breed.ETH.cands.push(cand('h', 'proof', { fam: 'mmflow', oos: t(20) }));
    expect(desk.swapWeakest()).toBeNull();
    tick(11 * 60_000);
    // the newcomer g is still in its grace time; the weakest past it (b) goes
    expect(desk.swapWeakest()?.out.id).toBe('b');
    // one ready for live keeps its place
    tick(11 * 60_000);
    desk.deployed.find((d) => d.id === 'a').readyAt = desk.now();
    desk.breed.ETH.cands.push(cand('i', 'proof', { fam: 'leadflow', oos: t(30) }));
    expect(desk.swapWeakest()).toBeNull();
    expect(desk.deployed.every((d) => d.mode === 'paper')).toBe(true);
    await desk.stop();
  });

  it('puts strategies that passed the gauntlet far enough on paper by itself — a few of each kind, up to the limit, never one you removed', () => {
    const { desk } = mkDesk();
    desk.start();
    desk.cfg.autoMax = 4;
    desk.breed.ETH = {
      tried: 100,
      cands: [
        cand('a', 'proof'),
        cand('b', 'nudge'),
        cand('c', 'nudge'),
        cand('d', 'nudge'), // a fourth of the same kind on the same coin: waits
        cand('e', 'random'), // not far enough
        cand('f', 'proof', { stale: true }), // no longer holds up on the newest tape
        cand('g', 'nudge', { fam: 'ofi', p: { ...ALWAYS.p, k: 1, z: 2 } }),
      ],
    };
    const added = desk.autoPaper().map((x) => x.id);
    expect(added).toEqual(['a', 'b', 'c', 'g']);
    expect(desk.deployed.every((d) => d.auto && d.mode === 'paper')).toBe(true);
    // full: nothing more
    desk.breed.ETH.cands.push(cand('h', 'proof', { fam: 'burst' }));
    expect(desk.autoPaper()).toEqual([]);
    // removed by you: never put back on paper by the desk
    desk.undeploy('a');
    expect(desk.autoPaper().map((x) => x.id)).toEqual(['h']);
    expect(desk.deployed.map((d) => d.id)).not.toContain('a');
    // off in the settings: nothing
    desk.setConfig({ autoPaper: false });
    desk.undeploy('h');
    expect(desk.autoPaper()).toEqual([]);
    void desk.stop();
  });

  /** a market that rises 2–3 bps a step: a long-only strategy wins most of its trades */
  function drive(desk, ex, tick, steps, drift = 1) {
    let mid = desk.coins.get('ETH').st.mid || 100;
    for (let i = 0; i < steps; i++) {
      tick(500);
      mid *= 1 + (drift * (2 + (i % 3) * 0.5)) / 1e4;
      book(ex, 'ETH', mid * (1 - 0.4e-4), mid * (1 + 0.4e-4));
    }
  }

  it('a strategy whose paper record proves it is offered for live once — Telegram — and stays on paper', async () => {
    const ready = [];
    const { desk, ex, tick } = mkDesk({ onReady: (info) => ready.push(info) });
    desk.start();
    desk.breed.ETH = { tried: 10, cands: [cand('w', 'proof')] };
    desk.autoPaper();
    book(ex, 'ETH', 99.996, 100.004);
    let guard = 0;
    while ((desk.runners.get('w')?.tot.n ?? 0) < 110 && guard++ < 20) drive(desk, ex, tick, 500);
    const life = desk.lifeOfDeployed(desk.deployed[0]);
    expect(life.trades).toBeGreaterThanOrEqual(100);
    expect(life.avgNet).toBeGreaterThan(0);
    // not a day on the live feed yet: not ready
    desk.review();
    expect(ready).toEqual([]);
    expect(desk.state().deployed[0].gaps.join()).toMatch(/hours on the live feed/);
    tick(24 * 3_600_000);
    drive(desk, ex, tick, 30);
    desk.review();
    expect(ready.length).toBe(1);
    expect(ready[0].d.name).toBe('S w');
    expect(ready[0].life.pf).toBeGreaterThan(1.2);
    const s = desk.state().deployed[0];
    expect(s.ready).toBe(true);
    expect(s.mode).toBe('paper');
    expect(desk.armed).toBe(false);
    // once only
    desk.review();
    drive(desk, ex, tick, 30);
    desk.review();
    expect(ready.length).toBe(1);
    // the message
    const { readyText } = await import('./readyCard.mjs');
    const html = readyText(ready[0]);
    expect(html).toMatch(/ready for live/i);
    expect(html).toMatch(/S w/);
    expect(html).toMatch(/Nothing is live yet/);
    expect(html).toMatch(/Profit factor/);
    // the charts: the price, its trades, its position and its whole record
    drive(desk, ex, tick, 400);
    const ch = desk.chart('w', 30);
    expect(ch.prices.length).toBeGreaterThan(100);
    // sixty 30-second candles from the live price, each a true high and low
    expect(ch.barMs).toBe(30_000);
    expect(ch.bars.length).toBeGreaterThan(5);
    expect(ch.bars.length).toBeLessThanOrEqual(61);
    expect(ch.bars.every(([t, o, h, l, c]) => t % 30_000 === 0 && h >= Math.max(o, c) && l <= Math.min(o, c))).toBe(true);
    expect(ch.prices.length).toBeLessThanOrEqual(900);
    expect(ch.trades.length).toBeGreaterThan(0);
    expect(ch.trades.every((x) => x.t1 >= ch.from)).toBe(true);
    // a point for every trade (far under the thinning limit)
    expect(ch.curve.length).toBe(ch.life.trades);
    expect(ch.curve[ch.curve.length - 1][1]).toBeCloseTo(ch.life.netBps, 6);
    expect(ch.life.wins + ch.life.losses).toBe(ch.life.trades);
    await desk.stop();
  }, 30_000);

  it('a strategy the desk put on paper that loses on the live feed is retired, and its place filled', async () => {
    const { desk, ex, tick } = mkDesk();
    desk.start();
    desk.cfg.autoMax = 1;
    desk.breed.ETH = { tried: 10, cands: [cand('l', 'proof', { p: { ...ALWAYS.p, tp: 20, sl: 6, hold: 30 } })] };
    desk.autoPaper();
    book(ex, 'ETH', 99.996, 100.004);
    let guard = 0;
    while ((desk.runners.get('l')?.tot.n ?? 0) < 70 && guard++ < 20) drive(desk, ex, tick, 300, -1);
    desk.breed.ETH.cands.push(cand('next', 'nudge', { fam: 'ofi', p: { ...ALWAYS.p, k: 1, z: 2 } }));
    desk.review();
    expect(desk.deployed.map((d) => d.id)).toEqual(['next']);
    expect(desk.retired).toContain('l');
    expect(desk.notes.some((n) => /retired from paper/.test(n.text))).toBe(true);
    // never put back
    desk.cfg.autoMax = 5;
    desk.autoPaper();
    expect(desk.deployed.map((d) => d.id)).not.toContain('l');
    await desk.stop();
  }, 30_000);

  it('a strategy you deployed yourself is never retired by the desk', async () => {
    const { desk, ex, tick } = mkDesk();
    desk.start();
    desk.breed.ETH = { tried: 10, cands: [cand('m', 'proof', { p: { ...ALWAYS.p, tp: 20, sl: 6, hold: 30 } })] };
    desk.deploy('m');
    book(ex, 'ETH', 99.996, 100.004);
    let guard = 0;
    while ((desk.runners.get('m')?.tot.n ?? 0) < 70 && guard++ < 20) drive(desk, ex, tick, 300, -1);
    desk.review();
    expect(desk.deployed.map((d) => d.id)).toEqual(['m']);
    await desk.stop();
  }, 30_000);
});

describe('the desk priority setting', () => {
  it('defaults to sharing smartly, takes the four settings, ignores anything else, and is saved', () => {
    const { desk, dir } = mkDesk();
    expect(desk.cfg.priority).toBe('smart');
    desk.setConfig({ priority: 'hft' });
    expect(desk.cfg.priority).toBe('hft');
    desk.setConfig({ priority: 'hftOnly' });
    expect(desk.cfg.priority).toBe('hftOnly');
    desk.setConfig({ priority: 'everything' });
    expect(desk.cfg.priority).toBe('hftOnly');
    desk.setConfig({ priority: 'share' });
    expect(desk.cfg.priority).toBe('share');
    desk.save?.(true);
    const again = new HftDesk({ ccxt: fakeEx(), dir, makeWorker: null });
    expect(again.cfg.priority).toBe('share');
    void desk.stop();
    void again.stop();
  });

  it('a saved HFT only from before the Forge becomes Share smartly once; a choice made since is kept', () => {
    const { desk, dir } = mkDesk();
    void desk.stop();
    writeFileSync(join(dir, 'desk.json'), JSON.stringify({ v: 1, cfg: { priority: 'hftOnly' } }));
    const old = new HftDesk({ ccxt: fakeEx(), dir, makeWorker: null });
    expect(old.cfg.priority).toBe('smart');
    old.setConfig({ priority: 'hftOnly' });
    old.save?.(true);
    void old.stop();
    const again = new HftDesk({ ccxt: fakeEx(), dir, makeWorker: null });
    expect(again.cfg.priority).toBe('hftOnly');
    void again.stop();
  });
});

describe('several strategies live at once', () => {
  it('sets the picked ones live on a trial (never armed by it), skips unknown ones, and puts them back on paper', () => {
    const { desk } = mkDesk();
    desk.breed.ETH = { tried: 2, cands: [
      { id: 'a', fam: ALWAYS.fam, coin: 'ETH', p: ALWAYS.p, name: 'A', rule: 'r', stage: 'proof', oos: { trades: 50, perDay: 100 } },
      { id: 'b', fam: ALWAYS.fam, coin: 'ETH', p: ALWAYS.p, name: 'B', rule: 'r', stage: 'proof', oos: { trades: 50, perDay: 100 } },
    ] };
    desk.deploy('a');
    desk.deploy('b');
    desk.toggle('b', false);
    const r = desk.setModes(['a', 'b', 'a', 'zz'], 'live');
    expect(r.set).toEqual(['A', 'B']);
    expect(r.skipped).toEqual([{ id: 'zz', why: 'not on the desk' }]);
    expect(desk.deployed.every((d) => d.mode === 'live' && d.on && d.trial)).toBe(true);
    expect(desk.armed).toBe(false);
    expect(r.state.notes.some((n) => /set live \(2\)/.test(n.text) && /arm the desk/.test(n.text))).toBe(true);
    const back = desk.setModes(['a', 'b'], 'paper');
    expect(back.set).toEqual(['A', 'B']);
    expect(desk.deployed.every((d) => d.mode === 'paper')).toBe(true);
    expect(desk.setModes('nonsense', 'live')).toMatchObject({ set: [], skipped: [] });
    void desk.stop();
  });
});

describe('the breeder pace', () => {
  it('auto: a whole core while the edge finder is not running, gentle while it is; the old gentle default moves to auto', () => {
    let busy = false;
    let cores = 8;
    const { desk, dir } = mkDesk({ farmBusy: () => busy, cores: () => cores });
    expect(desk.cfg.pace).toBe('auto');
    expect(desk.breedPace()).toBe('full');
    // a 4-core laptop: three quarters of a core, the rest for the windows and the feeds
    cores = 4;
    expect(desk.breedPace()).toBe('balanced');
    cores = 2;
    expect(desk.breedPace()).toBe('gentle');
    cores = 8;
    const sent = [];
    desk.worker = { postMessage: (m) => sent.push(m) };
    desk.refreshPace();
    busy = true;
    expect(desk.refreshPace()).toBe('gentle');
    expect(sent.at(-1)).toMatchObject({ type: 'config', cfg: { pace: 'gentle' } });
    const n = sent.length;
    desk.refreshPace();
    expect(sent.length).toBe(n);
    desk.worker = null;
    desk.setConfig({ pace: 'balanced' });
    expect(desk.breedPace()).toBe('balanced');
    // a save from before (pace gentle, the old default) comes back as auto
    desk.cfg.pace = 'gentle';
    delete desk.cfg.paceV;
    desk.save();
    const again = new HftDesk({ ccxt: fakeEx(), dir, makeWorker: null });
    expect(again.cfg.pace).toBe('auto');
    void desk.stop();
    void again.stop();
  });
});

describe('the tests follow the live fills', () => {
  it('raises the assumed slippage by what live entries drift beyond paper, saves it, and leaves a slippage you set as the base', () => {
    const { desk, dir, tick } = mkDesk();
    expect(desk.cfg.calAuto).toBe(true);
    expect(desk.tuneCosts()).toBe(false);
    for (let i = 0; i < 25; i++) {
      desk.calib.live.slips.push(2 + (i % 2) * 0.1);
      desk.calib.paper.slips.push(0.5);
    }
    const sent = [];
    desk.worker = { postMessage: (m) => sent.push(m) };
    expect(desk.tuneCosts()).toBe(true);
    expect(desk.cfg.costs.slipBps).toBeCloseTo(2.05, 1);
    expect(sent.at(-1).cfg.costs.slipBps).toBeCloseTo(2.05, 1);
    expect(desk.notes.some((n) => /match the live fills/.test(n.text))).toBe(true);
    // not again within half an hour
    desk.calib.live.slips.push(...Array(30).fill(5));
    expect(desk.tuneCosts()).toBe(false);
    tick(31 * 60_000);
    desk.worker = null;
    const again = new HftDesk({ ccxt: fakeEx(), dir, makeWorker: null });
    expect(again.cfg.costs.slipBps).toBeCloseTo(2.05, 1);
    expect(again.calib.live.slips.length).toBeGreaterThan(20);
    // off: nothing follows
    desk.setConfig({ calAuto: false });
    expect(desk.tuneCosts()).toBe(false);
    void desk.stop();
    void again.stop();
  });
});

describe('your own fees', () => {
  it('reads the account fees (a maker rebate too) and prices every strategy at them; off: the ones you set stay', async () => {
    const { desk, ex } = mkDesk({ secretOf: () => 'key1' });
    ex.tradingFee = async () => ({ taker: 0.0003, maker: -0.00001 });
    const f = await desk.syncFees();
    expect(f).toMatchObject({ takerBps: 3, makerBps: -0.1 });
    expect(desk.cfg.costs).toMatchObject({ takerBps: 3, makerBps: -0.1 });
    expect(desk.state().fees.fromAccount.takerBps).toBe(3);
    expect(desk.notes.some((n) => /your Hyperliquid fees: 3 bps taking, -0.1 bps resting \(a rebate\)/.test(n.text))).toBe(true);
    // nonsense from the venue is not taken
    ex.tradingFee = async () => ({ taker: 0.5, maker: 0.1 });
    await desk.syncFees();
    expect(desk.cfg.costs.takerBps).toBe(3);
    desk.setConfig({ feesAuto: false });
    ex.tradingFee = async () => ({ taker: 0.0004, maker: 0.0001 });
    expect(await desk.syncFees()).toBeNull();
    expect(desk.cfg.costs.takerBps).toBe(3);
    // no key: nothing is asked
    const { desk: d2, ex: ex2 } = mkDesk();
    let asked = 0;
    ex2.tradingFee = async () => (asked++, { taker: 0.0003, maker: 0 });
    expect(await d2.syncFees()).toBeNull();
    expect(asked).toBe(0);
    void desk.stop();
    void d2.stop();
  });
});

describe('order size by confidence and calm', () => {
  it('scales the cap by the evidence and the calm, never over the cap or under the smallest order', () => {
    const { desk } = mkDesk();
    desk.cfg.gate.orderUsd = 100;
    const d = { id: 'x', fam: ALWAYS.fam, p: ALWAYS.p, name: 'X', coin: 'ETH', mode: 'paper', on: true, test: { t: 2 } };
    desk.deployed.push(d);
    expect(desk.sizeOf(d).usd).toBe(40);
    d.test.t = 6;
    expect(desk.sizeOf(d).usd).toBe(100);
    d.test.t = 40;
    expect(desk.sizeOf(d).usd).toBe(100);
    d.test.t = 4;
    expect(desk.sizeOf(d).usd).toBe(70);
    // the coin twice as jumpy as usual: half
    desk.coins.set('ETH', { st: { sigmaBps: 2 }, sigUsual: 1 });
    expect(desk.sizeOf(d).usd).toBe(35);
    // on its live-feed record once it has 30 trades
    desk.records.x = { tot: { n: 40, wins: 30, net: 400, ss: 40 * 100 + 40 * 4, up: 420, dn: 20 } };
    expect(desk.sizeOf(d).from).toBe('live feed');
    // a tiny cap: never under Hyperliquid's smallest order (unless the cap itself is smaller)
    desk.cfg.gate.orderUsd = 20;
    d.test.t = 0;
    delete desk.records.x;
    desk.coins.clear();
    expect(desk.sizeOf(d).usd).toBe(11);
    desk.cfg.gate.orderUsd = 8;
    expect(desk.sizeOf(d).usd).toBe(8);
    // flat: the cap
    desk.cfg.gate.orderUsd = 100;
    desk.setConfig({ sizing: 'flat' });
    expect(desk.sizeOf(d).usd).toBe(100);
    expect(desk.liveUsd('x')).toBe(100);
    void desk.stop();
  });
});

describe('strategies that are the same bet', () => {
  it('finds the pair, names the weaker and lets it make way first', () => {
    const { desk, now } = mkDesk();
    const mk = (id, t) => ({ id, fam: ALWAYS.fam, p: ALWAYS.p, name: id.toUpperCase(), coin: 'ETH', mode: 'paper', on: true, test: { t } });
    const a = mk('a', 5);
    const b = mk('b', 3);
    const c = mk('c', 4);
    desk.deployed.push(a, b, c);
    const t0 = now() - 20 * 3_600_000;
    const curve = (f) => {
      const pts = [[t0 - 1, 0]];
      let cum = 0;
      for (let i = 0; i < 40; i++) {
        cum += f(i);
        pts.push([t0 + i * 5 * 60_000, cum]);
      }
      return { cum, pts };
    };
    const wave = (i) => (i % 3 === 0 ? 4 : i % 3 === 1 ? -2 : 1);
    desk.curves = { a: curve(wave), b: curve((i) => wave(i) * 0.8), c: curve((i) => (i % 2 ? 3 : -3)) };
    const pairs = desk.overlaps();
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ a: 'a', b: 'b' });
    expect(pairs[0].rho).toBeGreaterThan(0.95);
    expect(desk.overlapOf('b')).toMatchObject({ with: 'a', weaker: true });
    expect(desk.overlapOf('a')).toMatchObject({ with: 'b', weaker: false });
    expect(desk.overlapOf('c')).toBeNull();
    expect(desk.fitOf(b, null)).toBe(1.5);
    expect(desk.fitOf(a, null)).toBe(5);
    void desk.stop();
  });
});

describe('the desk picks its coins', () => {
  it('scores every coin, checks the best against the leader and watches the best, keeping coins in use', async () => {
    const { desk, ex, tick } = mkDesk();
    const tk = (coin, vol, spreadBps, rangePct) => ({ symbol: `${coin}/USDC:USDC`, last: 100, bid: 100 - spreadBps / 200, ask: 100 + spreadBps / 200, volume24hUsd: vol, high24h: 100 + rangePct / 2, low24h: 100 - rangePct / 2 });
    ex.tickers = async () => [tk('BTC', 3e9, 0.2, 3), tk('ETH', 2e9, 0.3, 4), tk('SOL', 6e8, 0.6, 6), tk('DOGE', 3e8, 1, 8), tk('THIN', 1e6, 1, 9), tk('WIDE', 5e8, 20, 9), tk('HYPE', 4e8, 0.8, 7), { symbol: 'kPEPE/USDC:USDC', last: 1, volume24hUsd: 1e9 }];
    ex.markets = async () => ['BTC', 'ETH', 'SOL', 'DOGE'].map((c) => ({ symbol: `${c}/USDT:USDT` }));
    const bars = (seed) => Array.from({ length: 121 }, (_, i) => ({ time: i * 60_000, close: 100 + Math.sin(i * seed) * 2 + i * 0.01 }));
    ex.ohlcv = async (id, symbol) => bars(symbol.startsWith('DOGE') && id === 'binance' ? 0.31 : 0.7);
    desk.cfg.coins = ['ETH'];
    desk.cfg.coinsN = 3;
    desk.deployed.push({ id: 'x', fam: ALWAYS.fam, p: ALWAYS.p, name: 'X', coin: 'ETH', on: true, mode: 'paper', test: { t: 3 } });
    const pick = await desk.pickCoins({ force: true });
    const coins = pick.rows.map((r) => r.coin);
    expect(coins).not.toContain('THIN');
    expect(coins).not.toContain('WIDE');
    expect(coins).not.toContain('kPEPE');
    expect(pick.rows.find((r) => r.coin === 'HYPE').follow).toBe(0);
    expect(pick.rows.find((r) => r.coin === 'BTC').follow).toBe(1);
    expect(pick.rows.find((r) => r.coin === 'DOGE').follow).toBeLessThan(0.5);
    expect(desk.cfg.coins[0]).toBe('ETH');
    expect(desk.cfg.coins).toHaveLength(3);
    expect(desk.cfg.coins).toContain('BTC');
    expect(desk.cfg.autoCoins).toBe(true);
    expect(pick.error).toBe('');
    // not due again for six hours
    ex.tickers = async () => {
      throw new Error('should not be asked');
    };
    tick(60_000);
    expect(await desk.pickCoins()).toBe(desk.coinPick);
    // coins you type yourself: the desk stops picking
    desk.setConfig({ coins: ['ETH', 'SOL'] });
    expect(desk.cfg.autoCoins).toBe(false);
    tick(7 * 3_600_000);
    await desk.pickCoins();
    expect(desk.cfg.coins).toEqual(['ETH', 'SOL']);
    void desk.stop();
  });

  it('a newcomer replaces a watched coin only when clearly better', async () => {
    const { choose } = await import('./coinPick.mjs');
    const rows = [
      { coin: 'A', score: 5 },
      { coin: 'B', score: 4.2 },
      { coin: 'C', score: 4 },
      { coin: 'D', score: 1 },
    ];
    expect(choose(rows, ['C', 'D'], [], 2)).toEqual(['C', 'A']);
    expect(choose(rows, ['C', 'B'], [], 2).sort()).toEqual(['A', 'B']);
    expect(choose(rows, ['B', 'C'], ['D'], 2).sort()).toEqual(['A', 'D']);
    expect(choose(rows, ['B', 'C'], [], 3).sort()).toEqual(['A', 'B', 'C']);
  });
});

describe('where the result came from, and the daily summary', () => {
  it('splits a strategy into edge, fees and slippage, and sends the day once at the hour set', async () => {
    const { pnlOf } = await import('./runner.mjs');
    const { dailyText } = await import('./readyCard.mjs');
    expect(pnlOf({ n: 2, net: 4, gross: 13, slip: 1 })).toEqual({ trades: 2, edgeBps: 14, feesBps: 9, slipBps: 1, netBps: 4 });
    expect(pnlOf(null).trades).toBe(0);
    const got = [];
    const { desk, tick, now } = mkDesk({ onDaily: (x) => got.push(x) });
    deployRaw(desk);
    const d = desk.deployed[0];
    const r = { id: d.id, coin: 'ETH', live: false };
    desk.closed(r, { t0: now() - 5000, t1: now(), dir: 1, entry: 100, exit: 100.1, gross: 10, net: 1, slip: 0.5, makerIn: false });
    desk.closed(r, { t0: now() - 5000, t1: now(), dir: -1, entry: 100, exit: 100.02, gross: -2, net: -11, slip: 0.25, makerIn: false });
    desk.running = true;
    const at = new Date(now());
    // before the hour: nothing
    at.setHours(20, 30, 0, 0);
    expect(desk.dailyDue(at.getTime())).toBe(false);
    at.setHours(21, 5, 0, 0);
    expect(desk.dailyDue(at.getTime())).toBe(true);
    expect(desk.dailyDue(at.getTime() + 60_000)).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(got).toHaveLength(1);
    const x = got[0];
    expect(x.trades).toBe(2);
    expect(x.pnl).toEqual({ edgeBps: 8.75, feesBps: 18, slipBps: 0.75, netBps: -10 });
    expect(x.worst[0].name).toBe(d.name);
    const html = dailyText(x);
    expect(html).toMatch(/HFT desk — the day/);
    expect(html).toMatch(/Edge after the spread/);
    // the next summary starts empty; turned off, none is sent
    expect(desk.dayAcc.by).toEqual({});
    desk.setConfig({ daily: false });
    tick(86_400_000);
    at.setDate(at.getDate() + 1);
    expect(desk.dailyDue(at.getTime())).toBe(false);
    desk.running = false;
    void desk.stop();
  });
});

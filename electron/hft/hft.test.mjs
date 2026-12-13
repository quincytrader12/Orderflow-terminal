// The HFT desk's engine: the tape, the tick state, honest fills, the replay and the gauntlet.
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOOK, Cursor, LEAD, listTapes, readM1, TapeWriter, TRADE, m1Buf } from './tape.mjs';
import { TickState } from './state.mjs';
import { Runner, statsOf, lifeOf } from './runner.mjs';
import { FAMILIES, FAMILY_IDS, describe as words, mutateParams, nudgeParams, randomParams } from './families.mjs';
import { coverage, loadTape, replay } from './sim.mjs';
import { breedRound, familiesFor, firstStages, randomBeat, rngOf, stageRank } from './gauntlet.mjs';
import { PAPERS } from '../../src/lab/papers.ts';
import { LEARN, fitModels, learnWish, modelsFor, sampleTape, topFeature } from './learn.mjs';

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

/**
 * A synthetic market: the leader (Binance) moves first, our market follows `lagMs` later — with
 * occasional jumps, a 0.5 bps spread, trades on every move. `hours` long.
 */
async function synth(dir, { hours = 6, lagMs = 600, coin = 'ETH', seed = 3, jumpEvery = 40_000, jumpBps = 14, lead = true } = {}) {
  const w = new TapeWriter({ dir, now: () => T0 + hours * 3_600_000 });
  const r = rngOf(seed);
  const g = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r());
  const lead$ = [];
  let L = 2000;
  const n = (hours * 3_600_000) / 100;
  for (let i = 0; i < n; i++) {
    L *= Math.exp((0.4 * g()) / 1e4 + (r() < 100 / jumpEvery ? ((r() < 0.5 ? -1 : 1) * jumpBps) / 1e4 : 0));
    lead$.push(L);
  }
  const lagK = Math.round(lagMs / 100);
  let lastMid = NaN;
  const bars = new Map();
  for (let i = 0; i < n; i++) {
    const t = T0 + i * 100;
    const mid = lead$[Math.max(0, i - lagK)] * (1 + (0.1 * g()) / 1e4);
    const half = (mid * 0.25) / 1e4;
    if (lead && i % 1 === 0) w.push(coin, LEAD, t, lead$[i] - half, lead$[i] + half, 5, 5, 0, 0);
    if (i % 2 === 0) w.push(coin, BOOK, t + 1, mid - half, mid + half, 3 + r() * 4, 3 + r() * 4, 20, 20);
    if (Number.isFinite(lastMid) && mid !== lastMid && r() < 0.6) {
      const side = mid > lastMid ? 1 : -1;
      w.push(coin, TRADE, t + 2, side > 0 ? mid + half : mid - half, 0.1 + r(), side, 0, 0);
    }
    lastMid = mid;
    const m = Math.floor(t / 60_000) * 60_000;
    const b = bars.get(m) ?? { time: m, open: mid, high: mid, low: mid, close: mid, volume: 0, buyVolume: 0 };
    b.high = Math.max(b.high, mid);
    b.low = Math.min(b.low, mid);
    b.close = mid;
    b.volume += 1;
    bars.set(m, b);
  }
  for (const b of bars.values()) w.pushM1(coin, b);
  await w.close();
}

describe('the tape', () => {
  it('writes and reads back trades, books and leader ticks in order, a day per file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hft-'));
    try {
      const w = new TapeWriter({ dir, now: () => T0 + 2 * 86_400_000 });
      w.push('BTC', BOOK, T0 + 5, 100000, 100001, 1.5, 2.5, 10, 12);
      w.push('BTC', TRADE, T0 + 9, 100001, 0.25, 1, 0, 0);
      w.push('BTC', LEAD, T0 + 86_400_000 + 3, 99990, 99991, 1, 1, 0, 0);
      w.pushM1('BTC', { time: T0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10, buyVolume: 6 });
      await w.close();
      const days = listTapes(dir).BTC;
      expect(days.map((d) => d.name)).toEqual(['2026-12-01', '2026-12-02']);
      const tape = loadTape(dir, 'BTC');
      const c = new Cursor(tape.days[0].buf, tape.days[0].start);
      expect(c.next()).toBe(true);
      expect([c.kind, c.t, c.a, c.b, c.c, c.d, c.e, c.f]).toEqual([BOOK, T0 + 5, 100000, 100001, 1.5, 2.5, 10, 12]);
      expect(c.next()).toBe(true);
      expect([c.kind, c.t, c.a, c.b, c.c]).toEqual([TRADE, T0 + 9, 100001, 0.25, 1]);
      expect(c.next()).toBe(false);
      expect(tape.m1).toEqual([{ time: T0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10, buyVolume: 6 }]);
      expect(readM1(m1Buf([{ time: T0, open: 1, high: 1, low: 1, close: 1 }, { time: T0, open: 2, high: 2, low: 2, close: 2 }]))[0].close).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads only the newest records that fit its memory allowance, and bitcoin from the same moment on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hft-'));
    try {
      const w = new TapeWriter({ dir, now: () => T0 + 2 * 86_400_000 });
      for (let d = 0; d < 2; d++)
        for (let i = 0; i < 100; i++) {
          w.push('ETH', TRADE, T0 + d * 86_400_000 + i * 1000, 3000 + i, 1, 1);
          w.push('BTC', BOOK, T0 + d * 86_400_000 + i * 1000 + 1, 1e5, 1e5 + 1, 1, 1, 0, 0);
        }
      await w.close();
      const all = loadTape(dir, 'ETH');
      expect(all.days.map((d) => d.buf.length)).toEqual([3200, 3200]);
      // 1.5 days' worth: the whole newest day, the last half of the day before
      const some = loadTape(dir, 'ETH', { maxBytes: 4800 });
      expect(some.days.map((d) => d.buf.length)).toEqual([1600, 3200]);
      const c = new Cursor(some.days[0].buf, some.days[0].start);
      expect(c.next()).toBe(true);
      expect([c.t, c.a]).toEqual([T0 + 50_000, 3050]);
      // bitcoin for that first day starts where ETH's records start
      const b = new Cursor(some.benchDays.get(some.days[0].start), some.days[0].start);
      expect(b.next()).toBe(true);
      expect(b.t).toBe(T0 + 50_001);
      expect(some.benchDays.get(some.days[0].start).length).toBe(50 * 32);
      expect(loadTape(dir, 'ETH', { maxBytes: 10 }).days).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps under its size cap by deleting the oldest days (never today)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hft-'));
    try {
      const now = T0 + 3 * 86_400_000;
      const w = new TapeWriter({ dir, maxBytes: 32 * 150, now: () => now });
      for (let d = 0; d < 4; d++) for (let i = 0; i < 100; i++) w.push('ETH', TRADE, T0 + d * 86_400_000 + i, 1, 1, 1);
      await w.close();
      const gone = w.prune();
      expect(gone).toEqual(['ETH 2026-12-01', 'ETH 2026-12-02', 'ETH 2026-12-03']);
      expect(listTapes(dir).ETH.map((d) => d.name)).toEqual(['2026-12-04']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the tick state', () => {
  it('reads the recent range (before the last second) against the mid now', () => {
    const s = new TickState();
    // 20 s between 99.99/100.01 and 100.03/100.05 (mid 100 … 100.04), then a jump to mid 100.10
    for (let t = 0; t <= 20_000; t += 200) {
      const m = t % 2000 < 1000 ? 100 : 100.04;
      s.onBook(t, m - 0.01, m + 0.01, 5, 5);
    }
    s.onBook(21_500, 100.09, 100.11, 5, 5);
    const r = s.rangeBps(15_000, 21_500);
    expect(r[0]).toBeCloseTo(((100.04 - 100.1) / 100.1) * 1e4, 3);
    expect(r[1]).toBeCloseTo(((100.1 - 100) / 100.1) * 1e4, 3);
    expect(s.rangeBps(15_000, 21_500)).toBe(r);
    expect(new TickState().rangeBps(5000, 0)).toBeNull();
  });

  it('reads order-flow imbalance the way Cont, Kukanov & Stoikov define it', () => {
    const s = new TickState();
    s.onBook(0, 100, 101, 5, 5);
    // more size at the bid, same prices: +3 of buying pressure
    s.onBook(100, 100, 101, 8, 5);
    expect(s.ofi[0]).toBeCloseTo(3, 6);
    // the ask is lifted to a higher price (its old size gone): + the old ask size
    s.onBook(200, 100, 102, 8, 4);
    expect(s.ofi[0] * Math.exp((Math.LN2 * 100) / 1000)).toBeGreaterThan(3 + 5 - 0.5);
    expect(s.ofiN(0, 200)).toBeGreaterThan(0);
  });

  it('reads queue imbalance, the microprice, flow, bursts, the lead gap and the pair residual', () => {
    const s = new TickState();
    s.onBook(0, 100, 100.02, 9, 1);
    expect(s.imb1).toBeCloseTo(0.8, 6);
    // a heavy bid pulls the microprice toward the ask
    expect(s.microBps).toBeGreaterThan(0);
    for (let i = 0; i < 20; i++) s.onTrade(1000 + i * 10, 100.02, 1, 1);
    expect(s.flowImb(0)).toBeCloseTo(1, 6);
    expect(s.burst(1200)).toBeGreaterThan(1);
    // the leader at a steady difference, then a jump: the gap shows the jump, not the basis
    for (let i = 0; i < 50; i++) s.onLead(2000 + i * 100, 100.5, 100.52);
    expect(Math.abs(s.gapBps)).toBeLessThan(5);
    s.onLead(7100, 100.6, 100.62);
    expect(s.gapBps).toBeGreaterThan(8);
    expect(s.leadRetBps(500, 7100)).toBeGreaterThan(8);
  });
});

describe('honest fills', () => {
  const p = { tp: 5, sl: 5, hold: 60, cool: 0, maxSpread: 5, maker: 0, tpMaker: 0, ttl: 2, flip: 0, bias: 'none', h: 0, k: 0.5, micro: 0 };
  const ev = (kind, a = 0, b = 0, c = 0) => ({ kind, a, b, c });

  it('a taken entry fills after the latency at the price then, and gives up if the price ran past its band', () => {
    const r = new Runner({ fam: 'ofi', p, costs: { latMs: 250, bandBps: 8, slipBps: 0 } });
    const s = new TickState();
    s.onBook(0, 100, 100.01, 5, 5);
    s.onBook(100, 100, 100.01, 50, 5);
    r.F = { ...r.F, wish: () => 1 };
    r.step(s, 100, ev(BOOK));
    expect(r.state).toBe('pendIn');
    s.onBook(200, 100.02, 100.03, 5, 5);
    r.step(s, 200, ev(BOOK));
    expect(r.state).toBe('pendIn');
    s.onBook(360, 100.02, 100.03, 5, 5);
    r.step(s, 360, ev(BOOK));
    expect(r.state).toBe('in');
    expect(r.pos.entry).toBeCloseTo(100.03, 6);
    // a second runner whose price runs 20 bps away while its order travels: missed
    const q = new Runner({ fam: 'ofi', p, costs: { latMs: 250, bandBps: 8, slipBps: 0 } });
    q.F = { ...q.F, wish: () => 1 };
    const s2 = new TickState();
    s2.onBook(0, 100, 100.01, 5, 5);
    q.step(s2, 0, ev(BOOK));
    s2.onBook(300, 100.2, 100.21, 5, 5);
    q.step(s2, 300, ev(BOOK));
    expect(q.state).toBe('flat');
    expect(q.tot.iocMissed).toBe(1);
  });

  it('a resting order waits for the size ahead of it to trade', () => {
    const r = new Runner({ fam: 'ofi', p: { ...p, maker: 1, ttl: 10 }, costs: { latMs: 100 } });
    r.F = { ...r.F, wish: () => 1 };
    const s = new TickState();
    s.onBook(0, 100, 100.01, 3, 5);
    r.step(s, 0, ev(BOOK));
    expect(r.rest.length).toBe(1);
    s.onBook(200, 100, 100.01, 3, 5);
    r.step(s, 200, ev(BOOK));
    expect(r.rest[0].queue).toBe(3);
    // 2 traded at our price: one still ahead of us
    s.onTrade(300, 100, 2, -1);
    r.step(s, 300, ev(TRADE, 100, 2, -1));
    expect(r.state).toBe('flat');
    s.onTrade(400, 100, 1.5, -1);
    r.step(s, 400, ev(TRADE, 100, 1.5, -1));
    expect(r.state).toBe('in');
    expect(r.pos.maker).toBe(true);
  });

  it('charges taker and maker fees on each side and a stop fills where the price is then', () => {
    const r = new Runner({ fam: 'ofi', p, costs: { latMs: 0, slipBps: 0, takerBps: 4.5, makerBps: 1.5 } });
    const s = new TickState();
    s.onBook(0, 100, 100, 5, 5);
    r.open(1, 100, 0, false, s);
    s.onBook(1000, 99.9, 99.91, 5, 5);
    r.step(s, 1000, ev(BOOK));
    expect(r.state).toBe('pendOut');
    s.onBook(1001, 99.8, 99.81, 5, 5);
    r.step(s, 1001, ev(BOOK));
    const tr = r.trades[0];
    expect(tr.why).toBe('stop');
    expect(tr.gross).toBeCloseTo(-20, 6);
    expect(tr.net).toBeCloseTo(-29, 6);
  });

  it('works out the numbers: trades a day, win rate, net bps, t, drawdown', () => {
    const xs = [1, -1, 2, 3, -2].map((net, i) => ({ t0: i * 3_600_000, t1: i * 3_600_000 + 5000, net, gross: net + 9, makerIn: false }));
    const s = statsOf(xs, 0, 5 * 3_600_000);
    expect(s.trades).toBe(5);
    expect(s.perDay).toBeCloseTo(24, 6);
    expect(s.winRate).toBeCloseTo(0.6, 6);
    expect(s.avgNet).toBeCloseTo(0.6, 6);
    expect(s.maxDD).toBeCloseTo(2 / 1e4, 9);
    expect(s.holdS).toBeCloseTo(5, 6);
  });
});

describe('the families', () => {
  it('each cites its research, has words, and breeds, mutates and nudges inside its ranges', () => {
    const rng = rngOf(9);
    for (const f of FAMILY_IDS) {
      for (const id of FAMILIES[f].papers) expect(PAPERS[id], `${f} cites ${id}`).toBeDefined();
      const p = randomParams(f, rng);
      expect(words(f, p).length).toBeGreaterThan(40);
      const m = mutateParams(f, p, rng);
      const n = nudgeParams(f, p, rng);
      for (const q of [p, m, n]) for (const v of Object.values(q)) if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
      expect(p.sl).toBeGreaterThanOrEqual(p.tp / 3 - 0.5);
    }
  });
});

describe('the v2.11.1 families read the tick as their papers say', () => {
  // a stand-in for the tick state: only the numbers the families read
  const st = (o = {}) => ({ sigmaBps: 1, vpin: 0.5, imb1: 0, imb5: 0, microBps: 0, spreadBps: 1, gapBps: 0, mid: 100, bid: 99.99, ask: 100.01, retBps: () => 0, flowImb: () => 0, ofiZ: () => 0, leadRetBps: () => 0, leadAge: () => 100, ...o });
  const F = FAMILIES;
  it('overshoot reversal fades a move far beyond the volatility, pushed by takers', () => {
    const p = { w: 0, z: 2, taker: 1, f: 0.5 };
    expect(F.revert.wish(st({ retBps: () => 10, flowImb: () => 0.8 }), p, 0)).toBe(-1);
    expect(F.revert.wish(st({ retBps: () => 10, flowImb: () => 0.1 }), p, 0)).toBe(0);
    expect(F.revert.wish(st({ retBps: () => 2 }), p, 0)).toBe(0);
  });
  it('micro trend goes with a move the last seconds and the flow agree with', () => {
    const p = { w: 1, z: 1.5, r: 1, fl: 1 };
    expect(F.tsmom.wish(st({ retBps: (ms) => (ms === 3000 ? -2 : -20), flowImb: () => -0.4 }), p, 0)).toBe(-1);
    expect(F.tsmom.wish(st({ retBps: (ms) => (ms === 3000 ? 2 : -20), flowImb: () => -0.4 }), p, 0)).toBe(0);
  });
  it('toxic flow follows one-sided flow only when VPIN is high', () => {
    const p = { v: 0.6, f: 0.5, h: 1, ofi: 0 };
    expect(F.toxic.wish(st({ vpin: 0.7, flowImb: () => 0.7 }), p, 0)).toBe(1);
    expect(F.toxic.wish(st({ vpin: 0.4, flowImb: () => 0.7 }), p, 0)).toBe(0);
  });
  it('deep-book pressure trades toward the thin side unless the best queue is strongly against it', () => {
    const p = { th: 0.4, x: 0.2, ofi: 0 };
    expect(F.depth.wish(st({ imb5: -0.6, imb1: 0 }), p, 0)).toBe(-1);
    expect(F.depth.wish(st({ imb5: -0.6, imb1: 0.5 }), p, 0)).toBe(0);
  });
  it('impact fade trades against an extreme imbalance that already moved the price', () => {
    const p = { h: 0, k: 3, m: 2 };
    expect(F.ofirev.wish(st({ ofiZ: () => 4, retBps: () => 3 }), p, 0)).toBe(-1);
    expect(F.ofirev.wish(st({ ofiZ: () => 4, retBps: () => 0.5 }), p, 0)).toBe(0);
  });
  it('lone move trades back a move the leader did not make, and gets out once they line up', () => {
    const p = { w: 1, m: 2, q: 0.3, close: 0.3 };
    expect(F.lone.wish(st({ retBps: () => 4, leadRetBps: () => 0.2, gapBps: -3 }), p, 0)).toBe(-1);
    expect(F.lone.wish(st({ retBps: () => 4, leadRetBps: () => 3, gapBps: -1 }), p, 0)).toBe(0);
    expect(F.lone.wish(st({ retBps: () => 4, leadRetBps: () => 0, gapBps: -3, leadAge: () => 5000 }), p, 0)).toBe(0);
    expect(F.lone.out(st({ gapBps: -0.2 }), p, -1)).toBe(true);
    expect(F.lone.out(st({ gapBps: -3 }), p, -1)).toBe(false);
  });
  it('leader move + our flow joins the catch-up while the gap is still open', () => {
    const p = { lag: 1, r: 2, k: 1, g: 1 };
    expect(F.leadflow.wish(st({ leadRetBps: () => 3, gapBps: 2, ofiZ: () => 1.5 }), p, 0)).toBe(1);
    expect(F.leadflow.wish(st({ leadRetBps: () => 3, gapBps: 0.2, ofiZ: () => 1.5 }), p, 0)).toBe(0);
  });
  it('flow-aware market making widens with volatility, leans with the flow and steps away from toxic flow', () => {
    const p = { half: 1, vk: 1, lean: 1, vpin: 0.8 };
    const calm = F.mmflow.quotes(st({ sigmaBps: 0 }), p);
    const wild = F.mmflow.quotes(st({ sigmaBps: 3 }), p);
    expect(wild.ask - wild.bid).toBeGreaterThan(calm.ask - calm.bid);
    const up = F.mmflow.quotes(st({ ofiZ: () => 2 }), p);
    // flow pushing up: the offer (the side that would be run over) steps further away
    expect(up.ask).toBeGreaterThan(calm.ask);
    expect(F.mmflow.quotes(st({ ofiZ: () => -2 }), p).bid).toBeLessThan(calm.bid);
    expect(F.mmflow.quotes(st({ vpin: 0.9 }), p)).toBeNull();
  });
  it('queue depletion trades through the side whose best queue is nearly gone', () => {
    const p = { q: 0.2, o: 3, ofi: 0 };
    expect(F.deplete.wish(st({ depth: 10, aq1: 1, bq1: 9 }), p, 0)).toBe(1);
    expect(F.deplete.wish(st({ depth: 10, bq1: 1, aq1: 9 }), p, 0)).toBe(-1);
    expect(F.deplete.wish(st({ depth: 10, aq1: 5, bq1: 9 }), p, 0)).toBe(0);
    expect(F.deplete.wish(st({ depth: 10, aq1: 1, bq1: 2 }), p, 0)).toBe(0);
  });
  it('quiet-range breakout goes with a break out of a narrow range, with the flow', () => {
    const p = { w: 1, c: 1.5, x: 0.5, fl: 1 };
    // range 15 s: the mid is 1 bp above the old high, 4 bps above the low → width 3 bps, quiet enough (1.5 × 1 × √15 ≈ 5.8)
    expect(F.rangebreak.wish(st({ rangeBps: () => [-1, 4], flowImb: () => 0.4 }), p, 0)).toBe(1);
    expect(F.rangebreak.wish(st({ rangeBps: () => [-1, 4], flowImb: () => -0.4 }), p, 0)).toBe(0);
    expect(F.rangebreak.wish(st({ rangeBps: () => [4, -1], flowImb: () => -0.4 }), p, 0)).toBe(-1);
    // a wide range is not quiet
    expect(F.rangebreak.wish(st({ rangeBps: () => [-1, 20], flowImb: () => 0.4 }), p, 0)).toBe(0);
    expect(F.rangebreak.wish(st({ rangeBps: () => null }), p, 0)).toBe(0);
  });
  it('trend pullback rejoins a run after a dip, once the takers turn back', () => {
    const p = { w: 1, z: 1.5, pb: 1, turn: 1 };
    expect(F.pullback.wish(st({ retBps: (ms) => (ms === 3000 ? -2 : 20), flowImb: () => 0.3 }), p, 0)).toBe(1);
    expect(F.pullback.wish(st({ retBps: (ms) => (ms === 3000 ? 1 : 20), flowImb: () => 0.3 }), p, 0)).toBe(0);
    expect(F.pullback.wish(st({ retBps: (ms) => (ms === 3000 ? -2 : 20), flowImb: () => -0.3 }), p, 0)).toBe(0);
  });
  it('exhaustion fade trades against a one-sided push whose takers stopped and price stalled', () => {
    const p = { m: 5, f: 0.5, st: 1 };
    const flow = (a, b) => (h) => (h === 2 ? a : b);
    expect(F.exhaust.wish(st({ retBps: (ms) => (ms === 1000 ? 0 : 10), flowImb: flow(0.8, -0.1) }), p, 0)).toBe(-1);
    expect(F.exhaust.wish(st({ retBps: (ms) => (ms === 1000 ? 0 : 10), flowImb: flow(0.8, 0.5) }), p, 0)).toBe(0);
    expect(F.exhaust.wish(st({ retBps: (ms) => (ms === 1000 ? 1 : 10), flowImb: flow(0.8, -0.1) }), p, 0)).toBe(0);
    expect(F.exhaust.wish(st({ retBps: () => 2, flowImb: flow(0.8, -0.1) }), p, 0)).toBe(0);
  });
  it('microprice market making quotes around the microprice and drops the side about to be run over', () => {
    const p = { half: 1, skew: 0, tip: 0.6, vpin: 0.8 };
    const both = F.mmmicro.quotes(st({}), p, 0);
    expect(both.bid > 0 && both.ask > 0).toBe(true);
    const up = F.mmmicro.quotes(st({ imb1: 0.8, microBps: 0.5 }), p, 0);
    expect(up.bid > 0).toBe(true);
    expect(Number.isNaN(up.ask)).toBe(true);
    const down = F.mmmicro.quotes(st({ imb1: -0.8, microBps: -0.5 }), p, 0);
    expect(Number.isNaN(down.bid)).toBe(true);
    expect(F.mmmicro.quotes(st({ vpin: 0.9 }), p, 0)).toBeNull();
  });
});

describe('the replay and the gauntlet', () => {
  it('finds the leader–lag edge planted in the tape, and the rest of the gauntlet holds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hft-'));
    try {
      await synth(dir, { hours: 6 });
      const tape = loadTape(dir, 'ETH');
      expect(familiesFor(tape)).toContain('leadlag');
      expect(familiesFor(tape)).not.toContain('pairs');
      const cov = coverage(tape.days);
      expect(cov.covered / 3_600_000).toBeGreaterThan(5.9);
      // a hand-made lead–lag strategy: in when the leader is 4 bps ahead after a 4 bps move
      const p = { tp: 10, sl: 12, hold: 5, cool: 0, maxSpread: 3, maker: 0, tpMaker: 0, ttl: 2, flip: 0, bias: 'none', g: 4, lag: 1, r: 4, close: 0.2 };
      const { runners } = replay(tape, [{ fam: 'leadlag', p }]);
      const s = statsOf(runners[0].trades, -Infinity, Infinity, cov.covered);
      expect(s.trades).toBeGreaterThan(100);
      expect(s.avgNet).toBeGreaterThan(0);
      // the same strategy with the leader switched off sees nothing
      const state = {};
      let best = null;
      for (let k = 0; k < 6; k++) best = breedRound(tape, state, { batch: 24, seed: 100 + k }).best;
      expect(state.tried).toBe(144);
      const lead = state.cands.filter((c) => c.fam === 'leadlag');
      expect(lead.length).toBeGreaterThan(0);
      expect(stageRank(lead[0].stage)).toBeGreaterThanOrEqual(stageRank('holdout'));
      expect(best.oos.trades).toBeGreaterThan(0);
      for (const c of state.cands) expect(c.rule.length).toBeGreaterThan(40);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('a random walk with no leader has no edge: nothing gets past the unseen tape at real costs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hft-'));
    try {
      await synth(dir, { hours: 4, lagMs: 0, lead: false, seed: 11 });
      const tape = loadTape(dir, 'ETH');
      const state = {};
      for (let k = 0; k < 4; k++) breedRound(tape, state, { batch: 24, seed: 300 + k });
      expect(state.cands.filter((c) => stageRank(c.stage) >= stageRank('costs'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('random bots: an edge beats them, noise does not', () => {
    const samples = { t: [], bid: [], ask: [] };
    for (let i = 0; i < 3600; i++) {
      samples.t.push(i * 1000);
      samples.bid.push(100);
      samples.ask.push(100.001);
    }
    const good = Array.from({ length: 50 }, (_, i) => ({ t0: i * 60_000, t1: i * 60_000 + 5000, net: 3 }));
    expect(randomBeat(good, samples, { takerBps: 4.5 }, 0, 3_600_000)).toBe(100);
    const bad = good.map((x) => ({ ...x, net: -20 }));
    expect(randomBeat(bad, samples, { takerBps: 4.5 }, 0, 3_600_000)).toBe(0);
  });

  it('a sniper that trades once in a while is stopped at the pace check', () => {
    const cov = { from: 0, to: 10 * 86_400_000, between: (a, b) => b - a };
    const xs = Array.from({ length: 80 }, (_, i) => ({ t0: i * 3 * 3_600_000, t1: i * 3 * 3_600_000 + 9000, net: 2 + (i % 3), gross: 11, makerIn: false }));
    const fs = firstStages(xs, cov, 7 * 86_400_000);
    expect(fs.stage).toBe('holdout');
    expect(fs.why).toMatch(/trades a day/);
  });
});

describe('a strategy\'s whole record from its running totals', () => {
  it('matches the trade-by-trade numbers, and keeps counting after old trades are dropped', () => {
    const all = new Runner({ fam: 'qimb', p: { tp: 5, sl: 5, hold: 10, cool: 0, maxSpread: 9, maker: 0, tpMaker: 0, ttl: 1, flip: 0, bias: 'none' } });
    const few = new Runner({ fam: 'qimb', p: all.p, keep: 10 });
    const r = rngOf(5);
    for (let i = 0; i < 200; i++) {
      const px = 100 * (1 + (r() * 30 - 12) / 1e4);
      for (const x of [all, few]) {
        x.pos = { dir: 1, entry: 100, at: i * 1000, maker: false };
        x.close(px, i * 1000 + 500, 'time', false);
      }
    }
    const s = statsOf(all.trades);
    for (const x of [all, few]) {
      const L = lifeOf(x.tot);
      expect(L.trades).toBe(200);
      expect(L.wins + L.losses).toBe(200);
      expect(L.winRate).toBeCloseTo(s.winRate, 9);
      expect(L.avgNet).toBeCloseTo(s.avgNet, 9);
      expect(L.pf).toBeCloseTo(s.pf, 9);
      expect(L.t).toBeCloseTo(s.t, 6);
    }
    expect(few.trades.length).toBe(10);
  });
});

describe('order handling while an entry rests', () => {
  const P = { th: 0.2, deep: 0, mic: 0, tp: 30, sl: 30, hold: 30, cool: 0, maxSpread: 5, maker: 1, tpMaker: 0, ttl: 10, flip: 0, bias: 'none' };
  const mk = (extra) => {
    const s = new TickState();
    const r = new Runner({ fam: 'qimb', coin: 'ETH', p: { ...P, ...extra }, costs: { latMs: 0 } });
    return { s, r, book: (t, bid, ask, bq, aq) => (s.onBook(t, bid, ask, bq, aq), r.step(s, t, { kind: 0 })) };
  };
  it('pull: the resting buy goes the moment the queues turn against it', () => {
    const { r, book } = mk({ pull: 1 });
    book(0, 100, 100.01, 9, 1);
    book(10, 100, 100.01, 9, 1);
    expect(r.rest.length).toBe(1);
    book(20, 100, 100.01, 1, 9);
    expect(r.rest.length).toBe(0);
    expect(r.tot.pulled).toBe(1);
    // without the gene it stays
    const b = mk({});
    b.book(0, 100, 100.01, 9, 1);
    b.book(10, 100, 100.01, 9, 1);
    b.book(20, 100, 100.01, 1, 9);
    expect(b.r.rest.length).toBe(1);
  });
  it('chase: the price moved up away from the resting buy and the signal holds — re-posted at the new best, a limited number of times', () => {
    const { r, book } = mk({ chase: 1 });
    book(0, 100, 100.01, 9, 1);
    book(10, 100, 100.01, 9, 1);
    expect(r.rest[0].px).toBe(100);
    book(20, 100.01, 100.02, 9, 1);
    expect(r.tot.chased).toBe(1);
    book(30, 100.01, 100.02, 9, 1);
    expect(r.rest[0].px).toBe(100.01);
    // once only: the next move away leaves it where it is
    book(40, 100.01, 100.02, 9, 1);
    book(50, 100.02, 100.03, 9, 1);
    expect(r.tot.chased).toBe(1);
    expect(r.rest[0].px).toBe(100.01);
  });
  it('live: the order is cancelled through the executor (its time runs out now), not dropped', () => {
    const s = new TickState();
    const live = { rest: () => {}, enter: () => {}, exit: () => {} };
    const r = new Runner({ fam: 'qimb', coin: 'ETH', p: { ...P, pull: 1 }, costs: { latMs: 0 }, live });
    s.onBook(0, 100, 100.01, 9, 1);
    r.step(s, 0, { kind: 0 });
    for (const e of r.rest) Object.assign(e, { live: true, until: 99_999 });
    s.onBook(20, 100, 100.01, 1, 9);
    r.step(s, 20, { kind: 0 });
    expect(r.rest.length).toBe(1);
    expect(r.rest[0].until).toBe(20);
    r.step(s, 21, { kind: 0 });
    expect(r.tot.pulled).toBe(1);
  });
});

describe('the learned model', () => {
  it('learns the planted leader edge from the training part only, and trades it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hft-'));
    try {
      await synth(dir, { hours: 3 });
      const tape = loadTape(dir, 'ETH');
      const cov = coverage(tape.days);
      const splitT = cov.at(0.7);
      const smp = sampleTape(tape, splitT, cov.between(cov.from, splitT));
      expect(smp.n).toBeGreaterThan(LEARN.minN);
      for (let i = 0; i < smp.n; i++) expect(smp.T[i]).toBeLessThan(splitT);
      const models = fitModels(smp, { now: 1 });
      const m = models[0];
      expect(m.up.w).toHaveLength(LEARN.F);
      expect(m.hit).toBeGreaterThan(m.base * 2);
      expect(['leader move 0.5 s', 'gap to the leader']).toContain(topFeature(m));
      // the leader jumped up: the model wants in long; down: short
      const at = (gap, lead) => ({ bid: 100, ask: 100.01, imb1: 0, imb5: 0, microBps: 0, spreadBps: 1, ofiZ: () => 0, flowImb: () => 0, burst: () => 1, vpin: 0.5, retBps: () => 0, sigmaBps: 1, rangeBps: () => null, leadRetBps: () => lead, gapBps: gap });
      const w = Math.sign(m.up.w[16] + m.up.w[17]);
      expect(learnWish(at(8 * w, 8 * w), m, 0.3, 1)).toBe(1);
      expect(learnWish(at(-8 * w, -8 * w), m, 0.3, 2)).toBe(-1);
      expect(learnWish(at(0, 0), m, 0.5, 3)).toBe(0);
      // the breeder fits once for the coin and keeps it until the tape has grown
      const state = {};
      expect(modelsFor(tape, state, cov, splitT, 5)).toBe(state.learn.models);
      expect(modelsFor(tape, state, cov, splitT + 60_000, 6)).toBe(state.learn.models);
      expect(state.learn.at).toBe(5);
      // a strategy on the model, through the replay: it trades and makes money on the unseen part
      const p = { tp: 10, sl: 12, hold: 5, cool: 0, maxSpread: 3, maker: 0, tpMaker: 0, ttl: 2, flip: 0, pull: 0, chase: 0, bias: 'none', th: 0.5, hz: 0, m };
      const { runners } = replay(tape, [{ fam: 'learn', p }], { from: splitT });
      const s = statsOf(runners[0].trades, -Infinity, Infinity, cov.between(splitT, cov.to));
      expect(s.trades).toBeGreaterThan(20);
      expect(s.avgNet).toBeGreaterThan(0);
      expect(words('learn', p)).toMatch(/logistic model on 18/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('the breeder fits the model on its own training part and drops it when the tape is too short', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hft-'));
    try {
      await synth(dir, { hours: 3 });
      const tape = loadTape(dir, 'ETH');
      const state = {};
      breedRound(tape, state, { batch: 60, seed: 41 });
      expect(state.learn.models.filter(Boolean).length).toBe(3);
      const splitT = coverage(tape.days).at(0.7);
      expect(state.learn.splitT).toBe(splitT);
      for (const c of state.cands.filter((x) => x.fam === 'learn')) expect(c.p.m.at).toBe(state.learn.at);
      expect(fitModels({ n: 10, X: new Float32Array(10 * LEARN.F), T: new Float64Array(10), M: new Float64Array(10), S: new Int32Array(10) })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

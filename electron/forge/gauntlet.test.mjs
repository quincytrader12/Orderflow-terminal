import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pbo, deflatedSharpe, mcDrawdown, walkForward, consistency, Phi, PhiInv } from './gauntlet.mjs';
import { BotSim, statsOf } from './sim.mjs';
import { mergeBars, readRows, barsFile, toData } from './bars.mjs';

const MIN = 60_000;
const DAY = 86_400_000;
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const gauss = (r) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
const dirs = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('forge gauntlet statistics', () => {
  it('PBO: pure noise overfits about half the time, one real edge almost never', () => {
    const r = rng(3);
    // one noise matrix can land anywhere: the average over many is about a half
    let sum = 0;
    for (let k = 0; k < 40; k++) sum += pbo(Array.from({ length: 30 }, () => Array.from({ length: 8 }, () => gauss(r))));
    expect(sum / 40).toBeGreaterThan(0.35);
    expect(sum / 40).toBeLessThan(0.65);
    const noise = Array.from({ length: 40 }, () => Array.from({ length: 8 }, () => gauss(r)));
    const edge = noise.map((row, i) => (i === 0 ? row.map((x) => x + 6) : row));
    expect(pbo(edge)).toBeLessThan(0.05);
  });

  it('the normal distribution and its inverse agree', () => {
    for (const p of [0.01, 0.2, 0.5, 0.9, 0.999]) expect(Phi(PhiInv(p))).toBeCloseTo(p, 3);
  });

  it('deflated Sharpe falls as more bots were tried', () => {
    const st = { trades: 120, sharpe: 0.25, skew: 0, kurt: 3 };
    const few = deflatedSharpe(st, 2);
    const many = deflatedSharpe(st, 5000);
    expect(few).toBeGreaterThan(0.95);
    expect(many).toBeLessThan(few);
    expect(deflatedSharpe({ trades: 2, sharpe: 1 }, 10)).toBe(0);
  });

  it('Monte Carlo drawdown is at least the drawdown of the worst run in a row', () => {
    const trades = [1, 1, -1, -1, -1, 2, 1, -1, 1, 1].map((r) => ({ r }));
    expect(mcDrawdown(trades)).toBeGreaterThanOrEqual(3);
    expect(Number.isNaN(mcDrawdown([{ r: 1 }]))).toBe(true);
  });

  it('walk-forward keeps a steady bot and throws out one that only worked early', () => {
    const w = { tFrom: 0, tTo: 60 * DAY };
    const steadyTrades = Array.from({ length: 300 }, (_, i) => ({ t0: i * 0.2 * DAY, r: i % 2 ? 1.2 : -0.6 }));
    const early = Array.from({ length: 300 }, (_, i) => ({ t0: i * 0.2 * DAY, r: i < 100 ? 1.5 : -0.5 }));
    expect(walkForward([{ trades: steadyTrades }], w).ok).toBe(true);
    expect(walkForward([{ trades: early }], w).ok).toBe(false);
  });

  it('consistency: profit spread over time and coins scores higher than one lucky stretch', () => {
    const spread = [];
    const lucky = [];
    for (let i = 0; i < 80; i++) {
      const t0 = i * 0.5 * DAY;
      spread.push({ t0, coin: i % 2 ? 'BTC' : 'ETH', r: i % 3 ? 0.6 : -0.5 });
      lucky.push({ t0, coin: i % 2 ? 'BTC' : 'ETH', r: i < 10 ? 5 : -0.3 });
    }
    expect(consistency(spread, 0, 40 * DAY).score).toBeGreaterThan(consistency(lucky, 0, 40 * DAY).score);
  });
});

describe('forge bar simulator', () => {
  const costs = { takerBps: 4.5, makerBps: 1.5, slipBps: 1, thrBps: 1 };
  it('a limit fills only when price trades through it, at its price, as a maker', () => {
    const s = new BotSim({ costs });
    s.place({ dir: 1, type: 'limit', entry: 100, stop: 99, target: 102, hold: 60, ttl: 10 * MIN }, 0);
    expect(s.bar(MIN, 100.5, 100.6, 100.0, 100.2)).toBe(null);
    expect(s.state).toBe('pending');
    s.bar(2 * MIN, 100.2, 100.3, 99.95, 100.1);
    expect(s.state).toBe('in');
    expect(s.pos.entry).toBe(100);
    const tr = s.bar(3 * MIN, 100.1, 102.5, 100, 102.3);
    expect(tr.why).toBe('target');
    expect(tr.makerIn).toBe(true);
    expect(tr.r).toBeCloseTo((200 - 3) / 100, 2);
  });

  it('a minute touching both the stop and the target is a loss; a gap through the stop fills at the open', () => {
    const s = new BotSim({ costs });
    s.place({ dir: 1, type: 'market', stop: 99, target: 101, hold: 60, ttl: 10 * MIN }, 0);
    s.bar(MIN, 100, 100.2, 99.8, 100);
    const tr = s.bar(2 * MIN, 100, 101.5, 98.9, 100);
    expect(tr.why).toBe('stop');
    expect(tr.r).toBeLessThan(-1);
    s.place({ dir: 1, type: 'market', stop: 99, target: 101, hold: 60, ttl: 20 * MIN }, 3 * MIN);
    s.bar(4 * MIN, 100, 100.2, 99.8, 100);
    const gap = s.bar(5 * MIN, 98, 98.5, 97.5, 98);
    expect(gap.exit).toBeLessThan(98.01);
  });

  it('an order whose time ran out is dropped; statistics add up', () => {
    const s = new BotSim({ costs });
    s.place({ dir: -1, type: 'limit', entry: 101, stop: 102, target: 99, hold: 60, ttl: 2 * MIN }, 0);
    s.bar(MIN, 100, 100.5, 99.9, 100.1);
    s.bar(2 * MIN, 100, 100.5, 99.9, 100.1);
    expect(s.state).toBe('flat');
    expect(s.tot.expired).toBe(1);
    const st = statsOf([{ r: 1, net: 10, t0: 0, t1: MIN }, { r: -1, net: -10, t0: 0, t1: MIN }, { r: 2, net: 20, t0: 0, t1: MIN }]);
    expect(st.trades).toBe(3);
    expect(st.sumR).toBe(2);
    expect(st.pf).toBe(3);
  });
});

describe('forge candles on disk', () => {
  it('merges (newer wins), drops bad rows, and fills gaps with flat minutes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bars-'));
    dirs.push(dir);
    const t0 = Date.UTC(2026, 0, 1);
    const bar = (t, c) => ({ time: t, open: c, high: c + 1, low: c - 1, close: c, volume: 1 });
    mergeBars(dir, 'BTC', [bar(t0, 100), bar(t0 + MIN, 101), bar(t0 + 3 * MIN, 103), { time: t0 + 5, open: 1, high: 1, low: 1, close: 1 }]);
    const info = mergeBars(dir, 'BTC', [bar(t0 + MIN, 111)]);
    expect(info.rows).toBe(3);
    const rows = readRows(barsFile(dir, 'BTC'));
    expect(rows[6 + 4]).toBe(111);
    const d = toData(rows, null, 30);
    expect(d.t.length).toBe(4);
    expect(d.c[2]).toBe(111);
    expect(d.v[2]).toBe(0);
    expect(d.c[3]).toBe(103);
  });
});

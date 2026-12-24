import { describe, it, expect } from 'vitest';
import { BotSim, FORGE_COSTS, managed, MAX_HOLD } from './sim.mjs';
import { COUNT, TurnLog, gaugeNow, readGauge, signNames } from './gauge.mjs';

const MIN = 60_000;
const T0 = Date.UTC(2026, 5, 1);
const COSTS = { slipBps: 0, takerBps: 0, makerBps: 0, thrBps: 0 };

/** a long from 100, stop 99 (1 R = 1), target 110 (10 R): it runs to +8 R, then falls back through the stop */
function runAndReverse(sim) {
  sim.place({ dir: 1, type: 'market', entry: 100, stop: 99, target: 110, hold: 600, ttl: T0 + 10 * MIN, be: 0, lk: sim.lk, lkAt: 2, mo: sim.mo }, T0);
  let t = T0;
  const bar = (o, h, l, c) => sim.bar((t += MIN), o, h, l, c);
  bar(100, 100.2, 99.9, 100.1);
  const path = [];
  for (let k = 1; k <= 16; k++) path.push(100 + k * 0.5); // up to 108 (+8 R)
  for (let k = 1; k <= 20; k++) path.push(108 - k * 0.5); // back down to 98
  let prev = 100.1;
  for (const c of path) {
    bar(prev, Math.max(prev, c) + 0.05, Math.min(prev, c) - 0.05, c);
    prev = c;
    if (sim.state === 'flat') break;
  }
  return sim.trades.at(-1);
}

describe('position management', () => {
  it('a bot fitted with no management still gets it: a +8 R run is never given back to the stop', () => {
    const s = new BotSim({ costs: COSTS });
    const tr = runAndReverse(s);
    expect(tr.why).toBe('profit lock');
    expect(tr.r).toBeGreaterThan(3.5);
    expect(tr.peak).toBeGreaterThanOrEqual(8);
  });

  it('the stop goes to breakeven once the trade has run 1 R', () => {
    expect(managed({ be: 1.5, lk: 0.3 })).toEqual({ be: 1, lk: 0.5, lkAt: 2, pm: true });
    expect(managed({ raw: true })).toEqual({ be: 0, lk: 0, lkAt: 2, pm: false });
    const s = new BotSim({ costs: COSTS });
    s.place({ dir: 1, type: 'market', entry: 100, stop: 99, target: 102, hold: 600, ttl: T0 + 10 * MIN, be: 0 }, T0);
    let t = T0;
    s.bar((t += MIN), 100, 100.1, 99.95, 100); // filled at 100
    s.bar((t += MIN), 100, 101.2, 100, 101.1); // runs 1.2 R: the stop to the entry
    s.bar((t += MIN), 101.1, 101.1, 99.5, 99.6); // all the way back
    const tr = s.trades.at(-1);
    expect(['breakeven', 'profit lock']).toContain(tr.why);
    expect(tr.r).toBeGreaterThanOrEqual(0);
  });

  it('no trade is held past the longest hold', () => {
    const s = new BotSim({ costs: COSTS });
    s.place({ dir: 1, type: 'market', entry: 100, stop: 99, target: 110, hold: 5000, ttl: T0 + 10 * MIN }, T0);
    let t = T0;
    for (let k = 0; k < MAX_HOLD + 5 && s.state !== 'flat'; k++) s.bar((t += MIN), 100, 100.2, 99.9, 100.05);
    const tr = s.trades.at(-1);
    expect(tr.why).toBe('time');
    expect((tr.t1 - tr.t0) / MIN).toBeLessThanOrEqual(MAX_HOLD + 1);
  });

  /** a long from 100 (stop 99, target 110) that ran past +1 R; the next closes come with the gauge's reading */
  const ran = (o = {}) => {
    const s = new BotSim({ costs: COSTS, ...o });
    s.place({ dir: 1, type: 'market', entry: 100, stop: 99, target: 110, hold: 600, ttl: T0 + 10 * MIN }, T0);
    let t = T0;
    const bar = (c, L = 0) => s.bar((t += MIN), c, c + 0.02, c - 0.02, c, { L, S: 63 });
    bar(100);
    bar(101.2);
    return { s, bar };
  };

  it('a verified turn takes the profit that is there; a pause lets the trade run', () => {
    const { s, bar } = ran();
    // half given back but only three signs; all six signs but little given back: held
    expect([bar(100.4, 0b000111), bar(100.8, 63)]).toEqual([null, null]);
    const tr = bar(100.4, 0b001111);
    expect(tr.why).toBe('momentum');
    expect(tr.r).toBeCloseTo(0.4);
    expect(s.state).toBe('flat');
  });

  it('a turn never closes a trade at a loss, nor one that has not run', () => {
    // (4 bps in profit, but not after its fees)
    const { s, bar } = ran({ costs: FORGE_COSTS });
    expect(bar(100.04, 63)).toBe(null);
    expect(s.state).toBe('in');
    const n = new BotSim({ costs: COSTS });
    n.place({ dir: 1, type: 'market', entry: 100, stop: 99, target: 110, hold: 600, ttl: T0 + 10 * MIN }, T0);
    for (const c of [100, 100.3, 100.1]) expect(n.bar(T0 + MIN, c, c, c, c, { L: 63, S: 0 })).toBe(null);
  });

  it('what holding through a turn would have made is learned, and a kind of turn that does not pay stops being believed', () => {
    const log = new TurnLog();
    const seen = [];
    const { bar } = ran({ verified: (n) => log.verified('scalp', n), onTurn: (...x) => seen.push(x) });
    expect(bar(100.4, 0b001111).why).toBe('momentum');
    // …price went on to the target without it
    for (const c of [102, 106, 110.5]) bar(c);
    expect(seen.length).toBe(1);
    expect([seen[0][0], +seen[0][1].toFixed(2), +seen[0][2].toFixed(2)]).toEqual([4, 0.4, 10]);
    for (let i = 0; i < 60; i++) log.add('scalp', 4, 0.4, i % 3 ? 1.5 : -0.2);
    expect([log.verified('scalp', 4), log.verified('scalp', 5), log.verified('intraday', 4)]).toEqual([false, true, true]);
    // not believed: held, and what that made is still noted
    const h = ran({ verified: (n) => log.verified('scalp', n), onTurn: (...x) => seen.push(x) });
    expect(h.bar(100.4, 0b001111)).toBe(null);
    for (const c of [100.1, 98.9]) h.bar(c);
    expect(seen.length).toBe(2);
  });
});

describe('the momentum gauge', () => {
  /** `n` minutes drifting by `step(i)`, volume heavier on the way */
  const series = (n, step) => {
    let c = 100;
    return Array.from({ length: n }, (_, i) => {
      const o = c;
      c += step(i) + Math.sin(i * 1.7) * 0.02;
      return { o, h: Math.max(o, c) + 0.01, l: Math.min(o, c) - 0.01, c, v: 10, pc: c * 2 };
    });
  };

  it('reads a rise as no danger to a long, and a clear fall after it as a turn', () => {
    const up = series(400, () => 0.02);
    expect(COUNT[gaugeNow(up).L]).toBeLessThanOrEqual(1);
    expect(COUNT[gaugeNow(up).S]).toBeGreaterThanOrEqual(4);
    const turned = series(400, (i) => (i < 360 ? 0.02 : -0.08));
    expect(COUNT[gaugeNow(turned).L]).toBeGreaterThanOrEqual(5);
    expect(signNames(gaugeNow(turned).L)).toContain('structure');
    expect(gaugeNow(up.slice(0, 200))).toBe(null);
  });

  it('the live reading of a minute is the one the backtest has for it', () => {
    const rows = series(900, (i) => Math.sin(i / 60) * 0.05);
    const col = (k) => Float64Array.from(rows, (r) => r[k]);
    const all = readGauge({ h: col('h'), l: col('l'), c: col('c'), v: col('v'), pc: col('pc') });
    for (const at of [500, 640, 777, 899]) {
      const g = gaugeNow(rows.slice(at - 329, at + 1));
      expect([g.L, g.S]).toEqual([all.L[at], all.S[at]]);
    }
  });
});

import { dailyText, statusText } from './cards.mjs';

describe('Forge Telegram cards', () => {
  it('the day shows every bot with its R and its dollars, paper and live', () => {
    const rows = [
      { d: { name: 'CRT · 5m/1h', mode: 'paper' }, life: { sumR: 6 }, day: { trades: 3, sumR: 2.5 }, confirmed: true, live: null },
      { d: { name: 'SSMT · 15m/1d', mode: 'live' }, life: { sumR: -1 }, day: { trades: 1, sumR: -1 }, confirmed: true, live: { r: 4, usd: 19.5, dayR: 1, dayUsd: 4.9, dayN: 1 } },
    ];
    const t = dailyText({ rows, live: { trades: 1, usd: 4.9 }, stats: {}, armed: true, riskUsd: 5 });
    expect(t).toContain('CRT · 5m/1h');
    expect(t).toContain('+2.50R');
    expect(t).toContain('+$12.50');
    expect(t).toContain('+$30.00');
    expect(t).toContain('−$5.00');
    expect(t).toContain('+$19.50');
  });
  it('/forge lists each bot with R and dollars', () => {
    const t = statusText({ cfg: { gate: { riskUsd: 5 } }, deployed: [{ name: 'ORB · 15m/1d', mode: 'paper', life: { trades: 4, sumR: 3 }, confirmed: false, gaps: [] }], breeder: {}, live: {} });
    expect(t).toContain('+3.00R');
    expect(t).toContain('+$15.00');
  });
});

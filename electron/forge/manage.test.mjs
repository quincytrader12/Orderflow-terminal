import { describe, it, expect } from 'vitest';
import { BotSim, FORGE_COSTS, PM, lockOf, managed, MAX_HOLD } from './sim.mjs';
import { DAY_BIT, PUSH_BIT, GONE, TIRED_BIT, gaugeNow, readGauge, signNames } from './gauge.mjs';
import { play } from './patterns.mjs';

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

  it('the lock: from 0.75 R the stop keeps part of the run, more of it the nearer the target', () => {
    expect([managed({}), managed({ raw: true })]).toEqual([{ pm: true }, { pm: false }]);
    expect(lockOf(0.74, 3)).toBe(0);
    expect(lockOf(0.75, 3)).toBeCloseTo(0.3);
    expect(lockOf(1.8, 3)).toBeCloseTo(0.9); // 60% of the way
    expect(lockOf(2.41, 3)).toBeCloseTo(1.928); // 80% of the way
    expect(lockOf(2.7, 3)).toBeCloseTo(2.295); // 90% of the way
    expect(lockOf(0.87, 2)).toBeCloseTo(0.348);
    expect(lockOf(0.87, 2, true)).toBeCloseTo(0.4785); // the move is fading
    for (const rr of [1.5, 2, 3, 5]) {
      for (const weak of [false, true]) {
        for (let p = 0.75, was = 0; p < rr; p += 0.01) {
          const k = lockOf(p, rr, weak);
          // it only ever rises, a fading move never keeps less, and nothing keeps less than the lock before v2.25 did
          expect(k).toBeGreaterThan(was);
          expect(k).toBeGreaterThanOrEqual(lockOf(p, rr));
          expect(k).toBeGreaterThanOrEqual(p * (p / rr >= 0.9 ? 0.85 : p / rr >= 0.6 ? 0.5 : 0.4) - 1e-9);
          was = k;
        }
      }
    }
  });

  /** a trade from its entry, stop and target through [high, low, close] minutes */
  const trade = (dir, entry, stop, target, bars, { mask = () => 0, costs = COSTS } = {}) => {
    const s = new BotSim({ costs });
    s.place({ dir, type: 'market', entry, stop, target, hold: 1440, ttl: T0 + 10 * MIN }, T0);
    s.bar(T0 + MIN, entry, entry, entry, entry);
    let prev = entry;
    bars.forEach(([h, l, c], k) => {
      const m = mask(k);
      if (s.state === 'in') s.bar(T0 + (k + 2) * MIN, prev, h, l, c, { L: m, S: m });
      prev = c;
    });
    return { s, tr: s.trades.at(-1), P: s.pos };
  };

  it('a long that ran 1.21 R of its 2 R and turned back keeps 0.6 R (it used to keep nothing but its entry)', () => {
    const e = 48689;
    const R = (50637 - e) / 2;
    const { tr, P } = trade(1, e, e - R, 50637, [[e + 0.8 * R, e, e + 0.75 * R], [e + 1.21 * R, e + 0.7 * R, e + 1.15 * R], [e + 1.15 * R, e + 0.5 * R, e + 0.55 * R]]);
    expect(P).toBe(null);
    expect(tr.why).toBe('profit lock');
    expect(tr.r).toBeCloseTo(0.605, 2);
  });

  it('a long that blew off to 0.95 R of its 3 R and fell all the way back keeps 0.38 R (it used to risk the full stop)', () => {
    const e = 61.14;
    const R = e - 59.31;
    const { tr } = trade(1, e, 59.31, 66.65, [[e + 0.95 * R, e, e + 0.9 * R], [e + 0.9 * R, e + 0.05 * R, e + 0.09 * R]]);
    expect(tr.why).toBe('profit lock');
    expect(tr.r).toBeCloseTo(0.38, 2);
    // the same spike and fall inside one minute: out at that minute's close, not left to the first stop
    const w = trade(1, e, 59.31, 66.65, [[e + 0.95 * R, e, e + 0.09 * R]]).tr;
    expect([w.why, +w.r.toFixed(2)]).toEqual(['profit lock', 0.09]);
  });

  it('the lock follows the strength of the move: up when two signs turn or it stalls for 8 hours, never back down', () => {
    const run = (n, mask) => trade(1, 100, 99, 102, [[100.87, 100, 100.8], ...Array.from({ length: n }, () => [100.8, 100.6, 100.7])], { mask }).P;
    expect(run(100, () => 0).stop).toBeCloseTo(100.348);
    // one sign is a pause
    expect(run(100, () => DAY_BIT).stop).toBeCloseTo(100.348);
    // two: up, and it stays up when they are gone again
    expect(run(100, (k) => (k === 50 ? PUSH_BIT | TIRED_BIT : 0)).stop).toBeCloseTo(100.4785);
    // no new best for 8 hours
    expect(run(479, () => 0).stop).toBeCloseTo(100.348);
    expect(run(480, () => 0).stop).toBeCloseTo(100.4785);
    // price already behind the higher lock: out there and then
    const { tr } = trade(1, 100, 99, 102, [[100.87, 100, 100.8], [100.8, 100.4, 100.42]], { mask: (k) => (k ? PUSH_BIT | TIRED_BIT : 0) });
    expect([tr.why, +tr.r.toFixed(2)]).toEqual(['profit lock', 0.42]);
  });

  it('a short is managed the same way', () => {
    const { tr } = trade(-1, 100, 102, 94, [[100, 98, 98.1], [99.9, 98.1, 99.8]]);
    expect([tr.why, +tr.r.toFixed(2)]).toEqual(['profit lock', 0.4]);
  });

  it('a spent move is banked: a run of half an R once both trend signs are gone, in profit after its costs', () => {
    const up = [[100.6, 100, 100.5], [100.5, 100.3, 100.4]];
    // one sign is a pause: held
    expect(trade(1, 100, 99, 103, up, { mask: () => DAY_BIT }).s.state).toBe('in');
    const { tr } = trade(1, 100, 99, 103, up, { mask: (k) => (k ? GONE : 0) });
    expect([tr.why, +tr.r.toFixed(2)]).toEqual(['profit banked', 0.4]);
    // not one that has not run, nor one whose profit the fees would eat
    expect(trade(1, 100, 99, 103, [[100.4, 100, 100.3]], { mask: () => GONE }).s.state).toBe('in');
    expect(trade(1, 100, 99, 103, [[100.6, 100, 100.05]], { mask: () => GONE, costs: FORGE_COSTS }).s.state).toBe('in');
  });

  it('near its target and slipping behind its 4-hour average: enough profit, taken', () => {
    const run = [[102.3, 100, 102.2], [102.2, 101.9, 102]];
    expect(trade(1, 100, 99, 103, run).s.state).toBe('in');
    const { tr } = trade(1, 100, 99, 103, run, { mask: (k) => (k ? TIRED_BIT : 0) });
    expect([tr.why, +tr.r.toFixed(2)]).toEqual(['profit banked', 2]);
    // the same sign early in a trade is no reason to leave
    expect(trade(1, 100, 99, 103, [[101.2, 100, 101.1]], { mask: () => TIRED_BIT }).s.state).toBe('in');
  });

  it('an old loser whose trend has gone is cut for part of the risk; a young one, or one with its trend, is given its room', () => {
    const slow = Array.from({ length: 400 }, () => [99.7, 99.4, 99.5]);
    const { tr } = trade(1, 100, 99, 103, slow, { mask: () => GONE });
    expect([tr.why, +tr.r.toFixed(2), (tr.t1 - tr.t0) / MIN]).toEqual(['loss cut', -0.5, PM.ctM + 1]);
    expect(trade(1, 100, 99, 103, slow.slice(0, 300), { mask: () => GONE }).s.state).toBe('in');
    expect(trade(1, 100, 99, 103, slow, { mask: () => TIRED_BIT }).s.state).toBe('in');
  });

  it('the breeder’s fast walk closes every trade as the paper simulator does, to the last digit', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
    const n = 9000;
    const d = { t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n) };
    let px = 100;
    for (let i = 0; i < n; i++) {
      d.t[i] = T0 + i * MIN;
      d.o[i] = px;
      px *= 1 + rnd() * 0.0035 + Math.sin(i / 700) * 0.00012;
      d.c[i] = px;
      d.h[i] = Math.max(d.o[i], px) * (1 + Math.abs(rnd()) * 0.0008);
      d.l[i] = Math.min(d.o[i], px) * (1 - Math.abs(rnd()) * 0.0008);
      d.v[i] = 5 + rnd() * 6;
    }
    const g = readGauge(d);
    const whys = {};
    for (let k = 0; k < 600; k++) {
      const x = 1600 + k * 9;
      const dir = k % 2 ? 1 : -1;
      const entry = d.c[x];
      const p = { pad: 0, minStop: 60 + (k % 5) * 40, tfix: true, tgt: 'rr', rr: 1.5 + (k % 4) / 2, minRR: 1, hold: k % 5 ? 1440 : 120, ttl: 8, wait: k % 3 === 0 };
      const got = play(d, { x, t: d.t[x] + MIN, dir, type: 'market', entry, stop: entry, atr: 0, lad: [], tfMs: MIN }, p);
      if (got.kind !== 2) continue;
      const stop = entry * (1 - (dir * p.minStop) / 1e4);
      const s = new BotSim();
      s.place({ dir, type: p.wait ? 'limit' : 'market', entry, stop: got.stop, target: got.target, hold: p.hold, ttl: Infinity }, d.t[x]);
      expect(got.stop).toBeCloseTo(stop, 6);
      for (let z = x + 1; z < n && s.state !== 'flat'; z++) s.bar(d.t[z], d.o[z], d.h[z], d.l[z], d.c[z], { L: g.L[z], S: g.S[z] });
      const tr = s.trades[0];
      expect([tr.why, tr.t1, tr.r]).toEqual([got.why, d.t[got.end] + MIN, got.r]);
      whys[tr.why] = (whys[tr.why] ?? 0) + 1;
    }
    // …and every kind of exit was among them
    expect(Object.keys(whys).sort()).toEqual(['loss cut', 'profit banked', 'profit lock', 'stop', 'target', 'time']);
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
});

describe('the trend signs', () => {
  /** `n` minutes drifting by `step(i)` */
  const series = (n, step) => {
    let c = 100;
    return Array.from({ length: n }, (_, i) => ({ c: (c += step(i) + Math.sin(i * 1.7) * 0.02), v: 10 + (i % 7) }));
  };

  it('reads a rise as no danger to a long, and a long fall after it as the trend gone', () => {
    const up = series(1700, () => 0.02);
    expect(gaugeNow(up)).toEqual({ L: 0, S: 7 });
    const turned = series(1900, (i) => (i < 1600 ? 0.004 : -0.05));
    expect(gaugeNow(turned).L & GONE).toBe(GONE);
    expect(signNames(gaugeNow(turned).L)).toEqual(['day', 'push', 'tired']);
    expect(gaugeNow(up.slice(0, 1400))).toBe(null);
  });

  it('the live reading of a minute is the one the backtest has for it', () => {
    const rows = series(4000, (i) => Math.sin(i / 260) * 0.05);
    const all = readGauge({ c: Float64Array.from(rows, (r) => r.c), v: Float64Array.from(rows, (r) => r.v) });
    const seen = new Set();
    for (let at = 1600; at < 4000; at += 37) {
      const g = gaugeNow(rows.slice(at - 1529, at + 1));
      expect([g.L, g.S]).toEqual([all.L[at], all.S[at]]);
      seen.add(g.L);
    }
    expect(seen.size).toBeGreaterThan(3);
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

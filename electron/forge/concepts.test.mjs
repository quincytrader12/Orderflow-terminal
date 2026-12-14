import { describe, it, expect } from 'vitest';
import { Engine, bucketOf } from './concepts.mjs';

const MIN = 60_000;
// Tuesday 2026-07-14 00:00 UTC (20:00 New York the day before)
const T0 = Date.UTC(2026, 6, 14, 0, 0);

/** feed one tf-minute bar as a first minute carrying o/h/l/c and flat minutes at the close */
function feed(e, t, o, h, l, c, tf = 5) {
  let closed = false;
  closed = e.push(t, o, h, l, c, 1) || closed;
  for (let m = 1; m < tf; m++) closed = e.push(t + m * MIN, c, c, c, c, 1) || closed;
  return closed;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function walk(n, seed, t0 = T0) {
  const r = rng(seed);
  const out = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o * (1 + (r() - 0.5) * 0.004);
    const h = Math.max(o, c) * (1 + r() * 0.0015);
    const l = Math.min(o, c) * (1 - r() * 0.0015);
    out.push([t0 + i * MIN, o, h, l, c]);
    p = c;
  }
  return out;
}

describe('forge concept engine', () => {
  it('buckets: under an hour on the clock, 4 hours on New York 17:00 when asked, days at 18:00 New York', () => {
    expect(bucketOf(T0 + 7 * MIN, 5 * MIN)).toBe(T0 + 5 * MIN);
    // 21:00 UTC in July is 17:00 New York
    const t = Date.UTC(2026, 6, 14, 22, 30);
    expect(bucketOf(t, 240 * MIN, 'ny17')).toBe(Date.UTC(2026, 6, 14, 21, 0));
    expect(bucketOf(t, 1440 * MIN)).toBe(Date.UTC(2026, 6, 14, 22, 0));
  });

  it('closes a bar on its last minute, not when the next one arrives', () => {
    const e = new Engine({ tf: 5, htf: 15 });
    const closes = [];
    for (let m = 0; m < 10; m++) if (e.push(T0 + m * MIN, 100, 101, 99, 100, 1)) closes.push(m);
    expect(closes).toEqual([4, 9]);
    expect(e.s.c.length).toBe(2);
  });

  it('finds a bullish fair value gap and its inversion', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    let t = T0;
    for (let i = 0; i < 20; i++, t += 5 * MIN) feed(e, t, 100, 100.2, 99.8, 100);
    feed(e, t, 100, 100.3, 99.9, 100.2);
    t += 5 * MIN;
    feed(e, t, 100.2, 102, 100.1, 101.9);
    t += 5 * MIN;
    feed(e, t, 101.9, 102.5, 101, 102.3);
    expect(e.ev.fvg).toBeTruthy();
    expect(e.ev.fvg.dir).toBe(1);
    expect(e.ev.fvg.bot).toBeCloseTo(100.3);
    expect(e.ev.fvg.top).toBeCloseTo(101);
    const z = e.ev.fvg;
    t += 5 * MIN;
    feed(e, t, 102.3, 102.4, 100.2, 100.25);
    expect(z.state).toBe('inv');
    expect(z.idir).toBe(-1);
  });

  it('marks a change in state of delivery: a close through the open of the run before', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    let t = T0;
    for (let i = 0; i < 10; i++, t += 5 * MIN) feed(e, t, 100, 100.1, 99.9, 100);
    // three down candles delivering lower from 100.5
    feed(e, t, 100.5, 100.55, 100, 100.05);
    t += 5 * MIN;
    feed(e, t, 100.05, 100.1, 99.5, 99.55);
    t += 5 * MIN;
    feed(e, t, 99.55, 99.6, 99, 99.1);
    t += 5 * MIN;
    feed(e, t, 99.1, 100.2, 99.05, 100.1);
    expect(e.ev.cisd).toBe(0);
    t += 5 * MIN;
    feed(e, t, 100.1, 100.8, 100, 100.7);
    expect(e.ev.cisd).toBe(1);
    expect(e.ev.cisdExt).toBeCloseTo(99);
  });

  it('sees a CRT: the higher candle raids the high of the one before and closes back inside', () => {
    const e = new Engine({ tf: 5, htf: 15 });
    let t = Date.UTC(2026, 6, 14, 0, 0);
    // C1: 100 → 110
    feed(e, t, 100, 103, 99, 102);
    feed(e, (t += 5 * MIN), 102, 110, 101, 108);
    feed(e, (t += 5 * MIN), 108, 109, 104, 106);
    // C2: takes 110, closes back inside at 107
    feed(e, (t += 5 * MIN), 106, 112, 105, 111);
    feed(e, (t += 5 * MIN), 111, 111.5, 108, 109);
    feed(e, (t += 5 * MIN), 109, 109.5, 106.5, 107);
    expect(e.ev.crt).toBeTruthy();
    expect(e.ev.crt.dir).toBe(-1);
    expect(e.ev.crt.c1.h).toBe(110);
    expect(e.ev.crt.c1.l).toBe(99);
    expect(e.ev.sweeps.some((s) => s.kind === 'htfH')).toBe(false);
  });

  it('keeps the midnight open, the quarters and the Asia range as liquidity', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    // 18:00 New York (22:00 UTC in July) through 01:00 New York
    const start = Date.UTC(2026, 6, 13, 22, 0);
    for (let m = 0; m < 7 * 60; m++) {
      const px = m === 6 * 60 ? 100.5 : 100 + Math.sin(m / 30);
      e.push(start + m * MIN, px, px + 0.1, px - 0.1, px, 1);
    }
    expect(e.midnightOpen).toBe(100.5);
    expect(e.q.q).toBe(1);
    expect(e.levels.some((l) => l.kind === 'asiaH')).toBe(true);
    expect(e.levels.some((l) => l.kind === 'asiaL')).toBe(true);
    expect(e.bias('open')).toBe(e.price > 100.5 ? 1 : -1);
  });

  it('never looks ahead: the same past gives the same reads whatever comes next', () => {
    const a = walk(3000, 7);
    const b = a.slice(0, 2000).concat(walk(1000, 99, a[2000][0]).map((x) => [x[0], x[1] * (a[1999][4] / 100), x[2] * (a[1999][4] / 100), x[3] * (a[1999][4] / 100), x[4] * (a[1999][4] / 100)]));
    const reads = (bars) => {
      const e = new Engine({ tf: 3, htf: 15, k: 2 });
      const out = [];
      for (const [t, o, h, l, c] of bars) {
        if (t >= a[2000][0]) break;
        if (e.push(t, o, h, l, c, 1)) {
          const v = e.ev;
          out.push(JSON.stringify([v.sweeps.map((s) => [s.kind, s.px, s.raid]), v.mss && [v.mss.dir, v.mss.px, v.mss.displaced], v.bos && v.bos.dir, v.cisd, v.fvg && [v.fvg.top, v.fvg.bot], v.crt && v.crt.dir, e.trend, e.htfTrend]));
        }
      }
      return out;
    };
    const ra = reads(a);
    expect(ra.length).toBeGreaterThan(600);
    expect(reads(b)).toEqual(ra);
  });

  it('finds structure on a random walk: swings, breaks, sweeps, order blocks', () => {
    const e = new Engine({ tf: 1, htf: 15, k: 2 });
    let mss = 0;
    let sweeps = 0;
    let cisd = 0;
    for (const [t, o, h, l, c] of walk(6000, 3)) {
      if (!e.push(t, o, h, l, c, 1)) continue;
      if (e.ev.mss) mss++;
      sweeps += e.ev.sweeps.length;
      if (e.ev.cisd) cisd++;
    }
    expect(e.sh.length).toBeGreaterThan(10);
    expect(mss).toBeGreaterThan(50);
    expect(sweeps).toBeGreaterThan(50);
    expect(cisd).toBeGreaterThan(50);
    expect(e.obs.length).toBeGreaterThan(0);
    expect(e.levels.length).toBeLessThanOrEqual(80);
  });
});

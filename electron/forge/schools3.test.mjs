import { describe, it, expect } from 'vitest';
import { Engine } from './concepts.mjs';
import { Bot, MODELS, describe as words } from './models.mjs';
import { MORE3_MODELS, MORE3_DECIDE } from './schools3.mjs';
import { Structure } from './structure.mjs';

const MIN = 60_000;
// July 2026, New York on daylight time (UTC−4); the 14th is a Tuesday
const nyT = (h, m = 0, day = 14) => Date.UTC(2026, 6, day, h + 4, m);

function run(e, from, to, px, bot, pair = null) {
  const out = [];
  for (let t = from; t < to; t += MIN) {
    const [o, h, l, c] = px(t);
    const p = pair ? pair(t) : null;
    if (e.push(t, o, h, l, c, 1, p ? { h: p[1], l: p[2], c: p[3] } : null) && bot) {
      const ord = bot.decide(e);
      if (ord) out.push({ ...ord, at: t + MIN });
    }
  }
  return out;
}
const noise = [100, 100.05, 99.95, 100];
const pnoise = [50, 50.05, 49.95, 50];
const within = (t, a, b) => t >= a && t < b;
const base = { tf: 5, htf: 60, anchor: 'ny17', k: 2, dispK: 1.2, kz: 'any', bias: 'none', tgt: 'rr', rr: 2, minRR: 1, pad: 0, be: 0, ttl: 4, minStop: 6, wknd: true, hold: 240 };

describe("Daye's cycles", () => {
  it('quarters and true opens of the 90 minutes, the session, the day, the week and the month', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    let k = 0;
    const opens = new Map();
    run(e, nyT(18, 0, 5), nyT(2, 0, 14), (t) => {
      const o = 100 + (k++ % 97) / 100;
      opens.set(t, o);
      return [o, o + 0.05, o - 0.05, o];
    });
    const C = e.cyc;
    // Tuesday 1:59 New York: the week's second quarter (Tuesday), the month's second (the week of the 13th)
    expect(C.week.idx).toBe(1);
    expect(C.month.idx).toBe(1);
    expect(C.week.to).toBe(opens.get(nyT(18, 0, 13)));
    // the month's second quarter is its second week (from Sunday the 12th, 18:00)
    expect(C.month.to).toBe(opens.get(nyT(18, 0, 12)));
    // the day's true open is the midnight open; the 90-minute block's is 22.5 minutes in (1:53)
    expect(C.day.to).toBe(e.midnightOpen);
    expect(C.day.idx).toBe(1);
    expect(C.c90.to).toBe(opens.get(nyT(1, 53)));
    expect(C.sess.idx).toBe(1);
    // a cycle whose first quarter was never seen keeps its true open unknown
    const late = new Engine({ tf: 5, htf: 60 });
    run(late, nyT(18, 0, 12), nyT(2, 0, 14), () => noise);
    expect(late.cyc.month.to).toBeNaN();
    expect(late.cyc.week.to).toBe(100);
  });

  it("weekly cycle: Tuesday runs Monday's low and closes back in — buy toward Monday's high", () => {
    const px = (t) => {
      if (t === nyT(3, 0, 13)) return [100, 101, 100, 100];
      if (t === nyT(5, 0, 13)) return [100, 100, 99, 100];
      if (within(t, nyT(2, 0), nyT(2, 5))) return [100, 100, 98.5, 98.8];
      if (within(t, nyT(2, 5), nyT(2, 10))) return [98.8, 99.6, 98.8, 99.5];
      if (t >= nyT(2, 10)) return [99.5, 99.55, 99.45, 99.5];
      return noise;
    };
    const g = { ...base, cycle: 'week', phase: 'q2', seq: 'any', trig: 'close', trueOpen: false, psp: false, qtgt: 'q1' };
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(18, 0, 12), nyT(4), px, new Bot('qt', g));
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: 1, stop: 98.5, target: 101, at: nyT(2, 10) });
    expect(ords[0].why).toMatch(/Q2 ran the Q1 low \(week cycle\)/);
  });
});

describe('divergence with the correlated market', () => {
  // the session's first 90 minutes (0:00–1:30) are flat; at 1:40 this market swings above them
  const px = (t) => {
    if (within(t, nyT(1, 35), nyT(1, 40))) return [100, 100.3, 100, 100.2];
    if (within(t, nyT(1, 40), nyT(1, 45))) return [100.2, 100.6, 100.2, 100.5];
    if (within(t, nyT(1, 45), nyT(1, 50))) return [100.5, 100.5, 99.96, 99.98];
    if (t >= nyT(1, 50)) return [99.98, 100.0, 99.96, 99.98];
    return noise;
  };
  it('PSP: a swing above the last quarter while the pair closes down on it — sell, stop at the swing', () => {
    const pair = (t) => (t >= nyT(1, 40) ? [49.9, 49.95, 49.85, 49.9] : pnoise);
    const g = { ...base, pkind: 'psp', pcyc: 'sess', pcorr: 'off', ptgt3: 'rr' };
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(-4), nyT(3), px, new Bot('psp', g), pair);
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: -1, stop: 100.6, at: nyT(1, 50) });
    // the pair closing the same colour is no PSP
    const same = (t) => (t >= nyT(1, 40) ? [50.1, 50.15, 50.05, 50.1] : pnoise);
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(-4), nyT(3), px, new Bot('psp', g), same).length).toBe(0);
  });
  it('SSMT: this market takes the last quarter high, the pair does not; the close back under it sells', () => {
    const g = { ...base, scyc: 'sess', sbasis: 'wick', strig: 'close', pcorr: 'off', stgt: 'rr' };
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(-4), nyT(3), px, new Bot('ssmt', g), () => pnoise);
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: -1, stop: 100.6, at: nyT(1, 50) });
    // both took their highs: no divergence
    const both = (t) => (within(t, nyT(1, 40), nyT(1, 45)) ? [50, 50.3, 50, 50.1] : pnoise);
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(-4), nyT(3), px, new Bot('ssmt', g), both).length).toBe(0);
  });
});

describe('SMC two-level structure', () => {
  // up 10 → 13, down to 10, up to 15, down to 8: a BOS up through the first high, then a CHoCH down
  const legs = [
    [10, 13, 5],
    [13, 10, 5],
    [10, 15, 10],
    [15, 8, 14],
  ];
  const closes = [10];
  for (const [a, b, n] of legs) for (let k = 1; k <= n; k++) closes.push(a + ((b - a) * k) / n);
  const mk = () => ({ s: { o: [], h: [], l: [], c: [], t: [] }, i: -1, atr: 1 });
  const feed = (e, k) => {
    const c = closes[k];
    const o = k ? closes[k - 1] : c;
    e.s.o.push(o);
    e.s.c.push(c);
    e.s.h.push(Math.max(o, c) + 0.05);
    e.s.l.push(Math.min(o, c) - 0.05);
    e.s.t.push(k);
    e.i = k;
  };

  it('labels the break with the trend a BOS and the one against it a CHoCH, each with its order block', () => {
    const e = mk();
    const S = new Structure({ size: 3, isize: 1, filter: true });
    const swing = [];
    for (let k = 0; k < closes.length; k++) {
      feed(e, k);
      for (const x of S.update(e)) if (x.level === 'swing') swing.push(x);
    }
    expect(swing.map((x) => [x.type, x.dir])).toEqual([
      ['bos', 1],
      ['choch', -1],
    ]);
    const [up, dn] = swing;
    expect(up.px).toBeCloseTo(13.05, 6);
    expect(up.ob.dir).toBe(1);
    expect(up.ob.bot).toBeCloseTo(9.95, 6);
    expect(dn.px).toBeCloseTo(9.95, 6);
    // the protected low of the up leg, the weak high it was drawn to before the turn
    expect(up.prot).toBeCloseTo(9.95, 6);
  });

  it('never looks ahead: the same bars give the same breaks whatever follows', () => {
    const a = mk();
    const b = mk();
    const Sa = new Structure({ size: 3, isize: 1 });
    const Sb = new Structure({ size: 3, isize: 1 });
    const ea = [];
    for (let k = 0; k < 20; k++) {
      feed(a, k);
      ea.push(...Sa.update(a).map((x) => `${x.level}${x.type}${x.i}`));
    }
    const eb = [];
    for (let k = 0; k < closes.length; k++) {
      feed(b, k);
      const got = Sb.update(b).map((x) => `${x.level}${x.type}${x.i}`);
      if (k < 20) eb.push(...got);
    }
    expect(eb).toEqual(ea);
  });

  it('is in the breeder with words', () => {
    expect(MODELS.smcStruct).toBe(MORE3_MODELS.smcStruct);
    const g = { ...base, slen: 20, ilen: 5, sfilter: true, sentry: 'ichoch', sat: 'edge', sstop: 'prot', stgt2: 'weak' };
    expect(words('smcStruct', g).words).toMatch(/internal CHoCH at a swing block/);
  });
});

describe('liquidity tiers and SD projections', () => {
  const fake = (h, l, c) => ({ s: { h, l, c, o: c, t: c.map((_, k) => k) }, i: c.length - 1, get price() { return c[c.length - 1]; } });

  it('an intermediate-term high (higher than the swing highs either side) raided and closed under — sell to the intermediate-term low', () => {
    const n = 21;
    const h = Array.from({ length: n }, () => 11.5);
    const l = Array.from({ length: n }, () => 11);
    const c = Array.from({ length: n }, () => 11.2);
    h[20] = 12.3;
    c[20] = 11.8;
    const e = fake(h, l, c);
    e.sh = [{ px: 10, i: 0 }, { px: 12, i: 5 }, { px: 11, i: 10 }];
    e.sl = [{ px: 9, i: 2 }, { px: 8, i: 7 }, { px: 9.5, i: 12 }];
    const o = MORE3_DECIDE.liqTier(e, { tier: 'ith', ttrig: 'raid', ttgt: 'opp' }, {}, { cisd: 0 });
    expect(o).toMatchObject({ dir: -1, stop: 12.3, target: 8 });
    // a long-term high needs lower intermediate highs either side: there is none here
    expect(MORE3_DECIDE.liqTier(e, { tier: 'lth', ttrig: 'raid', ttgt: 'opp' }, {}, { cisd: 0 })).toBe(null);
  });

  it('the shift after a sweep is delivered to −2 SD of its leg; the fade sells there once delivery turns', () => {
    const e = fake([105, 116, 115], [100, 105, 114], [104, 115.5, 114.2]);
    const mss = { dir: 1, px: 105, origin: 100, displaced: true, sweep: {}, fvg: null };
    expect(MORE3_DECIDE.sdProj(e, { sdk: 2, smode: 'target', sdat: 'mkt' }, {}, { mss })).toMatchObject({ dir: 1, stop: 100, target: 115 });
    const st = { leg: { dir: 1, px: 105, origin: 100, leg: 5, i: 0 } };
    expect(MORE3_DECIDE.sdProj(e, { sdk: 2, smode: 'fade', sdat: 'mkt' }, st, { cisd: -1 })).toMatchObject({ dir: -1, stop: 116, target: 105 });
  });
});

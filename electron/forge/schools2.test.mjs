import { describe, it, expect } from 'vitest';
import { Engine } from './concepts.mjs';
import { Bot, MODELS, describe as words } from './models.mjs';
import { MORE_MODELS, MORE_SOURCES } from './schools2.mjs';

const MIN = 60_000;
// Tuesday 2026-07-14, New York on daylight time (UTC−4)
const nyT = (h, m = 0, day = 14) => Date.UTC(2026, 6, day, h + 4, m);

function run(e, from, to, px, bot) {
  const out = [];
  for (let t = from; t < to; t += MIN) {
    const [o, h, l, c] = px(t);
    if (e.push(t, o, h, l, c, 1)) {
      const ord = bot.decide(e);
      if (ord) out.push({ ...ord, at: t + MIN });
    }
  }
  return out;
}
const noise = [100, 100.05, 99.95, 100];
const within = (t, h0, m0, h1, m1) => t >= nyT(h0, m0) && t < nyT(h1, m1);
const base = { tf: 5, htf: 60, anchor: 'ny17', k: 2, dispK: 1.2, kz: 'any', bias: 'none', tgt: 'rr', rr: 2, minRR: 1, pad: 0, be: 0, ttl: 4, minStop: 6, wknd: true, hold: 240 };

describe('the research models', () => {
  it('every one has words, a source, a school, and is in the breeder', () => {
    for (const m of Object.keys(MORE_MODELS)) {
      expect(MODELS[m]).toBe(MORE_MODELS[m]);
      expect(MORE_SOURCES[m]?.length).toBeGreaterThan(40);
      const g = Object.fromEntries(Object.entries({ ...base, ...MORE_MODELS[m].genes }).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
      expect(words(m, g).words.length).toBeGreaterThan(5);
    }
  });
});

describe("Raschke's turtle soup", () => {
  // a 20-bar low at 3:00 (99.5); at 3:30 a new low (99.3)
  const px = (close) => (t) => {
    if (within(t, 3, 0, 3, 5)) return [100, 100, 99.5, 99.95];
    if (within(t, 3, 30, 3, 35)) return [99.9, 99.9, 99.3, close];
    if (within(t, 3, 35, 3, 40)) return [close, 99.85, close, 99.8];
    if (t >= nyT(3, 40)) return [99.8, 99.85, 99.75, 99.8];
    return noise;
  };
  it('a new 20-bar low closed back above the old one buys, stop under the new low', () => {
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(0), nyT(5), px(99.8), new Bot('tsoup', { ...base, tsN: 20, tsGap: 4, plus1: false }));
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: 1, stop: 99.3, at: nyT(3, 35) });
  });
  it('plus one: closed below the old low, reclaimed on the next bar', () => {
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(0), nyT(5), px(99.4), new Bot('tsoup', { ...base, tsN: 20, tsGap: 4, plus1: true }));
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: 1, stop: 99.3, at: nyT(3, 40) });
    // the plain version takes nothing from a close beyond
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(0), nyT(5), px(99.4), new Bot('tsoup', { ...base, tsN: 20, tsGap: 4, plus1: false })).length).toBe(0);
  });
});

describe('CRT purge rules', () => {
  it('TBS: the 2 am hour purges the 1 am low with its body back inside — buy to the far side', () => {
    const px = (t) => {
      if (t === nyT(1, 10)) return [100, 101, 100, 100];
      if (t === nyT(1, 40)) return [100, 100, 99, 100];
      if (t === nyT(2, 20)) return [100, 100, 98.5, 99.6];
      if (t > nyT(2, 20)) return [99.6, 99.65, 99.55, 99.6];
      return noise;
    };
    const g = { ...base, cclose: 'tbs', str50: false, dp: false, inside: false, ctgt: 'far' };
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(-2), nyT(4), px, new Bot('crtPlus', g));
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: 1, stop: 98.5, target: 101, at: nyT(3) });
    // the 50% filter: closed under the range's middle is not strong enough
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(-2), nyT(4), px, new Bot('crtPlus', { ...g, str50: true })).length).toBe(0);
  });
  it('the double purge trades only when allowed, toward the side it closed on', () => {
    const px = (t) => {
      if (t === nyT(2, 10)) return [100, 100.5, 100, 100];
      if (t === nyT(2, 20)) return [100, 100, 99.5, 100.02];
      if (t > nyT(2, 20)) return [100.02, 100.04, 100, 100.02];
      return noise;
    };
    const g = { ...base, cclose: 'tws', str50: false, dp: true, inside: false, ctgt: 'liq' };
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(-2), nyT(4), px, new Bot('crtPlus', g));
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: 1, stop: 99.5, at: nyT(3) });
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(-2), nyT(4), px, new Bot('crtPlus', { ...g, dp: false })).length).toBe(0);
  });
});

describe('opening range auctions', () => {
  it('a failed break of the 9:30–10:00 range is sold back to its other side', () => {
    const px = (t) => {
      if (t === nyT(9, 40)) return [100, 100.5, 100, 100];
      if (t === nyT(9, 50)) return [100, 100, 99.5, 100];
      if (within(t, 10, 5, 10, 10)) return [100.6, 100.9, 100.6, 100.8];
      if (within(t, 10, 10, 10, 15)) return [100.8, 100.8, 100.1, 100.2];
      if (t >= nyT(10, 15)) return [100.2, 100.25, 100.15, 100.2];
      return noise;
    };
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(6), nyT(11), px, new Bot('orbFade', { ...base, fwin: 'ny930·30', failN: 2, funtil: 60, ftgt: 'far', needPd: false }));
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: -1, stop: 100.9, target: 99.5, at: nyT(10, 15) });
  });
  it('an open drive: from its low to its high in the first 15 minutes — buy, stop at the low', () => {
    const px = (t) => {
      if (within(t, 9, 30, 9, 45)) {
        const k = (t - nyT(9, 30)) / MIN;
        const o = 100 + 0.1 * k;
        return [o, o + 0.11, o - 0.01, o + 0.1];
      }
      if (t >= nyT(9, 45)) return [101.5, 101.55, 101.45, 101.5];
      return noise;
    };
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(6), nyT(10, 30), px, new Bot('openType', { ...base, oto: 'ny930', otn: 15, otype: 'od' }));
    expect(ords.length).toBe(1);
    expect(ords[0].dir).toBe(1);
    expect(ords[0].stop).toBeCloseTo(99.99, 6);
    expect(ords[0].at).toBe(nyT(9, 45));
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(6), nyT(10, 30), px, new Bot('openType', { ...base, oto: 'ny930', otn: 15, otype: 'orr' })).length).toBe(0);
  });
});

describe('the Judas swing in New York', () => {
  it('runs below the 9:30 open, reclaims it — buy; never in London', () => {
    const px = (t) => {
      if (within(t, 9, 35, 9, 40)) return [100, 100, 99, 99.2];
      if (within(t, 9, 40, 9, 45)) return [99.2, 100.3, 99.2, 100.3];
      if (t >= nyT(9, 45)) return [100.3, 100.35, 100.25, 100.3];
      return noise;
    };
    const g = { ...base, sess: 'ny', ref: 'o930', jdays: 'tuethu', jbias: 'none', jmin: 1, jtrig: 'reclaim', late: 30, jtgt: 'liq' };
    const ords = run(new Engine({ tf: 5, htf: 60 }), nyT(4), nyT(11), px, new Bot('judas', g));
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: 1, stop: 99, at: nyT(9, 45) });
    expect(ords[0].why).toMatch(/New York Judas below the 9:30 open/);
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(4), nyT(11), px, new Bot('judas', { ...g, sess: 'london' })).length).toBe(0);
  });
});

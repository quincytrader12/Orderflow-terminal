import { describe, it, expect } from 'vitest';
import { Engine } from './concepts.mjs';
import { Bot, randomGenes, MODEL_IDS, MODELS, modelsFor, describe as words } from './models.mjs';

const MIN = 60_000;
const H = 3_600_000;
// Tuesday 2026-07-14, New York on daylight time (UTC−4): 13:30 UTC is 9:30 New York
const nyT = (h, m = 0, day = 14) => Date.UTC(2026, 6, day, h + 4, m);

/** feed minutes [from, to) with a price function; returns the orders `bot` would send */
function run(e, from, to, px, bot = null) {
  const out = [];
  for (let t = from; t < to; t += MIN) {
    const [o, h, l, c] = px(t);
    if (e.push(t, o, h, l, c, 1) && bot) {
      const ord = bot.decide(e);
      if (ord) out.push({ ...ord, at: t + MIN });
    }
  }
  return out;
}
const flat = (p = 100) => () => [p, p + 0.05, p - 0.05, p];
const base = { tf: 5, htf: 60, anchor: 'ny17', k: 2, dispK: 1.2, kz: 'any', bias: 'none', tgt: 'rr', rr: 2, minRR: 1, pad: 0, be: 0, ttl: 4, minStop: 6, wknd: true, hold: 240 };

describe('session windows', () => {
  it('tracks the 9:30 opening range, the 1 am candle and the Asian range on New York time', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    run(e, nyT(-4 + 24 - 24, 0) - 4 * H, nyT(11), (t) => {
      if (t === nyT(9, 40)) return [100, 101, 99.8, 100.5];
      if (t === nyT(9, 50)) return [100.5, 100.6, 99, 99.5];
      if (t === nyT(2)) return [100, 102, 100, 100];
      if (t === nyT(-2, 30)) return [100, 100, 97, 100];
      return [100, 100.05, 99.95, 100];
    });
    const or = e.win('ny930·30');
    expect(or.t0).toBe(nyT(9, 30));
    expect([or.h, or.l]).toEqual([101, 99]);
    const k1 = e.win('k1');
    expect(k1.t0).toBe(nyT(1));
    expect(k1.h).toBe(102);
    // 20:30 the evening before (−2:30 on the 14th) is inside the Asian range
    const asia = e.W.asia.cur;
    expect(asia.l).toBe(97);
  });

  it('marks the CME weekly gap: Friday 17:00 against the Sunday 18:00 open', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    // Friday 2026-07-17 15:00 → Sunday 19-07 19:00 New York
    const fri = Date.UTC(2026, 6, 17, 19, 0);
    const sun18 = Date.UTC(2026, 6, 19, 22, 0);
    run(e, fri, sun18 + H, (t) => {
      const p = t < Date.UTC(2026, 6, 17, 21, 0) ? 100 : 105;
      return [p, p, p, p];
    });
    const g = e.gaps.find((x) => x.kind === 'nwog');
    expect(g).toBeTruthy();
    expect([g.bot, g.top, g.up]).toEqual([100, 105, true]);
  });
});

describe('opening range breakouts', () => {
  const orDay = (t) => {
    if (t >= nyT(9, 30) && t < nyT(10)) return t === nyT(9, 31) ? [100, 101, 100, 100.5] : t === nyT(9, 45) ? [100.5, 100.5, 99, 99.6] : [100, 100.2, 99.8, 100];
    if (t >= nyT(10, 5) && t < nyT(10, 10)) return [100.6, 101.6, 100.6, 101.5];
    return [100, 100.05, 99.95, 100];
  };

  it('ORB: a close above the 9:30–10:00 range buys, stop at the far side', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    const bot = new Bot('orb', { ...base, or: 'ny930·30', entry: 'close', filt: 'none', stopAt: 'far', otgt: 'w2', until: 180 });
    const ords = run(e, nyT(3), nyT(11), orDay, bot);
    expect(ords.length).toBe(1);
    expect(ords[0].dir).toBe(1);
    expect(ords[0].stop).toBe(99);
    expect(ords[0].target).toBeCloseTo(105, 6);
    expect(ords[0].at).toBe(nyT(10, 10));
  });

  it('first candle (Zarattini–Aziz): the first 5 minutes up buys at the next candle and holds to 16:00', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    const bot = new Bot('orb5', { ...base, open: 'ny930', len: 5, stopAt: 'or', eod: true });
    const ords = run(e, nyT(3), nyT(10), (t) => (t >= nyT(9, 30) && t < nyT(9, 35) ? [100, 100.6, 99.7, 100.5] : [100, 100.05, 99.95, 100]), bot);
    expect(ords.length).toBe(1);
    expect(ords[0].dir).toBe(1);
    expect(ords[0].stop).toBe(99.7);
    expect(ords[0].at).toBe(nyT(9, 35));
    expect(ords[0].hold).toBe(6 * 60 + 25);
  });

  it('ACD: the failed A up sells when price closes back under the opening range', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    // ten quiet days give the day ATR; then a 00:00 UTC range, an A up, and the fall through
    const start = Date.UTC(2026, 6, 3, 0, 0);
    const today = Date.UTC(2026, 6, 14, 0, 0);
    const bot = new Bot('acd', { ...base, open: 'utc', len: 30, a: 0.2, timeRule: false, pivot: 'off', mode: 'failed' });
    const ords = run(e, start, today + 4 * H, (t) => {
      if (t < today) return [100, t % (6 * H) === 0 ? 101 : 100.05, t % (6 * H) === 3 * H ? 99 : 99.95, 100];
      if (t < today + 30 * MIN) return [100, 100.2, 99.8, 100];
      if (t < today + 60 * MIN) return [100.5, 100.8, 100.4, 100.7];
      if (t < today + 90 * MIN) return [100, 100.1, 99.6, 99.7];
      return [99.7, 99.75, 99.65, 99.7];
    }, bot);
    expect(ords.length).toBe(1);
    expect(ords[0].dir).toBe(-1);
    expect(ords[0].stop).toBeGreaterThanOrEqual(100.8);
  });
});

describe('CRT time models', () => {
  it('1 am model: the 5 am candle raids the 1 am high and closes back in — sell at 9 am toward the far side', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    const bot = new Bot('crt159', { ...base, c1: '1am', inside: false, ctrig: 'close', ctgt: 'far', key: 'none' });
    const ords = run(e, nyT(-3), nyT(10), (t) => {
      if (t === nyT(2)) return [100, 101, 100, 100];
      if (t === nyT(3)) return [100, 100, 99, 100];
      if (t === nyT(6)) return [100.5, 101.5, 100.5, 100.5];
      if (t >= nyT(5) && t < nyT(9)) return [100.5, 100.55, 100.45, 100.5];
      return [100, 100.05, 99.95, 100];
    }, bot);
    const o = ords.find((x) => x.at === nyT(9));
    expect(o).toBeTruthy();
    expect(o.dir).toBe(-1);
    expect(o.stop).toBe(101.5);
    expect(o.target).toBe(99);
  });
});

describe('the Monday model', () => {
  it("Tuesday runs Monday's low, delivery turns: buy toward Monday's high", () => {
    const e = new Engine({ tf: 5, htf: 60 });
    const bot = new Bot('monday', { ...base, mref: 'ny', days: 'tue', trig: 'cisd', ctgt: 'far', sess: 'any' });
    const bar = (o, h, l, c) => [o, h, l, c];
    const ords = run(e, nyT(17, 0, 12), nyT(4, 0, 14), (t) => {
      if (t === nyT(10, 0, 13)) return bar(100, 103, 100, 100);
      if (t === nyT(11, 0, 13)) return bar(100, 100, 99, 100);
      if (t >= nyT(3, 0, 14) && t < nyT(3, 5, 14)) return bar(100, 100, 99.6, 99.6);
      if (t >= nyT(3, 5, 14) && t < nyT(3, 10, 14)) return bar(99.6, 99.6, 98.5, 99.0);
      if (t >= nyT(3, 10, 14) && t < nyT(3, 15, 14)) return bar(99.0, 100.2, 99.0, 100.2);
      if (t >= nyT(3, 15, 14)) return bar(100.2, 100.25, 100.15, 100.2);
      return bar(100, 100.05, 99.95, 100);
    }, bot);
    expect(ords.length).toBe(1);
    expect(ords[0].dir).toBe(1);
    expect(ords[0].stop).toBe(98.5);
    expect(ords[0].target).toBe(103);
    expect(ords[0].at).toBe(nyT(3, 15, 14));
  });
});

describe('the Judas swing', () => {
  // the Asian range and the midnight open at 100; London (2:30) runs below both, then closes back above
  const london = (t) => {
    if (t >= nyT(2, 30) && t < nyT(2, 35)) return [100, 100, 99, 99.2];
    if (t >= nyT(2, 35) && t < nyT(2, 40)) return [99.2, 100.3, 99.2, 100.3];
    if (t >= nyT(2, 40) && t < nyT(4)) return [100.3, 100.35, 100.25, 100.3];
    return [100, 100.05, 99.95, 100];
  };
  const g = { ...base, sess: 'london', ref: 'mo', jbias: 'none', jmin: 1, jtrig: 'reclaim', late: 30, jtgt: 'liq' };

  it('ICT: London runs below the midnight open, closes back above it — buy, stop under the false move', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    const ords = run(e, nyT(-6), nyT(4), london, new Bot('judas', g));
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: 1, stop: 99, at: nyT(2, 40) });
    expect(ords[0].why).toMatch(/London Judas below the midnight open/);
  });

  it('ICT: no Judas when both sides of the Asian range are run, when the turn comes too late, or outside the session', () => {
    const both = (t) => (t >= nyT(2, 15) && t < nyT(2, 20) ? [100, 100.9, 100, 100] : london(t));
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(-6), nyT(4), london, new Bot('judas', { ...g, ref: 'asia' })).length).toBe(1);
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(-6), nyT(4), both, new Bot('judas', { ...g, ref: 'asia' })).length).toBe(0);
    const late = (t) => (t >= nyT(2, 35) && t < nyT(3, 20) ? [99.2, 99.25, 99.15, 99.2] : t >= nyT(3, 20) && t < nyT(3, 25) ? [99.2, 100.3, 99.2, 100.3] : london(t));
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(-6), nyT(4), late, new Bot('judas', g)).length).toBe(0);
    expect(run(new Engine({ tf: 5, htf: 60 }), nyT(-6), nyT(4), london, new Bot('judas', { ...g, sess: 'ny' })).length).toBe(0);
  });

  it("CRT: the 5 am candle opens, purges the 1 am candle's low in its first hour, turns back through its open — buy to the 1 am high", () => {
    const e = new Engine({ tf: 5, htf: 60 });
    const bot = new Bot('crtJudas', { ...base, ctf: '4h', purge: true, early: 0.25, jmin: 1, jtrig: 'open', ctgt: 'far' });
    const ords = run(e, nyT(-3), nyT(7), (t) => {
      if (t === nyT(2)) return [100, 102, 100, 100];
      if (t === nyT(3)) return [100, 100, 99, 100];
      if (t >= nyT(5, 10) && t < nyT(5, 15)) return [100, 100, 98.5, 99.4];
      if (t >= nyT(5, 15) && t < nyT(5, 30)) return [99.4, 99.5, 99.3, 99.4];
      if (t >= nyT(5, 30) && t < nyT(5, 35)) return [99.4, 100.2, 99.4, 100.2];
      if (t >= nyT(5, 35)) return [100.2, 100.25, 100.15, 100.2];
      return [100, 100.05, 99.95, 100];
    }, bot);
    expect(ords.length).toBe(1);
    expect(ords[0]).toMatchObject({ dir: 1, stop: 98.5, target: 102, at: nyT(5, 35) });
  });
});

describe('every model', () => {
  it('has genes that never collide with the shared ones, words, and a source', () => {
    const shared = new Set(['tf', 'htf', 'anchor', 'k', 'dispK', 'kz', 'bias', 'tgt', 'rr', 'minRR', 'pad', 'be', 'ttl', 'minStop', 'wknd', 'hold']);
    for (const m of MODEL_IDS) {
      for (const k of Object.keys(MODELS[m].genes)) expect(shared.has(k), `${m}.${k}`).toBe(false);
      expect(['ICT', 'SMC', 'CRT', 'QT', 'ORB']).toContain(MODELS[m].school);
      const w = words(m, randomGenes(m, 'intraday', () => 0.3));
      expect(w.words.length).toBeGreaterThan(5);
    }
    expect(MODEL_IDS.length).toBeGreaterThanOrEqual(34);
    // the weekly models are bred only for intraday
    expect(modelsFor('scalp')).not.toContain('monday');
    expect(modelsFor('intraday')).toContain('monday');
  });
});

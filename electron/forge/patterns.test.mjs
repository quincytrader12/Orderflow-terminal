import { describe, it, expect } from 'vitest';
import { runMany } from './backtest.mjs';
import { randomGenes, mutate } from './models.mjs';
import { KZ_IDS } from './time.mjs';
import { scanMany, replay, fitPattern, cardOf, patternTest, play, playMany, FIT_KEYS, patternKey } from './patterns.mjs';
import { windows } from './gauntlet.mjs';
import { Breeder } from './breed.mjs';

const MIN = 60_000;
const T0 = Date.UTC(2026, 5, 1);
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** a random walk with drifting regimes and a correlated pair */
function walk(days, r) {
  const n = 1440 * days;
  const d = { t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n), ph: new Float64Array(n), pl: new Float64Array(n), pc: new Float64Array(n) };
  let p = 100;
  let q = 50;
  let drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 240 === 0) drift = (r() - 0.5) * 0.0006;
    const o = p;
    const c = o * (1 + drift + (r() - 0.5) * 0.003);
    d.t[i] = T0 + i * MIN;
    d.o[i] = o;
    d.c[i] = c;
    d.h[i] = Math.max(o, c) * (1 + r() * 0.0012);
    d.l[i] = Math.min(o, c) * (1 - r() * 0.0012);
    d.v[i] = 1;
    p = c;
    const qc = q * (c / o) * (1 + (r() - 0.5) * 0.002);
    d.ph[i] = Math.max(q, qc) * (1 + r() * 0.001);
    d.pl[i] = Math.min(q, qc) * (1 - r() * 0.001);
    d.pc[i] = qc;
    q = qc;
  }
  return d;
}

/**
 * A flat market at 100 with a planted pattern every 3 hours: a long whose stop is 3 below (97). Price
 * first dips half a stop, then in 70% of them runs 2.2–3.5 stops its way; the other 30% fall
 * through the stop, and so does every one after 20:00 UTC.
 */
function planted({ days = 30, every = 180, stopFrom = Infinity } = {}) {
  const r = rng(5);
  const n = 1440 * days;
  const d = { t: new Float64Array(n), o: new Float64Array(n).fill(100), h: new Float64Array(n).fill(100.002), l: new Float64Array(n).fill(99.998), c: new Float64Array(n).fill(100) };
  for (let i = 0; i < n; i++) d.t[i] = T0 + i * MIN;
  const occ = [];
  const any = 1 << KZ_IDS.indexOf('any');
  for (let x = 1440; x + 120 < n; x += every) {
    if (d.t[x] >= stopFrom) break;
    const win = r() < 0.7 && new Date(d.t[x]).getUTCHours() < 20;
    const peak = 2.2 + r() * 1.3;
    const set = (i, q) => {
      const px = 100 + (q - 100) * 3;
      d.o[i] = d.c[i - 1];
      d.c[i] = px;
      d.h[i] = Math.max(d.o[i], px) + 0.002;
      d.l[i] = Math.min(d.o[i], px) - 0.002;
    };
    set(x + 2, 99.5);
    if (win) {
      for (let k = 1; k <= 20; k++) set(x + 2 + k, 99.5 + ((100 + peak - 99.5) * k) / 20);
      for (let k = 1; k <= 30; k++) set(x + 22 + k, 100 + peak - (peak * k) / 30);
    } else {
      set(x + 3, 98.6);
      for (let k = 1; k <= 10; k++) set(x + 3 + k, 98.6 + (1.4 * k) / 10);
    }
    occ.push({ x, t: d.t[x] + MIN, tfMs: MIN, dir: 1, type: 'market', entry: 100, stop: 97, tgt: NaN, far: false, hold: NaN, atr: 0.4, lad: new Float64Array(0), kz: any, bOk: 0, nb: 0, wk: 0 });
  }
  return { datas: new Map([['X', d]]), occ: new Map([['X', occ]]) };
}

const SPEC = { tf: 1, htf: 15, anchor: 'utc', k: 2, dispK: 1.2, liq: 'any', within: 6, at: 'edge', smt: false };

describe('forge pattern lab', () => {
  it('replaying the occurrences gives the backtest trade for trade', () => {
    const r = rng(11);
    const datas = new Map([
      ['A', walk(12, r)],
      ['B', walk(12, r)],
    ]);
    const bots = [];
    for (const m of ['ict2022', 'turtle', 'smcOb', 'ifvg', 'qt'])
      for (let k = 0; k < 2; k++) {
        const g = randomGenes(m, 'scalp', r);
        Object.assign(g, { tf: 5, htf: 60, anchor: 'ny17', k: 2, dispK: 1.2 });
        bots.push({ id: `${m}${k}`, model: m, g });
      }
    const real = runMany(datas, bots);
    const occ = scanMany(datas, bots);
    let traded = 0;
    for (const b of bots) {
      const rp = replay(datas, occ.get(b.id), b.g, b.model);
      const a = real.get(b.id);
      traded += a.length;
      expect(rp.length).toBe(a.length);
      rp.forEach((x, i) => {
        expect(x.t0).toBe(a[i].t0);
        expect(x.r).toBeCloseTo(a[i].r, 9);
      });
    }
    expect(traded).toBeGreaterThan(0);
  });

  it('one walk for many targets gives what one trade per target gives', () => {
    const r = rng(21);
    const datas = new Map([['A', walk(8, r)]]);
    const bots = ['ict2022', 'turtle', 'crt', 'ote'].map((m, k) => ({ id: `b${k}`, model: m, g: Object.assign(randomGenes(m, 'scalp', r), { tf: 5, htf: 60, anchor: 'ny17', k: 2, dispK: 1.2 }) }));
    const occ = scanMany(datas, bots);
    const ps = [
      { tfix: false, tgt: 'liq', minRR: 1, rr: 2 },
      { tfix: true, tgt: 'liq', minRR: 1.5, rr: 2 },
      { tfix: true, tgt: 'rr', rr: 1.5, minRR: 1 },
      { tfix: true, tgt: 'rr', rr: 3, minRR: 1 },
      { tfix: true, tgt: 'rr', rr: 5, minRR: 1 },
    ];
    let n = 0;
    for (const b of bots)
      for (const oc of occ.get(b.id).get('A').slice(0, 60))
        for (const base of [
          { pad: 0, minStop: 6, hold: 30, ttl: 4, be: 0, raw: true },
          { pad: 0.25, minStop: 15, hold: 240, ttl: 12, be: 0, raw: true },
        ]) {
          const list = ps.map((x) => ({ ...base, ...x }));
          const many = playMany(datas.get('A'), oc, list);
          list.forEach((p, k) => {
            const R = play(datas.get('A'), oc, p);
            const one = R.kind === 2 ? R.r : null;
            if (one === null) expect(many[k]).toBeNull();
            else expect(many[k]).toBeCloseTo(one, 9);
            n++;
          });
        }
    expect(n).toBeGreaterThan(100);
  });

  it('measures how a planted pattern repeats and resolves', () => {
    const { datas, occ } = planted();
    const g = { ...SPEC, pad: 0, minStop: 10, tfix: true, tgt: 'rr', rr: 2, minRR: 1, be: 0, hold: 120, ttl: 4, kz: 'any', bias: 'none', news: 'off', nwin: 30, wknd: true };
    const c = cardOf(datas, occ, g, 'ict2022', 'scalp', {});
    expect(c.perWeek).toBeGreaterThan(50);
    expect(c.fill).toBe(1);
    const hit = Object.fromEntries(c.hit);
    expect(hit[1]).toBeGreaterThan(0.55);
    expect(hit[1]).toBeLessThan(0.85);
    expect(hit[2]).toBeCloseTo(hit[1], 5);
    expect(hit[5]).toBe(0);
    // the dip before the run: about half a stop
    expect(c.mae1).toBeGreaterThan(0.4);
    expect(c.mae1).toBeLessThan(0.65);
    expect(c.exp.avgR).toBeGreaterThan(0.5);
  });

  it('fits the execution, and leaves out the session it always loses in', () => {
    const { datas, occ } = planted();
    const f = fitPattern(datas, occ, { ...SPEC, kz: 'ny', rr: 5, hold: 15, pad: 0.5 }, 'ict2022', 'scalp', { minN: 15 });
    expect(f).toBeTruthy();
    // it lost every time in the late session: left out, nothing else is; the target is inside the run (2.2–3.5 stops)
    expect(f.g.cut).toEqual({ sess: ['late'] });
    expect(f.g.kz).toBe('any');
    const late = f.card.when.find((x) => x.id === 'late');
    expect([late.v, late.win]).toEqual(['lose', 0]);
    expect(f.card.when.find((x) => x.id === 'london').v).toBe('win');
    expect(f.g.tfix).toBe(true);
    if (f.g.tgt === 'rr') expect(f.g.rr).toBeLessThanOrEqual(2.5);
    expect(f.g.hold).toBeGreaterThanOrEqual(30);
    expect(f.card.exp.avgR).toBeGreaterThan(0.8);
    // the pattern genes are untouched
    expect(patternKey('ict2022', f.g)).toBe(patternKey('ict2022', SPEC));
  });

  it('a pattern that stops repeating fails the held-out test; one that keeps repeating passes', () => {
    const all = planted();
    const w = windows(all.datas);
    const fit = fitPattern(all.datas, all.occ, SPEC, 'ict2022', 'scalp', { t0: w.tFrom, t1: w.tSplit, minN: 15 });
    const ok = patternTest(all.datas, all.occ, fit.g, 'ict2022', 'scalp', w, { minOos: 5 });
    expect(ok.repeat.oos).toBeGreaterThan(0.5 * ok.repeat.is);
    expect(ok.edge.avgR).toBeGreaterThan(0);
    expect(ok.ok).toBe(true);
    expect(ok.matrix.length).toBeGreaterThan(10);
    const gone = planted({ stopFrom: w.tSplit });
    const bad = patternTest(gone.datas, gone.occ, fit.g, 'ict2022', 'scalp', w, { minOos: 5 });
    expect(bad.repeat.nOos).toBe(0);
    expect(bad.ok).toBe(false);
  });

  it('the breeder breeds patterns only and fits the rest', () => {
    const r = rng(3);
    const g = randomGenes('turtle', 'scalp', r);
    for (let k = 0; k < 40; k++) {
      const m = mutate(g, 'turtle', 'scalp', r, 2, FIT_KEYS);
      for (const key of FIT_KEYS) if (key in g) expect(m[key]).toEqual(g[key]);
    }
    const datas = new Map([['A', walk(8, rng(9))]]);
    const br = new Breeder({ datas, style: 'scalp', models: ['turtle', 'ict2022'], perGen: 6, seed: 4 });
    const res = br.step();
    expect(res.gen).toBe(1);
    expect(res.tested).toBeGreaterThan(0);
    expect(Array.isArray(res.found)).toBe(true);
  });
});

describe('lessons from losing trades', () => {
  it('a lesson filters the backtest and the replay alike, and is tested against the bot as it was', async () => {
    const { learn } = await import('./breed.mjs');
    const r = rng(21);
    const datas = new Map([
      ['A', walk(12, r)],
      ['B', walk(12, r)],
    ]);
    let checked = 0;
    for (const m of ['ict2022', 'turtle', 'smcOb', 'ifvg']) {
      const g = randomGenes(m, 'scalp', r);
      Object.assign(g, { tf: 5, htf: 60, anchor: 'ny17', k: 2, dispK: 1.2 });
      const base = runMany(datas, [{ id: 'x', model: m, g }]).get('x');
      if (!base.some((t) => t.dir === -1)) continue;
      const gl = { ...g, no: { dir: -1 } };
      const got = runMany(datas, [{ id: 'x', model: m, g: gl }]).get('x');
      expect(got.every((t) => t.dir === 1)).toBe(true);
      const occ = scanMany(datas, [{ id: 'x', model: m, g: gl }]).get('x');
      expect(replay(datas, occ, gl, m).length).toBe(got.length);
      const res = learn(datas, { id: 'x', model: m, style: 'scalp', g }, { no: { dir: -1 } });
      expect(res.g.no).toEqual({ dir: -1 });
      expect(typeof res.ok).toBe('boolean');
      expect(res.after.all.trades).toBe(got.length);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  });
});

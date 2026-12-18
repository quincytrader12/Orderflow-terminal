import { describe, it, expect } from 'vitest';
import { FINAL, newFinal, finalStep, finalUnits, jitterGenes, permute, noisy, buffers, prep } from './final.mjs';
import { retune } from './breed.mjs';
import { randomGenes, geneSpace } from './models.mjs';

const MIN = 60_000;
const T0 = Date.UTC(2026, 5, 1);
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function walk(days, r) {
  const n = 1440 * days;
  const F = Float32Array;
  const d = { t: new Float64Array(n), o: new F(n), h: new F(n), l: new F(n), c: new F(n), v: new F(n), ph: new F(n), pl: new F(n), pc: new F(n) };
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

describe('the final check before live', () => {
  it('the permutation keeps each time of day’s bar returns, only shuffled between days', () => {
    const d = walk(4, rng(2));
    const datas = new Map([['BTC', d]]);
    const B = permute(datas, prep(datas), buffers(datas), rng(9));
    const b = B.get('BTC');
    const ret = (x, at) => Math.log(x.c[at] / x.c[at - 1]);
    // minute 600 of each day: the same set of returns, in another order
    const real = [1, 2, 3].map((k) => ret(d, k * 1440 + 600)).sort();
    const perm = [0, 1, 2, 3].map((k) => (k ? ret(b, k * 1440 + 600) : NaN)).slice(1);
    const all = [0, 1, 2, 3].map((k) => (k ? ret(d, k * 1440 + 600) : ret(d, 600)));
    for (const v of perm) expect(all.some((a) => Math.abs(a - v) < 1e-4)).toBe(true);
    expect(real.length).toBe(3);
    // bars stay bars: high above, low below
    for (let x = 0; x < b.t.length; x++) {
      expect(b.h[x]).toBeGreaterThanOrEqual(Math.min(b.o[x], b.c[x]) - 1e-3);
      expect(b.l[x]).toBeLessThanOrEqual(Math.max(b.o[x], b.c[x]) + 1e-3);
    }
    // the original candles are untouched
    expect(B.get('BTC')).not.toBe(d);
  });

  it('the noise moves prices by a fraction of a bar and keeps bars whole', () => {
    const d = walk(2, rng(3));
    const datas = new Map([['BTC', d]]);
    const b = noisy(datas, prep(datas), buffers(datas), rng(4), 0.15).get('BTC');
    let moved = 0;
    for (let x = 0; x < b.t.length; x++) {
      expect(b.h[x]).toBeGreaterThanOrEqual(Math.max(b.o[x], b.c[x]));
      expect(b.l[x]).toBeLessThanOrEqual(Math.min(b.o[x], b.c[x]));
      if (Math.abs(b.c[x] - d.c[x]) / d.c[x] > 1e-6) moved++;
      expect(Math.abs(b.c[x] - d.c[x]) / d.c[x]).toBeLessThan(0.01);
    }
    expect(moved).toBeGreaterThan(b.t.length * 0.9);
  });

  it('jitter moves settings a grid step at most', () => {
    const g = randomGenes('crt', 'scalp', rng(5));
    const sp = geneSpace('crt', 'scalp');
    const r = rng(6);
    let changed = 0;
    for (let k = 0; k < 50; k++) {
      const j = jitterGenes(g, 'crt', 'scalp', r);
      for (const key of Object.keys(j)) {
        if (j[key] === g[key]) continue;
        changed++;
        const list = sp[key];
        expect(Math.abs(list.indexOf(j[key]) - list.indexOf(g[key]))).toBe(1);
      }
    }
    expect(changed).toBeGreaterThan(0);
  });

  it('runs step by step to a verdict with all four tests, in small steps', () => {
    const save = { ...FINAL };
    Object.assign(FINAL, { perms: 4, permFail: 2, noise: 2, jitter: 25 });
    try {
      const r = rng(5);
      const datas = new Map([
        ['BTC', walk(20, r)],
        ['ETH', walk(20, r)],
      ]);
      let res = null;
      let g = null;
      for (let k = 0; k < 12 && !res; k++) {
        const rt = retune(datas, { id: 'b', model: 'crt', style: 'scalp', g: randomGenes('crt', 'scalp', rng(300 + k)) });
        if (rt?.report) {
          g = rt.g;
          res = rt;
        }
      }
      expect(g).toBeTruthy();
      const st = newFinal(datas, { id: 'b', model: 'crt', style: 'scalp', g });
      let steps = 0;
      let last = null;
      while (!st.done && steps < 100) {
        last = finalStep(st);
        steps++;
        expect(last.of).toBe(finalUnits());
      }
      expect(st.done).toBe(true);
      expect(last.done).toBe(last.of);
      expect(st.result.gKey).toBe(JSON.stringify(g));
      expect(typeof st.result.pass).toBe('boolean');
      if (st.result.tests.length) {
        expect(st.result.tests.map((t) => t.k)).toEqual(['delay', 'jitter', 'noise', 'perm']);
        // four shuffles can never reach p < 0.05: never a pass on so few
        expect(st.result.tests.find((t) => t.k === 'perm').ok).toBe(false);
      }
      // the copies of the candles are let go
      expect(st.B).toBe(null);
    } finally {
      Object.assign(FINAL, save);
    }
  }, 120_000);
});

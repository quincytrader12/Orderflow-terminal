import { describe, it, expect } from 'vitest';
import { blockBootstrap, skipTrades, withoutBest, evenness, minTRL, haircutR, sr0Of, dsrOf, trustRegion, meanCorr, OPT, choose, occWithout, cpcv, regimes, regimeMap } from './optimise.mjs';
import { retune } from './breed.mjs';
import { randomGenes } from './models.mjs';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 5, 1);
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const trades = (rs, perDay = 4) => rs.map((r, k) => ({ t0: T0 + Math.floor(k / perDay) * DAY + (k % perDay) * 3600e3, t1: T0 + Math.floor(k / perDay) * DAY + (k % perDay) * 3600e3 + 600e3, r, coin: k % 2 ? 'BTC' : 'ETH', net: r }));
const stat = (rs) => {
  const n = rs.length;
  const m = rs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, v) => a + (v - m) ** 2, 0) / (n - 1));
  return { trades: n, avgR: m, sharpe: m / sd, t: (m / sd) * Math.sqrt(n), skew: 0, kurt: 3 };
};

describe('optimisation pipeline statistics', () => {
  it('the minimum track record length matches the published table (normal returns)', () => {
    // per-trade Sharpe 0.10 → about 273 trades; 0.20 → about 70 (Bailey & López de Prado 2012)
    expect(Math.abs(minTRL({ sharpe: 0.1, skew: 0, kurt: 3 }) - 273)).toBeLessThanOrEqual(2);
    expect(Math.abs(minTRL({ sharpe: 0.2, skew: 0, kurt: 3 }) - 70)).toBeLessThanOrEqual(2);
    expect(minTRL({ sharpe: 0.05, skew: 0, kurt: 3 }, 0.1)).toBe(Infinity);
  });

  it('the expected-best Sharpe grows with the tries (multiplier 2.53 at 100)', () => {
    expect(sr0Of(100, 1)).toBeCloseTo(2.53, 1);
    expect(sr0Of(10, 1)).toBeCloseTo(1.57, 1);
    expect(sr0Of(1000, 1)).toBeGreaterThan(sr0Of(100, 1));
  });

  it('the deflated Sharpe falls as more configurations are tried, and is floored by sampling error', () => {
    const st = { trades: 300, sharpe: 0.125, skew: 0.8, kurt: 4 };
    const one = dsrOf(st, 2, 0);
    const many = dsrOf(st, 100, 0.0025);
    expect(one).toBeGreaterThan(many);
    // a variance of zero cannot make the bar vanish: it is floored at (1 + SR²/2) / T
    expect(dsrOf(st, 100, 0)).toBeLessThan(0.9);
  });

  it('the haircut leaves less of the edge the more tries there were', () => {
    const st = { trades: 300, avgR: 0.15, t: 2.17 };
    const h10 = haircutR(st, 10);
    const h100 = haircutR(st, 100);
    expect(h10).toBeLessThan(0.15);
    expect(h100).toBeLessThan(h10);
    expect(haircutR({ trades: 300, avgR: 0.5, t: 8 }, 100)).toBeGreaterThan(0.4);
  });

  it('the bootstrap, skipped trades and best-trade tests read a steady edge as steady and a lucky one as lucky', () => {
    const r = rng(3);
    const steady = trades(Array.from({ length: 300 }, () => (r() < 0.45 ? 2 : -1)));
    expect(blockBootstrap(steady)).toBeGreaterThan(0);
    expect(skipTrades(steady).p5).toBeGreaterThan(0);
    expect(withoutBest(steady)).toBeGreaterThan(0);
    // one huge winner and a losing rest
    const lucky = trades([60, ...Array.from({ length: 199 }, () => (r() < 0.3 ? 1.5 : -1))]);
    expect(withoutBest(lucky)).toBeLessThan(0);
  });

  it('evenness counts the profitable time blocks and coins', () => {
    const tr = trades(Array.from({ length: 120 }, (_, k) => (k < 60 ? 1 : -0.2)), 4);
    const ev = evenness(tr, T0, T0 + 30 * DAY, 6);
    expect(ev.blocks).toBe(6);
    expect(ev.blocksUp).toBe(3);
    expect(ev.coins).toBe(2);
  });

  it('the trust region holds a re-fit within two steps of a healthy champion', () => {
    const champ = { pad: 0, minStop: 200, rr: 2, hold: 1440, ttl: 2, be: 0 };
    const chall = { pad: 0.5, minStop: 400, rr: 4, hold: 1440, ttl: 12, be: 1.5 };
    const { g, held } = trustRegion(champ, chall, 'crt', 'scalp', OPT.trust);
    expect(g.pad).toBe(0.25);
    expect(g.minStop).toBe(400);
    expect(g.rr).toBe(3);
    expect(g.ttl).toBe(8);
    expect(g.be).toBe(1.5);
    expect(held.sort()).toEqual(['pad', 'rr', 'ttl']);
  });

  it('configurations that move together count as fewer tries', () => {
    const same = Array.from({ length: 10 }, (_, k) => [1, 2, 3, 4, 5, 6, 7, 8].map((v) => v + k * 0.01));
    const r = rng(9);
    const apart = Array.from({ length: 10 }, () => Array.from({ length: 8 }, () => r()));
    expect(meanCorr(same)).toBeGreaterThan(0.95);
    expect(meanCorr(apart)).toBeLessThan(0.4);
  });

  it('the statistics on a hand-made record agree with each other', () => {
    const rs = Array.from({ length: 200 }, (_, k) => (k % 3 === 0 ? 2.2 : -0.9));
    const s = stat(rs);
    expect(s.avgR).toBeGreaterThan(0);
    // +0.13R a trade at a spread of 1.46R: 200 trades are not enough to be sure (it needs about 300)
    expect(minTRL({ ...s })).toBeGreaterThan(200);
    expect(minTRL({ ...s })).toBeLessThan(400);
  });
});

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

describe('cross-validation and regimes', () => {
  it('CPCV with 6 groups and 2 test groups makes 15 splits and 5 paths', () => {
    expect(choose(6, 2).length).toBe(15);
    expect(choose(5, 1).length).toBe(5);
    // every group is tested in exactly five splits
    const n = new Array(6).fill(0);
    for (const s of choose(6, 2)) for (const i of s) n[i]++;
    expect(n).toEqual([5, 5, 5, 5, 5, 5]);
  });

  it('the training set leaves out the test groups and their embargo', () => {
    const occ = new Map([['BTC', Array.from({ length: 100 }, (_, k) => ({ t: T0 + k * 3600e3, x: k * 60 }))]]);
    const cut = occWithout(occ, [[T0 + 10 * 3600e3, T0 + 20 * 3600e3]]);
    expect(cut.get('BTC').length).toBe(90);
    expect(cut.get('BTC').some((oc) => oc.t >= T0 + 10 * 3600e3 && oc.t < T0 + 20 * 3600e3)).toBe(false);
    expect(occWithout(occ, [], new Set(['ETH'])).size).toBe(0);
  });

  it('regimes split trades into calm/normal/wild days and up/down markets', () => {
    const r = rng(4);
    const d = walk(12, r);
    const map = regimeMap(new Map([['BTC', d]]), T0, T0 + 12 * DAY);
    const tr = Array.from({ length: 120 }, (_, k) => ({ coin: 'BTC', t0: T0 + 2 * DAY + k * 70 * MIN, r: 0.5 }));
    const g = regimes(tr, map);
    expect(g.vol.reduce((a, x) => a + x.n, 0)).toBe(120);
    expect(g.trend.reduce((a, x) => a + x.n, 0)).toBe(120);
    expect(g.volOk).toBe(true);
    expect(g.trendOk).toBe(true);
    const bad = regimes(tr.map((x, k) => ({ ...x, r: k % 2 ? -2 : 1 })), map);
    expect(bad.trendOk && bad.volOk).toBe(false);
  });

  it('CPCV of a procedure on an empty pattern finds no paths', () => {
    const res = cpcv(new Map(), new Map(), {}, 'crt', 'scalp', T0, T0 + 10 * DAY, {});
    expect(res.paths.length).toBe(0);
    expect(res.splits).toBe(15);
  });
});

describe('a re-tune through the pipeline', () => {
  it('runs every stage and reports its test sheet, walk-forward, overfitting and decision', () => {
    const r = rng(21);
    const datas = new Map([
      ['BTC', walk(24, r)],
      ['ETH', walk(24, r)],
    ]);
    const steps = [];
    let res = null;
    // a random walk has no edge; find a bot whose pattern occurs, then check the pipeline's report
    for (let k = 0; k < 12 && !res?.report?.wf; k++) {
      const g = randomGenes('crt', 'scalp', rng(100 + k));
      res = retune(datas, { id: 'b', model: 'crt', style: 'scalp', g }, { onStep: (s) => steps.push(s) });
    }
    expect(res).toBeTruthy();
    expect(res.report.wf).toBeTruthy();
    expect(steps).toContain('scan');
    expect(steps).toContain('backtest');
    if (res.report.wf) {
      expect(steps).toEqual(expect.arrayContaining(['walk', 'cpcv', 'fit', 'assess', 'decide']));
      const rep = res.report;
      expect(['A', 'B', 'F']).toContain(rep.grade);
      expect(rep.wf.folds.length).toBe(OPT.folds);
      expect(rep.champion.checks.length).toBe(19);
      expect(rep.champion.checks.filter((c) => c.hard).length).toBe(6);
      // two coins: the unseen-coin test does not apply and is not counted
      expect(rep.champion.checks.find((c) => c.k === 'unseen').na).toBe(true);
      expect(rep.champion.softOf).toBe(12);
      expect(rep.cpcv.splits).toBe(15);
      expect(rep.cpcv.paths.length).toBeLessThanOrEqual(5);
      expect(rep.nEff).toBeGreaterThanOrEqual(2);
      expect(typeof rep.decision).toBe('string');
      expect(rep.lockboxFrom).toBe(res.window.split);
      // a random walk must not come out of it ready for live money
      expect(rep.live).toBe(false);
    }
  }, 120_000);
});

// The Forge's optimisation pipeline: what a re-tune runs before a bot's settings change. The methods are the
// profession's, from the research behind v2.16 (Pardo's walk-forward and its efficiency, TradeStation's
// walk-forward pass rules, López de Prado's purging and embargo, Bailey et al.'s probability of backtest
// overfitting by CSCV and deflated Sharpe ratio, Harvey & Liu's multiple-testing haircut, StrategyQuant /
// Build Alpha style robustness tests, and a champion-vs-challenger rule with a trust region and hysteresis):
//
//   1  split      the newest 20% of history is a lockbox: no fit and no choice ever looks at it
//   2  walk       a purged, anchored walk-forward of the fitting procedure on the other 80% (4 folds): fit up
//                 to an embargo before each fold, trade the fold — its efficiency, its profitable folds, and
//                 whether one fold made all the money
//   2b cpcv       combinatorial purged cross-validation of the same procedure (6 groups, 2 tested a split: 15
//                 fits, 5 whole paths of unseen trades), and a fit on all coins but one, traded on that one
//   3  fit        the challenger, fitted on all of the 80% (plateau centres, in stages: stop and target,
//                 conditions, hold and breakeven, management) and held within two steps of the champion's
//                 settings while the champion is healthy (a trust region)
//   4  assess     champion and challenger through the same tests: the lockbox, costs doubled, the neighbouring
//                 brackets (a plateau, not a peak), a day-block bootstrap, skipping a tenth of the trades,
//                 without the best 5%, consistency over time and coins, the probability of overfitting and the
//                 deflated Sharpe counted over every configuration tried (and the re-tunes of the last week);
//                 the market's regimes (calm, normal and wild days; up and down markets);
//                 also the haircut expected R and the trades its edge needs (minimum track record length)
//   5  decide     the challenger replaces the champion only when it passes, beats it on the lockbox by a
//                 margin, passes as many tests, risks no deeper drawdown, the search shows little overfitting
//                 (PBO < 0.2), and outside a week's cooldown (or after 30 new trades); when neither passes,
//                 the bot fails
import { statsOf, FORGE_COSTS } from './sim.mjs';
import { MIN_TRADES, MIN_OOS, pbo, PhiInv, Phi, mcDrawdown } from './gauntlet.mjs';
import { fitPattern, replay, Lab, instances, gateOf, paramsOf, bracketNeighbours, targets, embargoMs, mean, FIT_KEYS } from './patterns.mjs';
import { geneSpace } from './models.mjs';

const DAY = 86_400_000;

export const OPT = {
  /** the lockbox: the newest share of history, never fitted or chosen on */
  lockbox: 0.2,
  /** walk-forward folds (anchored; the first fit sees two spans, each fold one) */
  folds: 4,
  /** TradeStation's walk-forward pass rules */
  wfeMin: 0.5,
  foldsUp: 0.5,
  oneFoldMax: 0.5,
  /** the challenger moves each setting at most this many steps from a healthy champion's */
  trust: 2,
  /** it must beat the champion on the lockbox by this much a trade (or this share of the champion's edge) */
  margin: 0.05,
  marginRel: 0.1,
  /** cooldown: while the champion passes, no change within a week of the last one unless 30 trades came since */
  lockMs: 7 * DAY,
  lockTrades: 30,
  /** a challenger's 95th-percentile drawdown may be at most this much the champion's */
  ddX: 1.2,
  /** robustness: bootstrap runs, time blocks, PBO blocks, the deflated Sharpe bar */
  boot: 1000,
  blocks: 6,
  pboS: 8,
  pboMax: 0.5,
  /** below this a re-fit may replace the settings; between it and pboMax the settings are kept */
  pboAdopt: 0.2,
  /** the deflated Sharpe for paper (a soft check) and for live money (shown as "ready for live") */
  dsrMin: 0.8,
  dsrLive: 0.95,
  /** costs in the stress test */
  costX: 2,
  /** the soft checks a bot may miss (of those that apply): it must pass all but two */
  softSlack: 2,
  /** combinatorial purged cross-validation: groups, test groups a split (15 splits, 5 paths) */
  cpcvN: 6,
  cpcvK: 2,
  /** the share of its paths that must make money */
  cpcvUp: 0.8,
  /** the robustness re-fits (cross-validation and unseen coins) stop after this long — the re-tune stays quick */
  budgetMs: 25_000,
  /** a regime counts when it has this many trades */
  regimeMin: 5,
};

/** a small seeded generator (the same bot and data always give the same answer) */
function rng(seed = 1) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** the 5th percentile of the mean R a trade when whole days of trades are drawn again at random */
export function blockBootstrap(trades, runs = OPT.boot, seed = 5) {
  if (trades.length < 5) return NaN;
  const byDay = new Map();
  for (const x of trades) {
    const d = Math.floor(x.t0 / DAY);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(x.r);
  }
  const days = [...byDay.values()];
  const r = rng(seed);
  const means = [];
  for (let k = 0; k < runs; k++) {
    let s = 0;
    let n = 0;
    for (let j = 0; j < days.length; j++) {
      const d = days[Math.floor(r() * days.length)];
      for (const v of d) s += v;
      n += d.length;
    }
    means.push(n ? s / n : 0);
  }
  means.sort((a, b) => a - b);
  return means[Math.floor(runs * 0.05)];
}

/** the 5th percentile and the median of the total R when a tenth of the trades are skipped at random */
export function skipTrades(trades, share = 0.1, runs = OPT.boot, seed = 9) {
  if (trades.length < 5) return { p5: NaN, med: NaN, base: NaN };
  const r = rng(seed);
  const tot = [];
  for (let k = 0; k < runs; k++) {
    let s = 0;
    for (const x of trades) if (r() >= share) s += x.r;
    tot.push(s);
  }
  tot.sort((a, b) => a - b);
  return { p5: tot[Math.floor(runs * 0.05)], med: tot[Math.floor(runs / 2)], base: trades.reduce((a, x) => a + x.r, 0) };
}

/** the trades a per-trade Sharpe needs before it is 95% sure to beat `sr0` (minimum track record length) */
export function minTRL(st, sr0 = 0, z = 1.645) {
  const sr = st.sharpe;
  if (!Number.isFinite(sr) || sr <= sr0) return Infinity;
  return Math.ceil(1 + (1 - st.skew * sr + ((st.kurt - 1) / 4) * sr * sr) * (z / (sr - sr0)) ** 2);
}

/** the expected-best Sharpe of `trials` configurations with no skill (the deflated Sharpe's bar) */
export function sr0Of(trials, varSR) {
  const N = Math.max(2, trials);
  const gm = 0.5772156649;
  return Math.sqrt(Math.max(0, varSR)) * ((1 - gm) * PhiInv(1 - 1 / N) + gm * PhiInv(1 - 1 / (N * Math.E)));
}

/** Harvey & Liu's haircut (Bonferroni): the mean R a trade left once the t is adjusted for the tries */
export function haircutR(st, trials) {
  if (!(st.trades > 2) || !Number.isFinite(st.t) || st.t <= 0) return Number.isFinite(st.avgR) ? Math.min(st.avgR, 0) : NaN;
  const p = Math.min(1, (1 - Phi(st.t)) * Math.max(1, trials));
  const tAdj = p >= 0.5 ? 0 : PhiInv(1 - p);
  return st.avgR * (tAdj / st.t);
}

/** the trades without their best 5%: still in profit? */
export function withoutBest(trades, share = 0.05) {
  const r = trades.map((x) => x.r).sort((a, b) => b - a);
  const cut = Math.max(1, Math.floor(r.length * share));
  return r.slice(cut).reduce((a, b) => a + b, 0);
}

/** how evenly a run earned: profitable time blocks (of those with trades) and profitable coins */
export function evenness(trades, t0, t1, blocks = OPT.blocks) {
  const span = (t1 - t0) / blocks;
  const sum = new Array(blocks).fill(0);
  const n = new Array(blocks).fill(0);
  const coins = new Map();
  for (const x of trades) {
    const k = Math.floor((x.t0 - t0) / span);
    if (k < 0 || k >= blocks) continue;
    sum[k] += x.r;
    n[k]++;
    coins.set(x.coin, (coins.get(x.coin) ?? 0) + x.r);
  }
  const used = n.filter((v) => v > 0).length;
  const up = sum.filter((v, k) => n[k] > 0 && v > 0).length;
  const cUp = [...coins.values()].filter((v) => v > 0).length;
  return { blocks: used, blocksUp: up, coins: coins.size, coinsUp: cUp };
}

/** the average pairwise correlation of rows (segment scores): how alike the configurations tried are */
export function meanCorr(rows, cap = 60) {
  const R = rows.length > cap ? rows.filter((_, k) => k % Math.ceil(rows.length / cap) === 0) : rows;
  const z = R.map((row) => {
    const m = mean(row);
    const sd = Math.sqrt(row.reduce((a, v) => a + (v - m) ** 2, 0) / Math.max(1, row.length - 1));
    return sd > 0 ? row.map((v) => (v - m) / sd) : null;
  }).filter(Boolean);
  let s = 0;
  let c = 0;
  for (let i = 0; i < z.length; i++)
    for (let j = i + 1; j < z.length; j++) {
      let d = 0;
      for (let k = 0; k < z[i].length; k++) d += z[i][k] * z[j][k];
      s += d / Math.max(1, z[i].length - 1);
      c++;
    }
  return c ? Math.max(0, Math.min(1, s / c)) : 0;
}

/**
 * Hold a challenger within `steps` grid steps of the champion on every numeric setting (the trust region):
 * a re-tune refines a healthy bot, it does not swap it for another. Returns the held genes and the settings
 * that were held back.
 */
export function trustRegion(champ, chall, model, style, steps = OPT.trust) {
  const sp = geneSpace(model, style);
  const g = { ...chall };
  const held = [];
  for (const k of FIT_KEYS) {
    const list = sp[k];
    if (!Array.isArray(list) || !list.every((v) => typeof v === 'number')) continue;
    const a = list.indexOf(champ[k]);
    const b = list.indexOf(chall[k]);
    if (a < 0 || b < 0 || Math.abs(b - a) <= steps) continue;
    g[k] = list[a + Math.sign(b - a) * steps];
    held.push(k);
  }
  return { g, held };
}

/**
 * The purged, anchored walk-forward of the fitting procedure on [t0, t1): fit up to an embargo before each
 * fold, trade the fold with what was fitted.
 */
export function walkForwardFit(datas, occ, spec, model, style, t0, t1, { costs = FORGE_COSTS, lab, minN, folds = OPT.folds, emb } = {}) {
  const span = (t1 - t0) / (folds + 2);
  const out = [];
  const oos = [];
  let tried = 0;
  for (let k = 0; k < folds; k++) {
    const tA = t0 + (k + 2) * span;
    const tB = tA + span;
    const f = fitPattern(datas, occ, spec, model, style, { costs, t0, t1: tA - emb, minN: Math.max(5, Math.round(minN / 2)), lab });
    if (!f) {
      out.push({ from: tA, to: tB, fitted: false });
      continue;
    }
    tried += f.tried ?? 0;
    const is = statsOf(replay(datas, occ, f.g, model, { costs, t0, t1: tA - emb }));
    const tr = replay(datas, occ, f.g, model, { costs, t0: tA, t1: tB });
    const o = statsOf(tr);
    oos.push(...tr);
    out.push({ from: tA, to: tB, fitted: true, isAvg: is.avgR, isN: is.trades, oosAvg: o.avgR, oosN: o.trades, oosSum: o.sumR });
  }
  const used = out.filter((f) => f.fitted && f.oosN > 0 && f.isN > 0);
  const isAvg = used.length ? mean(used.map((f) => f.isAvg)) : NaN;
  const oosAvg = used.length ? mean(used.map((f) => f.oosAvg)) : NaN;
  const wfe = isAvg > 0 ? oosAvg / isAvg : NaN;
  const sumUp = used.reduce((a, f) => a + Math.max(0, f.oosSum), 0);
  const net = used.reduce((a, f) => a + f.oosSum, 0);
  const top = used.reduce((a, f) => Math.max(a, f.oosSum), 0);
  oos.sort((a, b) => a.t0 - b.t0);
  const st = statsOf(oos);
  return {
    folds: out,
    used: used.length,
    up: used.filter((f) => f.oosSum > 0).length,
    wfe,
    oosSumR: net,
    oosTrades: st.trades,
    oosAvgR: st.avgR,
    oosT: st.t,
    // TradeStation's rule: no one run may give half of the net profit (judged when there is a profit)
    oneFold: net > 0 && sumUp > 0 ? top / net : NaN,
    tried,
    trades: oos,
  };
}

/** the stop × target grid the fit chose among, scored by blocks of [t0, t1): for the PBO and the trial count */
function gridMatrix(lab, occ, g, model, style, t0, t1, S) {
  const sp = geneSpace(model, style);
  const cool = 3 * (g.tf ?? 1);
  const ins = instances(occ, gateOf(g, model), t0, t1, cool);
  const p = paramsOf(g);
  const hasOwn = ins.filter((it) => it.oc.far || (it.oc.tgt > 0 && (it.oc.tgt - it.oc.entry) * it.oc.dir > 0)).length >= 0.3 * ins.length;
  const grid = [];
  for (const pad of sp.pad)
    for (const minStop of sp.minStop)
      for (const T of targets(sp, hasOwn)) {
        const q = { ...p, pad, minStop, ...T };
        delete q.fam;
        grid.push(q);
      }
  lab.prefill(ins, grid);
  const span = (t1 - t0) / S;
  const matrix = [];
  const srs = [];
  for (const q of grid) {
    const a = lab.rs(ins, q);
    const row = new Array(S).fill(0);
    a.t.forEach((t, k) => {
      const s = Math.floor((t - t0) / span);
      if (s >= 0 && s < S) row[s] += a.r[k];
    });
    matrix.push(row);
    if (a.r.length >= 5) {
      const m = mean(a.r);
      const sd = Math.sqrt(a.r.reduce((x, v) => x + (v - m) ** 2, 0) / (a.r.length - 1));
      if (sd > 0) srs.push(m / sd);
    }
  }
  const m = mean(srs);
  const varSR = srs.length >= 5 ? srs.reduce((x, v) => x + (v - m) ** 2, 0) / (srs.length - 1) : NaN;
  return { matrix, varSR, hasOwn, ins };
}

/** the deflated Sharpe with the variance of the Sharpe across the configurations tried (when known) */
export function dsrOf(st, trials, varSR) {
  if (!(st.trades > 2) || !Number.isFinite(st.sharpe)) return 0;
  const T = st.trades;
  const sr = st.sharpe;
  // the spread of Sharpe across configurations is never below its sampling error: (1 + SR²/2) / T
  const floor = (1 + (sr * sr) / 2) / T;
  const v = Number.isFinite(varSR) ? Math.max(varSR, floor) : floor;
  const sr0 = sr0Of(trials, v);
  const den = Math.sqrt(Math.max(1e-9, 1 - st.skew * sr + ((st.kurt - 1) / 4) * sr * sr));
  const z = ((sr - sr0) * Math.sqrt(T - 1)) / den;
  return 0.5 * (1 + erf(z / Math.SQRT2));
}
const erf = (x) => {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
};

/** every way of choosing k of n (in order) */
export function choose(n, k) {
  const out = [];
  const rec = (s, pick) => {
    if (pick.length === k) return void out.push(pick.slice());
    for (let i = s; i < n; i++) {
      pick.push(i);
      rec(i + 1, pick);
      pick.pop();
    }
  };
  rec(0, []);
  return out;
}

/** the occurrences outside the cut intervals [a, b), on the coins kept (null: every coin) */
export function occWithout(occ, cuts, keep = null) {
  const out = new Map();
  for (const [coin, list] of occ) {
    if (keep && !keep.has(coin)) continue;
    out.set(coin, !list || !cuts.length ? list : list.filter((oc) => !cuts.some(([a, b]) => oc.t >= a && oc.t < b)));
  }
  return out;
}

const sumR = (tr) => tr.reduce((a, x) => a + x.r, 0);

/**
 * Combinatorial purged cross-validation (López de Prado) of the fitting procedure on [t0, t1): the window in
 * N groups; every choice of k test groups is a split — fit on the rest (purged and embargoed around each test
 * group), trade the test groups. Each group is tested in C(N-1, k-1) splits; strung together they make that
 * many whole backtest paths, each made only of trades its fit never saw.
 */
export function cpcv(datas, occ, spec, model, style, t0, t1, { costs = FORGE_COSTS, lab, minN = 15, emb = 3_600_000, N = OPT.cpcvN, k = OPT.cpcvK, until = Infinity } = {}) {
  const span = (t1 - t0) / N;
  const splits = choose(N, k);
  const per = Array.from({ length: N }, () => []);
  let fitted = 0;
  let done = 0;
  for (const test of splits) {
    if (Date.now() > until) break;
    done++;
    const cuts = test.map((i) => [t0 + i * span - emb, t0 + (i + 1) * span + emb]);
    const f = fitPattern(datas, occWithout(occ, cuts), spec, model, style, { costs, t0, t1, minN: Math.max(5, Math.round((minN * (N - k)) / N)), lab, card: false });
    if (f) fitted++;
    for (const i of test) {
      if (!f) {
        per[i].push(null);
        continue;
      }
      const tr = replay(datas, occ, f.g, model, { costs, t0: t0 + i * span, t1: t0 + (i + 1) * span });
      per[i].push({ s: sumR(tr), n: tr.length });
    }
  }
  const nPaths = Math.min(...per.map((x) => x.length));
  const paths = [];
  for (let j = 0; j < nPaths; j++) {
    const parts = per.map((x) => x[j]);
    if (parts.some((x) => !x)) continue;
    const s = parts.reduce((a, x) => a + x.s, 0);
    const n = parts.reduce((a, x) => a + x.n, 0);
    paths.push({ sumR: s, trades: n, avgR: n ? s / n : 0 });
  }
  const sums = paths.map((p) => p.sumR).sort((a, b) => a - b);
  const median = sums.length ? (sums.length % 2 ? sums[(sums.length - 1) / 2] : (sums[sums.length / 2 - 1] + sums[sums.length / 2]) / 2) : NaN;
  return { splits: splits.length, done, fitted, paths, up: paths.filter((p) => p.sumR > 0).length, median, need: choose(N - 1, k - 1).length };
}

/**
 * Coins it never saw: for each coin of the basket, fit on the other coins only and trade that coin. A pattern
 * that is real on crypto should carry over; one fitted to one coin's noise will not.
 */
export function unseenCoins(datas, occ, spec, model, style, t0, tH, t1, { costs = FORGE_COSTS, lab, minN = 15, until = Infinity } = {}) {
  const coins = [...occ.keys()].filter((c) => occ.get(c)?.length);
  if (coins.length < 3) return { na: true, coins: [], tested: 0, up: 0 };
  const out = [];
  for (const c of coins) {
    if (Date.now() > until) break;
    const keep = new Set(coins.filter((x) => x !== c));
    const f = fitPattern(datas, occWithout(occ, [], keep), spec, model, style, { costs, t0, t1: tH, minN: Math.max(5, Math.round((minN * (coins.length - 1)) / coins.length)), lab, card: false });
    if (!f) {
      out.push({ coin: c, fitted: false, trades: 0, sumR: 0 });
      continue;
    }
    const tr = replay(datas, new Map([[c, occ.get(c)]]), f.g, model, { costs, t0, t1 });
    out.push({ coin: c, fitted: true, trades: tr.length, sumR: +sumR(tr).toFixed(2), avgR: tr.length ? +(sumR(tr) / tr.length).toFixed(3) : null });
  }
  const tested = out.filter((x) => x.fitted && x.trades > 0);
  return { na: false, coins: out, tested: tested.length, up: tested.filter((x) => x.sumR > 0).length };
}

/**
 * The market's regimes on [t0, t1), per coin: each day's range as a share of price in terciles (calm, normal,
 * wild — each coin against its own days), and the trend (the last 24 hours up or down) at any minute.
 */
export function regimeMap(datas, t0, t1) {
  const out = new Map();
  for (const [coin, d] of datas) {
    const days = new Map();
    for (let x = 0; x < d.t.length; x++) {
      if (d.t[x] < t0 || d.t[x] >= t1) continue;
      const k = Math.floor(d.t[x] / DAY);
      let e = days.get(k);
      if (!e) days.set(k, (e = { h: -Infinity, l: Infinity, c: 0 }));
      if (d.h[x] > e.h) e.h = d.h[x];
      if (d.l[x] < e.l) e.l = d.l[x];
      e.c = d.c[x];
    }
    const vol = new Map([...days].filter(([, e]) => e.c > 0).map(([k, e]) => [k, (e.h - e.l) / e.c]));
    const s = [...vol.values()].sort((a, b) => a - b);
    const a = s[Math.floor(s.length / 3)] ?? Infinity;
    const b = s[Math.floor((2 * s.length) / 3)] ?? Infinity;
    const tier = new Map([...vol].map(([k, v]) => [k, v < a ? 0 : v < b ? 1 : 2]));
    out.set(coin, { d, tier });
  }
  return out;
}

const idxAt = (t, x) => {
  let lo = 0;
  let hi = t.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (t[m] <= x) lo = m;
    else hi = m - 1;
  }
  return lo;
};

/** a run's trades by regime: the three volatility terciles and the two trend states */
export function regimes(trades, map) {
  const vol = [0, 1, 2].map(() => ({ n: 0, sumR: 0 }));
  const trend = [0, 1].map(() => ({ n: 0, sumR: 0 }));
  for (const x of trades) {
    const m = map.get(x.coin);
    if (!m) continue;
    const v = m.tier.get(Math.floor(x.t0 / DAY));
    if (v !== undefined) {
      vol[v].n++;
      vol[v].sumR += x.r;
    }
    const i = idxAt(m.d.t, x.t0);
    const j = i - 1440;
    if (j >= 0 && m.d.c[j] > 0) {
      const up = m.d.c[i] >= m.d.c[j] ? 1 : 0;
      trend[up].n++;
      trend[up].sumR += x.r;
    }
  }
  const min = OPT.regimeMin;
  const vT = vol.filter((x) => x.n >= min);
  const tT = trend.filter((x) => x.n >= min);
  return {
    vol: vol.map((x) => ({ n: x.n, sumR: +x.sumR.toFixed(2) })),
    trend: trend.map((x) => ({ n: x.n, sumR: +x.sumR.toFixed(2) })),
    volOk: vT.length >= 2 && vT.filter((x) => x.sumR > 0).length >= Math.ceil((2 / 3) * vT.length),
    trendOk: tT.length >= 1 && tT.every((x) => x.sumR > 0),
  };
}

const num = (x, d = 3) => (Number.isFinite(x) ? +x.toFixed(d) : null);

/**
 * One set of genes through every test, on the fitting window [t0, tH) and the lockbox [tH, t1).
 * `shared` holds what the champion and the challenger share: the walk-forward, the PBO and the trials.
 */
function assess(datas, occ, g, model, style, w, shared, { costs, lab }) {
  const { t0, tH, t1 } = w;
  const fitTr = replay(datas, occ, g, model, { costs, t0, t1: tH });
  const boxTr = replay(datas, occ, g, model, { costs, t0: tH, t1 });
  const all = fitTr.concat(boxTr);
  const fit = statsOf(fitTr, (tH - t0) / DAY);
  const box = statsOf(boxTr, (t1 - tH) / DAY);
  const tot = statsOf(all, (t1 - t0) / DAY);
  const dear = { ...FORGE_COSTS, ...costs };
  for (const k of ['takerBps', 'makerBps', 'slipBps', 'thrBps']) dear[k] = (dear[k] ?? 0) * OPT.costX;
  const cost = statsOf(replay(datas, occ, g, model, { costs: dear, t0, t1 }));
  // the neighbouring brackets on the fitting window's instances: a plateau, not a peak
  const cool = 3 * (g.tf ?? 1);
  const ins = instances(occ, gateOf(g, model), t0, tH, cool);
  const own = mean(lab.rs(ins, paramsOf(g)).r);
  const nbs = bracketNeighbours(g, model, style, shared.hasOwn).map((q) => mean(lab.rs(ins, q).r));
  const nbOk = nbs.filter((x) => x > 0).length;
  const nbMed = nbs.length ? nbs.slice().sort((a, b) => a - b)[Math.floor(nbs.length / 2)] : NaN;
  const boot = blockBootstrap(all);
  const wob = withoutBest(all);
  const skip = skipTrades(all);
  const ev = evenness(all, t0, t1);
  const dsr = dsrOf(tot, shared.nEff, shared.varSR);
  const wf = shared.wf;
  const cv = shared.cv;
  const un = shared.unseen;
  const reg = regimes(all, shared.regime);
  const VOLW = ['calm', 'normal', 'wild'];
  const need = MIN_TRADES[style];
  const checks = [
    // hard: any one failing fails the bot
    { k: 'trades', label: 'Enough trades', v: `${fit.trades} + ${box.trades}`, need: `${need} + ${MIN_OOS[style]}`, ok: fit.trades >= need && box.trades >= MIN_OOS[style], hard: true },
    { k: 'wf', label: 'Walk-forward in profit', v: `${num(wf.oosSumR, 1)}R · ${wf.used} folds`, need: '> 0 · 3 folds', ok: wf.used >= 3 && wf.oosSumR > 0, hard: true },
    { k: 'lockbox', label: 'Lockbox (unseen 20%)', v: `${num(box.avgR)}R`, need: '> 0', ok: box.avgR > 0, hard: true },
    { k: 'costs', label: `Costs ×${OPT.costX}`, v: `${num(cost.avgR)}R`, need: '> 0', ok: cost.avgR > 0, hard: true },
    { k: 'pbo', label: 'Overfitting (PBO)', v: num(shared.pbo, 2), need: `< ${OPT.pboMax}`, ok: Number.isFinite(shared.pbo) && shared.pbo < OPT.pboMax, hard: true },
    { k: 'cpcv', label: 'Cross-validation (CPCV) median', v: `${num(cv.median, 1)}R · ${cv.paths.length} paths`, need: `> 0 · ${cv.need} paths`, ok: cv.paths.length >= Math.max(3, cv.need - 1) && cv.median > 0, hard: true },
    // soft: six of eight
    { k: 'wfe', label: 'Walk-forward efficiency', v: num(wf.wfe, 2), need: `≥ ${OPT.wfeMin}`, ok: wf.wfe >= OPT.wfeMin },
    { k: 'folds', label: 'Profitable folds', v: `${wf.up}/${wf.used}${Number.isFinite(wf.oneFold) ? ` · top ${wf.oneFold > 1 ? '>100' : Math.round(wf.oneFold * 100)}%` : ''}`, need: `≥ ${Math.round(OPT.foldsUp * 100)}% · top < ${Math.round(OPT.oneFoldMax * 100)}%`, ok: wf.used > 0 && wf.up / wf.used >= OPT.foldsUp && !(wf.oneFold >= OPT.oneFoldMax && wf.up >= 3) },
    { k: 'keep', label: 'Lockbox keeps the edge', v: fit.avgR > 0 ? `${Math.round((box.avgR / fit.avgR) * 100)}%` : '—', need: '≥ 40%', ok: fit.avgR > 0 && box.avgR >= 0.4 * fit.avgR },
    { k: 'plateau', label: 'Neighbours in profit', v: `${nbOk}/${nbs.length}`, need: '≥ ⅔ · median ≥ ½', ok: nbs.length > 0 && nbOk >= Math.ceil((2 / 3) * nbs.length) && own > 0 && nbMed >= 0.5 * own },
    { k: 'boot', label: 'Bootstrap 5th pct', v: `${num(boot)}R`, need: '> 0', ok: boot > 0 },
    { k: 'best', label: 'Without best 5%', v: `${num(wob, 1)}R`, need: '> 0', ok: wob > 0 },
    { k: 'skip', label: 'Skip 10% of trades', v: `${num(skip.p5, 1)}R · ${skip.base > 0 ? Math.round((skip.med / skip.base) * 100) : 0}%`, need: '5th pct > 0 · median ≥ 70%', ok: skip.p5 > 0 && skip.base > 0 && skip.med >= 0.7 * skip.base },
    { k: 'even', label: 'Even over time & coins', v: `${ev.blocksUp}/${ev.blocks} · ${ev.coinsUp}/${ev.coins}`, need: '≥ ⅔ · ≥ ½', ok: ev.blocks >= 3 && ev.blocksUp >= Math.ceil((2 / 3) * ev.blocks) && ev.coinsUp >= Math.ceil(ev.coins / 2) },
    { k: 'dsr', label: 'Deflated Sharpe', v: num(dsr, 2), need: `≥ ${OPT.dsrMin}`, ok: dsr >= OPT.dsrMin },
    { k: 'paths', label: 'CPCV paths in profit', v: `${cv.up}/${cv.paths.length}`, need: `≥ ${Math.round(OPT.cpcvUp * 100)}%`, ok: cv.paths.length > 0 && cv.up >= Math.ceil(OPT.cpcvUp * cv.paths.length) },
    un.na
      ? { k: 'unseen', label: 'Coins it never saw', v: 'n/a', need: '3+ coins', ok: false, na: true }
      : { k: 'unseen', label: 'Coins it never saw', v: `${un.up}/${un.tested}`, need: '≥ ½ in profit', ok: un.tested >= 2 && un.up >= Math.ceil(un.tested / 2) },
    { k: 'vol', label: 'Volatility regimes', v: reg.vol.map((x, i) => `${VOLW[i]} ${x.n ? num(x.sumR, 1) : '—'}`).join(' · '), need: '≥ ⅔ in profit', ok: reg.volOk },
    { k: 'trend', label: 'Up & down markets', v: reg.trend.map((x, i) => `${i ? 'up' : 'down'} ${x.n ? num(x.sumR, 1) : '—'}`).join(' · '), need: 'both in profit', ok: reg.trendOk },
  ];
  const hardOk = checks.filter((c) => c.hard).every((c) => c.ok);
  const v = Number.isFinite(shared.varSR) ? Math.max(shared.varSR, (1 + (tot.sharpe || 0) ** 2 / 2) / Math.max(1, tot.trades)) : (1 + (tot.sharpe || 0) ** 2 / 2) / Math.max(1, tot.trades);
  const sr0 = sr0Of(shared.nEff, v);
  const soft = checks.filter((c) => !c.hard && c.ok).length;
  const softOf = checks.filter((c) => !c.hard && !c.na).length;
  const softNeed = softOf - OPT.softSlack;
  return {
    g,
    pass: hardOk && soft >= softNeed,
    hardOk,
    soft,
    softOf,
    softNeed,
    regime: reg,
    checks,
    fit,
    box,
    tot,
    cost: { avgR: cost.avgR, sumR: cost.sumR },
    boot,
    dsr,
    live: hardOk && soft >= softNeed && dsr >= OPT.dsrLive,
    haircut: haircutR(tot, shared.nEff),
    minTRL: minTRL(tot, sr0),
    sr0,
    mcDD: mcDrawdown(all),
    trades: all,
  };
}

/**
 * The whole pipeline for one bot. `bot` = { model, style, g, changedAt?, retunes? (re-tunes in the last
 * week) }. Returns null when the pattern is too rare to fit.
 */
export function optimise(datas, occ, bot, w0, { costs = FORGE_COSTS, now = Date.now(), onStep = () => {} } = {}) {
  const style = bot.style ?? 'scalp';
  const model = bot.model;
  const t0 = w0.tFrom;
  const t1 = w0.tTo;
  const tH = t0 + (t1 - t0) * (1 - OPT.lockbox);
  const w = { t0, tH, t1 };
  const lab = new Lab(datas, occ, model, style, costs);
  const minN = MIN_TRADES[style];
  const emb = embargoMs(bot.g);
  onStep('walk');
  const wf = walkForwardFit(datas, occ, bot.g, model, style, t0, tH, { costs, lab, minN, emb });
  onStep('cpcv');
  const until = Date.now() + OPT.budgetMs;
  const cv = cpcv(datas, occ, bot.g, model, style, t0, tH, { costs, lab, minN, emb, until });
  const unseen = unseenCoins(datas, occ, bot.g, model, style, t0, tH - emb, t1, { costs, lab, minN, until });
  onStep('fit');
  const f = fitPattern(datas, occ, bot.g, model, style, { costs, t0, t1: tH - emb, minN, lab });
  onStep('assess');
  // the PBO and the trials: the configurations tried, made "effective" by how alike they are
  const gm = gridMatrix(lab, occ, f ? f.g : bot.g, model, style, t0, tH, OPT.pboS);
  const rho = meanCorr(gm.matrix);
  // the tries that chose these settings: every configuration the final fit scored (the walk-forward's own
  // fits test the procedure, they do not choose the settings) — and, because re-tunes every 6 hours share
  // almost all their data, the re-tunes of the last week count again (a ledger, capped at four weeks' worth)
  const triedNow = Math.max(gm.matrix.length, f?.tried ?? 0);
  const tried = triedNow * Math.max(1, Math.min(28, 1 + (bot.retunes ?? 0)));
  const nEff = Math.max(2, Math.round(rho + (1 - rho) * tried));
  // no trades in the grid at all: nothing to measure overfitting on
  const pboVal = gm.matrix.some((row) => row.some((v) => v !== 0)) ? pbo(gm.matrix, OPT.pboS) : NaN;
  const shared = { wf, cv, unseen, regime: regimeMap(datas, t0, t1), pbo: pboVal, varSR: gm.varSR, nEff, hasOwn: gm.hasOwn };
  const champ = assess(datas, occ, bot.g, model, style, w, shared, { costs, lab });
  let chall = null;
  let held = [];
  if (f && JSON.stringify(f.g) !== JSON.stringify(bot.g)) {
    let g = f.g;
    if (champ.pass) {
      const tr = trustRegion(bot.g, f.g, model, style);
      g = tr.g;
      held = tr.held;
    }
    if (JSON.stringify(g) !== JSON.stringify(bot.g)) chall = assess(datas, occ, g, model, style, w, shared, { costs, lab });
  }
  onStep('decide');
  // the cooldown: a healthy bot's settings change at most once a week, unless 30 new trades have come in
  const locked = champ.pass && Number.isFinite(bot.changedAt) && now - bot.changedAt < OPT.lockMs && (bot.newTrades ?? 0) < OPT.lockTrades;
  const need = Math.max(OPT.margin, OPT.marginRel * Math.abs(champ.box.avgR || 0));
  const gain = chall ? (chall.box.avgR || 0) - (champ.box.avgR || 0) : NaN;
  let pick = champ;
  let decision;
  if (!chall) decision = f ? 'the fit settled on the settings it already has' : 'its pattern was too rare in the fitting window to re-fit';
  else if (chall.pass && !champ.pass) {
    pick = chall;
    decision = 'its settings failed the tests; the re-fit passed';
  } else if (!chall.pass) decision = champ.pass ? 'the re-fit failed the tests — kept' : 'neither its settings nor the re-fit passed';
  else if (locked) decision = 'the re-fit passed, but its settings changed within the week with under 30 new trades — kept';
  else if (!(pboVal < OPT.pboAdopt)) decision = `the re-fit passed, but the search shows some overfitting (PBO ${num(pboVal, 2)} ≥ ${OPT.pboAdopt}) — kept`;
  else if (!(gain >= need)) decision = `the re-fit passed but did not beat it on the lockbox by ${num(need)}R a trade — kept`;
  else if (chall.soft < champ.soft) decision = 'the re-fit beat it on the lockbox but passed fewer tests — kept';
  else if (Number.isFinite(champ.mcDD) && chall.mcDD > OPT.ddX * champ.mcDD) decision = `the re-fit beat it on the lockbox but risks deeper drawdowns (${num(chall.mcDD, 1)}R vs ${num(champ.mcDD, 1)}R) — kept`;
  else {
    pick = chall;
    decision = `the re-fit beat it on the lockbox by ${num(gain)}R a trade (needed ${num(need)}R)`;
  }
  const tNeed = PhiInv(1 - 0.05 / nEff);
  const side = (a) =>
    a && {
      pass: a.pass,
      soft: a.soft,
      softOf: a.softOf,
      softNeed: a.softNeed,
      checks: a.checks,
      regime: { vol: a.regime.vol, trend: a.regime.trend },
      fit: { trades: a.fit.trades, avgR: num(a.fit.avgR), t: num(a.fit.t, 2), pf: num(a.fit.pf, 2) },
      box: { trades: a.box.trades, avgR: num(a.box.avgR), t: num(a.box.t, 2), pf: num(a.box.pf, 2) },
      cost: num(a.cost.avgR),
      boot: num(a.boot),
      dsr: num(a.dsr, 2),
      live: a.live,
      haircut: num(a.haircut),
      minTRL: Number.isFinite(a.minTRL) ? a.minTRL : null,
      have: a.tot.trades,
      mcDD: num(a.mcDD, 1),
    };
  return {
    changed: pick === chall,
    passes: pick.pass,
    g: pick.g,
    pick,
    champ,
    chall,
    report: {
      // A: every test and good enough for live money; B: passes, paper only until the deflated Sharpe clears
      grade: pick.pass ? (pick.live && pick.soft === pick.softOf ? 'A' : 'B') : 'F',
      live: !!pick.live,
      soft: pick.soft,
      softOf: pick.softOf,
      softNeed: pick.softNeed,
      decision,
      locked,
      held,
      embargoMin: Math.round(emb / 60_000),
      lockboxFrom: tH,
      wf: {
        used: wf.used,
        up: wf.up,
        wfe: num(wf.wfe, 2),
        oosSumR: num(wf.oosSumR, 2),
        oosTrades: wf.oosTrades,
        oosAvgR: num(wf.oosAvgR),
        oosT: num(wf.oosT, 2),
        oneFold: num(wf.oneFold, 2),
        folds: wf.folds.map((x) => ({ from: x.from, to: x.to, fitted: x.fitted, isAvg: num(x.isAvg), isN: x.isN ?? 0, oosAvg: num(x.oosAvg), oosN: x.oosN ?? 0, oosSum: num(x.oosSum, 2) })),
      },
      cpcv: { splits: cv.splits, done: cv.done, fitted: cv.fitted, up: cv.up, median: num(cv.median, 2), paths: cv.paths.map((p) => ({ sumR: num(p.sumR, 2), trades: p.trades })) },
      unseen: unseen.na ? null : { tested: unseen.tested, up: unseen.up, coins: unseen.coins },
      pbo: num(shared.pbo, 2),
      tried: triedNow,
      trials: tried,
      nEff,
      rho: num(rho, 2),
      tNeed: num(tNeed, 2),
      champion: side(champ),
      challenger: side(chall),
    },
  };
}

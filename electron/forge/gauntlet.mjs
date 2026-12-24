// The Forge gauntlet: how a bot earns its way from an idea to paper and from paper to a live offer.
// Every stage is a question a sceptic would ask, answered on data the bot was not chosen on.
//
//   trained   the barest result: on the training years (the first 70%), enough trades, a positive
//             average in R after fees and slippage, a profit factor above 1.15, a t above 1
//   holdout   on the last 30% it never saw: still positive, and at least 40% of the training average
//   steady    in profit in at least two of three thirds, and still in profit without its best 5% of trades
//   costs     still in profit with triple slippage, a deeper trade-through for limit fills and a dearer taker fee
//   random    beats at least 75 of 100 bots that enter on random days at the same time of day, with the same
//             stops, targets and holds — so the edge is the sequence's, not just the session's
//   nudge     (Repeats) the pattern keeps repeating on the held-out data — at least half as often a week as
//             in training — its instances there are still in profit with the fitted execution, and at
//             least two thirds of the neighbouring brackets (stop, target, hold one step away) are in profit.
//             Bots without a pattern record: at least 4 of 6 one-gene neighbours in profit.
//   proof     walk-forward: on each anchored fold the pattern lab fits the execution again from the pattern's
//             statistics up to the fold, and it still wins on the fold after; the probability of backtest
//             overfitting (CSCV, Bailey et al.) over the brackets the lab chose among at most 35%; the
//             deflated Sharpe ratio (Bailey & López de Prado), for the number of patterns tried, at least 90%
import { runMany, slice } from './backtest.mjs';
import { statsOf, FORGE_COSTS, warmFrom } from './sim.mjs';
import { neighbours } from './models.mjs';
import { patternTest, patternWalk } from './patterns.mjs';

export const STAGES = ['bred', 'trained', 'holdout', 'steady', 'costs', 'random', 'nudge', 'proof'];
export const STAGE_WORD = {
  bred: 'Bred',
  trained: 'Optimised',
  holdout: 'Held out',
  steady: 'Steady',
  costs: 'Costs',
  random: 'Beats random',
  nudge: 'Repeats',
  proof: 'Proven',
};
export const stageAt = (s) => Math.max(0, STAGES.indexOf(s));
const MIN = 60_000;
const DAY = 86_400_000;

// (the momentum rule takes a few trades a bot a week: sim.mjs HOUSE.mom)
export const MIN_TRADES = { scalp: 14, intraday: 12 };
export const MIN_OOS = { scalp: 5, intraday: 4 };

/** the windows of a history: warm-up, training, held out */
export function windows(data, warmDays = 3) {
  if (data instanceof Map) {
    const ws = [...data.values()].map((d) => windows(d, warmDays));
    const tFrom = Math.max(...ws.map((x) => x.tFrom));
    const tTo = Math.min(...ws.map((x) => x.tTo));
    return { tFrom, tTo, tSplit: tFrom + (tTo - tFrom) * 0.7, per: ws };
  }
  const n = data.t.length;
  const t0 = data.t[0];
  const from = warmFrom(data.t, warmDays);
  const split = from + Math.floor((n - from) * 0.7);
  return { from, split, to: n, tFrom: data.t[from] ?? t0, tSplit: data.t[split] ?? t0, tTo: (data.t[n - 1] ?? t0) + MIN };
}

/**
 * The training-window score the breeder chooses parents by (training data only). A lucky streak in one
 * month or on one coin is what overfitting feeds on, so the score is the edge's t weighted by how
 * consistent it was: the share of the training quarters, and of the coins, that were in profit.
 */
export function trainScore(st, style, trades = null, w = null) {
  if (!st.trades) return -Infinity;
  const need = MIN_TRADES[style];
  const shrink = Math.min(1, st.trades / need);
  const t = Number.isFinite(st.t) ? st.t : 0;
  const base = t * shrink + (st.pf > 1 ? Math.min(1, st.pf - 1) : -1) * 0.5;
  if (!trades || !w || base <= 0) return base;
  const c = consistency(trades, w.tFrom, w.tSplit);
  return base * (0.2 + 0.8 * c.score);
}

/** how evenly a run of trades earned: the share of four time quarters and of the coins in profit */
export function consistency(trades, t0, t1) {
  const span = (t1 - t0) / 4;
  const q = [0, 0, 0, 0];
  const coins = new Map();
  for (const x of trades) {
    if (x.t0 < t0 || x.t0 >= t1) continue;
    const k = Math.min(3, Math.floor((x.t0 - t0) / span));
    q[k] += x.r;
    if (x.coin) coins.set(x.coin, (coins.get(x.coin) ?? 0) + x.r);
  }
  const qUp = q.filter((v) => v > 0).length / 4;
  const cUp = coins.size ? [...coins.values()].filter((v) => v > 0).length / coins.size : 1;
  return { quarters: qUp, coins: cUp, score: qUp * cUp };
}

/** the barest result: worth a look */
export function passesTrained(st, style) {
  return st.trades >= MIN_TRADES[style] && st.avgR > 0 && st.pf >= 1.15 && st.t >= 1;
}

/** the held-out check, from a full run's trades */
export function holdout(trades, w, style) {
  const is = statsOf(slice(trades, w.tFrom, w.tSplit), (w.tSplit - w.tFrom) / DAY);
  const oos = statsOf(slice(trades, w.tSplit, w.tTo), (w.tTo - w.tSplit) / DAY);
  const ok = passesTrained(is, style) && oos.trades >= MIN_OOS[style] && oos.avgR > 0 && oos.avgR >= 0.4 * is.avgR;
  return { ok, is, oos };
}

/** in profit in two of three thirds, and without its best 5% of trades */
export function steady(trades, w) {
  const span = (w.tTo - w.tFrom) / 3;
  const thirds = [0, 1, 2].map((k) => statsOf(slice(trades, w.tFrom + k * span, w.tFrom + (k + 1) * span)));
  const up = thirds.filter((x) => x.sumR > 0).length;
  const sorted = trades.map((x) => x.r).sort((a, b) => b - a);
  const cut = Math.max(1, Math.floor(sorted.length * 0.05));
  const rest = sorted.slice(cut).reduce((a, b) => a + b, 0);
  return { ok: up >= 2 && rest > 0, thirds: thirds.map((x) => x.sumR), withoutBest: rest };
}

/** bots entering at random minutes with the same stops, reward and hold: how often does ours beat them? */
export function randomBaseline(datas, trades, hold, costs = FORGE_COSTS, runs = 100, seed = 7) {
  if (!trades.length) return { beat: 0, runs };
  const coinsOf = [...datas.keys()];
  const per = new Map(coinsOf.map((k) => [k, windows(datas.get(k))]));
  let s = seed >>> 0;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const mine = trades.reduce((a, x) => a + x.r, 0) / trades.length;
  let beat = 0;
  for (let k = 0; k < runs; k++) {
    let sum = 0;
    for (const tr of trades) {
      const data = datas.get(tr.coin) ?? datas.get(coinsOf[0]);
      const w = per.get(tr.coin) ?? per.get(coinsOf[0]);
      const { o, h, l, c } = data;
      const span = w.to - w.from - hold - 2;
      if (span <= 10) return { beat: 0, runs };
      // the same minute of the day on another day (the candles are whole minutes, gaps filled)
      let x = w.from + Math.floor(rnd() * span);
      const x0 = lowerBound(data.t, tr.t0);
      const dLo = Math.ceil((w.from - x0) / 1440);
      const dHi = Math.floor((w.from + span - x0) / 1440);
      if (dHi - dLo >= 3) {
        let d = 0;
        for (let k = 0; k < 4 && d === 0; k++) d = dLo + Math.floor(rnd() * (dHi - dLo + 1));
        if (d !== 0) x = x0 + d * 1440;
      }
      const dir = rnd() < 0.5 ? 1 : -1;
      const entry = o[x] * (tr.makerIn ? 1 : 1 + (dir * costs.slipBps) / 1e4);
      const risk = (entry * tr.riskBps) / 1e4;
      const rr = Math.abs(tr.target - tr.entry) / Math.max(1e-12, Math.abs(tr.entry - tr.stop));
      const stop = entry - dir * risk;
      const target = entry + dir * risk * rr;
      let exit = NaN;
      let maker = false;
      for (let y = x; y < Math.min(w.to, x + hold); y++) {
        if (dir > 0 ? l[y] <= stop : h[y] >= stop) {
          exit = stop;
          break;
        }
        if (dir > 0 ? h[y] >= target : l[y] <= target) {
          exit = target;
          maker = true;
          break;
        }
        exit = c[y];
      }
      if (!maker) exit *= 1 - (dir * costs.slipBps) / 1e4;
      const gross = ((exit - entry) / entry) * dir * 1e4;
      const net = gross - (tr.makerIn ? costs.makerBps : costs.takerBps) - (maker ? costs.makerBps : costs.takerBps);
      sum += net / tr.riskBps;
    }
    if (mine > sum / trades.length) beat++;
  }
  return { beat, runs };
}

const lowerBound = (a, v) => {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
};

/** the probability of backtest overfitting by combinatorially symmetric cross-validation */
export function pbo(matrix, S = 8) {
  // matrix: configs × S segment scores (sum of R)
  const N = matrix.length;
  if (N < 2) return NaN;
  const idx = [...Array(S).keys()];
  const combos = [];
  const rec = (start, pick) => {
    if (pick.length === S / 2) {
      combos.push(pick.slice());
      return;
    }
    for (let k = start; k < S; k++) {
      pick.push(k);
      rec(k + 1, pick);
      pick.pop();
    }
  };
  rec(0, []);
  let bad = 0;
  for (const isSet of combos) {
    const inIs = new Set(isSet);
    const oosSet = idx.filter((k) => !inIs.has(k));
    let best = 0;
    let bestIs = -Infinity;
    const oos = matrix.map((row) => oosSet.reduce((a, k) => a + row[k], 0));
    matrix.forEach((row, n) => {
      const v = isSet.reduce((a, k) => a + row[k], 0);
      if (v > bestIs) {
        bestIs = v;
        best = n;
      }
    });
    // the chosen one's rank out of sample (0..1); below the median is a sign of overfitting
    let below = 0;
    for (let n = 0; n < N; n++) if (oos[n] < oos[best]) below++;
    const rank = (below + 1) / (N + 1);
    if (rank <= 0.5) bad++;
  }
  return bad / combos.length;
}

// the normal distribution
const erf = (x) => {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
};
export const Phi = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
export function PhiInv(p) {
  // Acklam's approximation
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const pl = 0.02425;
  let q;
  if (p < pl) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/**
 * The deflated Sharpe ratio: the probability the true Sharpe (per trade) is above zero, after allowing
 * for the best of `trials` bots looking good by luck, and for skew and fat tails.
 */
export function deflatedSharpe(st, trials) {
  const T = st.trades;
  const sr = st.sharpe;
  if (!(T > 2) || !Number.isFinite(sr)) return 0;
  const N = Math.max(2, trials);
  const g = 0.5772156649;
  const sd = Math.sqrt(1 / (T - 1));
  const sr0 = sd * ((1 - g) * PhiInv(1 - 1 / N) + g * PhiInv(1 - 1 / (N * Math.E)));
  const den = Math.sqrt(Math.max(1e-9, 1 - st.skew * sr + ((st.kurt - 1) / 4) * sr * sr));
  return Phi(((sr - sr0) * Math.sqrt(T - 1)) / den);
}

/** the worst drawdown of the trades in R at the 95th percentile of 500 reshuffles */
export function mcDrawdown(trades, runs = 500, seed = 11) {
  const r = trades.map((x) => x.r);
  if (r.length < 5) return NaN;
  let s = seed >>> 0;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const dds = [];
  const a = r.slice();
  for (let k = 0; k < runs; k++) {
    for (let x = a.length - 1; x > 0; x--) {
      const y = Math.floor(rnd() * (x + 1));
      [a[x], a[y]] = [a[y], a[x]];
    }
    let eq = 0;
    let peak = 0;
    let dd = 0;
    for (const v of a) {
      eq += v;
      if (eq > peak) peak = eq;
      if (peak - eq > dd) dd = peak - eq;
    }
    dds.push(dd);
  }
  dds.sort((x, y) => x - y);
  return dds[Math.floor(runs * 0.95)];
}

/** walk-forward: on each anchored fold, re-choose among the bot and its neighbours, then trade the next fold */
export function walkForward(sets, w, folds = 5, style = 'scalp') {
  // sets: [{ trades }] — the bot first, then its neighbours (full-history runs)
  const span = (w.tTo - w.tFrom) / (folds + 1);
  let oosSum = 0;
  let oosN = 0;
  let isAvg = 0;
  let oosAvg = 0;
  let used = 0;
  const minIs = Math.max(5, Math.round(MIN_TRADES[style] / 3));
  for (let k = 1; k <= folds; k++) {
    const tIs = w.tFrom + k * span;
    let best = null;
    let bestAvg = -Infinity;
    for (const s of sets) {
      const st = statsOf(slice(s.trades, w.tFrom, tIs));
      if (st.trades >= minIs && st.avgR > bestAvg) {
        bestAvg = st.avgR;
        best = s;
      }
    }
    if (!best) continue;
    const o = statsOf(slice(best.trades, tIs, tIs + span));
    if (!o.trades) continue;
    used++;
    oosSum += o.sumR;
    oosN += o.trades;
    isAvg += bestAvg;
    oosAvg += o.avgR;
  }
  const wfe = used && isAvg > 0 ? oosAvg / isAvg : NaN;
  return { folds: used, oosSumR: oosSum, oosTrades: oosN, oosAvgR: oosN ? oosSum / oosN : NaN, wfe, ok: used >= 3 && oosSum > 0 && wfe >= 0.4 };
}

/** segment scores for PBO */
export function segments(trades, w, S = 8) {
  const span = (w.tTo - w.tFrom) / S;
  const out = new Array(S).fill(0);
  for (const x of trades) {
    const k = Math.floor((x.t0 - w.tFrom) / span);
    if (k >= 0 && k < S) out[k] += x.r;
  }
  return out;
}

/**
 * Take a bot that has passed 'trained' on the training window as far up the gauntlet as it goes.
 * @param bot     { model, style, g }
 * @param full    its full-history run ({ trades })
 * @param o.trials  how many bots of its model were tried (for the deflated Sharpe)
 * @returns { stage, report }
 */
export function judge(datas, bot, full, { trials = 100, costs = FORGE_COSTS, rnd = Math.random, shouldStop = null, pattern = null } = {}) {
  const w = windows(datas);
  const style = bot.style;
  const rep = { tested: Date.now() };
  if (pattern?.card) rep.pattern = { ...pattern.card };
  const ho = holdout(full.trades, w, style);
  rep.is = ho.is;
  rep.oos = ho.oos;
  rep.all = statsOf(slice(full.trades, w.tFrom, w.tTo), (w.tTo - w.tFrom) / DAY);
  if (!passesTrained(ho.is, style)) return { stage: 'bred', report: rep };
  if (!ho.ok) return { stage: 'trained', report: rep };
  const sd = steady(full.trades, w);
  rep.thirds = sd.thirds;
  rep.withoutBest = sd.withoutBest;
  rep.mcDD = mcDrawdown(full.trades);
  if (!sd.ok) return { stage: 'holdout', report: rep };
  // dearer costs
  const dear = { ...costs, slipBps: costs.slipBps * 3, thrBps: costs.thrBps * 3, takerBps: costs.takerBps + 1 };
  const one = [{ id: 'x', model: bot.model, g: bot.g }];
  const rc = runMany(datas, one, { costs: dear, shouldStop });
  if (!rc) return { stage: 'steady', report: rep };
  const cs = statsOf(slice(rc.get('x'), w.tFrom, w.tTo));
  rep.costs = { avgR: cs.avgR, sumR: cs.sumR };
  if (!(cs.avgR > 0)) return { stage: 'steady', report: rep };
  const rb = randomBaseline(datas, slice(full.trades, w.tFrom, w.tTo), bot.g.hold, costs);
  rep.random = rb.beat;
  if (rb.beat < 75) return { stage: 'costs', report: rep };
  if (pattern?.occ) {
    // the pattern keeps repeating, and keeps its edge, on data the fit never saw
    const pt = patternTest(datas, pattern.occ, bot.g, bot.model, style, w, { costs, minOos: MIN_OOS[style] });
    rep.pattern = { ...(rep.pattern ?? {}), repeat: { is: +pt.repeat.is.toFixed(2), oos: +pt.repeat.oos.toFixed(2) }, oosEdge: Number.isFinite(pt.edge.avgR) ? +pt.edge.avgR.toFixed(3) : null, oosN: pt.edge.n, oosHit: pt.oosCard?.hit ?? null };
    rep.nudge = pt.plateau.good;
    rep.nudgeOf = pt.plateau.of;
    rep.plateau = pt.plateau.avg;
    rep.neighbours = pt.plateau.cells;
    if (!pt.ok) return { stage: 'random', report: rep };
    const wf = patternWalk(datas, pattern.occ, bot.g, bot.model, style, w, { costs, minN: MIN_TRADES[style] });
    rep.wf = { folds: wf.folds, oosAvgR: wf.oosAvgR, wfe: wf.wfe };
    rep.pbo = pbo(pt.matrix);
    // the lab chose among brackets and conditions too: counted as a few more tries per pattern
    rep.dsr = deflatedSharpe(rep.all, trials * 4);
    if (wf.ok && rep.pbo <= 0.35 && rep.dsr >= 0.9) return { stage: 'proof', report: rep };
    return { stage: 'nudge', report: rep };
  }
  // neighbours: the plateau
  const nb = neighbours(bot.g, bot.model, style, rnd, 6).map((g, k) => ({ id: `n${k}`, model: bot.model, g }));
  const rn = runMany(datas, nb, { costs, shouldStop });
  if (!rn) return { stage: 'random', report: rep };
  const nst = nb.map((b) => statsOf(slice(rn.get(b.id), w.tFrom, w.tTo)));
  const good = nst.filter((x) => x.trades >= 5 && x.avgR > 0).length;
  rep.neighbours = nst.map((x) => (Number.isFinite(x.avgR) ? +x.avgR.toFixed(3) : null));
  rep.nudge = good;
  rep.plateau = nst.reduce((a, x) => a + (Number.isFinite(x.avgR) ? x.avgR : -0.2), 0) / nst.length;
  if (good < 4) return { stage: 'random', report: rep };
  // proof: walk-forward, PBO, deflated Sharpe
  const sets = [{ trades: full.trades }, ...nb.map((b) => ({ trades: rn.get(b.id) }))];
  const wf = walkForward(sets, w, 5, style);
  rep.wf = { folds: wf.folds, oosAvgR: wf.oosAvgR, wfe: wf.wfe };
  rep.pbo = pbo(sets.map((s) => segments(s.trades, w)));
  rep.dsr = deflatedSharpe(rep.all, trials);
  if (wf.ok && rep.pbo <= 0.35 && rep.dsr >= 0.9) return { stage: 'proof', report: rep };
  return { stage: 'nudge', report: rep };
}

/** the desk's ranking of bots that reached paper: how far up the gauntlet, then the held-out edge */
export function rankScore(b) {
  const r = b.report ?? {};
  const st = stageAt(b.stage);
  const oos = r.oos?.avgR ?? 0;
  const is = r.is?.avgR ?? 0;
  const keep = is > 0 ? Math.min(1, Math.max(0, oos / is)) : 0;
  const t = r.all?.t ?? 0;
  const perDay = r.all?.perDay ?? 0;
  return st * 10 + Math.max(-5, Math.min(8, t)) * (0.5 + 0.5 * keep) + Math.min(3, perDay) * 0.3 + (r.plateau > 0 ? 1 : 0);
}

// A bot's orders filled honestly on 1-minute candles — the same code in the backtest and on paper.
//
//   a limit entry fills only when price trades through it (by `thrBps`), at its price, with the maker fee
//   a market entry fills at the next minute's open, plus slippage, with the taker fee
//   the stop is a stop-market order: filled at the stop (or the open, if price gapped past it), less slippage, taker fee
//   the target is a resting limit: filled only when price trades through it, maker fee
//   a minute that touches both the stop and the target is a loss: the stop is assumed first
//   on the minute an entry fills, only the stop can be hit (the target needs a later minute)
//   a trade still open at its longest hold is closed at the minute's close, taker fee
// Results are kept in basis points of the price and in R: the net result over the risk the stop set.

import { GONE, TIRED_BIT } from './gauge.mjs';

export const FORGE_COSTS = { takerBps: 4.5, makerBps: 1.5, slipBps: 1, thrBps: 1 };
const MIN = 60_000;

/**
 * The rules every newly fitted bot trades by. Each one was measured on seven half-years of six coins (about
 * nine million pattern trades) and kept because it helped in every one of them:
 *   wait   an entry the model would take at market rests at that price instead, for WAIT_MS (or a bar), and
 *          is missed if price never comes: +0.04 R a trade, the ones that run away without it counted
 *   wt     trades only with the larger trend: the side of the day's volume-weighted price and of the price
 *          a week ago (concepts.mjs Engine.trendSide): a quarter to a half less lost a trade
 *   mom    trades only when at least this many of seven momentum signs agree with the trade (concepts.mjs
 *          Engine.momentum) and the week is calm (CALM), with a stop of 2 to 4% and up to a day to work. On five
 *          separate periods (2018 to 2026, ten coins, one of them kept unseen until the rule was fixed) the same
 *          patterns made -0.05 R a trade with tight stops and short holds, and about +0.04 R with this: in profit
 *          in four of the five and flat in the other (2021 to mid 2023), with an error of about 0.015. Fitted on 60
 *          days and traded on the 30 after: +0.03, with an error of 0.026. Random entries under the same
 *          signs do about as well: the conditions are the edge, the pattern picks the moment. Funding, about
 *          0.002 R a trade, is not in it.
 * What did not hold on every period, and so is not here: sessions, weekdays, volume, trading only when several
 * models point the same way.
 * They are fixed, not fitted: a bot carries them in its genes (g.wait, g.wt, g.mom), so an older bot trades as it was tested.
 */
export const HOUSE = { wait: true, wt: true, mom: 5 };
/** a week that moved more than this a day (bps) is too wild for the momentum rule */
export const CALM = 280;
export const WAIT_MS = 10 * MIN;

/**
 * Where trading starts in a history: after `warmDays` of warm-up for the engine (the previous days' ranges,
 * the structure), or after a quarter of a history shorter than four times that (the first days on disk).
 */
export function warmFrom(t, warmDays = 3) {
  const n = t.length;
  if (!n) return 0;
  const w = Math.min(warmDays * 86_400_000, (t[n - 1] - t[0]) * 0.25);
  let from = 0;
  while (from < n && t[from] < t[0] + w) from++;
  return from;
}

/** exits that are stop orders: a gap through them fills at the open */
export const STOPS = new Set(['stop', 'profit lock', 'risk cut']);

/** the furthest a target may sit (R) and the longest a trade may be held (minutes): no bot holds for days */
export const MAX_RR = 5;
export const MAX_HOLD = 1440;
/** the widest stop, as a share of the price */
export const MAX_RISK = 0.05;

/**
 * The position manager every trade gets, the same in the backtest, on paper and live: what a careful discretionary
 * trader does with an open position, written down. All of it in R (1 R: the risk the first stop set).
 *   lock     once it has run `lkAt` R the stop follows the best price, giving back at most `lk` of the run; from
 *            `midAt` of the way to the target at most `midLk`; from `clAt` of it at most `clLk`, from `nearAt` at most
 *            `nearLk`. While the move is losing its strength (weakOf: `wkN` of the three signs against it, or no new
 *            best for `wkM` minutes) at most `wkLk`. The stop only ever moves up; if price has already fallen behind
 *            that level, it is closed there and then
 *   bank     in profit after its costs and the move is spent: a run of `spAt` R whose two trend signs have both gone
 *            (gauge.mjs GONE), or one `spP` of the way to the target that has slipped behind its 4-hour average
 *   cut      a loser open for `ctM` minutes, `ctR` R under, that never ran `ctPk` R and whose trend has gone: closed
 *            for part of the risk instead of waiting for all of it
 * Measured on five separate periods (2018 to 2026, 66,000 trades with the momentum rule, a fresh draw after the
 * numbers were fixed): against the manager before it (breakeven at 1 R, a lock from 2 R that a 2 R target could never
 * reach) the average trade is the same (-0.0025 R, with an error of 0.004); full stops fall from 24 trades in 100 to
 * 10, the average loser from 0.65 R to 0.57 R and the spread of results by a seventh. Holding everything to its stop or
 * its target makes about 0.014 R a trade more and hands back one good run in six.
 * The steps for a fading move and for the last fifth of the way came later (v2.25): over 60,000 trades of five periods
 * they cost 0.8% of the profit (within chance), and of the trades they change 7 in 10 end higher. Keeping half or more
 * of every run from the start cost 5 to 60%, tightening after a sudden spike up to 36%. Trailing
 * under candles, halves taken early and closing on one big candle all cost more than they saved.
 */
export const PM = { be: 0, lkAt: 0.75, lk: 0.6, midAt: 0.6, midLk: 0.5, clAt: 0.8, clLk: 0.2, nearAt: 0.9, nearLk: 0.15, wkLk: 0.45, wkN: 2, wkM: 480, spAt: 0.5, spP: 0.75, ctM: 360, ctR: 0.4, ctPk: 0.75 };
export function managed(q) {
  // the optimiser's raw read of a pattern (patterns.mjs fitPattern's first pick) only
  return { pm: !q.raw };
}

/** is the move losing its strength? `mask`: the signs against it (gauge.mjs); `idle`: minutes since its best */
export const weakOf = (mask, idle) => idle >= PM.wkM || (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1) >= PM.wkN;

/** the profit (R) the stop must keep after a run of `peak` R towards a target `rr` R away; 0: none yet */
export function lockOf(peak, rr, weak = false) {
  if (!(peak >= PM.lkAt)) return 0;
  const way = peak / rr;
  const give = way >= PM.nearAt ? PM.nearLk : way >= PM.clAt ? PM.clLk : way >= PM.midAt ? PM.midLk : PM.lk;
  return peak * (1 - (weak && PM.wkLk < give ? PM.wkLk : give));
}

/**
 * Should the trade be closed at this minute's close, and why? '' to stay in. All in R.
 * @param now   the open result at the close
 * @param peak  its best run so far
 * @param rr    the target's distance
 * @param held  minutes since the entry
 * @param mask  the signs against it (gauge.mjs)
 * @param cost  what closing now costs, both ends
 */
export function verdictOf(now, peak, rr, held, mask, cost) {
  const gone = (mask & GONE) === GONE;
  if (now > cost) {
    if ((gone && peak >= PM.spAt) || (mask & TIRED_BIT && peak >= PM.spP * rr)) return 'profit banked';
  } else if (gone && held >= PM.ctM && now < -PM.ctR && peak < PM.ctPk) return 'loss cut';
  return '';
}

/** price fell behind the lock before it could be set: out, for what is left */
export const behind = (now) => (now > 0 ? 'profit lock' : 'loss cut');

/** what a round trip costs in R: the fees of both ends and the slippage of a market exit */
export const costR = (entry, risk, maker, C) => ((entry / risk) * ((maker ? C.makerBps : C.takerBps) + C.takerBps + C.slipBps)) / 1e4;

/** an open position after the closed minute `t`: the reason to close it at `px`, or '' with its stop where it belongs */
export function manage(P, px, t, mask, cost) {
  const now = ((px - P.entry) * P.dir) / P.risk;
  const rr = Math.abs(P.target - P.entry) / P.risk;
  const why = verdictOf(now, P.peak, rr, (t - P.at) / MIN, mask, cost);
  if (why) return why;
  // (a position from before its best run was timed: from now)
  const keep = lockOf(P.peak, rr, weakOf(mask, (t - (P.peakAt ??= t)) / MIN));
  if (keep > 0) {
    if (now <= keep) return behind(now);
    const lvl = P.entry + P.dir * P.risk * keep;
    if ((lvl - P.stop) * P.dir > 0) {
      P.stop = lvl;
      P.locked = true;
    }
  }
  return '';
}

export class BotSim {
  /**
   * @param o.costs  FORGE_COSTS-shaped
   * @param o.keep   trades kept (the totals keep everything)
   */
  constructor({ costs = FORGE_COSTS, keep = 400 } = {}) {
    this.c = { ...FORGE_COSTS, ...costs };
    this.keep = keep;
    this.state = 'flat';
    this.order = null;
    this.pos = null;
    this.trades = [];
    this.tot = { n: 0, wins: 0, net: 0, gross: 0, r: 0, rss: 0, up: 0, dn: 0, signals: 0, expired: 0, filled: 0, limits: 0 };
  }

  /** a new order from the bot (only while flat) */
  place(o, t) {
    if (this.state !== 'flat') return false;
    this.tot.signals++;
    if (o.type === 'limit') this.tot.limits++;
    this.order = { ...o, at: t };
    this.state = 'pending';
    return true;
  }

  cancel() {
    if (this.state === 'pending') {
      this.state = 'flat';
      this.order = null;
    }
  }

  /**
   * One 1-minute candle starting at t. `g`: the gauge's masks at its close ({ L, S }, gauge.mjs); without it
   * the profit is locked but nothing is banked or cut early.
   */
  bar(t, o, h, l, c, g = null) {
    const C = this.c;
    if (this.state === 'pending') {
      const q = this.order;
      if (t >= q.ttl) {
        this.tot.expired++;
        this.state = 'flat';
        this.order = null;
        return null;
      }
      let fill = NaN;
      let maker = false;
      if (q.type === 'market') {
        fill = o * (1 + (q.dir * C.slipBps) / 1e4);
      } else {
        const thr = C.thrBps / 1e4;
        // a limit never fills at a better price than its own: a gap through it fills at the limit
        if (q.dir > 0 ? l <= q.entry * (1 - thr) : h >= q.entry * (1 + thr)) {
          fill = q.entry;
          maker = true;
        }
      }
      if (!Number.isFinite(fill)) return null;
      // the stop must still be on the right side of the fill
      if ((fill - q.stop) * q.dir <= 0) {
        this.state = 'flat';
        this.order = null;
        this.tot.expired++;
        return null;
      }
      this.tot.filled++;
      this.pos = { dir: q.dir, entry: fill, stop: q.stop, stop0: q.stop, target: q.target, at: t, until: t + Math.min(q.hold, MAX_HOLD) * MIN, maker, ...managed(q), peak: 0, peakAt: t, locked: false, why: q.why ?? '', risk: Math.abs(fill - q.stop) };
      this.order = null;
      this.state = 'in';
      // the fill's own minute: only the stop (a market fill at the open sees the whole minute after it)
      const P = this.pos;
      if (P.dir > 0 ? l <= P.stop : h >= P.stop) return this.exit(P.stop, t, 'stop', false, o);
      if (q.type === 'market' && (P.dir > 0 ? h >= P.target * (1 + C.thrBps / 1e4) : l <= P.target * (1 - C.thrBps / 1e4))) return this.exit(P.target, t, 'target', true);
      return null;
    }
    if (this.state !== 'in') return null;
    const P = this.pos;
    const x = this.step(P, t, o, h, l, c);
    if (x) return this.exit(x.px, t, x.why, x.maker, x.open);
    const why = P.pm ? manage(P, c, t, g ? (P.dir > 0 ? g.L : g.S) : 0, costR(P.entry, P.risk, P.maker, C)) : '';
    return why ? this.exit(c, t, why, false) : null;
  }

  /** an open position through one minute: how it closes, or null (its best run is noted) */
  step(P, t, o, h, l, c) {
    const thr = this.c.thrBps / 1e4;
    if (P.dir > 0 ? l <= P.stop : h >= P.stop) return { px: P.stop, why: P.locked ? 'profit lock' : P.cutTo ? 'risk cut' : 'stop', maker: false, open: o };
    if (P.dir > 0 ? h >= P.target * (1 + thr) : l <= P.target * (1 - thr)) return { px: P.target, why: 'target', maker: true };
    if (t + MIN >= P.until) return { px: c, why: 'time', maker: false };
    const fav = P.risk > 0 ? (P.dir > 0 ? h - P.entry : P.entry - l) / P.risk : 0;
    if (fav > P.peak) {
      P.peak = fav;
      P.peakAt = t;
    }
    return null;
  }

  /** what closing at `px` makes: a stop or time exit pays slippage and the taker fee, a target the maker fee */
  result(P, px, why, maker, open = NaN) {
    const C = this.c;
    let fill = px;
    // a stop gapped through: filled at the open
    if (STOPS.has(why) && Number.isFinite(open) && (P.dir > 0 ? open < px : open > px)) fill = open;
    if (!maker) fill *= 1 - (P.dir * C.slipBps) / 1e4;
    const gross = ((fill - P.entry) / P.entry) * P.dir * 1e4;
    const net = gross - (P.maker ? C.makerBps : C.takerBps) - (maker ? C.makerBps : C.takerBps);
    const riskBps = (Math.abs(P.entry - P.stop0) / P.entry) * 1e4;
    return { fill, gross, net, riskBps, r: riskBps > 0 ? net / riskBps : 0 };
  }

  /** close the position */
  exit(px, t, why, maker, open = NaN) {
    const P = this.pos;
    const { fill, gross, net, riskBps, r } = this.result(P, px, why, maker, open);
    const tr = { t0: P.at, t1: t + MIN, dir: P.dir, entry: P.entry, exit: fill, stop: P.stop0, target: P.target, gross, net, r, riskBps, why, makerIn: P.maker, tag: P.why, peak: +(why === 'target' && P.risk > 0 ? Math.max(P.peak ?? 0, Math.abs(P.target - P.entry) / P.risk) : (P.peak ?? 0)).toFixed(2) };
    this.trades.push(tr);
    if (this.trades.length > this.keep) this.trades.splice(0, this.trades.length - this.keep);
    const T = this.tot;
    T.n++;
    if (net > 0) T.wins++;
    T.net += net;
    T.gross += gross;
    T.r += r;
    T.rss += r * r;
    if (r > 0) T.up += r;
    else T.dn -= r;
    this.state = 'flat';
    this.pos = null;
    return tr;
  }
}

/** a run of trades as numbers: per trade in R (the result over the risk) and bps */
export function statsOf(trades, days = NaN) {
  const n = trades.length;
  if (!n) return { trades: 0, winRate: NaN, avgR: NaN, sumR: 0, sdR: NaN, t: NaN, pf: NaN, avgNet: NaN, sumNet: 0, maxDD: 0, perDay: 0, days, holdMin: NaN, sharpe: NaN, skew: 0, kurt: 3 };
  let sum = 0;
  let ss = 0;
  let up = 0;
  let dn = 0;
  let wins = 0;
  let net = 0;
  let eq = 0;
  let peak = 0;
  let dd = 0;
  let hold = 0;
  for (const x of trades) {
    sum += x.r;
    ss += x.r * x.r;
    if (x.r > 0) up += x.r;
    else dn -= x.r;
    if (x.net > 0) wins++;
    net += x.net;
    eq += x.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
    hold += (x.t1 - x.t0) / MIN;
  }
  const mean = sum / n;
  const v = n > 1 ? (ss - n * mean * mean) / (n - 1) : NaN;
  const sd = v > 0 ? Math.sqrt(v) : NaN;
  let m3 = 0;
  let m4 = 0;
  if (sd > 0)
    for (const x of trades) {
      const z = (x.r - mean) / sd;
      m3 += z ** 3;
      m4 += z ** 4;
    }
  return {
    trades: n,
    winRate: wins / n,
    avgR: mean,
    sumR: sum,
    sdR: sd,
    t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN,
    sharpe: sd > 0 ? mean / sd : NaN,
    pf: dn > 0 ? up / dn : up > 0 ? Infinity : NaN,
    avgNet: net / n,
    sumNet: net,
    maxDD: dd,
    perDay: Number.isFinite(days) && days > 0 ? n / days : NaN,
    days,
    holdMin: hold / n,
    skew: sd > 0 ? m3 / n : 0,
    kurt: sd > 0 ? m4 / n : 3,
  };
}

/** the live-feed record of a bot from its totals (what the desk keeps for a deployed bot) */
export function lifeOf(tot, fromT = NaN, now = NaN) {
  const n = tot?.n ?? 0;
  const mean = n ? tot.r / n : NaN;
  const v = n > 1 ? ((tot.rss ?? 0) - n * mean * mean) / (n - 1) : NaN;
  const sd = v > 0 ? Math.sqrt(v) : NaN;
  const days = Number.isFinite(fromT) && Number.isFinite(now) ? Math.max(1 / 24, (now - fromT) / 86_400_000) : NaN;
  return {
    trades: n,
    wins: tot?.wins ?? 0,
    losses: n - (tot?.wins ?? 0),
    winRate: n ? (tot?.wins ?? 0) / n : NaN,
    sumR: tot?.r ?? 0,
    avgR: mean,
    netBps: tot?.net ?? 0,
    avgNet: n ? (tot?.net ?? 0) / n : NaN,
    pf: (tot?.dn ?? 0) > 0 ? (tot.up ?? 0) / tot.dn : (tot?.up ?? 0) > 0 ? Infinity : NaN,
    t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN,
    perDay: n && days > 0 ? n / days : NaN,
    days,
  };
}

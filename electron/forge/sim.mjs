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

export const FORGE_COSTS = { takerBps: 4.5, makerBps: 1.5, slipBps: 1, thrBps: 1 };
const MIN = 60_000;

/**
 * The rules every newly fitted bot trades by. Each one was measured on seven half-years of six coins (about
 * nine million pattern trades) and kept because it helped in every one of them:
 *   wait   an entry the model would take at market rests at that price instead, for WAIT_MS (or a bar), and
 *          is missed if price never comes: +0.04 R a trade, the ones that run away without it counted
 *   wt     trades only with the larger trend: the side of the day's volume-weighted price and of the price
 *          a week ago (concepts.mjs Engine.trendSide): a quarter to a half less lost a trade
 * What did not help there, and so is not here: trading only quiet, wild, trending or ranging days, and trading
 * only when several models point the same way.
 * They are fixed, not fitted: a bot carries them in its genes (g.wait, g.wt), so an older bot trades as it was tested.
 */
export const HOUSE = { wait: true, wt: true };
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

/**
 * Position management, one closed minute at a time (the same rule in the paper simulator, the pattern
 * lab's walk and the live desk): the most the trade has run its way (`peak`, in R); a momentum exit when it
 * has run at least 1 R and the minute closes back through its `mo`-minute average against it; the
 * breakeven at `be` R; and the profit lock: once it has run `lkAt` R the stop follows the run up, giving
 * back at most the share `lk` of it. State lives on P (peak, ema, beDone, locked, stop).
 * @returns { exit, stop } — exit at this close, or the stop from the next minute
 */
/** exits that are stop orders: a gap through them fills at the open */
export const STOPS = new Set(['stop', 'breakeven', 'profit lock']);

/** the furthest a target may sit (R) and the longest a trade may be held (minutes): no bot holds for days */
export const MAX_RR = 5;
export const MAX_HOLD = 480;

/**
 * The management every trade gets — no bot trades without it. The fitted breakeven and profit lock, with
 * floors: the stop goes to the entry by halfway to the target at the latest, and once the trade has run
 * most of the way the lock keeps at least half of the run. (A bot fitted with none gets 1 R and 50% from 1.5 R.)
 */
export function managed(q, entry, stop, target) {
  // the optimiser's raw read of a pattern (patterns.mjs fitPattern's first pick) only
  if (q.raw) return { be: 0, lk: 0, lkAt: 2 };
  const risk = Math.abs(entry - stop);
  const tR = risk > 0 && Number.isFinite(target) ? Math.abs(target - entry) / risk : NaN;
  let be = q.be > 0 ? q.be : 1;
  const lk = q.lk > 0 ? Math.min(q.lk, 0.5) : 0.5;
  let lkAt = q.lkAt > 0 ? q.lkAt : 1.5;
  if (tR > 0) {
    be = Math.min(be, Math.max(0.5, tR * 0.5));
    lkAt = Math.min(lkAt, Math.max(be, tR * 0.6));
  }
  return { be, lk, lkAt };
}

export function manageStep(P, entry, risk, h, l, c) {
  const dir = P.dir;
  const fav = risk > 0 ? ((dir > 0 ? h - entry : entry - l) / risk) : 0;
  if (fav > (P.peak ?? 0)) P.peak = fav;
  if (P.mo > 0) {
    P.ema = Number.isFinite(P.ema) ? P.ema + (2 / (P.mo + 1)) * (c - P.ema) : c;
    if (P.peak >= 1 && (c - P.ema) * dir < 0 && (c - entry) * dir > 0) return { exit: true, stop: P.stop };
  }
  let stop = P.stop;
  if (P.be && !P.beDone && P.peak >= P.be) {
    P.beDone = true;
    if ((entry - stop) * dir > 0) stop = entry;
  }
  if (P.lk > 0 && P.peak >= (P.lkAt ?? 2)) {
    const lvl = entry + dir * risk * P.peak * (1 - P.lk);
    if ((lvl - stop) * dir > 0) {
      stop = lvl;
      P.locked = true;
    }
  }
  return { exit: false, stop };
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

  /** one 1-minute candle starting at t */
  bar(t, o, h, l, c) {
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
      this.pos = { dir: q.dir, entry: fill, stop: q.stop, stop0: q.stop, target: q.target, at: t, until: t + Math.min(q.hold, MAX_HOLD) * MIN, maker, ...managed(q, fill, q.stop, q.target), beDone: false, mo: q.mo ?? 0, ema: fill, peak: 0, locked: false, why: q.why ?? '', risk: Math.abs(fill - q.stop) };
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
    const thr = C.thrBps / 1e4;
    const stopHit = P.dir > 0 ? l <= P.stop : h >= P.stop;
    const tgtHit = P.dir > 0 ? h >= P.target * (1 + thr) : l <= P.target * (1 - thr);
    if (stopHit) return this.exit(P.stop, t, P.locked ? 'profit lock' : P.beDone && P.stop === P.entry ? 'breakeven' : 'stop', false, o);
    if (tgtHit) return this.exit(P.target, t, 'target', true);
    if (t + MIN >= P.until) return this.exit(c, t, 'time', false);
    // position management (manageStep): the momentum exit at this close, the breakeven and the profit lock from the next minute
    const m = manageStep(P, P.entry, P.risk, h, l, c);
    if (m.exit) return this.exit(c, t, 'momentum', false);
    P.stop = m.stop;
    return null;
  }

  /** close the position: a stop or time exit pays slippage and the taker fee, a target the maker fee */
  exit(px, t, why, maker, open = NaN) {
    const C = this.c;
    const P = this.pos;
    let fill = px;
    // a stop gapped through: filled at the open
    if (STOPS.has(why) && Number.isFinite(open) && (P.dir > 0 ? open < px : open > px)) fill = open;
    if (!maker) fill *= 1 - (P.dir * C.slipBps) / 1e4;
    const gross = ((fill - P.entry) / P.entry) * P.dir * 1e4;
    const fees = (P.maker ? C.makerBps : C.takerBps) + (maker ? C.makerBps : C.takerBps);
    const net = gross - fees;
    const riskBps = (Math.abs(P.entry - P.stop0) / P.entry) * 1e4;
    const r = riskBps > 0 ? net / riskBps : 0;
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

// One HFT strategy on one coin, trading tick by tick. The same code runs the backtest (fed from the
// tape), the live paper trades (fed from the live feed) and the live orders (with an executor) —
// what was tested is what trades.
//
// Fills are honest:
//   latency      an order reaches the exchange `latMs` after the tick that triggered it, and fills
//                at the prices there THEN — not at the price that tempted it
//   taking       buys at the ask, sells at the bid, plus a little slippage; an entry is a limit order
//                that gives up (like an IOC) if the price has run more than `bandBps` away by then
//   resting      a resting order joins the back of the queue at its price: it fills only once the
//                size ahead of it has traded, or a trade prints through its price
//   fees         taker 4.5 bps, maker 1.5 bps (Hyperliquid's base tier), on each side
//   stops        always taken at the market, after the latency — a stop fills where the price is then
import { FAMILIES } from './families.mjs';
import { TRADE } from './tape.mjs';

/** queueX: the queue ahead of a resting order is scaled by this (1 = as the book shows; calibrated from live fills) */
export const HFT_COSTS = { takerBps: 4.5, makerBps: 1.5, slipBps: 0.5, latMs: 250, bandBps: 8, queueX: 1 };

const near = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-7;

export class Runner {
  /**
   * @param o.fam   family id   @param o.p   settings   @param o.coin
   * @param o.costs HFT_COSTS-shaped
   * @param o.bias  (t) => +1 | −1 | 0: the candle strategy's direction now (only read when p.bias is set)
   * @param o.live  optional executor — real orders:
   *                  enter(runner, dir, px, t)   a taken entry (the executor reports open() or liveMissed())
   *                  rest(runner, orders, t)     resting entries [{dir, px, until}] (it reports restFilled() or restGone())
   *                  exit(runner, why, t)        out of the position (it reports close())
   * @param o.keep  keep at most this many closed trades (live; the totals keep counting)
   */
  constructor({ fam, p, coin = '', costs = HFT_COSTS, bias = null, live = null, keep = Infinity, id = '' }) {
    this.F = FAMILIES[fam];
    this.fam = fam;
    this.p = p;
    this.coin = coin;
    this.id = id;
    this.c = { ...HFT_COSTS, ...costs };
    this.bias = bias;
    this.live = live;
    this.keep = keep;
    this.state = 'flat';
    this.dir = 0;
    this.coolUntil = 0;
    /** resting entries: [{ dir, px, from, until, queue }] */
    this.rest = [];
    this.order = null;
    this.pos = null;
    this.trades = [];
    // up / dn / ss: the sum of the winning trades, of the losing ones (as a positive number) and of the
    // squared results — the profit factor and the t of every trade, not only the ones kept
    this.tot = { n: 0, wins: 0, net: 0, gross: 0, up: 0, dn: 0, ss: 0, makerIn: 0, restTried: 0, restFilled: 0, iocMissed: 0, signals: 0 };
    this.lastSignal = null;
  }

  biasOk(t, d) {
    if (!this.p.bias || this.p.bias === 'none' || !this.bias) return true;
    return this.bias(t) === d;
  }

  /** the tick: `s` (TickState) has been updated with this event; `ev` is the cursor (kind, a, b, c…) */
  step(s, t, ev) {
    switch (this.state) {
      case 'flat':
        return this.flat(s, t, ev);
      case 'pendIn':
        return this.pendIn(s, t);
      case 'in':
        return this.inPos(s, t, ev);
      case 'pendOut':
        return this.pendOut(s, t);
      default:
        return undefined;
    }
  }

  flat(s, t, ev) {
    const p = this.p;
    if (this.rest.length) return this.resting(s, t, ev);
    if (t < this.coolUntil || !s.ready(t) || s.spreadBps > p.maxSpread) return;
    if (this.F.mm) {
      const q = this.F.quotes(s, p, 0);
      if (!q) return;
      const ttl = Math.max(1, p.ttl) * 1000;
      for (const [dir, px] of [
        [1, q.bid],
        [-1, q.ask],
      ])
        // (a quote may be left out: one-sided market making)
        if (px > 0 && this.biasOk(t, dir)) this.rest.push({ dir, px, from: t + this.c.latMs, until: t + this.c.latMs + ttl, queue: null });
      this.tot.restTried += this.rest.length ? 1 : 0;
      if (this.live && this.rest.length) this.live.rest(this, this.rest, t);
      return;
    }
    const d = this.F.wish(s, p, t);
    if (!d || !this.biasOk(t, d)) return;
    this.tot.signals++;
    this.lastSignal = { t, dir: d, px: s.mid, spread: s.spreadBps };
    if (p.maker) {
      this.rest.push({ dir: d, px: d > 0 ? s.bid : s.ask, from: t + this.c.latMs, until: t + this.c.latMs + Math.max(1, p.ttl) * 1000, queue: null });
      this.tot.restTried++;
      // live: a real post-only order at the same price, for the same time
      if (this.live) this.live.rest(this, this.rest, t);
      return;
    }
    if (this.live) {
      this.state = 'pendIn';
      this.order = { dir: d, live: true, sent: t };
      this.live.enter(this, d, d > 0 ? s.ask : s.bid, t);
      return;
    }
    this.state = 'pendIn';
    this.order = { dir: d, ref: d > 0 ? s.ask : s.bid, arrive: t + this.c.latMs, sent: t };
  }

  /** resting entries: wait for the queue, a trade through, or the time to run out */
  resting(s, t, ev) {
    // live: the exchange fills (or not) the real orders — the executor reports restFilled() / restGone()
    if (this.live) return void this.restCheck(s, t);
    if (this.restCheck(s, t)) return;
    for (const r of this.rest) {
      if (t < r.from) continue;
      if (r.queue === null) {
        // the order reaches the book: its place in the queue
        const best = r.dir > 0 ? s.bid : s.ask;
        r.queue = near(r.px, best) ? (r.dir > 0 ? s.bq1 : s.aq1) * (this.c.queueX > 0 ? this.c.queueX : 1) : (r.dir > 0 ? r.px > best : r.px < best) ? 0 : Infinity;
      }
      let filled = false;
      if (ev.kind === TRADE) {
        const px = ev.a;
        const sellHit = ev.c < 0;
        if (r.dir > 0 && sellHit) {
          if (px < r.px && !near(px, r.px)) filled = true;
          else if (near(px, r.px)) r.queue -= ev.b;
        } else if (r.dir < 0 && !sellHit) {
          if (px > r.px && !near(px, r.px)) filled = true;
          else if (near(px, r.px)) r.queue -= ev.b;
        }
        if (r.queue < 0) filled = true;
      }
      // the other side came to us
      if (!filled && s.bid > 0 && (r.dir > 0 ? s.ask <= r.px : s.bid >= r.px)) filled = true;
      if (filled) {
        this.rest = [];
        this.tot.restFilled++;
        return this.open(r.dir, r.px, t, true, s);
      }
    }
    this.rest = this.rest.filter((r) => t < r.until);
    if (!this.rest.length) {
      this.chased = 0;
      if (!this.F.mm) this.coolUntil = t + 1000;
    }
  }

  /**
   * Order handling while an entry rests: pulled the moment its signal turns against it (gene `pull`),
   * or re-posted at the new best when the price has moved away and the signal still holds (gene
   * `chase`, a few times). Paper: the orders go at once; live: they are cancelled (settleRest) and the
   * executor's restGone() follows. True when the resting orders are gone.
   */
  restCheck(s, t) {
    const p = this.p;
    if (!(p.pull || p.chase) || !this.rest.length || !(s.bid > 0)) return false;
    const on = this.rest.filter((r) => (this.live ? r.live && !r.dead && r.until > t : t >= r.from));
    if (!on.length) return false;
    let why = null;
    if (p.pull) {
      if (this.F.mm) {
        if (!this.F.quotes(s, p, 0)) why = 'pull';
      } else if (this.F.wish(s, p, t) === -on[0].dir) why = 'pull';
    }
    if (!why && !this.F.mm && (p.chase ?? 0) > (this.chased ?? 0)) {
      const r = on[0];
      const away = r.dir > 0 ? s.bid > r.px * (1 + 1e-7) : s.ask < r.px * (1 - 1e-7);
      if (away && this.F.wish(s, p, t) === r.dir) why = 'chase';
    }
    if (!why) return false;
    if (why === 'pull') this.tot.pulled = (this.tot.pulled ?? 0) + 1;
    else {
      this.tot.chased = (this.tot.chased ?? 0) + 1;
      this.chased = (this.chased ?? 0) + 1;
    }
    this.afterGone = why;
    if (this.live) {
      for (const r of on) r.until = Math.min(r.until, t);
      return true;
    }
    this.rest = [];
    this.restGone(t);
    return true;
  }

  pendIn(s, t) {
    const o = this.order;
    if (o.live || t < o.arrive || !s.ready(t, 10_000)) return;
    const px = o.dir > 0 ? s.ask : s.bid;
    // a limit at the band: gone if the price ran away while the order travelled
    if (((px - o.ref) * o.dir * 1e4) / o.ref > this.c.bandBps) {
      this.tot.iocMissed++;
      this.state = 'flat';
      this.order = null;
      this.coolUntil = t + Math.max(1, this.p.cool) * 1000;
      return;
    }
    const fill = px * (1 + (o.dir * this.c.slipBps) / 1e4);
    this.open(o.dir, fill, t, false, s);
    // the drift from the price that triggered it (live trades record the same: the calibration compares)
    this.pos.slip = ((fill - o.ref) / o.ref) * o.dir * 1e4;
  }

  /** the live executor: a resting entry was filled (at the exchange's average price) */
  restFilled(dir, px, t) {
    this.rest = [];
    this.tot.restFilled++;
    return this.open(dir, px, t, true, null);
  }

  /** the live executor: the resting entries ran out of time (or were refused) without a fill */
  restGone(t) {
    this.rest = [];
    const chase = this.afterGone === 'chase';
    this.afterGone = null;
    // chased: straight back in at the new best price (the signal still holds); otherwise a short pause
    if (!chase) {
      this.chased = 0;
      if (!this.F.mm) this.coolUntil = Math.max(this.coolUntil, t + 1000);
    }
  }

  /** a filled entry (paper, or the live executor's report) */
  open(dir, px, t, maker, s) {
    this.state = 'in';
    this.order = null;
    this.chased = 0;
    this.afterGone = null;
    const p = this.p;
    this.pos = {
      dir,
      entry: px,
      at: t,
      maker,
      stop: px * (1 - (dir * p.sl) / 1e4),
      target: px * (1 + (dir * p.tp) / 1e4),
      // a resting target reaches the book after the latency
      tpFrom: t + this.c.latMs,
    };
    if (maker) this.tot.makerIn++;
    return { opened: true, dir, px, s };
  }

  inPos(s, t, ev) {
    const p = this.p;
    const q = this.pos;
    if (!s.bid) return;
    const exitPx = q.dir > 0 ? s.bid : s.ask;
    // a resting target: filled by a trade through it, or by the book crossing it
    if ((p.tpMaker || this.F.mm) && !this.live && t >= q.tpFrom) {
      let hit = q.dir > 0 ? s.bid >= q.target : s.ask <= q.target;
      if (!hit && ev.kind === TRADE) hit = q.dir > 0 ? ev.c > 0 && ev.a > q.target && !near(ev.a, q.target) : ev.c < 0 && ev.a < q.target && !near(ev.a, q.target);
      if (hit) return this.close(q.target, t, 'target', true);
    }
    let why = null;
    if ((exitPx - q.stop) * q.dir <= 0) why = 'stop';
    else if (!(p.tpMaker || this.F.mm) && (exitPx - q.target) * q.dir >= 0) why = 'target';
    // live with a resting target: the exchange fills it (the executor reports); without one (refused), taken
    else if (this.live && (p.tpMaker || this.F.mm) && !this.liveTp && (exitPx - q.target) * q.dir >= 0) why = 'target';
    else if (t - q.at >= p.hold * 1000) why = 'time';
    else if (s.bookAge(t) > 5000) why = 'data';
    else if (this.F.out && this.F.out(s, p, q.dir)) why = 'signal';
    else if (p.flip && !this.F.mm && this.F.wish(s, p, t) === -q.dir) why = 'flip';
    if (!why) return;
    this.state = 'pendOut';
    this.order = { why, arrive: t + this.c.latMs, sent: t, live: !!this.live };
    if (this.live) this.live.exit(this, why, t);
  }

  pendOut(s, t) {
    const o = this.order;
    if (o.live || t < o.arrive || !(s.bid > 0)) return;
    const px = (this.pos.dir > 0 ? s.bid : s.ask) * (1 - (this.pos.dir * this.c.slipBps) / 1e4);
    this.close(px, t, o.why, false);
  }

  /**
   * a closed trade (paper, or the live executor's report). `outFee`: the exit's fee in bps when it was
   * part resting, part taken (live); otherwise the maker or taker fee.
   */
  close(px, t, why, maker, outFee = null) {
    const q = this.pos;
    const gross = ((px - q.entry) / q.entry) * q.dir * 1e4;
    const fees = (q.maker ? this.c.makerBps : this.c.takerBps) + (Number.isFinite(outFee) ? outFee : maker ? this.c.makerBps : this.c.takerBps);
    const net = gross - fees;
    const tr = { t0: q.at, t1: t, dir: q.dir, entry: q.entry, exit: px, gross, net, why, makerIn: q.maker, makerOut: maker };
    // the entry's slippage against the price that triggered it (taken entries); a live trade is marked
    if (Number.isFinite(q.slip)) tr.slip = q.slip;
    if (this.live) tr.live = true;
    this.trades.push(tr);
    if (this.trades.length > this.keep) this.trades.splice(0, this.trades.length - this.keep);
    const T = this.tot;
    T.n++;
    if (net > 0) T.wins++;
    T.net += net;
    T.gross += gross;
    if (Number.isFinite(q.slip)) T.slip = (T.slip ?? 0) + q.slip;
    if (net > 0) T.up = (T.up ?? 0) + net;
    else T.dn = (T.dn ?? 0) - net;
    T.ss = (T.ss ?? 0) + net * net;
    this.state = 'flat';
    this.pos = null;
    this.order = null;
    this.coolUntil = t + this.p.cool * 1000;
    return tr;
  }

  /** the live executor: the entry was not filled (IOC missed, refused, error) */
  liveMissed(t) {
    this.tot.iocMissed++;
    this.state = 'flat';
    this.order = null;
    this.coolUntil = t + Math.max(2, this.p.cool) * 1000;
  }

  /** a gap in the data: a paper position is closed at the last price, any resting order is gone */
  gap(s, t) {
    // (live resting orders are the executor's: it cancels them)
    if (!this.live) this.rest = [];
    if (this.state === 'pendIn' && !this.live) {
      this.state = 'flat';
      this.order = null;
    }
    if ((this.state === 'in' || this.state === 'pendOut') && !this.live && s.bid > 0) this.close((this.pos.dir > 0 ? s.bid : s.ask) * (1 - (this.pos.dir * this.c.slipBps) / 1e4), t, 'data', false);
  }
}

/**
 * A strategy's numbers from its closed trades, over [from, to) by entry time:
 * trades, trades a day, win rate, average net and gross bps, profit factor, a year's Sharpe from
 * hourly results, the per-trade t, the deepest drawdown and the return a day at 1× (one position
 * the size of the account), the average hold.
 */
export function statsOf(trades, from = -Infinity, to = Infinity, spanMs = null) {
  const xs = trades.filter((x) => x.t0 >= from && x.t0 < to);
  const n = xs.length;
  const span = spanMs ?? (Number.isFinite(from) && Number.isFinite(to) ? to - from : n ? xs[n - 1].t1 - xs[0].t0 : 0);
  const days = Math.max(span / 86_400_000, 1 / 24);
  const out = { trades: n, perDay: n / days, days, winRate: NaN, avgNet: NaN, avgGross: NaN, pf: NaN, sharpe: NaN, t: NaN, maxDD: 0, retDay: NaN, holdS: NaN, sumNet: 0, sdNet: NaN, skew: 0, kurt: 3, makerIn: 0 };
  if (!n) return out;
  let sum = 0;
  let sumG = 0;
  let wins = 0;
  let up = 0;
  let dn = 0;
  let hold = 0;
  let mk = 0;
  for (const x of xs) {
    sum += x.net;
    sumG += x.gross;
    if (x.net > 0) {
      wins++;
      up += x.net;
    } else dn -= x.net;
    hold += x.t1 - x.t0;
    if (x.makerIn) mk++;
  }
  const mean = sum / n;
  let v = 0;
  let m3 = 0;
  let m4 = 0;
  for (const x of xs) {
    const d = x.net - mean;
    v += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  const sd = n > 1 ? Math.sqrt(v / (n - 1)) : NaN;
  const pv = v / n;
  // hourly results (an hour without a trade counts as 0) → a year's Sharpe, trading around the clock;
  // five-minute results on a stretch shorter than two days (too few hours to measure a spread)
  const B = span >= 2 * 86_400_000 ? 3_600_000 : 300_000;
  const hours = Math.max(1, Math.round(span / B));
  const hr = new Float64Array(hours);
  const h0 = Number.isFinite(from) ? from : xs[0].t0;
  for (const x of xs) hr[Math.min(hours - 1, Math.max(0, Math.floor((x.t0 - h0) / B)))] += x.net;
  let hm = 0;
  for (const r of hr) hm += r;
  hm /= hours;
  let hv = 0;
  for (const r of hr) hv += (r - hm) ** 2;
  const hsd = hours > 1 ? Math.sqrt(hv / (hours - 1)) : NaN;
  let eq = 0;
  let pk = 0;
  let dd = 0;
  for (const x of xs) {
    eq += x.net;
    pk = Math.max(pk, eq);
    dd = Math.max(dd, pk - eq);
  }
  Object.assign(out, {
    winRate: wins / n,
    avgNet: mean,
    avgGross: sumG / n,
    pf: dn > 0 ? up / dn : up > 0 ? Infinity : NaN,
    sharpe: hsd > 0 ? (hm / hsd) * Math.sqrt((365 * 86_400_000) / B) : NaN,
    t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN,
    // bps of the account at 1× → a share
    maxDD: dd / 1e4,
    retDay: sum / 1e4 / days,
    holdS: hold / n / 1000,
    sumNet: sum,
    sdNet: sd,
    skew: pv > 0 ? m3 / n / pv ** 1.5 : 0,
    kurt: pv > 0 ? m4 / n / pv ** 2 : 3,
    makerIn: mk / n,
  });
  return out;
}

/**
 * A strategy's whole record from its running totals (every trade since it was deployed, not only
 * the ones kept): trades, wins, losses, win rate, net, average, profit factor and t.
 */
/**
 * Where a strategy's result came from, in bps summed over its trades: the edge (what it made after
 * crossing the spread, at the prices that triggered it), the fees, and the entry slippage and delay
 * (the drift from the trigger price to the fill). edge − fees − slippage = net.
 */
export function pnlOf(tot) {
  const n = tot?.n ?? 0;
  const net = tot?.net ?? 0;
  const gross = tot?.gross ?? net;
  const slip = tot?.slip ?? 0;
  const r2 = (x) => Math.round(x * 100) / 100;
  return { trades: n, edgeBps: r2(gross + slip), feesBps: r2(gross - net), slipBps: r2(slip), netBps: r2(net) };
}

export function lifeOf(tot, fromT = NaN, now = NaN) {
  const n = tot?.n ?? 0;
  const wins = tot?.wins ?? 0;
  const net = tot?.net ?? 0;
  const mean = n ? net / n : NaN;
  const v = n > 1 ? ((tot.ss ?? 0) - n * mean * mean) / (n - 1) : NaN;
  const sd = v > 0 ? Math.sqrt(v) : NaN;
  const days = Number.isFinite(fromT) && Number.isFinite(now) ? Math.max(1 / 24, (now - fromT) / 86_400_000) : NaN;
  return {
    trades: n,
    wins,
    losses: n - wins,
    winRate: n ? wins / n : NaN,
    netBps: net,
    avgNet: mean,
    pf: (tot?.dn ?? 0) > 0 ? (tot.up ?? 0) / tot.dn : (tot?.up ?? 0) > 0 ? Infinity : NaN,
    t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN,
    perDay: n && days > 0 ? n / days : NaN,
    days,
  };
}

// The HFT desk's eyes on one coin: every number its strategies read, kept up to date on every
// trade, every book change and every tick of the leader market — each update a handful of
// multiplications, nothing re-computed over a window, so a strategy can act on the tick that
// triggered it.
//
//   order-flow imbalance (OFI)  Cont, Kukanov & Stoikov (2014): the change in size at the best bid
//                               and ask between book updates — what moves the mid in the next seconds.
//                               Summed with half-lives of 1, 3, 10 and 30 seconds, divided by the
//                               usual depth at the best prices, and as a z-score against its own spread.
//   queue imbalance             Gould & Bonart (2016): (bid size − ask size) / (bid size + ask size)
//                               at the best prices (and over the 5 best levels)
//   microprice                  Stoikov (2018): the mid weighted by the opposite side's size — where
//                               the next trade leans, in bps from the mid
//   trade flow                  aggressive buying minus selling (notional), 1/3/10/30 s half-lives,
//                               as a share of all traded: −1 … +1
//   intensity / burst           trades a second over 1 s against the last minute's — a self-exciting
//                               burst (Bacry, Mastromatteo & Muzy 2015)
//   VPIN                        Easley, López de Prado & O'Hara (2012): order-flow toxicity, the
//                               mean imbalance of the last 50 equal-volume buckets
//   volatility                  the mid's log returns, per √second (60 s half-life), in bps
//   lead–lag gap                the leader market's mid (Binance) against ours, net of their usual
//                               difference (basis): positive when the leader is higher than usual
//                               — the "see it first" engine (Budish, Cramton & Shim 2015;
//                               Makarov & Schoar 2020)
//   pair residual z             the coin's returns net of β × bitcoin's, summed (Avellaneda & Lee
//                               2010), as a z-score: how far it has drifted from bitcoin

export const HALF = [1000, 3000, 10_000, 30_000];
const LN2 = Math.LN2;
/** seconds of high/low buckets kept for the range (the longest range read is 30 s) */
const SEC_N = 64;
const decayOf = (dt, h) => (dt > 0 ? Math.exp((-LN2 * dt) / h) : 1);

/** a ring of (time, value) samples, at most one per `every` ms, for `keepMs` */
class Ring {
  constructor(keepMs, every) {
    this.n = Math.ceil(keepMs / every) + 8;
    this.t = new Float64Array(this.n);
    this.v = new Float64Array(this.n);
    this.head = 0;
    this.len = 0;
    this.every = every;
  }
  push(t, v) {
    if (this.len && t - this.t[(this.head - 1 + this.n) % this.n] < this.every) {
      this.v[(this.head - 1 + this.n) % this.n] = v;
      return;
    }
    this.t[this.head] = t;
    this.v[this.head] = v;
    this.head = (this.head + 1) % this.n;
    if (this.len < this.n) this.len++;
  }
  /** the value at or just before time `t` (null if the ring does not reach back that far) */
  at(t) {
    if (!this.len) return null;
    // newest first: the samples are few seconds apart, the walk is short for short lags
    let lo = 0;
    let hi = this.len - 1;
    const idx = (k) => (this.head - this.len + k + this.n) % this.n;
    if (this.t[idx(0)] > t) return null;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.t[idx(mid)] <= t) lo = mid;
      else hi = mid - 1;
    }
    return this.v[idx(lo)];
  }
}

export class TickState {
  constructor() {
    this.bid = NaN;
    this.ask = NaN;
    this.bq1 = 0;
    this.aq1 = 0;
    this.bq5 = 0;
    this.aq5 = 0;
    this.bookT = -Infinity;
    this.t = 0;
    // OFI, flow and volume sums at each half-life
    this.ofi = new Float64Array(4);
    this.ofiT = 0;
    this.ofiVar = new Float64Array(4).fill(NaN);
    this.flowS = new Float64Array(4);
    this.flowV = new Float64Array(4);
    this.flowT = 0;
    this.c1 = 0;
    this.c60 = 0;
    this.cT = 0;
    this.depth = NaN;
    this.depthT = 0;
    this.r2 = 0;
    this.dtS = 0;
    this.volT = 0;
    this.lastMid = NaN;
    this.mids = new Ring(180_000, 100);
    // VPIN
    this.vLong = 0;
    this.vLongT = 0;
    this.bBuy = 0;
    this.bSell = 0;
    this.buckets = new Float64Array(50);
    this.bucketN = 0;
    this.bucketHead = 0;
    this.lastTrade = NaN;
    this.lastTradeT = 0;
    // leader
    this.lBid = NaN;
    this.lAsk = NaN;
    this.leadT = -Infinity;
    this.basis = NaN;
    this.basisT = 0;
    this.leads = new Ring(120_000, 50);
    // pair with bitcoin
    this.benchMid = NaN;
    this.benchT = 0;
    this.pT = 0;
    this.px = NaN;
    this.py = NaN;
    this.cxy = 0;
    this.cyy = 0;
    this.spread = 0;
    this.sMean = NaN;
    this.sVar = NaN;
    this.sT = 0;
    this.pairN = 0;
  }

  get mid() {
    return (this.bid + this.ask) / 2;
  }
  get spreadBps() {
    return ((this.ask - this.bid) / this.mid) * 1e4;
  }
  get imb1() {
    const s = this.bq1 + this.aq1;
    return s > 0 ? (this.bq1 - this.aq1) / s : 0;
  }
  get imb5() {
    const s = this.bq5 + this.aq5;
    return s > 0 ? (this.bq5 - this.aq5) / s : 0;
  }
  get microBps() {
    const s = this.bq1 + this.aq1;
    if (!(s > 0)) return 0;
    const micro = (this.bid * this.aq1 + this.ask * this.bq1) / s;
    return ((micro - this.mid) / this.mid) * 1e4;
  }
  bookAge(t) {
    return t - this.bookT;
  }
  leadAge(t) {
    return t - this.leadT;
  }
  ready(t, staleMs = 3000) {
    return this.bid > 0 && this.ask > this.bid && this.bookAge(t) <= staleMs;
  }

  onBook(t, bid, ask, bq1, aq1, bq5 = bq1, aq5 = aq1) {
    if (!(bid > 0) || !(ask > 0) || ask < bid) return;
    this.t = Math.max(this.t, t);
    if (this.bid > 0) {
      // Cont, Kukanov & Stoikov (2014): the order-flow event between two book states
      const e = (bid >= this.bid ? bq1 : 0) - (bid <= this.bid ? this.bq1 : 0) - (ask <= this.ask ? aq1 : 0) + (ask >= this.ask ? this.aq1 : 0);
      const dt = t - this.ofiT;
      const dep = this.depth > 0 ? this.depth : (bq1 + aq1) / 2;
      for (let k = 0; k < 4; k++) {
        this.ofi[k] = this.ofi[k] * decayOf(dt, HALF[k]) + e;
        // its spread, slowly (ten-minute memory, one sample a book update)
        const z = dep > 0 ? this.ofi[k] / dep : 0;
        this.ofiVar[k] = Number.isFinite(this.ofiVar[k]) ? this.ofiVar[k] + (1 - decayOf(dt, 600_000)) * (z * z - this.ofiVar[k]) : z * z;
      }
      this.ofiT = t;
    } else this.ofiT = t;
    const d = (bq1 + aq1) / 2;
    this.depth = Number.isFinite(this.depth) ? this.depth + (1 - decayOf(t - this.depthT, 60_000)) * (d - this.depth) : d;
    this.depthT = t;
    this.bid = bid;
    this.ask = ask;
    this.bq1 = bq1;
    this.aq1 = aq1;
    this.bq5 = bq5;
    this.aq5 = aq5;
    this.bookT = t;
    const mid = (bid + ask) / 2;
    if (this.lastMid > 0) {
      const r = Math.log(mid / this.lastMid);
      const dt = Math.max(1, t - this.volT);
      const k = decayOf(dt, 60_000);
      this.r2 = this.r2 * k + r * r;
      this.dtS = this.dtS * k + dt;
    }
    this.volT = t;
    this.lastMid = mid;
    this.mids.push(t, mid);
    this.secStep(t, mid);
    this.pairStep(t);
  }

  onTrade(t, p, q, side) {
    if (!(p > 0) || !(q > 0)) return;
    this.t = Math.max(this.t, t);
    const n = p * q;
    const dt = t - this.flowT;
    for (let k = 0; k < 4; k++) {
      const g = decayOf(dt, HALF[k]);
      this.flowS[k] = this.flowS[k] * g + side * n;
      this.flowV[k] = this.flowV[k] * g + n;
    }
    this.flowT = t;
    const dc = t - this.cT;
    this.c1 = this.c1 * decayOf(dc, 1000) + 1;
    this.c60 = this.c60 * decayOf(dc, 60_000) + 1;
    this.cT = t;
    // VPIN: buckets of about a minute's usual volume (ten-minute memory)
    this.vLong = this.vLong * decayOf(t - this.vLongT, 600_000) + n;
    this.vLongT = t;
    const perMin = (this.vLong * LN2 * 60_000) / 600_000;
    if (side > 0) this.bBuy += n;
    else this.bSell += n;
    const tot = this.bBuy + this.bSell;
    if (perMin > 0 && tot >= perMin) {
      this.buckets[this.bucketHead] = Math.abs(this.bBuy - this.bSell) / tot;
      this.bucketHead = (this.bucketHead + 1) % this.buckets.length;
      this.bucketN = Math.min(this.buckets.length, this.bucketN + 1);
      this.bBuy = 0;
      this.bSell = 0;
    }
    this.lastTrade = p;
    this.lastTradeT = t;
  }

  onLead(t, bid, ask) {
    if (!(bid > 0) || !(ask > 0)) return;
    this.t = Math.max(this.t, t);
    this.lBid = bid;
    this.lAsk = ask;
    this.leadT = t;
    const lm = (bid + ask) / 2;
    this.leads.push(t, lm);
    if (this.bid > 0) {
      const b = Math.log(lm / this.mid);
      // the usual difference between the two markets (funding, fees, the quote currency): a minute's memory
      this.basis = Number.isFinite(this.basis) ? this.basis + (1 - decayOf(t - this.basisT, 60_000)) * (b - this.basis) : b;
      this.basisT = t;
    }
  }

  onBench(t, mid) {
    if (!(mid > 0)) return;
    this.benchMid = mid;
    this.benchT = t;
    this.pairStep(t);
  }

  /** the pair with bitcoin, sampled once a second: β from 30 minutes of returns, the residual summed */
  pairStep(t) {
    if (!(this.benchMid > 0) || !(this.bid > 0) || t - this.pT < 1000) return;
    const x = Math.log(this.mid);
    const y = Math.log(this.benchMid);
    if (Number.isFinite(this.px)) {
      const dx = x - this.px;
      const dy = y - this.py;
      const dt = t - this.pT;
      const k = decayOf(dt, 1_800_000);
      this.cxy = this.cxy * k + dx * dy;
      this.cyy = this.cyy * k + dy * dy;
      const beta = this.cyy > 0 ? Math.max(-3, Math.min(3, this.cxy / this.cyy)) : 1;
      this.spread += dx - beta * dy;
      const g = 1 - decayOf(dt, 300_000);
      if (Number.isFinite(this.sMean)) {
        const dev = this.spread - this.sMean;
        this.sMean += g * dev;
        this.sVar += g * (dev * dev - this.sVar);
      } else {
        this.sMean = this.spread;
        this.sVar = 0;
      }
      this.pairN++;
    }
    this.px = x;
    this.py = y;
    this.pT = t;
  }

  // ----- what the strategies read -----

  /** OFI over half-life k, in units of the usual depth at the best prices */
  ofiN(k, t = this.t) {
    const dep = this.depth > 0 ? this.depth : 0;
    return dep > 0 ? (this.ofi[k] * decayOf(t - this.ofiT, HALF[k])) / dep : 0;
  }
  /** OFI as a z-score against its own spread */
  ofiZ(k, t = this.t) {
    const v = this.ofiVar[k];
    return v > 0 ? this.ofiN(k, t) / Math.sqrt(v) : 0;
  }
  /** aggressive buying minus selling as a share of all traded, half-life k: −1 … +1 */
  flowImb(k) {
    return this.flowV[k] > 0 ? this.flowS[k] / this.flowV[k] : 0;
  }
  /** trades a second over the last second against the last minute's pace */
  burst(t = this.t) {
    const r1 = (this.c1 * decayOf(t - this.cT, 1000) * LN2) / 1;
    const r60 = (this.c60 * decayOf(t - this.cT, 60_000) * LN2) / 60;
    return r60 > 0 ? r1 / r60 : 0;
  }
  get vpin() {
    if (this.bucketN < 10) return NaN;
    let s = 0;
    for (let i = 0; i < this.bucketN; i++) s += this.buckets[i];
    return s / this.bucketN;
  }
  /** the mid's volatility per √second, in bps */
  get sigmaBps() {
    return this.dtS > 0 ? Math.sqrt((this.r2 / this.dtS) * 1000) * 1e4 : NaN;
  }
  /** the mid's move over the last `ms`, in bps (0 if not known) */
  retBps(ms, t = this.t) {
    const then = this.mids.at(t - ms);
    return then > 0 && this.bid > 0 ? ((this.mid - then) / then) * 1e4 : 0;
  }
  /** the mid's high and low each second, for the last SEC_N seconds (a few kB, fixed) */
  secStep(t, mid) {
    const s = Math.floor(t / 1000);
    if (!this.secHi) {
      this.secHi = new Float64Array(SEC_N);
      this.secLo = new Float64Array(SEC_N);
      this.secAt = new Float64Array(SEC_N).fill(-1);
    }
    const i = s % SEC_N;
    if (this.secAt[i] !== s) {
      this.secAt[i] = s;
      this.secHi[i] = mid;
      this.secLo[i] = mid;
    } else {
      if (mid > this.secHi[i]) this.secHi[i] = mid;
      if (mid < this.secLo[i]) this.secLo[i] = mid;
    }
  }
  /**
   * The mid's high and low over the `ms` before the current second, in bps from the mid now: [above, below]
   * (a breakout above the range makes `above` negative). At most a minute's 60 buckets are read, and the
   * answer is kept for the moment: many strategies ask.
   */
  rangeBps(ms, t = this.t) {
    const key = ms * 1e13 + t;
    const memo = (this._rMemo ??= new Map());
    if (memo.has(key)) return memo.get(key);
    if (memo.size > 8) memo.clear();
    let r = null;
    if (this.secAt && this.bid > 0) {
      const now = Math.floor(t / 1000);
      const n = Math.min(SEC_N - 1, Math.ceil(ms / 1000));
      let hi = -Infinity;
      let lo = Infinity;
      for (let s = now - n; s < now; s++) {
        const i = ((s % SEC_N) + SEC_N) % SEC_N;
        if (this.secAt[i] !== s) continue;
        if (this.secHi[i] > hi) hi = this.secHi[i];
        if (this.secLo[i] < lo) lo = this.secLo[i];
      }
      const m = this.mid;
      if (hi >= lo) r = [((hi - m) / m) * 1e4, ((m - lo) / m) * 1e4];
    }
    memo.set(key, r);
    return r;
  }
  get leadMid() {
    return (this.lBid + this.lAsk) / 2;
  }
  leadRetBps(ms, t = this.t) {
    const then = this.leads.at(t - ms);
    return then > 0 && this.lBid > 0 ? ((this.leadMid - then) / then) * 1e4 : 0;
  }
  /** the leader against us, net of the usual basis, in bps: + when the leader is higher than usual */
  get gapBps() {
    if (!(this.lBid > 0) || !(this.bid > 0) || !Number.isFinite(this.basis)) return 0;
    return (Math.log(this.leadMid / this.mid) - this.basis) * 1e4;
  }
  /** the pair residual as a z-score (0 until about ten minutes of samples) */
  get pairZ() {
    if (this.pairN < 600 || !(this.sVar > 0)) return 0;
    return (this.spread - this.sMean) / Math.sqrt(this.sVar);
  }
}

// The concept engine: the market read as ICT, SMC, Candle Range Theory and Quarterly Theory read it,
// from 1-minute candles, one minute at a time — the backtest and the live desk run exactly this code,
// so nothing a bot sees in testing is unavailable to it live, and nothing is seen before it happened.
//
// It keeps, on the bots' own timeframe (tf) and a higher one (htf):
//   structure      swing highs and lows (fractals of k bars each side, confirmed only k bars later),
//                  internal swings (k = 1), the trend, breaks of structure (BOS) and market structure
//                  shifts (MSS / CHoCH: a break against the trend after liquidity was taken), displacement
//   liquidity      resting buy-side and sell-side liquidity: untaken swing highs and lows, equal highs and
//                  lows, the previous day's and week's high and low, the Asia and London ranges, the last
//                  session's and 90-minute quarter's range, the higher-timeframe candle's range — and every
//                  sweep of it: a wick through and a close back (a raid) or a close through (a break)
//   PD arrays      fair value gaps (and their consequent encroachment, inversion when closed through),
//                  order blocks (the last opposing candle before a displacement that broke structure, with
//                  its mean threshold), breaker blocks (an order block that failed after a liquidity run),
//                  premium and discount of the dealing range, optimal trade entry
//   delivery       change in state of delivery (CISD): a close through the open of the run of candles that
//                  delivered price into the sweep
//   time           New York killzones and Silver Bullet hours, the midnight open, Daye's quarters and their
//                  true opens, Power of Three (Asia accumulation → London/NY manipulation → distribution)
//   CRT            the higher-timeframe candle as a range: the next candle's raid on one side and close back
//   SMT            divergence with a correlated market (bitcoin for alts, ether for bitcoin): one sweeps a
//                  level, the other fails to — the precision swing point of Quarterly Theory
//   windows        opening ranges (New York 9:30, London, midnight, 00:00 UTC), the Asian range, the CBDR
//                  and flout, the Venom pre-open range, the 4-hour CRT candles (1, 5, 9 am …), UTC days
//   days           the last ten trading days: NR4 / NR7, inside days, the average range, Crabel's stretch
//   opening gaps   crypto never closes, so ICT's gaps are the CME ones: the Friday 17:00 New York price
//                  against the Sunday 18:00 open (NWOG — "the CME gap"), and 17:00 against 18:00 each day
//                  (NDOG); filled when price trades through, with their consequent encroachment
//   BPR            balanced price range: a gap overlapping an opposing gap left just before it
import { nyOffset, quarters, inKillzone, inSilverBullet, inMacro, ny, WINDOWS, WINDOW_IDS } from './time.mjs';

const MIN = 60_000;
const H = 3_600_000;
const KEEP_LEVELS = 80;
export const CYCLES = ['c90', 'sess', 'day', 'week', 'month'];
const KEEP_ZONES = 24;
const DAY = 24 * H;
const WIN = WINDOW_IDS.map((id) => [id, WINDOWS[id][0] === 'ny', WINDOWS[id][1], WINDOWS[id][2]]);

/** the start of the bar of `ms` that t falls in; 4-hour and daily bars anchored per `anchor` */
export function bucketOf(t, ms, anchor = 'utc') {
  if (ms <= H) return Math.floor(t / ms) * ms;
  if (ms >= 24 * H) anchor = 'ny18';
  if (anchor === 'utc') return Math.floor(t / ms) * ms;
  const off = nyOffset(t);
  const base = (anchor === 'ny17' ? 17 : 18) * H;
  const local = t + off;
  return Math.floor((local - base) / ms) * ms + base - off;
}

const mkSeries = () => ({ t: [], o: [], h: [], l: [], c: [], v: [] });
const push = (s, b) => {
  s.t.push(b.t);
  s.o.push(b.o);
  s.h.push(b.h);
  s.l.push(b.l);
  s.c.push(b.c);
  s.v.push(b.v);
};

const DAY_MIN = 1440;
const WEEK_5 = (7 * DAY_MIN) / 5;
const DAY_5 = 288;
/** a day's minute moves add up to about this many times its usual move from end to end */
const DAY_SIGMA = 38;
/** how far each sign must lean (hour, 4 hours, day, week, day's average price: shares of a day's usual move; place in the range) */
const MOM_AT = [0.13, 0.2, 0.6, 0.75, 0.16, 0.67];
export const MOM_SIGNS = ['trend', 'hour', '4 hours', 'day', 'week', 'average price', 'range'];

/**
 * @param o.tf      the bots' timeframe, minutes (1, 3, 5, 15)
 * @param o.htf     the higher timeframe, minutes (15, 60, 240, 1440)
 * @param o.anchor  4-hour candles: 'utc' (the exchanges'), 'ny17' (1, 5, 9 am New York, as CRT traders read them), 'ny18'
 * @param o.k       swing strength: bars each side
 * @param o.dispK   displacement: a candle body of at least this many ATRs
 * @param o.eqTol   equal highs and lows: within this many ATRs
 */
export class Engine {
  constructor({ tf = 5, htf = 60, anchor = 'utc', k = 2, dispK = 1.2, eqTol = 0.1, fvgMin = 0.05 } = {}) {
    this.tf = tf;
    this.htf = htf;
    this.tfMs = tf * MIN;
    this.htfMs = htf * MIN;
    this.anchor = anchor;
    this.k = k;
    this.dispK = dispK;
    this.eqTol = eqTol;
    this.fvgMin = fvgMin;
    this.s = mkSeries();
    this.hs = mkSeries();
    this.ps = { h: [], l: [], c: [] };
    this.cur = null;
    this.hcur = null;
    this.pcur = null;
    this.atr = NaN;
    this.hatr = NaN;
    // structure
    this.sh = [];
    this.sl = [];
    this.ish = [];
    this.isl = [];
    this.hsh = [];
    this.hsl = [];
    this.trend = 0;
    this.htfTrend = 0;
    this.lastBos = null;
    this.idm = null;
    // PD arrays and liquidity
    this.fvgs = [];
    this.hfvgs = [];
    this.obs = [];
    this.breakers = [];
    this.levels = [];
    this.sweeps = [];
    // delivery runs (for CISD)
    this.bearRun = null;
    this.bullRun = null;
    // time
    this.q = null;
    this.day = null;
    this.prevDay = null;
    this.prevPrevDay = null;
    this.week = null;
    this.prevWeek = null;
    this.dq = [null, null, null, null];
    this.sq = [null, null, null, null];
    this.prevSess = null;
    this.midnightOpen = NaN;
    this.sessTrueOpen = NaN;
    this.trueOpen90 = NaN;
    this.weekTrueOpen = NaN;
    this.lastT = 0;
    this.n1 = 0;
    this.ev = null;
    // session windows, the trading days behind, the current week's days, the opening gaps
    this.W = Object.fromEntries(WINDOW_IDS.map((id) => [id, { cur: null, prev: null }]));
    this.days = [];
    /** the last 61 trading days' highs and lows (ICT's IPDA 20 / 40 / 60-day ranges) */
    this.dayHist = [];
    this.dstat = null;
    this.weekDays = [];
    this.utcMon = null;
    this.gaps = [];
    this.bprs = [];
    /**
     * Daye's cycles, each in four quarters (and an X): the 90-minute block in 22.5-minute quarters ('c90'),
     * the 6-hour session in 90-minute ones ('sess'), the day in sessions ('day'), the week in days (Monday to
     * Thursday, Friday and the weekend as X: 'week') and the month in weeks (weeks counted by their Monday,
     * the fifth as X: 'month'). Each keeps its quarters' ranges (and closes), the correlated market's, the
     * last cycle's, and its true open — the first price of its second quarter.
     */
    this.cyc = Object.fromEntries(CYCLES.map((id) => [id, { key: null, idx: -1, q: [], pq: [], prev: null, prevPq: null, to: NaN }]));
    this.close1659 = NaN;
    this.fri1659 = NaN;
  }

  /** the average range of the last ten trading days (the day's ATR) — NaN until there is a day */
  get dayAtr() {
    return this.dstat?.atr10 ?? NaN;
  }

  get i() {
    return this.s.c.length - 1;
  }
  get price() {
    return this.s.c[this.i];
  }

  /**
   * One closed 1-minute candle (and the correlated market's, or null). Returns true when it closed a
   * bar of the bots' timeframe — the moment the bots decide.
   */
  push(t, o, h, l, c, v = 0, pair = null) {
    if (!(h >= l) || !(c > 0)) return false;
    this.n1++;
    this.trendPush(c, v, h, l, t);
    this.minute(t, o, h, l, c, pair);
    let closed = false;
    const b = bucketOf(t, this.tfMs, this.anchor);
    if (this.cur && this.cur.t !== b) closed = this.closeBar() || closed;
    if (!this.cur) this.cur = { t: b, o, h, l, c, v };
    else {
      if (h > this.cur.h) this.cur.h = h;
      if (l < this.cur.l) this.cur.l = l;
      this.cur.c = c;
      this.cur.v += v;
    }
    if (pair && pair.c > 0) {
      if (!this.pcur || this.pcur.t !== b) this.pcur = { t: b, h: pair.h, l: pair.l, c: pair.c };
      else {
        if (pair.h > this.pcur.h) this.pcur.h = pair.h;
        if (pair.l < this.pcur.l) this.pcur.l = pair.l;
        this.pcur.c = pair.c;
      }
    }
    // the higher timeframe's candle in progress
    const hb = bucketOf(t, this.htfMs, this.anchor);
    if (this.hcur && this.hcur.t !== hb) this.closeHtf();
    if (!this.hcur) this.hcur = { t: hb, o, h, l, c, v };
    else {
      if (h > this.hcur.h) this.hcur.h = h;
      if (l < this.hcur.l) this.hcur.l = l;
      this.hcur.c = c;
      this.hcur.v += v;
    }
    // the last minute of the bar: it closes now (not when the next minute arrives) — the higher
    // timeframe first, so a CRT completed on this minute is seen by the bots' bar closing with it
    if (bucketOf(t + MIN, this.htfMs, this.anchor) !== hb) this.closeHtf();
    if (bucketOf(t + MIN, this.tfMs, this.anchor) !== b) closed = this.closeBar() || closed;
    this.lastT = t;
    return closed;
  }

  /**
   * One minute for the larger trend and the momentum signs: the last day's volume-weighted price, the price a week
   * ago (every fifth minute kept), how much the price moves (the sum of its minute moves, over a day and a week),
   * the last day's range (by five minutes) and the volume-weighted price since midnight UTC.
   */
  trendPush(c, v = 0, h = c, l = c, t = NaN) {
    const T = (this.tr ??= { n: 0, c: new Float64Array(DAY_MIN), v: new Float32Array(DAY_MIN), wk: new Float64Array(WEEK_5), pv: 0, sv: 0, last: NaN, a: new Float64Array(DAY_MIN), a24: 0, ab: new Float64Array(WEEK_5), a7: 0, hi: new Float64Array(DAY_5), lo: new Float64Array(DAY_5), day: NaN, dpv: 0, dsv: 0, sg: null, sgAt: -1 });
    const j = T.n % DAY_MIN;
    const mv = T.last > 0 && c > 0 ? Math.abs(Math.log(c / T.last)) : 0;
    T.a24 += mv - T.a[j];
    T.a[j] = mv;
    const five = Math.floor(T.n / 5);
    if (T.n % 5 === 0) {
      T.a7 -= T.ab[five % WEEK_5];
      T.ab[five % WEEK_5] = 0;
      T.hi[five % DAY_5] = h;
      T.lo[five % DAY_5] = l;
    }
    T.ab[five % WEEK_5] += mv;
    T.a7 += mv;
    if (h > T.hi[five % DAY_5]) T.hi[five % DAY_5] = h;
    if (l < T.lo[five % DAY_5]) T.lo[five % DAY_5] = l;
    const day = Math.floor(t / 86_400_000);
    if (day !== T.day) {
      T.day = day;
      T.dpv = 0;
      T.dsv = 0;
    }
    T.dpv += c * v;
    T.dsv += v;
    T.pv -= T.c[j] * T.v[j];
    T.sv -= T.v[j];
    T.c[j] = c;
    T.v[j] = v;
    T.pv += c * T.v[j];
    T.sv += T.v[j];
    if (T.n % 5 === 0) T.wk[(T.n / 5) % WEEK_5] = c;
    T.last = c;
    T.n++;
    // the running sums, summed afresh once a day: rounding never builds up
    if (j === DAY_MIN - 1) {
      T.pv = 0;
      T.sv = 0;
      for (let k = 0; k < DAY_MIN; k++) {
        T.pv += T.c[k] * T.v[k];
        T.sv += T.v[k];
      }
      T.a24 = T.a.reduce((a, x) => a + x, 0);
      T.a7 = T.ab.reduce((a, x) => a + x, 0);
    }
  }

  /**
   * The seven momentum signs on this minute (sim.mjs HOUSE.mom), against how much the coin usually moves in a day:
   * the larger trend, the last hour, 4 hours, day and week, the price against the day's volume-weighted price, and
   * its place in the last day's range. { L, S }: a mask of the signs that agree with a long, and with a short;
   * vol: how much it moved a day over the last week, in bps. Null while not known yet (three days).
   */
  momentum() {
    const T = this.tr;
    if (!T || T.n < 3 * DAY_MIN || !(T.a24 > 0)) return null;
    if (T.sgAt === T.n) return T.sg;
    const c = T.last;
    const z = T.a24 / DAY_SIGMA;
    const ago = (m) => Math.log(c / T.c[(T.n - 1 - m) % DAY_MIN]) / z;
    const five = Math.floor((T.n - 1) / 5);
    const day0 = T.c[T.n % DAY_MIN];
    const wk = five + 1 >= WEEK_5 ? T.wk[(five + 1) % WEEK_5] : T.wk[0];
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = 0; k < DAY_5; k++) {
      if (T.hi[k] > hi) hi = T.hi[k];
      if (T.lo[k] < lo) lo = T.lo[k];
    }
    const pos = hi > lo ? (c - lo) / (hi - lo) : 0.5;
    const x = [ago(60), ago(240), Math.log(c / day0) / z, Math.log(c / wk) / z / 2.6, T.dsv > 0 ? Math.log(c / (T.dpv / T.dsv)) / z : 0];
    const side = this.trendSide();
    const mask = (dir) => {
      let m = side === dir ? 1 : 0;
      for (let k = 0; k < 5; k++) if (x[k] * dir > MOM_AT[k]) m |= 2 << k;
      if ((dir > 0 ? pos : 1 - pos) > MOM_AT[5]) m |= 64;
      return m;
    };
    T.sg = { L: mask(1), S: mask(-1), vol: ((T.a7 / Math.min(7, T.n / DAY_MIN)) * 1e4) / DAY_SIGMA };
    T.sgAt = T.n;
    return T.sg;
  }

  /**
   * How strongly the coin is moving the trade's way, in days' worth of its usual move: the last 4 hours, day and
   * week, and (counted twice) the distance from the day's volume-weighted price. A bot whose setup shows on several
   * coins takes the one where this is highest (one.mjs). Null while not known yet (three days).
   */
  strength(dir) {
    const T = this.tr;
    if (!T || T.n < 3 * DAY_MIN || !(T.a7 > 0) || !(T.sv > 0)) return null;
    const day = T.a7 / Math.min(7, T.n / DAY_MIN) / DAY_SIGMA;
    const five = Math.floor((T.n - 1) / 5);
    const wk = five + 1 >= WEEK_5 ? T.wk[(five + 1) % WEEK_5] : T.wk[0];
    const wkDays = Math.min(7, T.n / DAY_MIN);
    const c = T.last;
    const h4 = Math.log(c / T.c[(T.n - 241) % DAY_MIN]) * Math.sqrt(6);
    const d1 = Math.log(c / T.c[T.n % DAY_MIN]);
    const w = Math.log(c / wk) / Math.sqrt(wkDays);
    const vw = Math.log(c / (T.pv / T.sv));
    return (dir * (h4 + d1 + w + 2 * vw)) / day / 4;
  }

  /**
   * The larger trend's side: 1 when price is above both the day's volume-weighted price and the price a week
   * ago (or the oldest known, from three days), −1 below both, 0 when they disagree, null when not known yet.
   */
  trendSide() {
    const T = this.tr;
    if (!T || T.n < 3 * DAY_MIN || !(T.sv > 0)) return null;
    const k = Math.floor((T.n - 1) / 5);
    const wk = k + 1 >= WEEK_5 ? T.wk[(k + 1) % WEEK_5] : T.wk[0];
    const a = Math.sign(T.last - T.pv / T.sv);
    return a !== 0 && a === Math.sign(T.last - wk) ? a : 0;
  }

  /** time: the cycles, their ranges and their true opens, minute by minute */
  minute(t, o, h, l, c, pair = null) {
    const q = quarters(t);
    const prev = this.q;
    this.q = q;
    // a new trading day (18:00 New York)
    if (!this.day || this.day.t !== q.dayStart) {
      if (this.day) {
        this.prevPrevDay = this.prevDay;
        this.prevDay = { ...this.day };
        this.addLevel(this.prevDay.h, 1, 'pdh', t);
        this.addLevel(this.prevDay.l, -1, 'pdl', t);
        this.endDay(this.prevDay);
      }
      // the opening gaps: yesterday's 17:00 price against this 18:00 open; a new week's against Friday's
      if (this.day && Number.isFinite(this.close1659)) this.addGap('ndog', this.close1659, o, t);
      if (q.wq === 0 && Number.isFinite(this.fri1659)) {
        this.addGap('nwog', this.fri1659, o, t);
        this.fri1659 = NaN;
      }
      this.close1659 = NaN;
      this.day = { t: q.dayStart, o, h, l, c, wq: q.wq };
      this.dq = [null, null, null, null];
      this.midnightOpen = NaN;
    }
    if (!this.week || this.week.t !== q.weekTrue - 24 * H) {
      this.weekDays = [];
      if (this.week) {
        this.prevWeek = { ...this.week };
        this.addLevel(this.prevWeek.h, 1, 'pwh', t);
        this.addLevel(this.prevWeek.l, -1, 'pwl', t);
      }
      this.week = { t: q.weekTrue - 24 * H, o, h, l, c };
      this.weekTrueOpen = NaN;
    }
    const D = this.day;
    if (h > D.h) D.h = h;
    if (l < D.l) D.l = l;
    D.c = c;
    const W = this.week;
    if (h > W.h) W.h = h;
    if (l < W.l) W.l = l;
    W.c = c;
    // the day's quarters (Asia, London, NY AM, NY PM): a quarter that ends leaves its range as liquidity
    if (prev && prev.dayStart === q.dayStart && prev.q !== q.q && this.dq[prev.q]) {
      const r = this.dq[prev.q];
      const name = ['asia', 'london', 'nyam', 'nypm'][prev.q];
      this.addLevel(r.h, 1, `${name}H`, t);
      this.addLevel(r.l, -1, `${name}L`, t);
    }
    const dq = (this.dq[q.q] ??= { t: q.sessStart, o, h, l, c });
    if (h > dq.h) dq.h = h;
    if (l < dq.l) dq.l = l;
    dq.c = c;
    // the session's 90-minute quarters
    if (!prev || prev.sessStart !== q.sessStart) {
      if (this.sq[0]) this.prevSess = { h: Math.max(...this.sq.filter(Boolean).map((x) => x.h)), l: Math.min(...this.sq.filter(Boolean).map((x) => x.l)) };
      this.sq = [null, null, null, null];
      this.sessTrueOpen = NaN;
    }
    if (prev && prev.sessStart === q.sessStart && prev.q90 !== q.q90 && this.sq[prev.q90]) {
      const r = this.sq[prev.q90];
      this.addLevel(r.h, 1, 'q90H', t);
      this.addLevel(r.l, -1, 'q90L', t);
    }
    const sq = (this.sq[q.q90] ??= { t: q.start90, o, h, l, c });
    if (h > sq.h) sq.h = h;
    if (l < sq.l) sq.l = l;
    sq.c = c;
    if (!prev || prev.start90 !== q.start90) this.trueOpen90 = NaN;
    // the correlated market's quarters (Quarterly Theory's precision swing points compare them)
    if (pair && pair.c > 0) {
      if (!prev || prev.dayStart !== q.dayStart) this.pdq = [null, null, null, null];
      if (!prev || prev.sessStart !== q.sessStart) this.psq = [null, null, null, null];
      for (const [arr, k] of [
        [(this.pdq ??= [null, null, null, null]), q.q],
        [(this.psq ??= [null, null, null, null]), q.q90],
      ]) {
        const r = (arr[k] ??= { h: pair.h, l: pair.l });
        if (pair.h > r.h) r.h = pair.h;
        if (pair.l < r.l) r.l = pair.l;
      }
    }
    this.cycles(t, q, o, h, l, c, pair);
    // the true opens: the first price of each cycle's second quarter
    if (t >= q.dayTrue && t < q.dayTrue + MIN) this.midnightOpen = o;
    if (t >= q.sessTrue && t < q.sessTrue + MIN) this.sessTrueOpen = o;
    if (t >= q.true90 && t < q.true90 + MIN) this.trueOpen90 = o;
    if (t >= q.weekTrue && t < q.weekTrue + MIN) this.weekTrueOpen = o;
    // the 16:59 New York minute: the CME close the next open is measured from
    if (t + MIN === q.dayStart + 23 * H) {
      this.close1659 = c;
      if (q.wq === 4) this.fri1659 = c;
    }
    this.windows(t, o, h, l, c);
  }

  /** Daye's cycles, minute by minute (see `cyc`) */
  cycles(t, q, o, h, l, c, pair) {
    const wk = q.weekTrue - 24 * H;
    if (this.mWeek !== wk) {
      // the month a week belongs to is its Monday's; its quarter is which Monday of that month it is
      const m = ny(wk + 6 * H);
      const d = new Date(m.local);
      this.mWeek = wk;
      this.mKey = d.getUTCFullYear() * 100 + d.getUTCMonth();
      this.mIdx = Math.min(4, Math.floor((m.date - 1) / 7));
    }
    const at = {
      c90: [q.start90, q.q22],
      sess: [q.sessStart, q.q90],
      day: [q.dayStart, q.q],
      week: [wk, Math.min(4, q.wq)],
      month: [this.mKey, this.mIdx],
    };
    const pv = pair && pair.c > 0 ? pair : null;
    for (const id of CYCLES) {
      const C = this.cyc[id];
      const [key, idx] = at[id];
      if (C.key !== key) {
        if (C.key !== null) {
          C.prev = C.q;
          C.prevPq = C.pq;
        }
        Object.assign(C, { key, q: [], pq: [], to: NaN });
      }
      C.idx = idx;
      let r = C.q[idx];
      if (!r) r = C.q[idx] = { t, o, h, l, c, ch: c, cl: c };
      else {
        if (h > r.h) r.h = h;
        if (l < r.l) r.l = l;
        r.c = c;
        if (c > r.ch) r.ch = c;
        if (c < r.cl) r.cl = c;
      }
      // the true open: the second quarter's first price (only when its first quarter was seen whole)
      if (idx === 1 && !Number.isFinite(C.to) && C.q[0] && r.t === t) C.to = o;
      if (pv) {
        const x = C.pq[idx];
        if (!x) C.pq[idx] = { h: pv.h, l: pv.l, ch: pv.c, cl: pv.c };
        else {
          if (pv.h > x.h) x.h = pv.h;
          if (pv.l < x.l) x.l = pv.l;
          if (pv.c > x.ch) x.ch = pv.c;
          if (pv.c < x.cl) x.cl = pv.c;
        }
      }
    }
  }

  /** the session windows, minute by minute */
  windows(t, o, h, l, c) {
    const local = t + nyOffset(t);
    const nyM = Math.floor((((local % DAY) + DAY) % DAY) / MIN);
    const utM = Math.floor((((t % DAY) + DAY) % DAY) / MIN);
    for (const [id, isNy, st, len] of WIN) {
      const off = ((isNy ? nyM : utM) - st + 1440) % 1440;
      if (off >= len) continue;
      const w = this.W[id];
      let x = w.cur;
      const t0 = t - off * MIN;
      if (!x || x.t0 !== t0) {
        if (x && x.done) w.prev = x;
        x = w.cur = { t0, t1: t0 + len * MIN, o, h, l, c, bh: Math.max(o, c), bl: Math.min(o, c), done: false, partial: off > 0, dow: id === 'utcDay' ? new Date(t0).getUTCDay() : -1 };
      } else {
        if (h > x.h) x.h = h;
        if (l < x.l) x.l = l;
        x.c = c;
        const bh = Math.max(o, c);
        const bl = Math.min(o, c);
        if (bh > x.bh) x.bh = bh;
        if (bl < x.bl) x.bl = bl;
      }
      if (off === len - 1) {
        x.done = true;
        if (id === 'utcDay' && x.dow === 1 && !x.partial) this.utcMon = x;
      }
    }
  }

  /** a window's latest finished instance (the one in progress, once done; else the one before) */
  win(id) {
    const w = this.W[id];
    if (!w) return null;
    return w.cur?.done ? w.cur : w.prev;
  }

  /** a trading day ended: the history behind NR4 / NR7, inside days, the day's ATR and Crabel's stretch */
  endDay(d) {
    this.dayHist.push({ t: d.t, h: d.h, l: d.l, c: d.c });
    if (this.dayHist.length > 61) this.dayHist.shift();
    this.days.push(d);
    if (this.days.length > 12) this.days.shift();
    if (Number.isInteger(d.wq) && d.wq <= 4) this.weekDays.push(d);
    const D = this.days;
    const n = D.length;
    const rng = (x) => x.h - x.l;
    const last = D[n - 1];
    const narrowest = (k) => n >= k && D.slice(n - k).every((x) => rng(x) >= rng(last));
    const ten = D.slice(-10);
    this.dstat = {
      nr4: narrowest(4),
      nr7: narrowest(7),
      inside: n >= 2 && last.h <= D[n - 2].h && last.l >= D[n - 2].l,
      atr10: ten.reduce((a, x) => a + rng(x), 0) / ten.length,
      // Crabel's stretch: the average of the smaller excursion from each day's open
      stretch10: ten.reduce((a, x) => a + Math.min(x.h - x.o, x.o - x.l), 0) / ten.length,
      // Fisher's pivot range from the last day
      pivot: (() => {
        const P = (last.h + last.l + last.c) / 3;
        const d2 = Math.abs(P - (last.h + last.l) / 2);
        return { hi: P + d2, lo: P - d2, p: P };
      })(),
    };
  }

  addGap(kind, a, b, t) {
    if (!(a > 0 && b > 0) || a === b) return;
    const top = Math.max(a, b);
    const bot = Math.min(a, b);
    this.gaps.push({ kind, top, bot, ce: (top + bot) / 2, t, up: b > a, filled: false, ceHit: false });
    if (this.gaps.length > 12) this.gaps.shift();
  }

  addLevel(px, side, kind, t) {
    if (!(px > 0)) return;
    this.levels.push({ px, side, kind, t, taken: false, eq: false });
    if (this.levels.length > KEEP_LEVELS) this.levels.splice(0, this.levels.length - KEEP_LEVELS);
  }

  closeHtf() {
    const b = this.hcur;
    if (!b) return;
    this.hcur = null;
    const hs = this.hs;
    push(hs, b);
    const j = hs.c.length - 1;
    const tr = j > 0 ? Math.max(b.h - b.l, Math.abs(b.h - hs.c[j - 1]), Math.abs(b.l - hs.c[j - 1])) : b.h - b.l;
    this.hatr = Number.isFinite(this.hatr) ? this.hatr + (tr - this.hatr) / 14 : tr;
    // the higher timeframe's swings (2 bars each side) and trend
    const k = 2;
    if (j >= 2 * k) {
      const p = j - k;
      let isH = true;
      let isL = true;
      for (let x = p - k; x <= p + k; x++) {
        if (x === p) continue;
        if (hs.h[x] >= hs.h[p]) isH = false;
        if (hs.l[x] <= hs.l[p]) isL = false;
      }
      if (isH) this.hsh.push({ px: hs.h[p], i: p, t: hs.t[p] });
      if (isL) this.hsl.push({ px: hs.l[p], i: p, t: hs.t[p] });
      if (this.hsh.length > 20) this.hsh.shift();
      if (this.hsl.length > 20) this.hsl.shift();
    }
    const lh = this.hsh[this.hsh.length - 1];
    const ll = this.hsl[this.hsl.length - 1];
    if (lh && b.c > lh.px) this.htfTrend = 1;
    else if (ll && b.c < ll.px) this.htfTrend = -1;
    // the higher timeframe's fair value gaps (its PD arrays)
    if (j >= 2) {
      if (hs.l[j] > hs.h[j - 2]) this.hfvgs.push({ dir: 1, top: hs.l[j], bot: hs.h[j - 2], t: b.t, state: 'open' });
      else if (hs.h[j] < hs.l[j - 2]) this.hfvgs.push({ dir: -1, top: hs.l[j - 2], bot: hs.h[j], t: b.t, state: 'open' });
      if (this.hfvgs.length > 20) this.hfvgs.shift();
    }
    for (const z of this.hfvgs) {
      if (z.state === 'inv') continue;
      if (z.dir > 0 ? b.c < z.bot : b.c > z.top) z.state = 'inv';
    }
    // the previous higher-timeframe candle's range is liquidity (CRT)
    this.addLevel(b.h, 1, 'htfH', b.t);
    this.addLevel(b.l, -1, 'htfL', b.t);
    // CRT on the close: this candle raided one side of the one before and closed back inside it
    if (j >= 1) {
      const c1 = { h: hs.h[j - 1], l: hs.l[j - 1], o: hs.o[j - 1], c: hs.c[j - 1], t: hs.t[j - 1] };
      const raidH = b.h > c1.h && b.c < c1.h && b.c > c1.l;
      const raidL = b.l < c1.l && b.c > c1.l && b.c < c1.h;
      // both sides raided (an outside candle) is no CRT
      this.crtClose = raidH !== raidL ? { dir: raidH ? -1 : 1, c1, c2: { h: b.h, l: b.l, o: b.o, c: b.c, t: b.t }, at: b.t + this.htfMs } : null;
    }
  }

  /** the higher-timeframe candle as the CRT range: the last closed one (C1) and the one in progress (C2) */
  get crt() {
    const hs = this.hs;
    const j = hs.c.length - 1;
    if (j < 0 || !this.hcur) return null;
    return { c1: { h: hs.h[j], l: hs.l[j], o: hs.o[j], c: hs.c[j], t: hs.t[j] }, c2: this.hcur };
  }

  closeBar() {
    const b = this.cur;
    if (!b) return false;
    this.cur = null;
    const s = this.s;
    push(s, b);
    const ps = this.ps;
    const pb = this.pcur && this.pcur.t === b.t ? this.pcur : null;
    ps.h.push(pb ? pb.h : NaN);
    ps.l.push(pb ? pb.l : NaN);
    ps.c.push(pb ? pb.c : NaN);
    this.step();
    return true;
  }

  /** everything that follows from a closed bar of the bots' timeframe */
  step() {
    const s = this.s;
    const i = s.c.length - 1;
    const o = s.o[i];
    const h = s.h[i];
    const l = s.l[i];
    const c = s.c[i];
    const ev = (this.ev = { i, t: s.t[i] + this.tfMs, sweeps: [], mss: null, bos: null, cisd: 0, fvg: null, ob: null, breaker: null, idmSwept: false, bpr: null, crt: this.crtClose ?? null });
    this.crtClose = null;
    const tr = i > 0 ? Math.max(h - l, Math.abs(h - s.c[i - 1]), Math.abs(l - s.c[i - 1])) : h - l;
    this.atr = Number.isFinite(this.atr) ? this.atr + (tr - this.atr) / 14 : tr;
    const atr = this.atr;

    // ----- liquidity: taken by this bar? a raid (wick through, close back) or a break (close through)
    for (const lv of this.levels) {
      if (lv.taken) continue;
      if (lv.side > 0 ? h > lv.px : l < lv.px) {
        lv.taken = true;
        const raid = lv.side > 0 ? c < lv.px : c > lv.px;
        const sw = { side: lv.side, px: lv.px, kind: lv.kind, eq: lv.eq, raid, ext: lv.side > 0 ? h : l, i, t: ev.t, smt: this.smtAt(lv, i) };
        ev.sweeps.push(sw);
        this.sweeps.push(sw);
      }
    }
    if (this.sweeps.length > 60) this.sweeps.splice(0, this.sweeps.length - 60);
    if (ev.sweeps.length) this.levels = this.levels.filter((lv) => !lv.taken);

    // ----- swings: external (k) and internal (1), confirmed only k bars after the turn
    this.swings(i, this.k, this.sh, this.sl, true);
    this.swings(i, 1, this.ish, this.isl, false);

    // ----- fair value gaps: born, touched, filled, inverted
    if (i >= 2) {
      const minSize = this.fvgMin * atr;
      if (l > s.h[i - 2] && l - s.h[i - 2] >= minSize) ev.fvg = this.addZone(this.fvgs, { dir: 1, top: l, bot: s.h[i - 2], i: i - 1, t: s.t[i - 1], body: Math.abs(s.c[i - 1] - s.o[i - 1]) / (atr || 1) });
      else if (h < s.l[i - 2] && s.l[i - 2] - h >= minSize) ev.fvg = this.addZone(this.fvgs, { dir: -1, top: s.l[i - 2], bot: h, i: i - 1, t: s.t[i - 1], body: Math.abs(s.c[i - 1] - s.o[i - 1]) / (atr || 1) });
    }
    // balanced price range: this gap overlaps an opposing one left in the last 24 bars
    if (ev.fvg) {
      const z = ev.fvg;
      const o2 = this.fvgs.filter((x) => x.dir === -z.dir && x !== z && x.i >= i - 24 && x.bot < z.top && x.top > z.bot).pop();
      if (o2) {
        const top = Math.min(o2.top, z.top);
        const bot = Math.max(o2.bot, z.bot);
        if (top > bot) {
          ev.bpr = { dir: z.dir, top, bot, ce: (top + bot) / 2, i, gapI: i - o2.i, oldI: o2.i };
          this.bprs.push(ev.bpr);
          if (this.bprs.length > KEEP_ZONES) this.bprs.shift();
        }
      }
    }
    for (const g of this.gaps) {
      if (g.filled) continue;
      if (l <= g.ce && h >= g.ce) g.ceHit = true;
      if (l <= g.bot && h >= g.top) g.filled = true;
    }
    for (const z of this.fvgs) {
      if (z.i >= i - 1) continue;
      if (z.state === 'inv') {
        if (z.idir > 0 ? l <= z.top : h >= z.bot) z.itouch = (z.itouch ?? 0) + 1;
        continue;
      }
      if (z.dir > 0) {
        if (l <= z.top) z.touch = (z.touch ?? 0) + 1;
        if (l <= z.ce) z.ceHit = true;
        if (c < z.bot) Object.assign(z, { state: 'inv', idir: -1, invI: i, invT: ev.t, invAfterSweep: this.recentSweep(1, i, 20) });
      } else {
        if (h >= z.bot) z.touch = (z.touch ?? 0) + 1;
        if (h >= z.ce) z.ceHit = true;
        if (c > z.top) Object.assign(z, { state: 'inv', idir: 1, invI: i, invT: ev.t, invAfterSweep: this.recentSweep(-1, i, 20) });
      }
    }

    // ----- structure: a close beyond the last internal swing — BOS with the trend, MSS against it
    const ih = this.ish[this.ish.length - 1];
    const il = this.isl[this.isl.length - 1];
    if (ih && !ih.broken && c > ih.px) {
      ih.broken = true;
      ev.mss = this.breakOf(1, ih, i);
    } else if (il && !il.broken && c < il.px) {
      il.broken = true;
      ev.mss = this.breakOf(-1, il, i);
    }
    // the external trend
    const xh = this.sh[this.sh.length - 1];
    const xl = this.sl[this.sl.length - 1];
    if (xh && !xh.bos && c > xh.px) {
      xh.bos = true;
      if (this.trend >= 0 || ev.mss) ev.bos = { dir: 1, px: xh.px, i };
      this.trend = 1;
      this.lastBos = { dir: 1, px: xh.px, i };
      this.idm = null;
    } else if (xl && !xl.bos && c < xl.px) {
      xl.bos = true;
      if (this.trend <= 0 || ev.mss) ev.bos = { dir: -1, px: xl.px, i };
      this.trend = -1;
      this.lastBos = { dir: -1, px: xl.px, i };
      this.idm = null;
    }
    // inducement (SMC): the first internal pullback after a break of structure; taking it is the inducement swept
    if (this.lastBos && !this.idm) {
      const want = this.lastBos.dir > 0 ? this.isl : this.ish;
      const p = want[want.length - 1];
      if (p && p.i > this.lastBos.i - 1) this.idm = { dir: this.lastBos.dir, px: p.px, i: p.i, swept: false };
    }
    if (this.idm && !this.idm.swept && (this.idm.dir > 0 ? l < this.idm.px : h > this.idm.px)) {
      this.idm.swept = true;
      this.idm.sweptI = i;
      ev.idmSwept = true;
    }

    // ----- order blocks and breakers: tapped, broken (an order block that fails becomes a breaker)
    for (const z of this.obs) {
      if (z.state === 'broken' || z.causedI >= i) continue;
      if (z.dir > 0) {
        if (l <= z.top) z.touch = (z.touch ?? 0) + 1;
        if (c < z.bot) {
          z.state = 'broken';
          ev.breaker = this.addZone(this.breakers, { dir: -1, top: z.top, bot: z.bot, i, t: ev.t, from: z, afterSweep: this.recentSweep(1, i, Math.max(10, i - z.i)) });
        }
      } else {
        if (h >= z.bot) z.touch = (z.touch ?? 0) + 1;
        if (c > z.top) {
          z.state = 'broken';
          ev.breaker = this.addZone(this.breakers, { dir: 1, top: z.top, bot: z.bot, i, t: ev.t, from: z, afterSweep: this.recentSweep(-1, i, Math.max(10, i - z.i)) });
        }
      }
    }
    if (i % 50 === 0) {
      this.obs = this.obs.filter((z) => z.state !== 'broken');
      this.breakers = this.breakers.filter((z) => z.state !== 'dead');
      this.fvgs = this.fvgs.filter((z) => z.state !== 'inv' || i - z.invI < 60);
    }
    for (const z of this.breakers) {
      if (z.i >= i || z.state === 'dead') continue;
      if (z.dir > 0 ? l <= z.top : h >= z.bot) z.touch = (z.touch ?? 0) + 1;
      if (z.dir > 0 ? c < z.bot : c > z.top) z.state = 'dead';
    }

    // ----- delivery: the runs of candles, and a close through the open of the run before (CISD)
    const bull = c > o;
    const bear = c < o;
    if (bear) {
      if (!this.bearRun || this.bearRun.endI !== i - 1) this.bearRun = { open: o, startI: i, endI: i, low: l, used: false };
      else {
        this.bearRun.endI = i;
        if (l < this.bearRun.low) this.bearRun.low = l;
      }
    }
    if (bull) {
      if (!this.bullRun || this.bullRun.endI !== i - 1) this.bullRun = { open: o, startI: i, endI: i, high: h, used: false };
      else {
        this.bullRun.endI = i;
        if (h > this.bullRun.high) this.bullRun.high = h;
      }
    }
    const br = this.bearRun;
    if (bull && br && !br.used && br.endI < i && i - br.endI <= 6 && c > br.open) {
      br.used = true;
      ev.cisd = 1;
      ev.cisdExt = br.low;
    }
    const ur = this.bullRun;
    if (bear && ur && !ur.used && ur.endI < i && i - ur.endI <= 6 && c < ur.open) {
      ur.used = true;
      ev.cisd = -1;
      ev.cisdExt = ur.high;
    }
  }

  /** swing highs and lows of strength k at bar i (the turn at i − k); external ones are liquidity */
  swings(i, k, highs, lows, external) {
    const s = this.s;
    if (i < 2 * k) return;
    const p = i - k;
    let isH = true;
    let isL = true;
    for (let x = p - k; x <= p + k; x++) {
      if (x === p) continue;
      if (s.h[x] >= s.h[p]) isH = false;
      if (s.l[x] <= s.l[p]) isL = false;
    }
    const tol = this.eqTol * (this.atr || 0);
    if (isH) {
      const sw = { px: s.h[p], i: p, t: s.t[p] };
      highs.push(sw);
      if (external) {
        // equal highs: a second swing high level with an untaken one — a cleaner pool of buy stops
        const eq = this.levels.find((lv) => !lv.taken && lv.side > 0 && lv.kind === 'swingH' && Math.abs(lv.px - sw.px) <= tol);
        if (eq) eq.eq = true;
        this.addLevel(sw.px, 1, 'swingH', s.t[p]);
        if (eq) this.levels[this.levels.length - 1].eq = true;
      }
    }
    if (isL) {
      const sw = { px: s.l[p], i: p, t: s.t[p] };
      lows.push(sw);
      if (external) {
        const eq = this.levels.find((lv) => !lv.taken && lv.side < 0 && lv.kind === 'swingL' && Math.abs(lv.px - sw.px) <= tol);
        if (eq) eq.eq = true;
        this.addLevel(sw.px, -1, 'swingL', s.t[p]);
        if (eq) this.levels[this.levels.length - 1].eq = true;
      }
    }
    if (highs.length > 40) highs.shift();
    if (lows.length > 40) lows.shift();
  }

  /** a break of an internal swing at bar i: its leg, its displacement, its gap, the sweep before it, the order block */
  breakOf(dir, sw, i) {
    const s = this.s;
    // the leg: from the extreme since the swing that was broken
    let oi = sw.i;
    for (let x = sw.i; x <= i; x++) if (dir > 0 ? s.l[x] < s.l[oi] : s.h[x] > s.h[oi]) oi = x;
    const origin = dir > 0 ? s.l[oi] : s.h[oi];
    let maxBody = 0;
    for (let x = oi; x <= i; x++) maxBody = Math.max(maxBody, Math.abs(s.c[x] - s.o[x]));
    const fvg = this.fvgs.filter((z) => z.dir === dir && z.i >= oi && z.i <= i && z.state !== 'inv').pop() ?? null;
    const displaced = maxBody >= this.dispK * (this.atr || Infinity) || !!fvg;
    // was liquidity on the other side taken just before (a shift, not a continuation)?
    const sweep = this.sweeps.filter((x) => x.side === -dir && x.i >= Math.max(0, oi - 3) && x.i <= i).pop() ?? null;
    const against = this.trend === -dir;
    // the order block: the last opposing candle at or before the leg's origin
    let ob = null;
    if (displaced) {
      for (let x = oi; x >= Math.max(0, oi - 5); x--) {
        const opp = dir > 0 ? s.c[x] < s.o[x] : s.c[x] > s.o[x];
        if (opp) {
          ob = this.addZone(this.obs, { dir, top: s.h[x], bot: s.l[x], mt: (s.o[x] + s.c[x]) / 2, i: x, causedI: i, t: s.t[x], fvg: !!fvg, afterSweep: !!sweep, state: 'open' });
          break;
        }
      }
    }
    return { dir, px: sw.px, i, origin, originI: oi, displaced, fvg, sweep, against, ob };
  }

  addZone(list, z) {
    if (z.top <= z.bot) return null;
    z.ce = (z.top + z.bot) / 2;
    z.state ??= 'open';
    list.push(z);
    if (list.length > KEEP_ZONES) list.splice(0, list.length - KEEP_ZONES);
    return z;
  }

  /** a sweep of liquidity on `side` (+1 highs, −1 lows) within the last n bars */
  recentSweep(side, i, n) {
    for (let x = this.sweeps.length - 1; x >= 0; x--) {
      const sw = this.sweeps[x];
      if (sw.i < i - n) break;
      if (sw.side === side) return sw;
    }
    return null;
  }

  /**
   * SMT at a sweep: the correlated market failed to take its own matching level. Compared with the
   * correlated market's extreme around the time the level was made.
   */
  smtAt(lv, i) {
    // only swing levels have a time the correlated market can be compared at
    if (!lv.kind.startsWith('swing')) return null;
    const ps = this.ps;
    if (!ps.h.length || !Number.isFinite(ps.h[i])) return null;
    const s = this.s;
    // the bar the level was made on
    let ref = -1;
    for (let x = i - 1; x >= Math.max(0, i - 400); x--)
      if (s.t[x] <= lv.t) {
        ref = x;
        break;
      }
    if (ref < 0 || i - ref < 2) return null;
    let pRef = lv.side > 0 ? -Infinity : Infinity;
    for (let x = Math.max(0, ref - 2); x <= Math.min(i - 1, ref + 2); x++) {
      const v = lv.side > 0 ? ps.h[x] : ps.l[x];
      if (Number.isFinite(v)) pRef = lv.side > 0 ? Math.max(pRef, v) : Math.min(pRef, v);
    }
    let pNow = lv.side > 0 ? -Infinity : Infinity;
    for (let x = Math.min(i, ref + 3); x <= i; x++) {
      const v = lv.side > 0 ? ps.h[x] : ps.l[x];
      if (Number.isFinite(v)) pNow = lv.side > 0 ? Math.max(pNow, v) : Math.min(pNow, v);
    }
    if (!Number.isFinite(pRef) || !Number.isFinite(pNow)) return null;
    return lv.side > 0 ? pNow < pRef : pNow > pRef;
  }

  // ----- what the bots read

  /** premium (> 0.5) or discount (< 0.5) of the dealing range between the last external swings */
  pd(px = this.price) {
    const hi = this.sh[this.sh.length - 1];
    const lo = this.sl[this.sl.length - 1];
    if (!hi || !lo || hi.px <= lo.px) return 0.5;
    return (px - lo.px) / (hi.px - lo.px);
  }

  /** the dealing range */
  range() {
    const hi = this.sh[this.sh.length - 1];
    const lo = this.sl[this.sl.length - 1];
    return hi && lo && hi.px > lo.px ? { hi: hi.px, lo: lo.px } : null;
  }

  /**
   * The bias a bot can ask for: 'htf' the higher timeframe's structure; 'day' the daily bias from the
   * previous day's close against the day before (closed above its high: up; below its low: down;
   * inside: toward the side it closed on); 'open' the side of the midnight open (ICT: buy below it on a
   * bullish day — here, the direction the day is delivering from it); 'pd' discount → long, premium → short.
   */
  bias(kind) {
    switch (kind) {
      case 'htf':
        return this.htfTrend;
      case 'day': {
        const a = this.prevDay;
        const b = this.prevPrevDay;
        if (!a || !b) return 0;
        if (a.c > b.h) return 1;
        if (a.c < b.l) return -1;
        return a.c > (b.h + b.l) / 2 ? 1 : -1;
      }
      case 'open':
        return Number.isFinite(this.midnightOpen) ? (this.price > this.midnightOpen ? 1 : -1) : 0;
      case 'trend':
        return this.trend;
      case 'toTrend':
      case 'toDisc': {
        // Daye's stacked true opens (month, week, day, session): most of them below price is a bullish
        // stack; 'toDisc' buys the other way, from below them (discount)
        let up = 0;
        let n = 0;
        for (const id of ['month', 'week', 'day', 'sess']) {
          const to = this.cyc[id].to;
          if (!Number.isFinite(to)) continue;
          n++;
          if (this.price > to) up++;
        }
        if (n < 3) return 0;
        const side = up * 4 >= n * 3 ? 1 : (n - up) * 4 >= n * 3 ? -1 : 0;
        return kind === 'toTrend' ? side : -side;
      }
      case 'moDisc':
        // ICT: on a bullish day buy below the midnight open, on a bearish one sell above it
        return Number.isFinite(this.midnightOpen) ? (this.price < this.midnightOpen ? 1 : -1) : 0;
      case 'pd': {
        const x = this.pd();
        return x < 0.5 ? 1 : x > 0.5 ? -1 : 0;
      }
      default:
        return 0;
    }
  }

  /**
   * The nearest untaken liquidity beyond `from` in direction `dir` (+1 above for longs' targets,
   * −1 below), at least `min` away. The higher-quality pools first among equals: equal highs/lows,
   * previous day/week, session ranges.
   */
  liquidity(dir, from, min = 0) {
    let best = null;
    for (const lv of this.levels) {
      if (lv.taken || lv.side !== dir) continue;
      const d = (lv.px - from) * dir;
      if (d < min) continue;
      if (!best || d < (best.px - from) * dir) best = lv;
    }
    return best;
  }

  inKz(id) {
    return inKillzone(this.ev?.t ?? this.lastT, id);
  }
  inSB() {
    return inSilverBullet((this.ev?.t ?? this.lastT) - 1);
  }
  inMacro(set) {
    return inMacro((this.ev?.t ?? this.lastT) - 1, set);
  }
  get nyMin() {
    return ny(this.ev?.t ?? this.lastT).min;
  }
}

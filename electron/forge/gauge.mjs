// The momentum gauge: six independent signs that a move has turned, read on every closed minute of a coin
// against a long and against a short. The position manager (sim.mjs turnOf) closes a trade in profit only
// when enough of them agree; one or two are noise and the trade runs on.
//
//   momentum   the 10-minute average has crossed the 30-minute one, against the trade
//   push       the last 30 minutes moved against it by more than 0.7 of what is usual for the coin
//   structure  the close broke the last half hour's low (a long) or high (a short)
//   flow       the volume of the last 30 minutes closed on the other side of its candles
//   bias       price is on the wrong side of its 4-hour volume-weighted average
//   leader     the correlated coin (ETH for BTC, BTC for the others) is turning the same way
//
// The same function serves the backtest (whole histories, kept per data set) and the live minutes.
export const SIGNS = ['momentum', 'push', 'structure', 'flow', 'bias', 'leader'];
/** how many signs a mask holds */
export const COUNT = Uint8Array.from({ length: 64 }, (_, m) => SIGNS.reduce((a, _s, k) => a + ((m >> k) & 1), 0));
export const signNames = (mask) => SIGNS.filter((_, k) => (mask >> k) & 1);
/** minutes of history a reading needs */
export const GAUGE_WARM = 300;

/**
 * @param d { h, l, c, v?, pc? } columns of consecutive 1-minute candles (pc: the correlated coin's close)
 * @returns { L, S } a mask per minute: the signs against a long, and against a short
 */
export function readGauge(d) {
  const { h, l, c, v, pc } = d;
  const n = c.length;
  const L = new Uint8Array(n);
  const S = new Uint8Array(n);
  if (n <= GAUGE_WARM) return { L, S };
  const sums = (f) => {
    const a = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) a[i + 1] = a[i] + (f(i) || 0);
    return a;
  };
  const sq = (a) => (i) => (i && a[i] > 0 && a[i - 1] > 0 ? Math.log(a[i] / a[i - 1]) ** 2 : 0);
  const R2 = sums(sq(c));
  const Q2 = pc ? sums(sq(pc)) : null;
  const V = v ? sums((i) => v[i]) : null;
  const F = v ? sums((i) => (h[i] > l[i] ? ((2 * c[i] - h[i] - l[i]) / (h[i] - l[i])) * v[i] : 0)) : null;
  const PV = v ? sums((i) => c[i] * v[i]) : null;
  let fast = c[0];
  let slow = c[0];
  for (let i = 0; i < n; i++) {
    fast += (2 / 11) * (c[i] - fast);
    slow += (2 / 31) * (c[i] - slow);
    if (i < GAUGE_WARM) continue;
    const sd = Math.sqrt((R2[i + 1] - R2[i - 239]) / 240) + 1e-9;
    const push = Math.log(c[i] / c[i - 30]) / (sd * Math.sqrt(30));
    let lo = Infinity;
    let hi = -Infinity;
    for (let q = i - 30; q < i; q++) {
      if (l[q] < lo) lo = l[q];
      if (h[q] > hi) hi = h[q];
    }
    const v30 = V ? V[i + 1] - V[i - 29] : 0;
    const flow = v30 > 0 ? (F[i + 1] - F[i - 29]) / v30 : 0;
    const v240 = V ? V[i + 1] - V[i - 239] : 0;
    const mean = v240 > 0 ? (PV[i + 1] - PV[i - 239]) / v240 : c[i];
    const lead = pc && pc[i] > 0 && pc[i - 15] > 0 ? Math.log(pc[i] / pc[i - 15]) / ((Math.sqrt((Q2[i + 1] - Q2[i - 239]) / 240) + 1e-9) * Math.sqrt(15)) : 0;
    L[i] = (fast < slow ? 1 : 0) | (push <= -0.7 ? 2 : 0) | (c[i] < lo ? 4 : 0) | (flow <= -0.12 ? 8 : 0) | (c[i] < mean ? 16 : 0) | (lead <= -0.5 ? 32 : 0);
    S[i] = (fast > slow ? 1 : 0) | (push >= 0.7 ? 2 : 0) | (c[i] > hi ? 4 : 0) | (flow >= 0.12 ? 8 : 0) | (c[i] > mean ? 16 : 0) | (lead >= 0.5 ? 32 : 0);
  }
  return { L, S };
}

const kept = new WeakMap();
/** a history's gauge, worked out once */
export function gaugeOf(data) {
  let g = kept.get(data);
  if (!g) kept.set(data, (g = readGauge(data)));
  return g;
}
/** the history was written over in place (the final check's shuffled copies): read it again */
export const forgetGauge = (data) => kept.delete(data);

/** the newest minute's reading: { L, S } masks, or null with too little history. rows: [{ h, l, c, v, pc }] */
export function gaugeNow(rows) {
  const n = rows.length;
  if (n <= GAUGE_WARM) return null;
  const col = (k) => Float64Array.from(rows, (r) => r[k] ?? NaN);
  const g = readGauge({ h: col('h'), l: col('l'), c: col('c'), v: Float64Array.from(rows, (r) => r.v || 0), pc: col('pc') });
  return { L: g.L[n - 1], S: g.S[n - 1] };
}

/**
 * What turns were really worth, from the desk's own trades: each time the gauge says a trade has turned,
 * the result at that minute is compared with what holding on made. Kept per style and number of signs; a kind
 * of turn is believed until the record shows, clearly, that holding through it pays better.
 */
export const TURN_LOG = { min: 40, t: 2, fade: 0.99 };
export class TurnLog {
  constructor(saved = null) {
    this.rows = saved && typeof saved === 'object' ? saved : {};
  }
  add(style, signs, closed, held) {
    if (!Number.isFinite(closed) || !Number.isFinite(held)) return;
    const k = `${style}|${signs}`;
    const x = (this.rows[k] ??= { n: 0, d: 0, dd: 0 });
    const d = held - closed;
    x.n = x.n * TURN_LOG.fade + 1;
    x.d = x.d * TURN_LOG.fade + d;
    x.dd = x.dd * TURN_LOG.fade + d * d;
  }
  /** is a turn with this many signs worth acting on? */
  verified(style, signs) {
    const x = this.rows[`${style}|${signs}`];
    return !(x && x.n >= TURN_LOG.min && x.dd > 0 && x.d / Math.sqrt(x.dd) >= TURN_LOG.t);
  }
  /** for the desk: turns seen, and the R kept by closing on them rather than holding */
  summary() {
    const v = Object.values(this.rows);
    return { n: Math.round(v.reduce((a, x) => a + x.n, 0)), savedR: +(-v.reduce((a, x) => a + x.d, 0)).toFixed(2) };
  }
}

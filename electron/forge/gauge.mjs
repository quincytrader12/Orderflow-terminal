// What the move itself says about an open trade, read on every closed minute of a coin, against a long and
// against a short. The position manager (sim.mjs PM) banks a profit or cuts a loser on these, never on one
// candle that looks big:
//
//   day    price is on the wrong side of the day's volume-weighted average (the last 1440 minutes)
//   push   the last four hours moved against the trade by more than is usual for the coin (1 sigma)
//   tired  price has slipped clearly behind its own 4-hour volume-weighted average (0.3 sigma)
//
// A trade whose `day` and `push` are both against it has lost the move it was taken for: over 1.1 million minutes of
// open trades, holding on from there was worth nothing, while a trade that had just run hard, or on heavy volume,
// was still worth holding. The same function serves the backtest (whole histories, kept per data set) and the
// live minutes.
export const SIGNS = ['day', 'push', 'tired'];
export const DAY_BIT = 1;
export const PUSH_BIT = 2;
export const TIRED_BIT = 4;
/** the move the trade was taken for is over */
export const GONE = DAY_BIT | PUSH_BIT;
export const signNames = (mask) => SIGNS.filter((_, k) => (mask >> k) & 1);
/** minutes of history a reading needs */
export const GAUGE_WARM = 1500;

/**
 * @param d { c, v? } columns of consecutive 1-minute candles
 * @returns { L, S } a mask per minute: the signs against a long, and against a short
 */
export function readGauge({ c, v }) {
  const n = c.length;
  const L = new Uint8Array(n);
  const S = new Uint8Array(n);
  if (n <= GAUGE_WARM) return { L, S };
  const R2 = new Float64Array(n + 1);
  const V = new Float64Array(n + 1);
  const PV = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const r = i && c[i] > 0 && c[i - 1] > 0 ? Math.log(c[i] / c[i - 1]) : 0;
    const q = v?.[i] || 0;
    R2[i + 1] = R2[i] + r * r;
    V[i + 1] = V[i] + q;
    PV[i + 1] = PV[i] + (q ? q * c[i] : 0);
  }
  for (let i = GAUGE_WARM; i < n; i++) {
    const sd4h = (Math.sqrt((R2[i + 1] - R2[i - 1439]) / 1440) + 1e-9) * Math.sqrt(240);
    const vd = V[i + 1] - V[i - 1439];
    const vh = V[i + 1] - V[i - 239];
    const day = vd > 0 ? Math.log((c[i] * vd) / (PV[i + 1] - PV[i - 1439])) : 0;
    const four = vh > 0 ? Math.log((c[i] * vh) / (PV[i + 1] - PV[i - 239])) / sd4h : 0;
    const push = Math.log(c[i] / c[i - 240]) / sd4h;
    L[i] = (day < 0 ? DAY_BIT : 0) | (push < -1 ? PUSH_BIT : 0) | (four < -0.3 ? TIRED_BIT : 0);
    S[i] = (day > 0 ? DAY_BIT : 0) | (push > 1 ? PUSH_BIT : 0) | (four > 0.3 ? TIRED_BIT : 0);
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

/** the newest minute's reading: { L, S } masks, or null with too little history. rows: [{ c, v }] */
export function gaugeNow(rows) {
  const n = rows.length;
  if (n <= GAUGE_WARM) return null;
  const g = readGauge({ c: Float64Array.from(rows, (r) => r.c), v: Float64Array.from(rows, (r) => r.v || 0) });
  return { L: g.L[n - 1], S: g.S[n - 1] };
}

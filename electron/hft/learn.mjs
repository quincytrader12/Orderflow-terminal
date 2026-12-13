// The learned-model family: a logistic regression on every reading the desk keeps of the order book
// and the trade flow (Kercheval & Zhang 2015; Zhang, Zohren & Roberts 2019 show such readings predict
// the next short move out of sample). It is fitted on the first 70 % of the recorded tape only — the
// breeder's training part — so the unseen 30 % stays a fair test, and the model then has to pass the
// same gauntlet as every hand-written strategy: worse fills, random bots, nudged settings, the
// deflated Sharpe.
//
// Small on purpose: at most LEARN.maxN samples of LEARN.F readings (a few MB while fitting), a few
// dozen numbers kept per model, and one pass of the tape (no order book is kept) refitted at most
// every LEARN.refitMs as the tape grows.
import { TickState } from './state.mjs';
import { BOOK, Cursor, LEAD, TRADE } from './tape.mjs';

export const LEARN = {
  /** the horizons the model predicts: 1 s, 3 s, 10 s */
  hz: [1000, 3000, 10_000],
  hzWord: ['1 s', '3 s', '10 s'],
  maxN: 60_000,
  minN: 1500,
  every: 250,
  iters: 160,
  lr: 0.5,
  l2: 1e-3,
  clip: 6,
  /** a big move: at least this share of the moves are smaller … */
  bigQ: 0.8,
  /** … and at least this many bps */
  minBigBps: 4,
  /** at least this many big moves each way to fit on */
  minBig: 60,
  refitMs: 30 * 60_000,
  gapMs: 10_000,
};

export const FEAT_NAMES = [
  'queue at the best',
  'queue five deep',
  'microprice',
  'spread',
  'OFI 1 s',
  'OFI 3 s',
  'OFI 10 s',
  'trade flow 1 s',
  'trade flow 3 s',
  'burst',
  'toxicity (VPIN)',
  'move 1 s',
  'move 5 s',
  'move 30 s',
  'volatility',
  'place in the 15 s range',
  'leader move 0.5 s',
  'gap to the leader',
];
LEARN.F = FEAT_NAMES.length;

const fin = (x, d = 0) => (Number.isFinite(x) ? x : d);

/** the readings, into `out` (a Float64Array of LEARN.F) */
export function features(s, t, out) {
  const r = s.rangeBps(15_000, t);
  out[0] = fin(s.imb1);
  out[1] = fin(s.imb5);
  out[2] = fin(s.microBps);
  out[3] = fin(s.spreadBps);
  out[4] = fin(s.ofiZ(0, t));
  out[5] = fin(s.ofiZ(1, t));
  out[6] = fin(s.ofiZ(2, t));
  out[7] = fin(s.flowImb(0));
  out[8] = fin(s.flowImb(1));
  out[9] = Math.min(10, fin(s.burst(t)));
  out[10] = fin(s.vpin, 0.5);
  out[11] = fin(s.retBps(1000, t));
  out[12] = fin(s.retBps(5000, t));
  out[13] = fin(s.retBps(30_000, t));
  out[14] = fin(s.sigmaBps);
  // −1 at the low of the range, +1 at the high
  out[15] = r ? (r[1] - r[0]) / (r[0] + r[1] + 1e-9) : 0;
  out[16] = fin(s.leadRetBps(500, t));
  out[17] = fin(s.gapBps);
  return out;
}

const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/** the readings standardised as the model saw them in training */
function zOf(s, m, t) {
  if (s._lfT !== t) {
    s._lfT = t;
    s._lf = features(s, t, s._lf ?? new Float64Array(LEARN.F));
    s._lz = null;
  }
  // kept for the moment per model: many strategies on the same model ask
  if (s._lzM === m && s._lz) return s._lz;
  const z = (s._lzBuf ??= new Float64Array(LEARN.F));
  for (let i = 0; i < LEARN.F; i++) {
    const sd = m.sd[i];
    z[i] = sd > 0 ? Math.max(-LEARN.clip, Math.min(LEARN.clip, (s._lf[i] - m.mu[i]) / sd)) : 0;
  }
  s._lzM = m;
  s._lz = z;
  return z;
}
const score = (side, z) => {
  let v = side.b;
  for (let i = 0; i < side.w.length; i++) v += side.w[i] * z[i];
  return sigmoid(v);
};

/** the model's chances of a big move up and a big move down over its horizon: [up, down] */
export function chances(s, m, t) {
  const z = zOf(s, m, t);
  return [score(m.up, z), score(m.dn, z)];
}

/** +1, −1 or 0: in when the chance of a big move one way reaches `th` (and beats the other way) */
export function learnWish(s, m, th, t) {
  if (!m?.up || !(s.bid > 0)) return 0;
  const [u, d] = chances(s, m, t);
  return u >= th && u > d ? 1 : d >= th && d > u ? -1 : 0;
}

/**
 * The readings and the mid, sampled from the tape up to `to` (the training part), at most LEARN.maxN.
 * `seg` numbers the stretches between pauses: a label never reaches across one.
 */
export function sampleTape(tape, to, coveredMs) {
  const F = LEARN.F;
  const every = Math.max(LEARN.every, Math.ceil(coveredMs / LEARN.maxN));
  const cap = Math.min(LEARN.maxN, Math.ceil(coveredMs / every) + 64);
  const X = new Float32Array(cap * F);
  const T = new Float64Array(cap);
  const M = new Float64Array(cap);
  const S = new Int32Array(cap);
  const row = new Float64Array(F);
  let n = 0;
  let seg = 0;
  let st = new TickState();
  let last = -Infinity;
  let at = -Infinity;
  outer: for (const d of tape.days) {
    const cur = new Cursor(d.buf, d.start, null);
    while (cur.next()) {
      const t = cur.t;
      if (t >= to) break outer;
      if (t - last > LEARN.gapMs && last > -Infinity) {
        st = new TickState();
        seg++;
      }
      if (t > last) last = t;
      if (cur.kind === TRADE) st.onTrade(t, cur.a, cur.b, cur.c);
      else if (cur.kind === LEAD) st.onLead(t, cur.a, cur.b);
      else if (cur.kind === BOOK) {
        st.onBook(t, cur.a, cur.b, cur.c, cur.d, cur.e, cur.f);
        if (t - at < every || !(st.bid > 0)) continue;
        at = t;
        features(st, t, row);
        X.set(row, n * F);
        T[n] = t;
        M[n] = st.mid;
        S[n] = seg;
        if (++n >= cap) break outer;
      }
    }
  }
  return { n, X, T, M, S };
}

/** one logistic regression by gradient descent on standardised rows (Z: m × F) and 0/1 labels */
function logit(Z, ys, m, F) {
  const w = new Float64Array(F);
  let b = 0;
  const g = new Float64Array(F);
  for (let it = 0; it < LEARN.iters; it++) {
    g.fill(0);
    let gb = 0;
    for (let r = 0; r < m; r++) {
      let z = b;
      for (let k = 0; k < F; k++) z += w[k] * Z[r * F + k];
      const e = sigmoid(z) - ys[r];
      gb += e;
      for (let k = 0; k < F; k++) g[k] += e * Z[r * F + k];
    }
    b -= (LEARN.lr * gb) / m;
    for (let k = 0; k < F; k++) w[k] -= LEARN.lr * (g[k] / m + LEARN.l2 * w[k]);
  }
  // how often a big move really came when the model was most sure (its top 2 % of scores)
  const sc = new Float64Array(m);
  for (let r = 0; r < m; r++) {
    let z = b;
    for (let k = 0; k < F; k++) z += w[k] * Z[r * F + k];
    sc[r] = z;
  }
  const order = Array.from({ length: m }, (_, r) => r).sort((x, y) => sc[y] - sc[x]);
  const top = Math.max(1, Math.floor(m * 0.02));
  let hit = 0;
  for (let q = 0; q < top; q++) hit += ys[order[q]];
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  return { w: [...w].map(r6), b: r6(b), hit: Math.round((hit / top) * 1000) / 1000 };
}

/**
 * Two logistic regressions per horizon on the sampled readings: the chance of a big move up, and of a
 * big move down, over the horizon — big meaning at least LEARN.bigQ of the moves and at least
 * LEARN.minBigBps (a move too small to pay the fees is no reason to trade).
 */
export function fitModels(smp, { now = Date.now() } = {}) {
  const { n, X, T, M, S } = smp;
  const F = LEARN.F;
  if (n < LEARN.minN) return null;
  // standardise once, on every sample
  const mu = new Float64Array(F);
  const sd = new Float64Array(F);
  for (let i = 0; i < n; i++) for (let k = 0; k < F; k++) mu[k] += X[i * F + k];
  for (let k = 0; k < F; k++) mu[k] /= n;
  for (let i = 0; i < n; i++)
    for (let k = 0; k < F; k++) {
      const d = X[i * F + k] - mu[k];
      sd[k] += d * d;
    }
  for (let k = 0; k < F; k++) sd[k] = Math.sqrt(sd[k] / n);
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  const models = [];
  for (let h = 0; h < LEARN.hz.length; h++) {
    const H = LEARN.hz[h];
    // the move over the horizon for every sample that has one in its own stretch
    const idx = [];
    const ret = [];
    let j = 0;
    for (let i = 0; i < n; i++) {
      if (j < i) j = i;
      while (j < n && T[j] < T[i] + H) j++;
      if (j >= n) break;
      if (S[j] !== S[i] || T[j] - T[i] > H + 2000) continue;
      idx.push(i);
      ret.push(((M[j] - M[i]) / M[i]) * 1e4);
    }
    const m = idx.length;
    if (m < LEARN.minN / 2) {
      models.push(null);
      continue;
    }
    const mag = ret.map(Math.abs).sort((a, b) => a - b);
    const big = Math.max(LEARN.minBigBps, mag[Math.floor(mag.length * LEARN.bigQ)] ?? 0);
    const Z = new Float32Array(m * F);
    for (let r = 0; r < m; r++)
      for (let k = 0; k < F; k++) Z[r * F + k] = sd[k] > 0 ? Math.max(-LEARN.clip, Math.min(LEARN.clip, (X[idx[r] * F + k] - mu[k]) / sd[k])) : 0;
    const yu = new Uint8Array(m);
    const yd = new Uint8Array(m);
    let nu = 0;
    let nd = 0;
    for (let r = 0; r < m; r++) {
      if (ret[r] >= big) nu += yu[r] = 1;
      if (ret[r] <= -big) nd += yd[r] = 1;
    }
    if (nu < LEARN.minBig || nd < LEARN.minBig) {
      models.push(null);
      continue;
    }
    const up = logit(Z, yu, m, F);
    const dn = logit(Z, yd, m, F);
    models.push({ hz: h, big: r6(big), mu: [...mu].map(r6), sd: [...sd].map(r6), up, dn, n: m, base: Math.round(((nu + nd) / (2 * m)) * 1000) / 1000, hit: Math.round(((up.hit + dn.hit) / 2) * 1000) / 1000, at: now });
  }
  return models;
}

/** the reading the model leans on most (for its description) */
export function topFeature(m) {
  if (!m?.up?.w?.length) return null;
  const v = (k) => Math.abs(m.up.w[k]) + Math.abs(m.dn.w[k]);
  let best = 0;
  for (let k = 1; k < m.up.w.length; k++) if (v(k) > v(best)) best = k;
  return FEAT_NAMES[best];
}

/**
 * The models for this tape's training part, kept in the breeder's state for the coin and refitted
 * once the tape has grown by LEARN.refitMs (or its training part has moved).
 */
export function modelsFor(tape, state, cov, splitT, now = Date.now()) {
  const old = state.learn;
  if (old && old.models && Math.abs(splitT - old.splitT) < LEARN.refitMs) return old.models;
  const smp = sampleTape(tape, splitT, cov.between(cov.from, splitT));
  const models = fitModels(smp, { now });
  state.learn = { splitT, models, n: smp.n, at: now };
  return models;
}

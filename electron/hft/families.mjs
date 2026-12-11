// The HFT desk's strategy families: what each reads on the tick, when it wants in, and when it
// wants out early. A strategy is a family plus its settings; the breeder searches the settings,
// the simulator (runner.mjs) trades them with honest latency, fees and queue position.
//
// Every family returns a wish on each event: +1 buy, −1 sell, 0 nothing. Entry style (take the
// price, or rest at the best price for a maker fill), the profit target, the stop, the holding time,
// a cool-down and the widest spread it will trade are shared settings (COMMON).

/** settings every family has: [low, high, step] */
export const COMMON = {
  /** profit target, bps */
  tp: [1, 30, 0.5],
  /** stop, bps */
  sl: [1, 30, 0.5],
  /** longest hold, seconds */
  hold: [2, 180, 1],
  /** wait after a trade before the next, seconds */
  cool: [0, 30, 1],
  /** trades only while the spread is this narrow, bps */
  maxSpread: [0.5, 6, 0.25],
  /** 1: enter with a resting order at the best price (maker fee, may not fill); 0: take the price */
  maker: [0, 1, 1],
  /** 1: the profit target rests as a limit order (maker fee on the way out) */
  tpMaker: [0, 1, 1],
  /** a resting entry waits this long for its fill, seconds */
  ttl: [1, 10, 1],
  /** 1: an opposite wish closes the trade */
  flip: [0, 1, 1],
};

/**
 * The edge finder's own candle strategies as a direction filter ("bias"): the HFT trade is taken only
 * in the direction the candle strategy points to now — on 1-minute candles (scalping) or 15-minute
 * candles (intraday) built from the same tape. 0 is no filter.
 */
export const BIASES = ['none', 'emapull@1m', 'vwapband@1m', 'donchian@1m', 'macd@1m', 'emapull@15m', 'vwapband@15m', 'donchian@15m', 'macd@15m'];

const sgn = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
const HL_WORD = ['1 s', '3 s', '10 s', '30 s'];
const LAG_MS = [250, 500, 1000, 2000];

export const FAMILIES = {
  ofi: {
    name: 'Order-flow imbalance',
    short: 'OFI',
    papers: ['cks14'],
    plain: 'When the size arriving at the best bid outruns the size arriving at the best ask (or the reverse), the mid moves that way in the next seconds. Trade it the moment the imbalance is unusual.',
    space: { h: [0, 3, 1], k: [1.2, 4, 0.1], micro: [0, 1, 1] },
    wish: (s, p, t) => {
      const z = s.ofiZ(p.h, t);
      if (Math.abs(z) < p.k) return 0;
      const d = sgn(z);
      return p.micro && s.microBps * d <= 0 ? 0 : d;
    },
    rule: (p) => `order-flow imbalance over ${HL_WORD[p.h]} beyond ${p.k.toFixed(1)}σ${p.micro ? ', with the microprice leaning the same way' : ''}`,
  },
  qimb: {
    name: 'Queue imbalance + microprice',
    short: 'Queue',
    papers: ['gb16', 'st18'],
    plain: 'A heavy queue on one side of the best prices and a microprice leaning toward the thin side say the next tick goes that way. First in line, first filled.',
    space: { th: [0.2, 0.95, 0.05], deep: [0, 1, 1], mic: [0, 0.9, 0.1] },
    wish: (s, p) => {
      const q = s.imb1;
      if (Math.abs(q) < p.th) return 0;
      const d = sgn(q);
      if (p.deep && s.imb5 * d < 0.1) return 0;
      // the microprice must lean at least this share of half the spread
      return s.microBps * d >= (p.mic * s.spreadBps) / 2 ? d : 0;
    },
    rule: (p) => `best-price queue imbalance beyond ${(p.th * 100).toFixed(0)} %${p.deep ? ' (and the 5 best levels agree)' : ''}, microprice leaning ≥ ${(p.mic * 100).toFixed(0)} % of half the spread`,
  },
  leadlag: {
    name: 'Lead–lag (see it first)',
    short: 'Lead',
    papers: ['bcs15', 'ms20', 'hb95'],
    lead: true,
    plain: 'Binance moves first; Hyperliquid follows a moment later. When the leader has moved and our market has not caught up, trade our market toward the leader — and get out once it has caught up.',
    space: { g: [0.4, 8, 0.1], lag: [0, 3, 1], r: [0.3, 8, 0.1], close: [0, 0.8, 0.1] },
    wish: (s, p, t) => {
      if (s.leadAge(t) > 1500) return 0;
      const gap = s.gapBps;
      if (Math.abs(gap) < p.g) return 0;
      const d = sgn(gap);
      return s.leadRetBps(LAG_MS[p.lag], t) * d >= p.r ? d : 0;
    },
    out: (s, p, dir) => s.gapBps * dir <= p.close * p.g,
    rule: (p) => `the leader (Binance) ${p.g.toFixed(1)} bps away from us beyond the usual basis, after it moved ≥ ${p.r.toFixed(1)} bps in ${LAG_MS[p.lag]} ms; out once the gap is under ${(p.close * 100).toFixed(0)} % of that`,
  },
  pairs: {
    name: 'Pair with bitcoin (trade the gap)',
    short: 'Pair',
    papers: ['al10', 'ggr06'],
    bench: true,
    plain: 'The coin and bitcoin drift apart, then snap back. When the coin has run too far from bitcoin (net of their usual β), trade it back toward bitcoin.',
    space: { zIn: [1.5, 4, 0.1], zOut: [0, 1.2, 0.1] },
    wish: (s, p) => {
      const z = s.pairZ;
      return Math.abs(z) >= p.zIn ? -sgn(z) : 0;
    },
    out: (s, p) => Math.abs(s.pairZ) <= p.zOut,
    rule: (p) => `the coin's drift from bitcoin beyond ${p.zIn.toFixed(1)}σ (β-hedged residual), back in toward it; out under ${p.zOut.toFixed(1)}σ`,
  },
  burst: {
    name: 'Burst momentum',
    short: 'Burst',
    papers: ['bmm15'],
    plain: 'Trades come in clusters: a sudden burst of one-sided aggression tends to carry on for a few seconds. Ride it, briefly.',
    space: { b: [1.5, 8, 0.1], f: [0.3, 0.95, 0.05], h: [0, 1, 1] },
    wish: (s, p, t) => {
      if (s.burst(t) < p.b) return 0;
      const f = s.flowImb(p.h);
      return Math.abs(f) >= p.f ? sgn(f) : 0;
    },
    rule: (p) => `trades arriving ${p.b.toFixed(1)}× their usual pace, ${(p.f * 100).toFixed(0)} % one-sided over ${HL_WORD[p.h]}`,
  },
  absorb: {
    name: 'Absorption fade',
    short: 'Absorb',
    papers: ['kyle85', 'beo94'],
    plain: 'Heavy aggressive selling that does not move the price means a big buyer is soaking it up (and the reverse). Trade with the absorber.',
    space: { f: [0.3, 0.95, 0.05], m: [0.2, 4, 0.1], bmin: [1, 4, 0.1] },
    wish: (s, p, t) => {
      const f = s.flowImb(2);
      if (Math.abs(f) < p.f || s.burst(t) < p.bmin) return 0;
      const d = sgn(f);
      return s.retBps(10_000, t) * d < p.m ? -d : 0;
    },
    rule: (p) => `${(p.f * 100).toFixed(0)} % one-sided aggression over 10 s at ${p.bmin.toFixed(1)}× pace that moved the price < ${p.m.toFixed(1)} bps — trade with the absorber`,
  },
  mm: {
    name: 'Market making (quote both sides)',
    short: 'Maker',
    papers: ['as08', 'elo12'],
    mm: true,
    plain: 'Quote a bid and an offer around a fair value, earn the gap when both fill, lean the quotes against what is held, and pull them when the flow turns toxic (VPIN).',
    space: { half: [0.3, 6, 0.1], skew: [0, 4, 0.1], vpin: [0.3, 0.95, 0.05], micro: [0, 1, 1] },
    // quotes, not wishes: the runner asks for them (see runner.mjs)
    wish: () => 0,
    quotes: (s, p, inv) => {
      const v = s.vpin;
      if (Number.isFinite(v) && v > p.vpin) return null;
      const fair = p.micro ? s.mid * (1 + s.microBps / 1e4) : s.mid;
      // Avellaneda & Stoikov (2008): the reservation price leans against the inventory
      const r = fair * (1 - (inv * p.skew) / 1e4);
      const bid = Math.min(s.bid, r * (1 - p.half / 1e4));
      const ask = Math.max(s.ask, r * (1 + p.half / 1e4));
      return { bid, ask };
    },
    rule: (p) => `quotes ${p.half.toFixed(1)} bps either side of the ${p.micro ? 'microprice' : 'mid'}, leaning ${p.skew.toFixed(1)} bps against inventory, pulled when VPIN > ${p.vpin.toFixed(2)}`,
  },
};
export const FAMILY_IDS = Object.keys(FAMILIES);

const snap = (v, [lo, hi, st]) => {
  const x = Math.min(hi, Math.max(lo, v));
  return st ? Math.round((x - lo) / st) * st + lo : x;
};
const round = (x) => Math.round(x * 1e6) / 1e6;

/** a random strategy of family `fam` (rng: () => [0, 1)) */
export function randomParams(fam, rng) {
  const sp = { ...COMMON, ...FAMILIES[fam].space };
  const p = {};
  for (const [k, r] of Object.entries(sp)) p[k] = round(snap(r[0] + rng() * (r[1] - r[0]), r));
  // a target and a stop that make sense together: the stop no tighter than a third of the target
  p.sl = round(snap(Math.max(p.sl, p.tp / 3), COMMON.sl));
  p.bias = rng() < 0.5 ? 'none' : BIASES[1 + Math.floor(rng() * (BIASES.length - 1))];
  if (FAMILIES[fam].mm) p.maker = 1;
  return p;
}

/** settings nudged: each number moved by up to ±`by` of itself (or of its range) */
export function nudgeParams(fam, p, rng, by = 0.2) {
  const sp = { ...COMMON, ...FAMILIES[fam].space };
  const q = { ...p };
  for (const [k, r] of Object.entries(sp)) {
    if (r[2] === 1 && r[1] - r[0] <= 3) continue;
    const span = Math.max(Math.abs(p[k]), (r[1] - r[0]) * 0.1);
    q[k] = round(snap(p[k] + (rng() * 2 - 1) * by * span, r));
  }
  return q;
}

/** a child of a good strategy: a few settings changed */
export function mutateParams(fam, p, rng) {
  const sp = { ...COMMON, ...FAMILIES[fam].space };
  const keys = Object.keys(sp);
  const q = { ...p };
  const n = 1 + Math.floor(rng() * 3);
  for (let i = 0; i < n; i++) {
    const k = keys[Math.floor(rng() * keys.length)];
    const r = sp[k];
    q[k] = round(snap(rng() < 0.3 ? r[0] + rng() * (r[1] - r[0]) : p[k] + (rng() * 2 - 1) * 0.25 * (r[1] - r[0]), r));
  }
  if (rng() < 0.15) q.bias = BIASES[Math.floor(rng() * BIASES.length)];
  if (FAMILIES[fam].mm) q.maker = 1;
  q.sl = round(snap(Math.max(q.sl, q.tp / 3), COMMON.sl));
  return q;
}

/** the strategy in words */
export function describe(fam, p) {
  const F = FAMILIES[fam];
  const entry = F.mm ? 'resting quotes on both sides' : p.maker ? `a resting order at the best price (${p.ttl} s to fill)` : 'taking the price';
  const bias = p.bias && p.bias !== 'none' ? ` · only in the direction of the edge finder's ${p.bias.replace('@', ' strategy on ')} candles` : '';
  return `${F.rule(p)} · in by ${entry} · target ${p.tp} bps${p.tpMaker ? ' (resting)' : ''}, stop ${p.sl} bps, out after ${p.hold} s at most${p.flip ? ', or on an opposite signal' : ''} · only while the spread ≤ ${p.maxSpread} bps${p.cool ? ` · ${p.cool} s pause after each trade` : ''}${bias}`;
}

export const nameOf = (fam, coin, p) => `${FAMILIES[fam].short} ${coin} · ${p.tp}/${p.sl} bps · ${p.hold}s${p.bias && p.bias !== 'none' ? ` · ${p.bias}` : ''}`;

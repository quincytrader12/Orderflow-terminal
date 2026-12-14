// The HFT desk's strategy families: what each reads on the tick, when it wants in, and when it
// wants out early. A strategy is a family plus its settings; the breeder searches the settings,
// the simulator (runner.mjs) trades them with honest latency, fees and queue position.
//
// Every family returns a wish on each event: +1 buy, −1 sell, 0 nothing. Entry style (take the
// price, or rest at the best price for a maker fill), the profit target, the stop, the holding time,
// a cool-down and the widest spread it will trade are shared settings (COMMON).

import { LEARN, learnWish, topFeature } from './learn.mjs';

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
  /** 1: a resting entry is pulled the moment its signal turns against it (market making: when its quotes are pulled) */
  pull: [0, 1, 1],
  /** a resting entry the best price has moved away from is re-posted at the new best, up to this many times */
  chase: [0, 3, 1],
};

/**
 * The strategy library's candle strategies as a direction filter ("bias"): the HFT trade is taken only
 * in the direction the candle strategy points to now — on 1-minute candles (scalping) or 15-minute
 * candles (intraday) built from the same tape. 0 is no filter.
 */
export const BIASES = ['none', 'emapull@1m', 'vwapband@1m', 'donchian@1m', 'macd@1m', 'emapull@15m', 'vwapband@15m', 'donchian@15m', 'macd@15m'];

const sgn = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
const HL_WORD = ['1 s', '3 s', '10 s', '30 s'];
const LAG_MS = [250, 500, 1000, 2000];
const REV_MS = [5000, 15_000, 60_000];
const REV_WORD = ['5 s', '15 s', '1 minute'];
// the mid is kept for 3 minutes: the longest window stays inside it
const MOM_MS = [15_000, 60_000, 170_000];
const MOM_WORD = ['15 s', '1 minute', '3 minutes'];
const LONE_MS = [1000, 3000, 10_000];
const LONE_WORD = ['1 s', '3 s', '10 s'];
const RANGE_MS = [5000, 15_000, 30_000];
const RANGE_WORD = ['5 s', '15 s', '30 s'];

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
  // ----- v2.11.1: more research, the same tick features (no extra memory) -----
  revert: {
    name: 'Overshoot reversal (pay for liquidity)',
    short: 'Revert',
    papers: ['nagel12', 'bbd22', 'bgpw04'],
    plain: 'A move far bigger than the coin’s volatility allows, pushed by impatient takers, is partly given back: whoever stands in the way is paid for the liquidity. Fade the overshoot.',
    space: { w: [0, 2, 1], z: [1.5, 5, 0.1], taker: [0, 1, 1], f: [0.2, 0.9, 0.05] },
    wish: (s, p, t) => {
      const W = REV_MS[p.w];
      const sig = s.sigmaBps;
      if (!(sig > 0)) return 0;
      const z = s.retBps(W, t) / (sig * Math.sqrt(W / 1000));
      if (Math.abs(z) < p.z) return 0;
      const d = sgn(z);
      return p.taker && s.flowImb(1) * d < p.f ? 0 : -d;
    },
    rule: (p) => `the price moved ${p.z.toFixed(1)}× what its volatility allows over ${REV_WORD[p.w]}${p.taker ? `, ${(p.f * 100).toFixed(0)} % of it aggressive takers` : ''} — trade against the overshoot`,
  },
  tsmom: {
    name: 'Micro trend (flow that keeps coming)',
    short: 'Trend',
    papers: ['crs05', 'bhr14', 'mop12'],
    plain: 'Order imbalances carry on for minutes before the price has fully absorbed them. When the longer move and the last seconds point the same way, and the flow agrees, go with it.',
    space: { w: [0, 2, 1], z: [1, 4, 0.1], r: [0, 4, 0.1], fl: [0, 1, 1] },
    wish: (s, p, t) => {
      const W = MOM_MS[p.w];
      const sig = s.sigmaBps;
      if (!(sig > 0)) return 0;
      const z = s.retBps(W, t) / (sig * Math.sqrt(W / 1000));
      if (Math.abs(z) < p.z) return 0;
      const d = sgn(z);
      if (s.retBps(3000, t) * d < p.r) return 0;
      return p.fl && s.flowImb(2) * d <= 0 ? 0 : d;
    },
    rule: (p) => `a ${p.z.toFixed(1)}σ move over ${MOM_WORD[p.w]} with the last 3 s ≥ ${p.r.toFixed(1)} bps the same way${p.fl ? ' and the trade flow agreeing' : ''} — go with it`,
  },
  toxic: {
    name: 'Toxic flow (follow the informed)',
    short: 'Toxic',
    papers: ['elo12', 'cs04'],
    plain: 'When VPIN says the flow is unusually one-sided, informed traders are at work and market makers back away. Trade in the direction of that flow before the price finishes moving.',
    space: { v: [0.3, 0.95, 0.05], f: [0.3, 0.95, 0.05], h: [0, 2, 1], ofi: [0, 1, 1] },
    wish: (s, p, t) => {
      const v = s.vpin;
      if (!(v >= p.v)) return 0;
      const f = s.flowImb(p.h);
      if (Math.abs(f) < p.f) return 0;
      const d = sgn(f);
      return p.ofi && s.ofiZ(0, t) * d <= 0 ? 0 : d;
    },
    rule: (p) => `VPIN ≥ ${p.v.toFixed(2)} and ${(p.f * 100).toFixed(0)} % one-sided trade flow over ${HL_WORD[p.h]}${p.ofi ? ', the book flow agreeing' : ''} — follow the flow`,
  },
  depth: {
    name: 'Deep-book pressure',
    short: 'Depth',
    papers: ['chw09', 'gb16'],
    plain: 'The size waiting behind the best prices carries information too: a book much heavier on one side over its five best levels pushes the price toward the thin side, even before the best queue shows it.',
    space: { th: [0.15, 0.9, 0.05], x: [0, 0.6, 0.05], ofi: [0, 1, 1] },
    wish: (s, p, t) => {
      const q = s.imb5;
      if (Math.abs(q) < p.th) return 0;
      const d = sgn(q);
      if (s.imb1 * d < -p.x) return 0;
      return p.ofi && s.ofiZ(1, t) * d < 0 ? 0 : d;
    },
    rule: (p) => `the 5 best levels ${(p.th * 100).toFixed(0)} % heavier on one side, the best queue not against it by more than ${(p.x * 100).toFixed(0)} %${p.ofi ? ', book flow not against it' : ''}`,
  },
  ofirev: {
    name: 'Impact overshoot fade',
    short: 'Impact',
    papers: ['bgpw04', 'cks14'],
    plain: 'Most of a burst of order flow’s price impact is temporary. When an extreme imbalance has already pushed the price hard in seconds, part of that move comes back — fade it.',
    space: { h: [0, 1, 1], k: [2.5, 6, 0.1], m: [0.5, 8, 0.1] },
    wish: (s, p, t) => {
      const z = s.ofiZ(p.h, t);
      if (Math.abs(z) < p.k) return 0;
      const d = sgn(z);
      return s.retBps(3000, t) * d >= p.m ? -d : 0;
    },
    rule: (p) => `order-flow imbalance over ${HL_WORD[p.h]} beyond ${p.k.toFixed(1)}σ that already moved the price ≥ ${p.m.toFixed(1)} bps in 3 s — fade the temporary impact`,
  },
  lone: {
    name: 'Lone move (the leader did not follow)',
    short: 'Lone',
    papers: ['hb95', 'bhr14'],
    lead: true,
    plain: 'New information shows up on the leading market first. A move on our market that the leader did not make is noise, not news — trade it back, and get out once the two line up again.',
    space: { w: [0, 2, 1], m: [0.5, 8, 0.1], q: [0, 0.6, 0.05], close: [0, 0.8, 0.1] },
    wish: (s, p, t) => {
      if (s.leadAge(t) > 1500) return 0;
      const W = LONE_MS[p.w];
      const m = s.retBps(W, t);
      if (Math.abs(m) < p.m) return 0;
      if (Math.abs(s.leadRetBps(W, t)) > p.q * Math.abs(m)) return 0;
      // the gap must agree: the leader is now on the far side of us
      return s.gapBps * m < 0 ? -sgn(m) : 0;
    },
    out: (s, p, dir) => s.gapBps * dir <= p.close * p.m,
    rule: (p) => `our price moved ≥ ${p.m.toFixed(1)} bps over ${LONE_WORD[p.w]} while the leader (Binance) moved under ${(p.q * 100).toFixed(0)} % of that — trade it back; out once the gap is under ${(p.close * 100).toFixed(0)} % of the move`,
  },
  leadflow: {
    name: 'Leader move + our flow',
    short: 'LeadFlow',
    papers: ['hb95', 'ms20', 'cks14'],
    lead: true,
    plain: 'The leader has moved and the first takers on our market are already leaning the same way: the catch-up has started and has room to run. Join it before the gap closes.',
    space: { lag: [0, 3, 1], r: [0.3, 8, 0.1], k: [0.5, 3, 0.1], g: [0, 4, 0.1] },
    wish: (s, p, t) => {
      if (s.leadAge(t) > 1500) return 0;
      const lr = s.leadRetBps(LAG_MS[p.lag], t);
      if (Math.abs(lr) < p.r) return 0;
      const d = sgn(lr);
      if (s.gapBps * d < p.g) return 0;
      return s.ofiZ(0, t) * d >= p.k ? d : 0;
    },
    rule: (p) => `the leader (Binance) moved ≥ ${p.r.toFixed(1)} bps in ${LAG_MS[p.lag]} ms, still ${p.g.toFixed(1)} bps ahead of us, and our order flow ≥ ${p.k.toFixed(1)}σ the same way`,
  },
  mmflow: {
    name: 'Flow-aware market making',
    short: 'FlowMM',
    papers: ['cjr14', 'glft13'],
    mm: true,
    plain: 'Quote both sides, but wider when the market is volatile and leaning toward where the order flow is pushing, so the side that would be run over is further away. Pull the quotes when the flow turns toxic.',
    space: { half: [0.3, 6, 0.1], vk: [0, 2, 0.1], lean: [0, 2, 0.1], vpin: [0.3, 0.95, 0.05] },
    wish: () => 0,
    quotes: (s, p) => {
      const v = s.vpin;
      if (Number.isFinite(v) && v > p.vpin) return null;
      const sig = s.sigmaBps > 0 ? s.sigmaBps : 0;
      // Guéant, Lehalle & Fernandez-Tapia (2013): the spread widens with volatility
      const half = p.half + p.vk * sig;
      // Cartea, Jaimungal & Ricci (2014): the quotes lean with the order flow
      const lean = Math.max(-3, Math.min(3, s.ofiZ(1))) * p.lean;
      const fair = s.mid * (1 + lean / 1e4);
      return { bid: Math.min(s.bid, fair * (1 - half / 1e4)), ask: Math.max(s.ask, fair * (1 + half / 1e4)) };
    },
    rule: (p) => `quotes ${p.half.toFixed(1)} bps + ${p.vk.toFixed(1)}× the volatility either side of the mid, leaning ${p.lean.toFixed(1)} bps per σ of order flow, pulled when VPIN > ${p.vpin.toFixed(2)}`,
  },
  // ----- more research: queues, ranges, pullbacks, exhaustion, the microprice (same features) -----
  deplete: {
    name: 'Queue depletion (the best level about to go)',
    short: 'Deplete',
    papers: ['cdl13', 'hlr15'],
    plain: 'The next price move depends on the queues at the best prices: when one side’s queue has been eaten down to a sliver of its usual size while the other side stands, that level is about to break and the price ticks through it. Get in before it goes.',
    space: { q: [0.05, 0.5, 0.05], o: [1.5, 8, 0.1], ofi: [0, 1, 1] },
    wish: (s, p, t) => {
      const dep = s.depth;
      if (!(dep > 0)) return 0;
      const thinAsk = s.aq1 <= p.q * dep && s.bq1 >= p.o * Math.max(s.aq1, 1e-12);
      const thinBid = s.bq1 <= p.q * dep && s.aq1 >= p.o * Math.max(s.bq1, 1e-12);
      if (thinAsk === thinBid) return 0;
      const d = thinAsk ? 1 : -1;
      return p.ofi && s.ofiZ(0, t) * d < 0 ? 0 : d;
    },
    rule: (p) => `one side’s best queue down to ≤ ${(p.q * 100).toFixed(0)} % of its usual size and ${p.o.toFixed(1)}× thinner than the other${p.ofi ? ', the book flow not against it' : ''} — trade through the thin side`,
  },
  rangebreak: {
    name: 'Quiet-range breakout',
    short: 'Range',
    papers: ['blo92', 'bmm15'],
    plain: 'Volatility comes in clusters: after a spell of unusually quiet trading, a break out of the quiet range starts the next active spell, and the first takers set its direction. Trade the break, with the flow.',
    space: { w: [0, 2, 1], c: [0.5, 3, 0.1], x: [0, 3, 0.1], fl: [0, 1, 1] },
    wish: (s, p, t) => {
      const W = RANGE_MS[p.w];
      const sig = s.sigmaBps;
      const r = s.rangeBps(W, t);
      if (!(sig > 0) || !r) return 0;
      // the range while quiet: its width (above + below the mid now, less the break) against what volatility allows
      const [above, below] = r;
      const d = -above >= p.x ? 1 : -below >= p.x ? -1 : 0;
      if (!d) return 0;
      const width = d > 0 ? below + above : above + below;
      if (width > p.c * sig * Math.sqrt(W / 1000)) return 0;
      return p.fl && s.flowImb(0) * d <= 0 ? 0 : d;
    },
    rule: (p) => `a ${RANGE_WORD[p.w]} range no wider than ${p.c.toFixed(1)}× what volatility allows, broken by ≥ ${p.x.toFixed(1)} bps${p.fl ? ' with the trade flow' : ''} — go with the break`,
  },
  pullback: {
    name: 'Trend pullback (buy the dip in a run)',
    short: 'Pullback',
    papers: ['crs05', 'nagel12'],
    plain: 'Inside a strong minute-long run, a few seconds of selling against it is liquidity demand that gets paid back — the run resumes. Enter on the dip, with the trend, once the takers turn back its way.',
    space: { w: [0, 2, 1], z: [1, 4, 0.1], pb: [0.5, 8, 0.1], turn: [0, 1, 1] },
    wish: (s, p, t) => {
      const W = MOM_MS[p.w];
      const sig = s.sigmaBps;
      if (!(sig > 0)) return 0;
      const z = s.retBps(W, t) / (sig * Math.sqrt(W / 1000));
      if (Math.abs(z) < p.z) return 0;
      const d = sgn(z);
      if (s.retBps(3000, t) * d > -p.pb) return 0;
      return p.turn && s.flowImb(0) * d <= 0 ? 0 : d;
    },
    rule: (p) => `a ${p.z.toFixed(1)}σ run over ${MOM_WORD[p.w]} that pulled back ≥ ${p.pb.toFixed(1)} bps in the last 3 s${p.turn ? ', the takers turning back its way' : ''} — rejoin the run`,
  },
  exhaust: {
    name: 'Exhaustion fade (the push ran out)',
    short: 'Exhaust',
    papers: ['bmm15', 'nagel12'],
    plain: 'A one-sided rush (stops and liquidations firing) moves the price hard for a few seconds; when the aggressive flow stops and the price stalls, the forced buyers or sellers are done and part of the move comes back.',
    space: { m: [3, 30, 0.5], f: [0.3, 0.95, 0.05], st: [0, 1, 1] },
    wish: (s, p, t) => {
      const r = s.retBps(10_000, t);
      if (Math.abs(r) < p.m) return 0;
      const d = sgn(r);
      if (s.flowImb(2) * d < p.f || s.flowImb(0) * d > 0) return 0;
      return p.st && s.retBps(1000, t) * d > 0 ? 0 : -d;
    },
    rule: (p) => `a ≥ ${p.m.toFixed(1)} bps move in 10 s, ${(p.f * 100).toFixed(0)} % one-sided, whose takers have stopped${p.st ? ' and whose price has stalled' : ''} — fade it`,
  },
  mmmicro: {
    name: 'Microprice market making (one-sided when the queue tips)',
    short: 'MicroMM',
    papers: ['st18', 'as08', 'cdl13'],
    mm: true,
    plain: 'Quote around the microprice instead of the mid, and when the best queues tip hard one way, take the quote down on the side that is about to be run over — rest only on the side the price is moving away from.',
    space: { half: [0.3, 6, 0.1], skew: [0, 4, 0.1], tip: [0.4, 0.95, 0.05], vpin: [0.3, 0.95, 0.05] },
    wish: () => 0,
    quotes: (s, p, inv) => {
      const v = s.vpin;
      if (Number.isFinite(v) && v > p.vpin) return null;
      const r = s.mid * (1 + s.microBps / 1e4) * (1 - (inv * p.skew) / 1e4);
      const q = s.imb1;
      const bid = q <= -p.tip ? NaN : Math.min(s.bid, r * (1 - p.half / 1e4));
      const ask = q >= p.tip ? NaN : Math.max(s.ask, r * (1 + p.half / 1e4));
      return { bid, ask };
    },
    rule: (p) => `quotes ${p.half.toFixed(1)} bps either side of the microprice, leaning ${p.skew.toFixed(1)} bps against inventory; only one side once the best queues tip beyond ${(p.tip * 100).toFixed(0)} %; pulled when VPIN > ${p.vpin.toFixed(2)}`,
  },
  learn: {
    name: 'Learned model (logistic)',
    short: 'Model',
    papers: ['kz15', 'zzr19'],
    plain: 'A logistic regression fitted to every reading the desk keeps — the queues, the microprice, order-flow imbalance, trade flow, bursts, toxicity, recent moves, the place in the range, the leader — predicting a big move either way. Fitted on the training part of the tape only, so the unseen part is a fair test; then the same gauntlet as every other strategy.',
    // the model itself (p.m) is fitted by the breeder for the horizon p.hz; th is the chance it needs
    learned: true,
    space: { th: [0.2, 0.9, 0.02], hz: [0, 2, 1] },
    wish: (s, p, t) => learnWish(s, p.m, p.th, t),
    rule: (p) => `a logistic model on ${LEARN.F} order-book and flow readings predicting a big move (${p.m ? `≥ ${p.m.big.toFixed(1)} bps` : 'the largest fifth'}) over the next ${LEARN.hzWord[p.hz] ?? '?'}${p.m ? ` — fitted on ${p.m.n.toLocaleString('en-US')} moments of the training tape, where a big move came ${Math.round(p.m.base * 100)} % of the time and ${Math.round(p.m.hit * 100)} % when it was most sure; it leans most on ${topFeature(p.m)}` : ''}: in when its chance of the move is ${Math.round(p.th * 100)} % or more`,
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
  const entry = F.mm
    ? `resting quotes on both sides${p.pull ? ', pulled when the flow turns' : ''}`
    : p.maker
      ? `a resting order at the best price (${p.ttl} s to fill${p.pull ? ', pulled if the signal turns' : ''}${p.chase ? `, following the price up to ${p.chase}×` : ''})`
      : 'taking the price';
  const bias = p.bias && p.bias !== 'none' ? ` · only in the direction of the strategy library's ${p.bias.replace('@', ' strategy on ')} candles` : '';
  return `${F.rule(p)} · in by ${entry} · target ${p.tp} bps${p.tpMaker ? ' (resting)' : ''}, stop ${p.sl} bps, out after ${p.hold} s at most${p.flip ? ', or on an opposite signal' : ''} · only while the spread ≤ ${p.maxSpread} bps${p.cool ? ` · ${p.cool} s pause after each trade` : ''}${bias}`;
}

export const nameOf = (fam, coin, p) => `${FAMILIES[fam].short} ${coin} · ${p.tp}/${p.sl} bps · ${p.hold}s${p.bias && p.bias !== 'none' ? ` · ${p.bias}` : ''}`;

// The Forge's trade models: each one a setup the way its school teaches it, with the parts a trader
// would argue about left as genes for the breeder (which liquidity counts, how the entry is confirmed,
// where the order rests, where the target is). A model reads the concept engine on each closed bar of
// its timeframe and either does nothing or returns one order: a limit (resting, maker) or a market
// entry, a stop beyond the level that would prove the idea wrong, a target, a longest hold.
//
//   crt       Candle Range Theory: the higher candle's range raided on one side and closed back in,
//             confirmed by the close, a change in state of delivery or a structure shift; targets the
//             range's middle, its far side or the next liquidity
//   ict2022   the 2022 model: liquidity taken → displacement that shifts structure and leaves a fair
//             value gap → the gap is the entry
//   silver    the Silver Bullet: a fair value gap formed in the 3–4, 10–11 or 14–15 New York hour,
//             in the bias, drawing on liquidity
//   po3       Power of Three / the Judas swing: Asia accumulates, London or New York runs one side of
//             it (the false move, against the day), delivery turns (CISD or MSS), the trade is the
//             distribution to the other side; the midnight open marks discount and premium
//   ote       optimal trade entry: the 62–79% retracement of a displacement leg that broke structure
//   smcOb     SMC order block: the last opposing candle before a break, entered when price returns,
//             optionally only after the inducement is taken
//   breaker   a failed order block after a liquidity run (and the unicorn: a breaker overlapped by a gap)
//   turtle    turtle soup: a raid on resting liquidity (equal highs/lows, session or swing levels) and
//             the close back
//   qt        Quarterly Theory (Daye): a cycle's second quarter runs one side of the first (the false
//             move), the third delivers the real one; the true open marks the side to trade from, and a
//             precision swing point (the correlated market failing to take its own level) confirms
//   smt       SMT divergence on a swing sweep, then a change in delivery
//   ifvg      the inversion fair value gap: a gap closed through after a sweep, retested from the other side
//   mtf       the higher timeframe's gap as the place, the lower timeframe's shift as the trigger
//
// and the deeper schools in schools.mjs: CRT 1/5/9 am, daily/weekly CRT, the Monday model; ICT's first
// presented FVG, opening-range raids (Venom), macros, the market maker models, CBDR deviations, weekly
// profiles, BPR, opening gaps; SMC's CHoCH, mitigation, quasimodo, flips, supply and demand, Wyckoff,
// rejection blocks; and the opening range breakouts (classic, first candle, volatility, ACD); and the
// models the deep research found missing, in schools2.mjs (One Shot One Kill, London close, PM session,
// last hour, IPDA, Raschke's turtle soup, ADR, propulsion blocks, liquidity voids, continuation from the
// extreme, Wyckoff LPS, CRT purge rules, the failed ORB, Initial Balance, open types, intraday momentum);
// and in schools3.mjs Quarterly Theory's PSP / PSC and sequential SMT, SMC's two-level structure
// (structure.mjs), ICT's short / intermediate / long-term highs and lows and SD projections.
import { KZ_IDS } from './time.mjs';
import { SCHOOL_MODELS, SCHOOL_DECIDE, schoolWords, OWN_TARGET, SCHOOL_SOURCES, barAt } from './schools.mjs';
import { MORE_MODELS, MORE_DECIDE, moreWords, MORE_OWN_TARGET, MORE_SOURCES } from './schools2.mjs';
import { MORE3_MODELS, MORE3_DECIDE, more3Words, MORE3_OWN_TARGET, MORE3_SOURCES } from './schools3.mjs';
import { NEWS_LEVELS, NEWS_WORD, currentNews } from './news.mjs';
import { MAX_RR, MAX_HOLD, MAX_RISK, CALM, PM, WAIT_MS } from './sim.mjs';

const MIN = 60_000;

// ----- genes: each a list of choices; the breeder moves along the list (neighbours are similar)
export const STRUCT = {
  scalp: { tf: [1, 3, 5], htf: [15, 60, 240], anchor: ['utc', 'ny17'], k: [2, 3], dispK: [0.9, 1.2, 1.6] },
  intraday: { tf: [5, 15], htf: [60, 240, 1440], anchor: ['utc', 'ny17'], k: [2, 3], dispK: [0.9, 1.2, 1.6] },
};
const COMMON = {
  kz: KZ_IDS,
  bias: ['none', 'htf', 'day', 'open', 'trend', 'moDisc', 'toTrend', 'toDisc'],
  // a day's trade with a wide stop aims past any level nearby: its target is a multiple of the risk
  tgt: ['rr'],
  rr: [2, 2.5, 3, 4],
  minRR: [1.5, 2, 3],
  pad: [0, 0.1, 0.25, 0.5],
  // the position manager is the same for every bot (sim.mjs PM): nothing to fit, nothing to overfit
  be: [PM.be],
  lk: [PM.lk],
  lkAt: [PM.lkAt],
  mo: [0],
  ttl: [2, 4, 8, 12],
  // the smallest stop, in basis points: room for a day's trade, and the fees (3 to 7 bps a round trip) a small
  // share of the risk. With a 1% stop the same trades lose in every period measured (sim.mjs HOUSE.mom)
  minStop: [200, 300, 400],
  wknd: [true, false],
  // the economic calendar (news.mjs): no new entries within nwin minutes of an event of that level
  news: NEWS_LEVELS,
  nwin: [15, 30, 60],
};
// a momentum trade needs its day: held at most 4 hours it lost, 8 to 12 hours it made half as much
const HOLD = { scalp: [1440], intraday: [1440] };
const LIQ = ['any', 'session', 'swing', 'eq'];
const SESSION_KINDS = new Set(['pdh', 'pdl', 'pwh', 'pwl', 'asiaH', 'asiaL', 'londonH', 'londonL', 'nyamH', 'nyamL', 'nypmH', 'nypmL', 'q90H', 'q90L', 'htfH', 'htfL']);

export const MODELS = {
  crt: { school: 'CRT',
    name: 'CRT',
    title: 'Candle Range Theory',
    genes: { confirm: ['close', 'cisd', 'mss'], ctgt: ['mid', 'far', 'liq'], key: ['none', 'liq', 'pd', 'htfFvg'], at: ['mkt', 'fvg'] },
  },
  ict2022: { school: 'ICT', name: 'ICT 2022', title: 'ICT 2022 model', genes: { liq: LIQ, within: [3, 6, 12, 24], at: ['edge', 'ce'], smt: [false, true] } },
  silver: { school: 'ICT', ownTime: true, name: 'Silver Bullet', title: 'ICT Silver Bullet', genes: { needSweep: [false, true], at: ['edge', 'ce'] } },
  po3: { school: 'ICT', name: 'Power of 3', title: 'Power of Three / Judas swing', genes: { sess: ['london', 'ny', 'both'], trig: ['cisd', 'mss'], mo: ['off', 'judas', 'entry'], ptgt: ['range', 'liq', 'rr'], late: [6, 18, 36] } },
  ote: { school: 'ICT', name: 'OTE', title: 'Optimal trade entry', genes: { fib: [0.62, 0.705, 0.79], legK: [1.5, 2.5, 4], otgt: ['leg', 'ext27', 'ext62', 'liq'], needSweep: [false, true] } },
  smcOb: { school: 'SMC', name: 'SMC OB', title: 'SMC order block', genes: { needIdm: [false, true], needFvg: [false, true], needSweep: [false, true], at: ['edge', 'mt'] } },
  breaker: { school: 'ICT', name: 'Breaker', title: 'Breaker block', genes: { unicorn: [false, true], needSweep: [true, false], at: ['edge', 'ce'] } },
  turtle: { school: 'ICT', name: 'Turtle Soup', title: 'Turtle soup / liquidity raid', genes: { level: ['any', 'eq', 'session', 'swing', 'htf'], confirm: ['raid', 'cisd'] } },
  qt: { school: 'QT', name: 'Quarterly', title: 'Quarterly Theory (Daye)', genes: { cycle: ['day', 'sess', '90m', 'week', 'month'], phase: ['q2', 'q23', 'q4'], seq: ['any', 'amdx', 'xamd', 'auto'], trig: ['cisd', 'close', 'mss'], trueOpen: [false, true], psp: [false, true], qtgt: ['q1', 'liq', 'rr', 'to'] } },
  smt: { school: 'ICT', name: 'SMT', title: 'SMT divergence', genes: { trig: ['cisd', 'mss'], within: [3, 6, 12], raidOnly: [false, true] } },
  ifvg: { school: 'ICT', name: 'iFVG', title: 'Inversion fair value gap', genes: { needSweep: [true, false], at: ['edge', 'ce'] } },
  mtf: { school: 'ICT', name: 'HTF gap', title: 'HTF gap + LTF shift', genes: { trig: ['mss', 'cisd'], stopAt: ['ltf', 'htf'] } },
  ...SCHOOL_MODELS,
  ...MORE_MODELS,
  ...MORE3_MODELS,
};
export const MODEL_IDS = Object.keys(MODELS);

/** every gene of a model in a style, as choice lists */
export const MIN_STOP = Math.min(...COMMON.minStop);

export function geneSpace(model, style) {
  return { ...STRUCT[style], ...COMMON, hold: HOLD[style], ...MODELS[model].genes };
}

/** the structural genes decide which engine a bot runs on (bots that share them share one engine) */
/**
 * A lesson learned from losing trades: a direction or a session (UTC hours) the bot no longer trades.
 * `g.no` = { dir?: 1 | -1, sess?: ['asia' | 'london' | 'ny' | 'late'] }.
 */
export const SESSIONS = { asia: [0, 7], london: [7, 12], ny: [12, 20], late: [20, 24] };
export function sessionOf(t) {
  const h = new Date(t).getUTCHours();
  for (const [k, [a, b]] of Object.entries(SESSIONS)) if (h >= a && h < b) return k;
  return 'late';
}
export function blockedBy(no, dir, t) {
  if (!no) return false;
  if (no.dir && no.dir === dir) return true;
  if (no.dow?.length && no.dow.includes(new Date(t).getUTCDay())) return true;
  return !!no.sess?.length && no.sess.includes(sessionOf(t));
}
export const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function lessonWords(no) {
  if (!no) return '';
  const out = [];
  if (no.dir) out.push(no.dir > 0 ? 'no longs' : 'no shorts');
  if (no.sess?.length) out.push(`not in ${no.sess.map((s) => ({ asia: 'Asia', london: 'London', ny: 'New York', late: 'the late session' })[s] ?? s).join(' or ')}`);
  if (no.dow?.length) out.push(`not on ${no.dow.map((d) => `${DOW[d]}s`).join(' or ')}`);
  return out.join(', ');
}

export function engineKey(g) {
  return `${g.tf}|${g.htf}|${g.anchor}|${g.k}|${g.dispK}`;
}

const pick = (arr, r) => arr[Math.floor(r() * arr.length)];

/** a random bot of a model and style */
export function randomGenes(model, style, r = Math.random) {
  const sp = geneSpace(model, style);
  const g = {};
  for (const [k, v] of Object.entries(sp)) g[k] = pick(v, r);
  fixGenes(g, style);
  return g;
}

/** the higher timeframe must be at least three bars of the bot's own */
export function fixGenes(g, style) {
  const sp = STRUCT[style];
  if (g.htf < g.tf * 3) g.htf = sp.htf.find((x) => x >= g.tf * 3) ?? sp.htf[sp.htf.length - 1];
  return g;
}

/** a neighbour: `n` genes moved one step along their lists (or re-drawn, for unordered choices) */
export function mutate(g, model, style, r = Math.random, n = 1, skip = null) {
  const sp = geneSpace(model, style);
  const keys = Object.keys(sp).filter((k) => sp[k].length > 1 && !skip?.has(k));
  const out = { ...g };
  for (let x = 0; x < n; x++) {
    const k = pick(keys, r);
    const list = sp[k];
    const at = Math.max(0, list.indexOf(out[k]));
    const ordered = typeof list[0] === 'number';
    let j = ordered ? at + (r() < 0.5 ? -1 : 1) : Math.floor(r() * list.length);
    if (j < 0) j = 1;
    if (j >= list.length) j = list.length - 2;
    if (j === at) j = (at + 1) % list.length;
    out[k] = list[j];
  }
  return fixGenes(out, style);
}

/** a child of two parents of the same model */
export function cross(a, b, model, style, r = Math.random) {
  const sp = geneSpace(model, style);
  const out = {};
  for (const k of Object.keys(sp)) out[k] = r() < 0.5 ? a[k] : b[k];
  return fixGenes(out, style);
}

/** the six one-step neighbours used for the nudge test and the plateau score */
export function neighbours(g, model, style, r = Math.random, count = 6) {
  const out = [];
  const seen = new Set([JSON.stringify(g)]);
  for (let tries = 0; out.length < count && tries < count * 8; tries++) {
    const m = mutate(g, model, style, r, 1);
    const key = JSON.stringify(m);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

// ----- the bot: a model with its genes, deciding on each closed bar

export class Bot {
  constructor(model, g) {
    this.model = model;
    this.g = g;
    this.st = {};
  }

  /**
   * The pattern itself on this bar, before any gate (session, bias, news, weekend) and before the
   * execution (stop padding, target, reward, hold): { dir, type, entry, stop, target, far, hold, why } or null.
   * The pattern lab records these to measure how often a sequence repeats and how it resolves.
   */
  setup(e) {
    const ev = e.ev;
    if (!ev || !Number.isFinite(e.atr) || e.s.c.length < 30) return null;
    const fn = DECIDE[this.model];
    return fn ? fn(e, this.g, this.st, ev) : null;
  }

  /** the order for this bar, or null. `e` is the engine (it has just closed a bar). */
  decide(e) {
    const g = this.g;
    const ev = e.ev;
    if (!ev || !Number.isFinite(e.atr) || e.s.c.length < 30) return null;
    const o = this.setup(e);
    if (!o || (!g.wknd && e.q?.weekend)) return null;
    // what it learned from its losing trades
    if (g.no && blockedBy(g.no, o.dir, ev.t)) return null;
    // models with their own clock (the Silver Bullet hours, the opening ranges, the CRT candles) skip the killzone gene
    if (g.kz !== 'any' && !MODELS[this.model]?.ownTime && !e.inKz(g.kz)) return null;
    if (g.bias !== 'none' && e.bias(g.bias) !== o.dir) return null;
    if (g.wt && !withTrend(e, o.dir)) return null;
    if (g.mom && !withMomentum(momentumOf(e, o.dir), g.mom)) return null;
    if (g.cut && blockedBy(g.cut, o.dir, ev.t)) return null;
    // bots bred before the news genes have none: off
    if (g.news && g.news !== 'off' && (e.news ?? currentNews()).blocks(ev.t, g.news, g.nwin ?? 30)) return null;
    return finish(e, g, o);
  }
}

/** the larger trend agrees with the trade (or is not known yet) */
export function withTrend(e, dir) {
  const s = e.trendSide();
  return s === null || s === dir;
}

/** how many of the momentum signs agree with the trade (−1 not known yet), and whether the week is calm enough */
export function momentumOf(e, dir) {
  const m = e.momentum();
  if (!m) return { n: -1, calm: true };
  let n = 0;
  for (let x = dir > 0 ? m.L : m.S; x; x >>= 1) n += x & 1;
  return { n, calm: m.vol < CALM };
}
export const withMomentum = (m, need) => m.n < 0 || (m.n >= need && m.calm);

/** stop padding, minimum stop, the target, the reward the target must offer, the order's life */
function finish(e, g, o) {
  const c = e.price;
  const atr = e.atr;
  const dir = o.dir;
  let type = o.type ?? 'market';
  let entry = type === 'market' ? c : o.entry;
  if (!(entry > 0)) return null;
  // a limit on the wrong side of price would cross: it is a market order
  if (type === 'limit' && (entry - c) * dir >= 0) {
    type = 'market';
    entry = c;
  }
  let stop = o.stop - dir * g.pad * atr;
  const minRisk = (entry * g.minStop) / 1e4;
  if ((entry - stop) * dir < minRisk) stop = entry - dir * minRisk;
  const risk = (entry - stop) * dir;
  if (!(risk > 0) || risk / entry > MAX_RISK) return null;
  // tfix: the pattern lab found a fixed target (liquidity or a multiple of R) better than the model's own
  let target = g.tfix ? NaN : o.far ? entry + dir * risk * MAX_RR : o.target;
  if (!(target > 0) || (target - entry) * dir <= 0) {
    if (g.tgt === 'liq') {
      const lv = e.liquidity(dir, entry, risk * g.minRR);
      target = lv ? lv.px : entry + dir * risk * g.rr;
    } else target = entry + dir * risk * g.rr;
  }
  const rr = ((target - entry) * dir) / risk;
  if (rr < g.minRR) return null;
  if (rr > MAX_RR) target = entry + dir * risk * MAX_RR;
  // an entry at market rests at the price instead (HOUSE.wait): the maker fee and no slippage, or no trade
  const rest = type === 'market' && !!g.wait;
  return {
    dir,
    type: rest ? 'limit' : type,
    entry,
    stop,
    target,
    // a momentum trade needs its day: a model's own shorter hold is for bots without the rule
    hold: Number.isFinite(o.hold) && !g.mom ? Math.max(5, Math.min(MAX_HOLD, o.hold)) : Math.min(MAX_HOLD, g.hold),
    ttl: e.ev.t + (rest ? Math.max(WAIT_MS, e.tfMs) : g.ttl * e.tfMs),
    be: g.be,
    lk: g.lk ?? 0,
    lkAt: g.lkAt ?? 2,
    mo: g.mo ?? 0,
    why: o.why ?? '',
  };
}

const liqOk = (sw, kind) => {
  if (!sw) return false;
  if (kind === 'any') return true;
  if (kind === 'eq') return !!sw.eq;
  if (kind === 'swing') return sw.kind === 'swingH' || sw.kind === 'swingL';
  if (kind === 'session') return SESSION_KINDS.has(sw.kind);
  if (kind === 'htf') return sw.kind === 'htfH' || sw.kind === 'htfL' || sw.kind === 'pdh' || sw.kind === 'pdl' || sw.kind === 'pwh' || sw.kind === 'pwl';
  return false;
};

const gapEntry = (z, dir, at) => (at === 'ce' ? z.ce : dir > 0 ? z.top : z.bot);
const hiSince = (e, from) => {
  let x = -Infinity;
  for (let j = Math.max(0, from); j <= e.i; j++) x = Math.max(x, e.s.h[j]);
  return x;
};
const loSince = (e, from) => {
  let x = Infinity;
  for (let j = Math.max(0, from); j <= e.i; j++) x = Math.min(x, e.s.l[j]);
  return x;
};
const trigger = (ev, kind, dir) => (kind === 'cisd' ? ev.cisd === dir : kind === 'mss' ? ev.mss?.dir === dir && ev.mss.displaced : false);

const DECIDE = {
  crt(e, g, st, ev) {
    let dir = 0;
    let c1 = null;
    let ext = NaN;
    if (g.confirm === 'close') {
      if (!ev.crt) return null;
      dir = ev.crt.dir;
      c1 = ev.crt.c1;
      ext = dir < 0 ? ev.crt.c2.h : ev.crt.c2.l;
    } else {
      // the candle in progress has raided one side of the last and is back inside: wait for delivery to turn
      const x = e.crt;
      if (!x || st.used === x.c2.t) return null;
      c1 = x.c1;
      const raidH = x.c2.h > c1.h;
      const raidL = x.c2.l < c1.l;
      if (raidH === raidL) return null;
      dir = raidH ? -1 : 1;
      const p = e.price;
      if (p >= c1.h || p <= c1.l) return null;
      if (!trigger(ev, g.confirm, dir)) return null;
      ext = dir < 0 ? x.c2.h : x.c2.l;
      st.used = x.c2.t;
    }
    // a key level behind the raid
    if (g.key === 'pd' && (dir < 0 ? e.pd(c1.h) < 0.5 : e.pd(c1.l) > 0.5)) return null;
    if (g.key === 'htfFvg' && !e.hfvgs.some((z) => z.state !== 'inv' && z.dir === -dir && ext <= z.top + (z.top - z.bot) && ext >= z.bot - (z.top - z.bot))) return null;
    if (g.key === 'liq' && !e.sweeps.some((s) => s.side === -dir && SESSION_KINDS.has(s.kind) && s.kind !== 'htfH' && s.kind !== 'htfL' && Math.abs(s.px - (dir < 0 ? c1.h : c1.l)) <= e.atr && s.i >= e.i - 3 * (e.htf / e.tf))) return null;
    const target = g.ctgt === 'mid' ? (c1.h + c1.l) / 2 : g.ctgt === 'far' ? (dir < 0 ? c1.l : c1.h) : NaN;
    const o = { dir, stop: ext, target, why: `raid of the ${e.htf >= 1440 ? 'daily' : `${e.htf}m`} ${dir < 0 ? 'high' : 'low'}` };
    if (g.at === 'fvg') {
      const z = e.fvgs.filter((f) => f.dir === dir && f.state !== 'inv' && f.i >= e.i - 4).pop();
      if (z) return { ...o, type: 'limit', entry: gapEntry(z, dir, 'edge') };
    }
    return o;
  },

  ict2022(e, g, st, ev) {
    const m = ev.mss;
    if (!m || !m.displaced || !m.fvg || !m.sweep) return null;
    if (!liqOk(m.sweep, g.liq)) return null;
    if (m.i - m.sweep.i > g.within) return null;
    if (g.smt && m.sweep.smt !== true) return null;
    return { dir: m.dir, type: 'limit', entry: gapEntry(m.fvg, m.dir, g.at), stop: m.origin, why: `${m.sweep.kind} taken, shift with a gap` };
  },

  silver(e, g, st, ev) {
    if (!ev.fvg || !e.inSB()) return null;
    const z = ev.fvg;
    const dir = z.dir;
    if (g.needSweep && !e.recentSweep(-dir, e.i, 20)) return null;
    const s = e.s;
    const j = Math.max(0, z.i - 1);
    const stop = dir > 0 ? Math.min(s.l[j], s.l[z.i]) : Math.max(s.h[j], s.h[z.i]);
    const hr = Math.floor(e.nyMin / 60);
    return { dir, type: 'limit', entry: gapEntry(z, dir, g.at), stop, why: `gap in the ${hr > 12 ? hr - 12 : hr} ${hr >= 12 ? 'pm' : 'am'} hour` };
  },

  po3(e, g, st, ev) {
    const q = e.q;
    if (!q || st.day === q.dayStart) return null;
    const inSess = g.sess === 'both' ? q.q === 1 || q.q === 2 : g.sess === 'london' ? q.q === 1 : q.q === 2;
    if (!inSess) return null;
    const asia = e.dq[0];
    if (!asia) return null;
    // the Judas: a run of the Asia low (bullish day) or high (bearish day) in this session
    const sw = e.sweeps.filter((s) => (s.kind === 'asiaL' || s.kind === 'asiaH') && s.t >= q.dayTrue && e.i - s.i <= g.late).pop();
    if (!sw) return null;
    const dir = -sw.side;
    if (!trigger(ev, g.trig, dir)) return null;
    const ext = dir > 0 ? loSince(e, sw.i) : hiSince(e, sw.i);
    const mo = e.midnightOpen;
    if (g.mo !== 'off') {
      if (!Number.isFinite(mo)) return null;
      // bullish: the false move runs below the midnight open, and the buy is from below it (discount)
      if (g.mo === 'judas' && (dir > 0 ? ext >= mo : ext <= mo)) return null;
      if (g.mo === 'entry' && (dir > 0 ? e.price >= mo : e.price <= mo)) return null;
    }
    st.day = q.dayStart;
    const target = g.ptgt === 'range' ? (dir > 0 ? asia.h : asia.l) : NaN;
    if (g.ptgt === 'range' && (target - e.price) * dir <= 0) return null;
    return { dir, stop: ext, target, why: `Judas ${dir > 0 ? 'below' : 'above'} Asia` };
  },

  ote(e, g, st, ev) {
    const m = ev.mss?.displaced ? ev.mss : ev.bos ? { dir: ev.bos.dir, originI: Math.max(0, e.i - 12), displaced: true } : null;
    if (!m) return null;
    const dir = m.dir;
    if (g.needSweep && !ev.mss?.sweep) return null;
    const lo = dir > 0 ? loSince(e, m.originI) : NaN;
    const hi = dir < 0 ? hiSince(e, m.originI) : NaN;
    const a = dir > 0 ? lo : hi;
    const b = dir > 0 ? hiSince(e, m.originI) : loSince(e, m.originI);
    const leg = Math.abs(b - a);
    if (leg < g.legK * e.atr) return null;
    const entry = b - dir * g.fib * leg;
    const target = g.otgt === 'leg' ? b : g.otgt === 'ext27' ? b + dir * 0.27 * leg : g.otgt === 'ext62' ? b + dir * 0.62 * leg : NaN;
    return { dir, type: 'limit', entry, stop: a, target, why: `${Math.round(g.fib * 100)}% of the leg` };
  },

  smcOb(e, g, st, ev) {
    let z = null;
    if (g.needIdm) {
      if (!ev.idmSwept || !e.idm) return null;
      z = e.obs.filter((o) => o.dir === e.idm.dir && o.state !== 'broken' && !o.touch).pop();
    } else z = ev.mss?.ob ?? null;
    if (!z) return null;
    if (g.needFvg && !z.fvg) return null;
    if (g.needSweep && !z.afterSweep) return null;
    const dir = z.dir;
    const entry = g.at === 'mt' ? z.mt : dir > 0 ? z.top : z.bot;
    return { dir, type: 'limit', entry, stop: dir > 0 ? z.bot : z.top, why: `order block${g.needIdm ? ' after inducement' : ''}` };
  },

  breaker(e, g, st, ev) {
    const z = ev.breaker;
    if (!z) return null;
    if (g.needSweep && !z.afterSweep) return null;
    const dir = z.dir;
    if (g.unicorn && !e.fvgs.some((f) => f.dir === dir && f.state !== 'inv' && f.i >= e.i - 6 && f.bot <= z.top && f.top >= z.bot)) return null;
    const entry = g.at === 'ce' ? z.ce : dir > 0 ? z.top : z.bot;
    const stop = dir > 0 ? Math.min(z.bot, z.afterSweep?.ext ?? z.bot) : Math.max(z.top, z.afterSweep?.ext ?? z.top);
    return { dir, type: 'limit', entry, stop, why: g.unicorn ? 'unicorn' : 'breaker' };
  },

  turtle(e, g, st, ev) {
    if (g.confirm === 'raid') {
      const sw = ev.sweeps.filter((s) => s.raid && liqOk(s, g.level)).pop();
      if (!sw) return null;
      return { dir: -sw.side, stop: sw.ext, why: `raid on ${sw.eq ? 'equal ' : ''}${sw.kind}` };
    }
    for (const dir of [1, -1]) {
      if (ev.cisd !== dir) continue;
      const sw = e.sweeps.filter((s) => s.side === -dir && s.raid && liqOk(s, g.level) && e.i - s.i <= 4).pop();
      if (!sw) continue;
      const ext = dir > 0 ? Math.min(sw.ext, loSince(e, sw.i)) : Math.max(sw.ext, hiSince(e, sw.i));
      return { dir, stop: ext, why: `raid on ${sw.kind}, delivery turned` };
    }
    return null;
  },

  qt(e, g, st, ev) {
    const C = e.cyc[{ day: 'day', sess: 'sess', '90m': 'c90', week: 'week', month: 'month' }[g.cycle]];
    if (!C || C.key === null || st.used === C.key) return null;
    const cur = C.idx;
    const q1 = C.q[0];
    if (!q1) return null;
    // the sequence: AMDX when Q1 stayed inside the last cycle's Q4 (Q1 was the accumulation, Q2 the
    // manipulation); XAMD when it did not (Q1 was the reversal, so Q2 accumulates and Q3 manipulates)
    let seq = g.seq ?? 'any';
    if (seq !== 'any') {
      const p4 = C.prev?.[3];
      if (!p4) return null;
      const amdx = q1.h <= p4.h && q1.l >= p4.l;
      if ((seq === 'amdx' && !amdx) || (seq === 'xamd' && amdx)) return null;
      if (seq === 'auto') seq = amdx ? 'amdx' : 'xamd';
    }
    // the quarter whose range is raided, and the quarters that may trade it
    let ref = 0;
    let ok = cur === 1 || (g.phase === 'q23' && cur === 2);
    if (g.phase === 'q4') {
      // the X: the fourth quarter (and Friday / the fifth week) reverses the third's delivery
      ref = 2;
      ok = cur >= 3;
    } else if (seq === 'xamd') {
      ref = 1;
      ok = cur === 2 || (g.phase === 'q23' && cur === 3);
    }
    if (!ok) return null;
    const R = C.q[ref];
    const next = C.q[ref + 1];
    if (!R || !next) return null;
    // the run since the raided quarter ended (the false move), and the correlated market's
    const j = barAt(e, next.t);
    if (j > e.i) return null;
    const hi = hiSince(e, j);
    const lo = loSince(e, j);
    const tookH = hi > R.h;
    const tookL = lo < R.l;
    if (tookH === tookL) return null;
    const dir = tookL ? 1 : -1;
    const i = e.i;
    const p = e.price;
    if (p >= R.h || p <= R.l) return null;
    const trig = g.trig === 'close' ? (dir > 0 ? e.s.c[i - 1] < R.l : e.s.c[i - 1] > R.h) : trigger(ev, g.trig, dir);
    if (!trig) return null;
    const to = C.to;
    if (g.trueOpen && (!Number.isFinite(to) || (dir > 0 ? p >= to : p <= to))) return null;
    if (g.psp) {
      // SSMT: the correlated market did not take its own level of the same quarter
      const pq = C.pq[ref];
      if (!pq) return null;
      let ph = -Infinity;
      let pl = Infinity;
      for (let x = j; x <= i; x++) {
        if (Number.isFinite(e.ps.h[x])) ph = Math.max(ph, e.ps.h[x]);
        if (Number.isFinite(e.ps.l[x])) pl = Math.min(pl, e.ps.l[x]);
      }
      if (!Number.isFinite(pl) || (dir > 0 ? pl < pq.l : ph > pq.h)) return null;
    }
    st.used = C.key;
    const target = g.qtgt === 'q1' ? (dir > 0 ? R.h : R.l) : g.qtgt === 'to' ? (Number.isFinite(to) ? to : NaN) : NaN;
    const qn = (k) => (k === 4 ? 'X' : `Q${k + 1}`);
    return { dir, stop: dir > 0 ? lo : hi, target, why: `${qn(cur)} ran the ${qn(ref)} ${dir > 0 ? 'low' : 'high'} (${g.cycle} cycle${seq === 'any' ? '' : `, ${seq.toUpperCase()}`})${g.psp ? ', SSMT' : ''}` };
  },

  smt(e, g, st, ev) {
    for (const dir of [1, -1]) {
      if (!trigger(ev, g.trig, dir)) continue;
      const sw = e.sweeps.filter((s) => s.side === -dir && s.smt === true && (!g.raidOnly || s.raid) && e.i - s.i <= g.within).pop();
      if (!sw) continue;
      const ext = dir > 0 ? Math.min(sw.ext, loSince(e, sw.i)) : Math.max(sw.ext, hiSince(e, sw.i));
      return { dir, stop: ext, why: `SMT at ${sw.kind}` };
    }
    return null;
  },

  ifvg(e, g, st, ev) {
    const z = e.fvgs.filter((f) => f.state === 'inv' && f.invI === e.i).pop();
    if (!z) return null;
    if (g.needSweep && !z.invAfterSweep) return null;
    const dir = z.idir;
    const entry = g.at === 'ce' ? z.ce : dir > 0 ? z.top : z.bot;
    const ext = dir > 0 ? loSince(e, z.i - 1) : hiSince(e, z.i - 1);
    return { dir, type: 'limit', entry, stop: ext, why: 'inverted gap' };
  },

  mtf(e, g, st, ev) {
    const i = e.i;
    const h = e.s.h[i];
    const l = e.s.l[i];
    for (const z of e.hfvgs) {
      if (z.state === 'inv' || !(l <= z.top && h >= z.bot)) continue;
      const dir = z.dir;
      if (!trigger(ev, g.trig, dir)) continue;
      const stop = g.stopAt === 'htf' ? (dir > 0 ? z.bot : z.top) : ev.mss?.dir === dir ? ev.mss.origin : ev.cisdExt;
      if (!Number.isFinite(stop)) continue;
      return { dir, stop, why: `${e.htf >= 1440 ? 'daily' : `${e.htf}m`} gap` };
    }
    return null;
  },
};
Object.assign(DECIDE, SCHOOL_DECIDE, MORE_DECIDE, MORE3_DECIDE);

// ----- words

const tfWord = (m) => (m >= 1440 ? `${m / 1440}d` : m >= 60 ? `${m / 60}h` : `${m}m`);

/** "CRT · 5m/1h" */
export function botName(model, g) {
  return `${MODELS[model]?.name ?? model} · ${tfWord(g.tf)}/${tfWord(g.htf)}`;
}

const KZW = { any: '', london: 'London', ny: 'New York', londonNy: 'London + NY', pm: 'NY PM', all: 'killzones', noLunch: 'no NY lunch' };
const BIASW = { none: '', htf: 'HTF bias', day: 'daily bias', open: 'midnight-open bias', trend: 'with trend', moDisc: 'buy below / sell above the midnight open', toTrend: 'with the stacked true opens', toDisc: 'against the stacked true opens (discount)' };

/** the genes that matter, in a trader's words */
export function describe(model, g) {
  const out = [];
  const m = MODELS[model];
  switch (model) {
    case 'crt':
      out.push(`${tfWord(g.htf)} range`, { close: 'on the close', cisd: 'CISD entry', mss: 'MSS entry' }[g.confirm], { mid: 'to 50%', far: 'to the far side', liq: 'to liquidity' }[g.ctgt]);
      if (g.key !== 'none') out.push({ liq: 'at a key level', pd: 'premium/discount', htfFvg: 'into an HTF gap' }[g.key]);
      if (g.at === 'fvg') out.push('enter at the gap');
      break;
    case 'ict2022':
      out.push(`${g.liq === 'any' ? '' : `${g.liq} `}liquidity`, `within ${g.within} bars`, g.at === 'ce' ? 'enter at CE' : 'enter at gap edge');
      if (g.smt) out.push('SMT');
      break;
    case 'silver':
      out.push(g.needSweep ? 'after a sweep' : '', g.at === 'ce' ? 'at CE' : 'at gap edge');
      break;
    case 'po3':
      out.push({ london: 'London Judas', ny: 'NY Judas', both: 'London/NY Judas' }[g.sess], `${g.trig.toUpperCase()} trigger`, { off: '', judas: 'Judas past midnight open', entry: 'enter from discount/premium of midnight open' }[g.mo], { range: 'to the Asia far side', liq: 'to liquidity', rr: `${g.rr}R` }[g.ptgt]);
      break;
    case 'ote':
      out.push(`${Math.round(g.fib * 1000) / 10}% retrace`, `leg ≥ ${g.legK} ATR`, { leg: 'to the leg high', ext27: 'to −0.27', ext62: 'to −0.62', liq: 'to liquidity' }[g.otgt]);
      break;
    case 'smcOb':
      out.push(g.needIdm ? 'after inducement' : 'on the break', g.needFvg ? 'with a gap' : '', g.needSweep ? 'after a sweep' : '', g.at === 'mt' ? 'at mean threshold' : 'at the edge');
      break;
    case 'breaker':
      out.push(g.unicorn ? 'unicorn' : '', g.needSweep ? 'after a sweep' : '', g.at === 'ce' ? 'at CE' : 'at the edge');
      break;
    case 'turtle':
      out.push(`${g.level === 'any' ? 'any' : g.level} levels`, g.confirm === 'raid' ? 'on the raid close' : 'on CISD');
      break;
    case 'qt':
      out.push({ day: 'daily cycle', sess: 'session cycle (90m quarters)', '90m': '90-minute cycle (22.5m quarters)', week: 'weekly cycle', month: 'monthly cycle' }[g.cycle], { q2: 'Q2 only', q23: 'Q2–Q3', q4: 'Q4 / X reversal' }[g.phase], { any: '', amdx: 'AMDX', xamd: 'XAMD', auto: 'AMDX / XAMD read' }[g.seq ?? 'any'], `${g.trig.toUpperCase()} trigger`, g.trueOpen ? 'from the true open' : '', g.psp ? 'SSMT' : '', { q1: 'to the quarter far side', liq: 'to liquidity', rr: `${g.rr}R`, to: 'to the true open' }[g.qtgt]);
      break;
    case 'smt':
      out.push(`${g.trig.toUpperCase()} within ${g.within}`, g.raidOnly ? 'raids only' : '');
      break;
    case 'ifvg':
      out.push(g.needSweep ? 'after a sweep' : '', g.at === 'ce' ? 'at CE' : 'at the edge');
      break;
    case 'mtf':
      out.push(`${tfWord(g.htf)} gap`, `${g.trig.toUpperCase()} trigger`, g.stopAt === 'htf' ? 'stop past the HTF gap' : 'stop at the LTF swing');
      break;
    default:
      out.push(...(schoolWords(model, g) ?? moreWords(model, g) ?? more3Words(model, g) ?? []));
  }
  if (KZW[g.kz] && !m?.ownTime) out.push(KZW[g.kz]);
  if (BIASW[g.bias]) out.push(BIASW[g.bias]);
  if (g.mom) out.push(`only when ${g.mom} of 7 momentum signs agree, in a calm week`);
  else if (g.wt) out.push('only with the larger trend');
  if (NEWS_WORD[g.news]) out.push(`${NEWS_WORD[g.news]} (±${g.nwin ?? 30}m)`);
  if (g.tfix || (!['crt', 'po3', 'qt', 'ote'].includes(model) && !OWN_TARGET.has(model) && !MORE_OWN_TARGET.has(model) && !MORE3_OWN_TARGET.has(model))) out.push(`${g.mom ? 'target ' : g.tfix ? 'target (fitted, not the model’s) ' : ''}${g.tgt === 'liq' ? `liquidity ≥ ${g.minRR}R` : `${g.rr}R`}`);
  if (g.pad) out.push(`stop ${g.pad} ATR past the pattern`);
  out.push(`${g.hold >= 60 ? `${g.hold / 60}h` : `${g.hold}m`} max`);
  if (g.be) out.push(`BE at ${g.be}R`);
  if (g.lk) out.push(`lock ${Math.round((1 - g.lk) * 100)}% of the run from ${g.lkAt ?? 2}R`);
  out.push('out when the move has turned');
  return { title: m?.title ?? model, words: out.filter(Boolean).join(' · ') };
}

/** where each school's ideas come from (the desk shows these) */
export const SOURCES = {
  crt: 'Candle Range Theory: a range candle, a raid of one side and a close back inside; targets the 50% and the far side.',
  ict2022: 'ICT 2022 mentorship model: liquidity → displacement + market structure shift → fair value gap entry.',
  silver: 'ICT Silver Bullet: 3–4, 10–11, 14–15 New York; a fair value gap toward liquidity.',
  po3: 'ICT Power of Three: accumulation (Asia), manipulation (the Judas swing past the midnight open), distribution.',
  ote: 'ICT optimal trade entry: the 62–79% retracement of a displacement leg.',
  smcOb: 'SMC order block with inducement: the liquidity in front of the block taken first.',
  breaker: 'ICT breaker: an order block that failed after a liquidity run; the unicorn adds an overlapping gap.',
  turtle: 'Turtle soup: a raid of resting liquidity and the close back.',
  qt: 'Daye Quarterly Theory: every cycle (month in weeks, week in days, day in sessions, session in 90 minutes, 90 minutes in 22.5) in four quarters plus an X; AMDX or XAMD read from the first quarter, the true open, SSMT between the quarters.',
  smt: 'ICT SMT divergence: correlated markets disagree at a swing — one takes liquidity, the other does not.',
  ifvg: 'ICT inversion fair value gap: a gap closed through flips sides.',
  mtf: 'Top-down: a higher-timeframe gap as the point of interest, a lower-timeframe shift as the entry.',
  ...SCHOOL_SOURCES,
  ...MORE_SOURCES,
  ...MORE3_SOURCES,
};

/** the models a style breeds: the weekly ones only intraday (a scalper's hold cannot reach the week's other side) */
export function modelsFor(style) {
  return MODEL_IDS.filter((m) => !MODELS[m].styles || MODELS[m].styles.includes(style));
}

export { MIN };

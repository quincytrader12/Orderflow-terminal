// The pattern lab: how the Forge studies a bot.
//
// A Forge bot is not an indicator whose settings are nudged until a backtest looks good. It is a sequence
// the market repeats — a range candle raided and closed back inside, liquidity swept then a displaced
// shift with a gap, the manipulation quarter of a cycle — and the bot's job is to trade that sequence as
// cleanly as its own history allows. So a bot is tested the way a pattern trader studies a setup:
//
//   1. every time the pattern occurred is found (before any session, bias or news filter and before any
//      stop, target or hold), with the context it occurred in
//   2. how often it repeats is measured (a week, a coin, the share of weeks it showed up in), and how it
//      resolved: how far price ran its way before the pattern's invalidation, how deep it went against it
//      first, how often it reached ½, 1, 2, 3, 5 R, how long that took
//   3. the execution is chosen from those statistics — the stop past the pattern's own invalidation, the
//      target the measured hit rates pay best for (the model's own, the next liquidity or a multiple of R),
//      the hold, the breakeven, the life of a limit — and the conditions (sessions, bias, news, weekends)
//      under which the pattern resolves clearly better. All of it on the training window only, and taken at
//      the centre of a plateau of neighbouring brackets, never at a lone spike.
//   4. the gauntlet then asks whether the pattern keeps repeating, and keeps its edge, on data the choice
//      never saw (see gauntlet.mjs)
//
// The bracket evaluator below fills orders exactly as the bar simulator (sim.mjs) does — the tests check
// the two agree trade for trade — so the statistics are of trades the bot can really make.
import { Engine } from './concepts.mjs';
import { Bot, MODELS, geneSpace, engineKey, blockedBy, sessionOf, withTrend, momentumOf } from './models.mjs';
import { KZ_IDS } from './time.mjs';
import { NEWS_LEVELS, currentNews } from './news.mjs';
import { FORGE_COSTS, HOUSE, WAIT_MS, PM, managed, lockOf, weakOf, behind, verdictOf, costR, statsOf, warmFrom, STOPS, MAX_RR, MAX_HOLD, MAX_RISK } from './sim.mjs';
import { gaugeOf } from './gauge.mjs';

const MIN = 60_000;
const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** the genes the lab fits from the pattern's statistics; the breeder breeds only the others (the pattern) */
export const FIT_KEYS = new Set(['pad', 'minStop', 'tgt', 'rr', 'minRR', 'be', 'lk', 'lkAt', 'mo', 'ttl', 'hold', 'tfix', 'kz', 'bias', 'news', 'nwin', 'wknd', 'wait', 'wt', 'mom', 'cut']);
export const BIAS_KINDS = ['htf', 'day', 'open', 'trend', 'moDisc', 'toTrend', 'toDisc'];
const NEWS_WINS = [15, 30, 60];
const NEWS_OPTS = NEWS_LEVELS.filter((x) => x !== 'off').flatMap((lv) => NEWS_WINS.map((w) => [lv, w]));
const LADDER = 8;
export const HIT_K = [0.5, 1, 1.5, 2, 3, 4, 5];
/** a pattern that fires more often than this (a coin, a day) is not a pattern but noise */
const MAX_PER_DAY = 40;

// ----- 1. occurrences

/** the pattern's occurrence on this bar, with everything the execution and the filters need later */
function record(e, o, x) {
  const dir = o.dir;
  if (dir !== 1 && dir !== -1) return null;
  const c = e.price;
  let type = o.type ?? 'market';
  let entry = type === 'market' ? c : o.entry;
  if (!(entry > 0) || !Number.isFinite(o.stop)) return null;
  // a limit on the wrong side of price would cross: it is a market order (as finish() does)
  if (type === 'limit' && (entry - c) * dir >= 0) {
    type = 'market';
    entry = c;
  }
  // the untaken liquidity beyond the entry, nearest first (the 'liquidity' target)
  const lad = [];
  for (const lv of e.levels) {
    if (lv.taken || lv.side !== dir) continue;
    const d = (lv.px - entry) * dir;
    if (d > 0) lad.push(d);
  }
  lad.sort((a, b) => a - b);
  let kz = 0;
  KZ_IDS.forEach((id, k) => {
    if (id === 'any' || e.inKz(id)) kz |= 1 << k;
  });
  let bOk = 0;
  BIAS_KINDS.forEach((b, k) => {
    if (e.bias(b) === dir) bOk |= 1 << k;
  });
  const mo = momentumOf(e, dir);
  const book = e.news ?? currentNews();
  let nb = 0;
  NEWS_OPTS.forEach(([lv, w], k) => {
    if (book.blocks(e.ev.t, lv, w)) nb |= 1 << k;
  });
  return {
    x,
    t: e.ev.t,
    tfMs: e.tfMs,
    dir,
    type,
    entry,
    stop: o.stop,
    tgt: Number.isFinite(o.target) ? o.target : NaN,
    far: !!o.far,
    hold: Number.isFinite(o.hold) ? o.hold : NaN,
    atr: e.atr,
    lad: lad.length > LADDER ? lad.slice(0, LADDER) : lad,
    kz,
    bOk,
    nb,
    wk: e.q?.weekend ? 1 : 0,
    tr: withTrend(e, dir) ? 1 : 0,
    // the momentum signs that agree (−1: not known yet) and whether the week is calm enough
    ms: mo.n,
    calm: mo.calm ? 1 : 0,
  };
}

/**
 * Every occurrence of each pattern on one coin. Patterns that share their structural genes share one
 * engine pass. A pattern that fires more than MAX_PER_DAY times a day comes back null.
 * @returns Map id → occurrences (in time order) | null
 */
export function scanCoin(data, specs, { from = 0, to = data.t.length, shouldStop = null } = {}) {
  const groups = new Map();
  for (const b of specs) {
    const k = engineKey(b.g);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b);
  }
  const days = Math.max(1, ((data.t[to - 1] ?? 0) - (data.t[from] ?? 0)) / DAY);
  const cap = Math.max(500, Math.round(MAX_PER_DAY * days));
  const out = new Map();
  for (const list of groups.values()) {
    const g0 = list[0].g;
    const e = new Engine({ tf: g0.tf, htf: g0.htf, anchor: g0.anchor, k: g0.k, dispK: g0.dispK });
    const run = list.map((b) => ({ b, bot: new Bot(b.model, b.g), occ: [], dead: false }));
    const pair = { h: NaN, l: NaN, c: NaN };
    const hasPair = !!data.pc;
    const { t, o, h, l, c, v } = data;
    for (let x = 0; x < to; x++) {
      if (shouldStop && (x & 0x3fff) === 0 && shouldStop()) return null;
      let p = null;
      if (hasPair && data.pc[x] > 0) {
        pair.h = data.ph[x];
        pair.l = data.pl[x];
        pair.c = data.pc[x];
        p = pair;
      }
      if (!e.push(t[x], o[x], h[x], l[x], c[x], v ? v[x] : 0, p) || x < from) continue;
      for (const r of run) {
        if (r.dead) continue;
        const s = r.bot.setup(e);
        if (!s) continue;
        const rec = record(e, s, x);
        if (!rec) continue;
        r.occ.push(rec);
        if (r.occ.length > cap) {
          r.dead = true;
          r.occ = [];
        }
      }
    }
    for (const r of run) out.set(r.b.id, r.dead ? null : r.occ);
  }
  return out;
}

/**
 * Every occurrence on every coin of the basket.
 * @returns Map id → (Map coin → occurrences) | null (null for a pattern that is noise on any coin)
 */
export function scanMany(datas, specs, { shouldStop = null, warmDays = 3 } = {}) {
  const out = new Map(specs.map((b) => [b.id, new Map()]));
  for (const [coin, data] of datas) {
    const from = warmFrom(data.t, warmDays);
    const res = scanCoin(data, specs, { from, shouldStop });
    if (!res) return null;
    for (const b of specs) {
      const m = out.get(b.id);
      if (!m) continue;
      const list = res.get(b.id);
      if (list === null) out.set(b.id, null);
      else m.set(coin, list);
    }
  }
  return out;
}

// ----- 2. one occurrence traded with one bracket (exactly as BotSim fills it)

const OUT = { kind: 0, end: 0, r: 0, net: 0, gross: 0, fill: 0, exit: 0, stop: 0, target: 0, why: '', at: 0, t1: 0, maker: false, riskBps: 0 };

function close(data, z, px, why, makerOut, open, dir, C) {
  let fill = px;
  if (STOPS.has(why) && Number.isFinite(open) && (dir > 0 ? open < px : open > px)) fill = open;
  if (!makerOut) fill *= 1 - (dir * C.slipBps) / 1e4;
  const gross = ((fill - OUT.fill) / OUT.fill) * dir * 1e4;
  const fees = (OUT.maker ? C.makerBps : C.takerBps) + (makerOut ? C.makerBps : C.takerBps);
  const net = gross - fees;
  const riskBps = (Math.abs(OUT.fill - OUT.stop) / OUT.fill) * 1e4;
  OUT.kind = 2;
  OUT.end = z;
  OUT.exit = fill;
  OUT.gross = gross;
  OUT.net = net;
  OUT.riskBps = riskBps;
  OUT.r = riskBps > 0 ? net / riskBps : 0;
  OUT.why = why;
  OUT.t1 = data.t[z] + MIN;
  return OUT;
}

/** the stop, target and hold a bracket gives an occurrence (finish() in models.mjs), or null */
function bracket(oc, p) {
  const dir = oc.dir;
  const entry = oc.entry;
  let stop = oc.stop - dir * p.pad * oc.atr;
  const minRisk = (entry * p.minStop) / 1e4;
  if ((entry - stop) * dir < minRisk) stop = entry - dir * minRisk;
  const risk = (entry - stop) * dir;
  if (!(risk > 0) || risk / entry > MAX_RISK) return null;
  let target = p.tfix ? NaN : oc.far ? entry + dir * risk * MAX_RR : oc.tgt;
  if (!(target > 0) || (target - entry) * dir <= 0) {
    if (p.tgt === 'liq') {
      const need = risk * p.minRR;
      let d = NaN;
      for (let k = 0; k < oc.lad.length; k++)
        if (oc.lad[k] >= need) {
          d = oc.lad[k];
          break;
        }
      target = Number.isFinite(d) ? entry + dir * d : entry + dir * risk * p.rr;
    } else target = entry + dir * risk * p.rr;
  }
  const rr = ((target - entry) * dir) / risk;
  if (rr < p.minRR) return null;
  if (rr > MAX_RR) target = entry + dir * risk * MAX_RR;
  const hold = Number.isFinite(oc.hold) && !p.day ? Math.max(5, Math.min(MAX_HOLD, oc.hold)) : Math.min(MAX_HOLD, p.hold);
  return { stop, target, hold, ttl: ttlOf(oc, p) };
}

/** an order at market that rests at the price instead (sim.mjs HOUSE.wait) */
const rests = (oc, p) => oc.type === 'market' && !!p.wait;
const ttlOf = (oc, p) => oc.t + (rests(oc, p) ? Math.max(WAIT_MS, oc.tfMs) : p.ttl * oc.tfMs);

/** the entry's fill: { y, fill, maker } or { y: -1 } expired at `end`, or null when the data ends first */
function fillOf(data, oc, ttl, C, mkt = oc.type === 'market') {
  const { t, o, h, l } = data;
  const n = t.length;
  const dir = oc.dir;
  const thr = C.thrBps / 1e4;
  for (let y = oc.x + 1; y < n; y++) {
    if (t[y] >= ttl) return { y: -1, end: y };
    if (mkt) return { y, fill: o[y] * (1 + (dir * C.slipBps) / 1e4), maker: false };
    if (dir > 0 ? l[y] <= oc.entry * (1 - thr) : h[y] >= oc.entry * (1 + thr)) return { y, fill: oc.entry, maker: true };
  }
  return null;
}

/**
 * One occurrence traded with bracket p. OUT.kind: 0 no order (the bracket refuses it), 1 the order lapsed
 * unfilled (at OUT.end), 2 a closed trade (closed at OUT.end), 3 still open when the data ends.
 * The returned object is reused: copy what you keep.
 */
export function play(data, oc, p, C = FORGE_COSTS) {
  OUT.kind = 0;
  const b = bracket(oc, p);
  if (!b) return OUT;
  const dir = oc.dir;
  const mkt = oc.type === 'market' && !p.wait;
  const f = fillOf(data, oc, b.ttl, C, mkt);
  if (!f) {
    OUT.kind = 3;
    return OUT;
  }
  if (f.y < 0) {
    OUT.kind = 1;
    OUT.end = f.end;
    return OUT;
  }
  const { t, o, h, l, c } = data;
  const n = t.length;
  const thr = C.thrBps / 1e4;
  const { y, fill, maker } = f;
  const { stop, target } = b;
  if ((fill - stop) * dir <= 0) {
    OUT.kind = 1;
    OUT.end = y;
    return OUT;
  }
  OUT.at = t[y];
  OUT.fill = fill;
  OUT.stop = stop;
  OUT.target = target;
  OUT.maker = maker;
  OUT.peak = 0;
  const until = t[y] + Math.min(b.hold, MAX_HOLD) * MIN;
  const riskF = Math.abs(fill - stop);
  if (dir > 0 ? l[y] <= stop : h[y] >= stop) return close(data, y, stop, 'stop', false, o[y], dir, C);
  if (mkt && (dir > 0 ? h[y] >= target * (1 + thr) : l[y] <= target * (1 - thr))) return close(data, y, target, 'target', true, NaN, dir, C);
  // position management: the paper simulator's rule (sim.mjs manage) on plain numbers, because this walk is most of
  // the breeder's work — one object a minute was a sixth of its time
  const long = dir > 0;
  const signs = managed(p).pm ? (long ? gaugeOf(data).L : gaugeOf(data).S) : null;
  const tgtPx = long ? target * (1 + thr) : target * (1 - thr);
  const rr = Math.abs(target - fill) / riskF;
  const cost = costR(fill, riskF, maker, C);
  let cur = stop;
  let peak = 0;
  let peakT = t[y];
  let fadeT = Infinity; // when a run worth locking has gone wkM minutes without a new best
  let locked = false;
  for (let z = y + 1; z < n; z++) {
    const hz = h[z];
    const lz = l[z];
    if (long ? lz <= cur : hz >= cur) {
      OUT.peak = peak;
      return close(data, z, cur, locked ? 'profit lock' : 'stop', false, o[z], dir, C);
    }
    if (long ? hz >= tgtPx : lz <= tgtPx) {
      OUT.peak = Math.max(peak, rr);
      return close(data, z, target, 'target', true, NaN, dir, C);
    }
    if (t[z] + MIN >= until) {
      OUT.peak = peak;
      return close(data, z, c[z], 'time', false, NaN, dir, C);
    }
    const fav = (long ? hz - fill : fill - lz) / riskF;
    const newPeak = fav > peak;
    if (newPeak) {
      peak = fav;
      peakT = t[z];
      if (peak >= PM.lkAt) fadeT = peakT + PM.wkM * MIN;
    }
    if (!signs || (!newPeak && !signs[z] && t[z] < fadeT)) continue;
    const weak = fadeT < Infinity && weakOf(signs[z], (t[z] - peakT) / MIN);
    const now = ((c[z] - fill) * dir) / riskF;
    let why = signs[z] ? verdictOf(now, peak, rr, (t[z] - t[y]) / MIN, signs[z], cost) : '';
    // the lock only rises when the trade makes a new best, or its move weakens
    if (!why && (newPeak || weak)) {
      const keep = lockOf(peak, rr, weak);
      if (keep > 0) {
        if (now <= keep) why = behind(now);
        else {
          const lvl = fill + dir * riskF * keep;
          if ((lvl - cur) * dir > 0) {
            cur = lvl;
            locked = true;
          }
        }
      }
    }
    if (why) {
      OUT.peak = peak;
      return close(data, z, c[z], why, false, NaN, dir, C);
    }
  }
  OUT.kind = 3;
  return OUT;
}

/** the result in R of an exit (as BotSim.exit) */
function rOf(px, why, makerOut, open, fill, makerIn, stop, dir, C) {
  let x = px;
  if (STOPS.has(why) && Number.isFinite(open) && (dir > 0 ? open < px : open > px)) x = open;
  if (!makerOut) x *= 1 - (dir * C.slipBps) / 1e4;
  const net = ((x - fill) / fill) * dir * 1e4 - (makerIn ? C.makerBps : C.takerBps) - (makerOut ? C.makerBps : C.takerBps);
  const riskBps = (Math.abs(fill - stop) / fill) * 1e4;
  return riskBps > 0 ? net / riskBps : 0;
}

/**
 * One occurrence under several brackets that differ only in the target (no breakeven): one walk along the
 * price path gives them all — the same results as play() for each, at the cost of one.
 * @returns array of R per bracket (null: no trade)
 */
export function playMany(data, oc, ps, C = FORGE_COSTS) {
  const out = new Array(ps.length).fill(null);
  const p0 = ps[0];
  const dir = oc.dir;
  const entry = oc.entry;
  let stop = oc.stop - dir * p0.pad * oc.atr;
  const minRisk = (entry * p0.minStop) / 1e4;
  if ((entry - stop) * dir < minRisk) stop = entry - dir * minRisk;
  const risk = (entry - stop) * dir;
  if (!(risk > 0) || risk / entry > MAX_RISK) return out;
  // each bracket's target (bracket() without the stop part)
  const tg = ps.map((p) => {
    let target = p.tfix ? NaN : oc.far ? entry + dir * risk * MAX_RR : oc.tgt;
    if (!(target > 0) || (target - entry) * dir <= 0) {
      if (p.tgt === 'liq') {
        const need = risk * p.minRR;
        let d = NaN;
        for (let k = 0; k < oc.lad.length; k++)
          if (oc.lad[k] >= need) {
            d = oc.lad[k];
            break;
          }
        target = Number.isFinite(d) ? entry + dir * d : entry + dir * risk * p.rr;
      } else target = entry + dir * risk * p.rr;
    }
    const rr = ((target - entry) * dir) / risk;
    if (rr < p.minRR) return NaN;
    return rr > 8 ? entry + dir * risk * 8 : target;
  });
  if (tg.every((x) => Number.isNaN(x))) return out;
  const hold = Number.isFinite(oc.hold) && !p0.day ? Math.max(5, Math.min(MAX_HOLD, oc.hold)) : Math.min(MAX_HOLD, p0.hold);
  const mkt = oc.type === 'market' && !p0.wait;
  const f = fillOf(data, oc, ttlOf(oc, p0), C, mkt);
  if (!f || f.y < 0) return out;
  const { y, fill, maker } = f;
  if ((fill - stop) * dir <= 0) return out;
  const { t, o, h, l, c } = data;
  const n = t.length;
  const thr = C.thrBps / 1e4;
  // the targets by distance; a target counts as hit when price trades through it by thr
  const order = tg.map((x, k) => k).filter((k) => !Number.isNaN(tg[k])).sort((a, b) => (tg[a] - tg[b]) * dir);
  const hitAt = new Int32Array(ps.length).fill(-1);
  let next = 0;
  const reach = (z) => {
    const best = dir > 0 ? h[z] / (1 + thr) : l[z] / (1 - thr);
    while (next < order.length && (best - tg[order[next]]) * dir >= 0) hitAt[order[next++]] = z;
  };
  const until = t[y] + hold * MIN;
  let end = -1;
  let endR = NaN;
  if (dir > 0 ? l[y] <= stop : h[y] >= stop) {
    end = y;
    endR = rOf(stop, 'stop', false, o[y], fill, maker, stop, dir, C);
  } else {
    if (mkt) reach(y);
    for (let z = y + 1; z < n && next < order.length; z++) {
      if (dir > 0 ? l[z] <= stop : h[z] >= stop) {
        end = z;
        endR = rOf(stop, 'stop', false, o[z], fill, maker, stop, dir, C);
        break;
      }
      reach(z);
      if (t[z] + MIN >= until) {
        end = z;
        endR = rOf(c[z], 'time', false, NaN, fill, maker, stop, dir, C);
        break;
      }
    }
  }
  for (const k of order) {
    if (hitAt[k] >= 0) out[k] = rOf(tg[k], 'target', true, NaN, fill, maker, stop, dir, C);
    else if (end >= 0) out[k] = endR;
  }
  return out;
}

/**
 * How the occurrence resolved, in R of its stop (no costs): the most it ran its way before the stop (or
 * the hold's end), how deep it went against it before reaching 1 R, and how long 1 R took.
 */
function pathOf(data, oc, p, C) {
  const b = bracket(oc, p);
  if (!b) return null;
  const f = fillOf(data, oc, b.ttl, C, oc.type === 'market' && !p.wait);
  if (!f || f.y < 0) return { filled: false };
  const { t, h, l } = data;
  const dir = oc.dir;
  const risk = Math.abs(f.fill - b.stop);
  if (!(risk > 0) || (f.fill - b.stop) * dir <= 0) return { filled: false };
  const until = t[f.y] + b.hold * MIN;
  let adv = 0;
  let mfe = 0;
  let to1 = NaN;
  let mae1 = NaN;
  let stopped = false;
  for (let z = f.y; z < t.length; z++) {
    const a = dir > 0 ? (f.fill - l[z]) / risk : (h[z] - f.fill) / risk;
    const fav = dir > 0 ? (h[z] - f.fill) / risk : (f.fill - l[z]) / risk;
    // the adverse side first, as the simulator assumes
    if (a >= 1) {
      stopped = true;
      break;
    }
    adv = Math.max(adv, a);
    mfe = Math.max(mfe, fav);
    if (mfe >= 1 && Number.isNaN(to1)) {
      to1 = (t[z] - t[f.y]) / MIN;
      mae1 = adv;
    }
    if (t[z] + MIN >= until) break;
  }
  return { filled: true, mfe, mae1, to1, stopped };
}

// ----- the gates, the bracket and the independent instances

/** a bot's execution genes as a bracket */
export function paramsOf(g) {
  return { pad: g.pad ?? 0, minStop: g.minStop ?? 10, tfix: !!g.tfix, tgt: g.tgt ?? 'rr', rr: g.rr ?? 2, minRR: g.minRR ?? 1, be: g.be ?? 0, hold: g.hold ?? 60, ttl: g.ttl ?? 4, lk: g.lk ?? 0, lkAt: g.lkAt ?? 2, mo: g.mo ?? 0, wait: !!g.wait, day: !!g.mom };
}
const pkey = (p) => `${p.raw ? 'raw|' : ''}${p.pad}|${p.minStop}|${p.tfix ? 1 : 0}|${p.tgt}|${p.rr}|${p.minRR}|${p.be}|${p.hold}|${p.ttl}|${p.lk ?? 0}|${p.lkAt ?? 2}|${p.mo ?? 0}|${p.wait ? 1 : 0}${p.day ? 'd' : ''}`;

/** a bot's gates as bit positions in an occurrence's masks */
export function gateOf(g, model) {
  const kzK = MODELS[model]?.ownTime || !g.kz || g.kz === 'any' ? -1 : KZ_IDS.indexOf(g.kz);
  const bK = !g.bias || g.bias === 'none' ? -1 : BIAS_KINDS.indexOf(g.bias);
  const nK = !g.news || g.news === 'off' ? -1 : NEWS_OPTS.findIndex(([lv, w]) => lv === g.news && w === (g.nwin ?? 30));
  return { kzK, bK, nK, wk: !!g.wknd, no: g.no ?? null, cut: g.cut ?? null, wt: !!g.wt, mom: g.mom ?? 0 };
}
const passes = (oc, G) => (!G.wt || oc.tr !== 0) && (!G.mom || !(oc.ms >= 0) || (oc.ms >= G.mom && !!oc.calm)) && (!G.cut || !blockedBy(G.cut, oc.dir, oc.t)) && (!G.no || !blockedBy(G.no, oc.dir, oc.t)) && (G.kzK < 0 || (oc.kz & (1 << G.kzK)) !== 0) && (G.bK < 0 || (oc.bOk & (1 << G.bK)) !== 0) && (G.nK < 0 || (oc.nb & (1 << G.nK)) === 0) && (G.wk || !oc.wk);

/**
 * The pattern's independent instances in [t0, t1): occurrences that pass the gates, one per run — a
 * pattern still standing on the next bars is the same instance, not a new one.
 */
export function instances(occ, G, t0, t1, coolMin) {
  const out = [];
  for (const [coin, list] of occ) {
    if (!list) continue;
    const last = { 1: -Infinity, '-1': -Infinity };
    for (const oc of list) {
      if (oc.t < t0) continue;
      if (oc.t >= t1) break;
      if (!passes(oc, G)) continue;
      const prev = last[oc.dir];
      last[oc.dir] = oc.x;
      if (oc.x - prev <= coolMin) continue;
      out.push({ coin, oc });
    }
  }
  return out;
}

/**
 * The bot's trades from its occurrences, one at a time as the bot trades (no new order while one is
 * pending or open) — what the backtest gives, without another pass of the concept engine.
 */
export function replay(datas, occ, g, model, { costs = FORGE_COSTS, t0 = -Infinity, t1 = Infinity } = {}) {
  const p = paramsOf(g);
  const G = gateOf(g, model);
  const C = { ...FORGE_COSTS, ...costs };
  const out = [];
  for (const [coin, list] of occ) {
    const data = datas.get(coin);
    if (!data || !list) continue;
    let busy = -1;
    for (const oc of list) {
      if (oc.x < busy || oc.t < t0) continue;
      if (oc.t >= t1) break;
      if (!passes(oc, G)) continue;
      const R = play(data, oc, p, C);
      if (R.kind === 0) continue;
      if (R.kind === 3) {
        busy = Infinity;
        continue;
      }
      busy = R.end;
      if (R.kind === 2) out.push({ t0: R.at, t1: R.t1, dir: oc.dir, entry: R.fill, exit: R.exit, stop: R.stop, target: R.target, gross: R.gross, net: R.net, r: R.r, riskBps: R.riskBps, why: R.why, makerIn: R.maker, tag: '', coin, peak: +(R.peak ?? 0).toFixed(2) });
    }
  }
  out.sort((a, b) => a.t0 - b.t0);
  return out;
}

export const tStat = (a, minN) => {
  const n = a.length;
  if (n < minN || n < 2) return -Infinity;
  let s = 0;
  let ss = 0;
  for (const v of a) {
    s += v;
    ss += v * v;
  }
  const m = s / n;
  // the spread is floored at 0.05 R: results that never vary are not infinitely certain
  const sd = Math.max(0.05, Math.sqrt(Math.max(0, (ss - n * m * m) / (n - 1))));
  return (m / sd) * Math.sqrt(n);
};
export const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const clampT = (t) => (t === -Infinity ? -3 : Math.max(-5, Math.min(100, t)));
const quant = (a, q) => {
  if (!a.length) return NaN;
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

/** the lab for one pattern over one basket: memoised trades of each occurrence under each bracket */
export class Lab {
  constructor(datas, occ, model, style, costs) {
    this.datas = datas;
    this.occ = occ;
    this.model = model;
    this.style = style;
    this.C = { ...FORGE_COSTS, ...costs };
    this.memo = new Map();
  }
  /**
   * Work out in advance, one walk per occurrence, every bracket of `ps` that differs from the others only
   * in its target (and has no breakeven).
   */
  prefill(ins, ps) {
    const groups = new Map();
    for (const p of ps) {
      if (p.mo || (!p.raw && (p.be || p.lk))) continue;
      const k = `${p.pad}|${p.minStop}|${p.hold}|${p.ttl}|${p.wait ? 1 : 0}${p.day ? 'd' : ''}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(p);
    }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const ms = list.map((p) => {
        const key = pkey(p);
        let m = this.memo.get(key);
        if (!m) this.memo.set(key, (m = new Map()));
        return m;
      });
      for (const it of ins) {
        if (ms.every((m) => m.has(it.oc))) continue;
        const rs = playMany(this.datas.get(it.coin), it.oc, list, this.C);
        rs.forEach((v, k) => ms[k].set(it.oc, v));
      }
    }
  }

  /** the instances' results in R under bracket p (lapsed and refused orders left out), with their times */
  rs(ins, p) {
    const key = pkey(p);
    let m = this.memo.get(key);
    if (!m) this.memo.set(key, (m = new Map()));
    const r = [];
    const t = [];
    for (const it of ins) {
      let v = m.get(it.oc);
      if (v === undefined) {
        const R = play(this.datas.get(it.coin), it.oc, p, this.C);
        v = R.kind === 2 ? R.r : null;
        m.set(it.oc, v);
      }
      if (v !== null) {
        r.push(v);
        t.push(it.oc.t);
      }
    }
    return { r, t };
  }

  /** the same, each with its occurrence */
  each(ins, p) {
    this.rs(ins, p);
    const m = this.memo.get(pkey(p));
    return ins.map((it) => ({ oc: it.oc, r: m.get(it.oc) })).filter((x) => x.r !== null);
  }
}

/** the target choices: under the momentum rule a multiple of R; without it also the model's own and the next liquidity */
export function targets(sp, hasOwn) {
  const out = [];
  if (HOUSE.mom) return sp.rr.map((k) => ({ fam: 'rr', tfix: true, tgt: 'rr', rr: k, minRR: sp.minRR[0] }));
  if (hasOwn) for (const m of sp.minRR) out.push({ fam: 'own', tfix: false, tgt: 'liq', minRR: m, rr: 2 });
  for (const m of sp.minRR) out.push({ fam: 'liq', tfix: true, tgt: 'liq', minRR: m, rr: 2 });
  for (const k of sp.rr) out.push({ fam: 'rr', tfix: true, tgt: 'rr', rr: k, minRR: sp.minRR[0] });
  return out;
}
const famOf = (p) => (!p.tfix ? 'own' : p.tgt === 'liq' ? 'liq' : 'rr');

/**
 * A grid of brackets scored on the instances, each scored at the centre of its neighbourhood (half its
 * own t, half its neighbours' average) so the pick sits on a plateau. `axes` are [name, values, fam?].
 */
function plateauPick(lab, ins, base, axes, minN) {
  const dims = axes.map((a) => a[1].length);
  const cells = [];
  const idx = new Array(axes.length).fill(0);
  const total = dims.reduce((a, b) => a * b, 1);
  const params = [];
  for (let k = 0; k < total; k++) {
    let r = k;
    for (let d = axes.length - 1; d >= 0; d--) {
      idx[d] = r % dims[d];
      r = Math.floor(r / dims[d]);
    }
    const p = { ...base };
    for (let d = 0; d < axes.length; d++) {
      const v = axes[d][1][idx[d]];
      if (v && typeof v === 'object') Object.assign(p, v);
      else p[axes[d][0]] = v;
    }
    delete p.fam;
    params.push({ co: idx.slice(), p });
  }
  lab.prefill(
    ins,
    params.map((x) => x.p),
  );
  for (const { co, p } of params) {
    const a = lab.rs(ins, p);
    cells.push({ co, p, n: a.r.length, t: tStat(a.r, minN), avg: mean(a.r) });
  }
  const at = new Map(cells.map((c) => [c.co.join(','), c]));
  const nbsOf = (c) => {
    const out = [];
    for (let d = 0; d < axes.length; d++)
      for (const s of [-1, 1]) {
        const co = c.co.slice();
        co[d] += s;
        const x = at.get(co.join(','));
        if (!x) continue;
        // along the target axis, a neighbour is the next choice of the same kind
        if (axes[d][2] && famOf(x.p) !== famOf(c.p)) continue;
        out.push(x);
      }
    return out;
  };
  let best = null;
  for (const c of cells) {
    const nb = nbsOf(c);
    c.s = 0.5 * clampT(c.t) + 0.5 * (nb.length ? mean(nb.map((x) => clampT(x.t))) : clampT(c.t));
    if (c.n >= minN && (!best || c.s > best.s || (c.s === best.s && c.avg > best.avg))) best = c;
  }
  return { best, cells, nbsOf };
}

/** a condition is left out when its trades do worse than the rest by this t, in both halves of the time */
export const COND = { t: 3, minN: 25, wins: 1.5 };

/** mean and its error, days drawn together (trades of one day move together) */
function byDay(ts, rs) {
  const n = rs.length;
  if (!n) return { n: 0, avg: NaN, se: Infinity };
  const avg = mean(rs);
  const days = new Map();
  for (let k = 0; k < n; k++) {
    const d = Math.floor(ts[k] / DAY);
    days.set(d, (days.get(d) ?? 0) + rs[k] - avg);
  }
  let ss = 0;
  for (const v of days.values()) ss += v * v;
  return { n, avg, se: Math.sqrt(ss) / n };
}

/**
 * The slices a pattern's trades are read by. The side is shown but never left out: over sixty days it only says
 * which way the market went, and the momentum rule already takes the side the market is on.
 */
const SLICES = [
  ...['asia', 'london', 'ny', 'late'].map((k) => ({ kind: 'session', id: k, test: (oc) => sessionOf(oc.t) === k, apply: (g) => ({ cut: { ...g.cut, sess: [...(g.cut?.sess ?? []), k] } }) })),
  ...[1, 2, 3, 4, 5, 6, 0].map((k) => ({ kind: 'day', id: String(k), test: (oc) => new Date(oc.t).getUTCDay() === k, apply: (g) => ({ cut: { ...g.cut, dow: [...(g.cut?.dow ?? []), k] } }) })),
  ...[1, -1].map((k) => ({ kind: 'side', id: k > 0 ? 'long' : 'short', test: (oc) => oc.dir === k })),
];
const NEWS_SLICES = NEWS_OPTS.map(([lv, w], k) => ({ kind: 'news', id: `${lv}|${w}`, test: (oc) => (oc.nb & (1 << k)) !== 0, apply: (g) => (g.news === 'off' ? { news: lv, nwin: w } : {}) }));

/** the conditions a pattern clearly loses under, worst first */
function conditions(lab, ins, p, t0, t1, sessions) {
  const a = lab.each(ins, p);
  const lo = Number.isFinite(t0) ? t0 : Math.min(...a.map((x) => x.oc.t));
  const hi = Number.isFinite(t1) ? t1 : Math.max(...a.map((x) => x.oc.t));
  const mid = (lo + hi) / 2;
  const bad = [];
  let tried = 0;
  for (const s of [...SLICES, ...NEWS_SLICES]) {
    if (!s.apply || (s.kind === 'session' && !sessions)) continue;
    tried++;
    const x = a.filter((y) => s.test(y.oc));
    const y = a.filter((z) => !s.test(z.oc));
    if (x.length < COND.minN || y.length < COND.minN) continue;
    const st = (l) => byDay(l.map((z) => z.oc.t), l.map((z) => z.r));
    const X = st(x);
    const Y = st(y);
    const t = (X.avg - Y.avg) / Math.hypot(X.se, Y.se);
    const half = (f) => st(x.filter(f)).avg < st(y.filter(f)).avg;
    if (X.avg < 0 && t <= -COND.t && half((z) => z.oc.t < mid) && half((z) => z.oc.t >= mid)) bad.push({ ...s, t });
  }
  bad.sort((q, r) => q.t - r.t);
  return { bad, tried };
}

/**
 * When and why the pattern wins, loses or breaks even: every instance, whatever the gates, under the bot's
 * bracket, by the momentum behind it, the week, the session, the weekday and the side.
 * v: 'win' | 'lose' | 'even' (enough trades, no lean) | 'few'
 */
export function whenOf(lab, ins, p) {
  const a = lab.each(ins, p);
  const row = (kind, id, test) => {
    const x = a.filter((y) => test(y.oc));
    if (!x.length) return null;
    const s = byDay(x.map((y) => y.oc.t), x.map((y) => y.r));
    const z = s.avg / s.se;
    return { kind, id, n: s.n, avgR: +s.avg.toFixed(3), win: +(x.filter((y) => y.r > 0).length / s.n).toFixed(3), v: s.n < COND.minN ? 'few' : z >= COND.wins ? 'win' : z <= -COND.wins ? 'lose' : 'even' };
  };
  const ms = (lo, hi) => (oc) => oc.ms >= lo && oc.ms <= hi;
  return [
    row('momentum', 'against', ms(0, 2)),
    row('momentum', 'mixed', ms(3, 4)),
    row('momentum', 'with', ms(5, 7)),
    row('week', 'calm', (oc) => oc.ms >= 0 && !!oc.calm),
    row('week', 'wild', (oc) => oc.ms >= 0 && !oc.calm),
    ...SLICES.map((s) => row(s.kind, s.id, s.test)),
  ].filter(Boolean);
}

/**
 * Fit a pattern's execution and conditions from its statistics on [t0, t1).
 * @param spec  the pattern's genes (its execution genes are ignored and replaced)
 * @returns { g, card } or null when the pattern occurred too rarely to judge
 */
export function fitPattern(datas, occ, spec, model, style, { costs = FORGE_COSTS, t0 = -Infinity, t1 = Infinity, minN = 15, lab: shared = null, card = true, quick = null } = {}) {
  if (!occ) return null;
  const sp = geneSpace(model, style);
  // a lab shared between fits (the walk-forward's folds) reuses every trade it already worked out
  const lab = shared ?? new Lab(datas, occ, model, style, costs);
  // every configuration the fit looks at: what the deflated Sharpe and the haircut count as tries
  let tried = 0;
  const cool = 3 * (spec.tf ?? 1);
  let gates = { kz: 'any', bias: 'none', news: 'off', nwin: 30, wknd: true, wt: HOUSE.wt, mom: HOUSE.mom, cut: null };
  let ins = instances(occ, gateOf(gates, model), t0, t1, cool);
  if (ins.length < minN) return null;
  const hasOwn = ins.filter((it) => it.oc.far || (it.oc.tgt > 0 && (it.oc.tgt - it.oc.entry) * it.oc.dir > 0)).length >= 0.3 * ins.length;
  const T = targets(sp, hasOwn);
  const anyLimit = ins.some((it) => it.oc.type === 'limit');
  let ex = { be: PM.be, hold: sp.hold[Math.floor(sp.hold.length / 2)], ttl: anyLimit ? 4 : sp.ttl[0], lk: PM.lk, lkAt: PM.lkAt, mo: 0, wait: HOUSE.wait, day: !!HOUSE.mom };
  // the first pick of the stop and the target reads the raw pattern (no management: one walk prices every
  // target); the second, after the hold and the management are fitted, reads it as it will trade
  const stopTarget = (raw) =>
    plateauPick(
      lab,
      ins,
      raw ? { ...ex, be: 0, lk: 0, mo: 0, raw: true } : ex,
      [
        ['pad', sp.pad],
        ['minStop', sp.minStop],
        ['tgt', T, true],
      ],
      minN,
    );
  const pickST = (raw = false) => {
    const r = stopTarget(raw);
    tried += r.cells.length;
    return r.best;
  };
  // A: the stop and the target, on every instance
  let cell = pickST(true);
  if (!cell) return null;
  // the breeder's quick look: not one of the few hundred brackets makes this pattern pay (or only barely, which is
  // what the best of hundreds of tries gives on noise) — its hold, conditions and management are not worth fitting
  const rough = cell.t;
  if (quick !== null && !(rough > quick)) return null;
  let p = { ...cell.p, raw: false, be: ex.be, lk: ex.lk, lkAt: ex.lkAt, mo: ex.mo, wait: ex.wait, day: ex.day };
  // the conditions this pattern loses under, found on all of its instances with the larger trend (many more than
  // the momentum rule lets through) and left out only on strong evidence
  const found = conditions(lab, instances(occ, gateOf({ ...gates, mom: 0 }, model), t0, t1, cool), p, t0, t1, !MODELS[model]?.ownTime);
  tried += found.tried;
  for (const c of found.bad) {
    const G = { ...gates, ...c.apply(gates) };
    if (instances(occ, gateOf(G, model), t0, t1, cool).length >= Math.max(minN, 0.6 * ins.length)) gates = G;
  }
  ins = instances(occ, gateOf(gates, model), t0, t1, cool);
  if (ins.length < minN) return null;
  // B: the hold and the life of a limit, at that stop and target (the position manager is the same for every bot: sim.mjs PM)
  const tStop = { pad: p.pad, minStop: p.minStop, tfix: p.tfix, tgt: p.tgt, rr: p.rr, minRR: p.minRR };
  const bRes = plateauPick(
    lab,
    ins,
    tStop,
    [
      ['hold', sp.hold],
      ['ttl', anyLimit ? sp.ttl : [ex.ttl]],
    ],
    minN,
  );
  tried += bRes.cells.length;
  const b = bRes.best;
  if (b) ex = { ...ex, hold: b.p.hold, ttl: b.p.ttl };
  // C: the stop and the target again, with that hold, on the instances the conditions keep
  cell = pickST();
  if (!cell) return null;
  p = cell.p;
  const g = { ...spec, pad: p.pad, minStop: p.minStop, tfix: p.tfix, tgt: p.tgt, rr: p.rr, minRR: p.minRR, be: p.be, hold: p.hold, ttl: p.ttl, lk: p.lk ?? 0, lkAt: p.lkAt ?? 2, wait: !!p.wait, ...gates };
  return { g, tried, rough, card: card ? cardOf(datas, occ, g, model, style, { costs, t0, t1, lab }) : null };
}

/**
 * What the pattern is, in numbers, on [t0, t1) under a bot's gates and bracket: how often it repeats,
 * how it resolves, what the bracket made of it, and where it works best.
 */
export function cardOf(datas, occ, g, model, style, { costs = FORGE_COSTS, t0, t1, lab = null } = {}) {
  if (!occ) return null;
  const L = lab ?? new Lab(datas, occ, model, style, costs);
  const p = paramsOf(g);
  const cool = 3 * (g.tf ?? 1);
  const G = gateOf(g, model);
  const ins = instances(occ, G, t0, t1, cool);
  const lo = Number.isFinite(t0) ? t0 : Math.min(...ins.map((x) => x.oc.t));
  const hi = Number.isFinite(t1) ? t1 : Math.max(...ins.map((x) => x.oc.t)) + 1;
  const weeks = Math.max(1 / 7, (hi - lo) / WEEK);
  const wk = new Set(ins.map((it) => Math.floor((it.oc.t - lo) / WEEK)));
  const coins = {};
  for (const it of ins) coins[it.coin] = (coins[it.coin] ?? 0) + 1;
  const paths = ins.map((it) => pathOf(datas.get(it.coin), it.oc, p, L.C)).filter(Boolean);
  const filled = paths.filter((x) => x.filled);
  const hit = HIT_K.map((k) => [k, filled.length ? filled.filter((x) => x.mfe >= k).length / filled.length : NaN]);
  const won = filled.filter((x) => x.mfe >= 1);
  const a = L.rs(ins, p);
  const months = new Map();
  a.t.forEach((t, k) => {
    const m = Math.floor((t - lo) / (30 * DAY));
    months.set(m, (months.get(m) ?? 0) + a.r[k]);
  });
  const r3 = (x) => (Number.isFinite(x) ? +x.toFixed(3) : null);
  return {
    n: ins.length,
    perWeek: r3(ins.length / weeks),
    weeks: r3(wk.size / Math.max(1, Math.ceil(weeks))),
    coins,
    long: r3(ins.length ? ins.filter((x) => x.oc.dir > 0).length / ins.length : NaN),
    fill: r3(paths.length ? filled.length / paths.length : NaN),
    hit: hit.map(([k, v]) => [k, r3(v)]),
    mfe: [r3(quant(filled.map((x) => x.mfe), 0.25)), r3(quant(filled.map((x) => x.mfe), 0.5)), r3(quant(filled.map((x) => x.mfe), 0.75))],
    mae1: r3(quant(won.map((x) => x.mae1), 0.5)),
    mae1hi: r3(quant(won.map((x) => x.mae1), 0.8)),
    to1: r3(quant(won.map((x) => x.to1), 0.5)),
    exp: { n: a.r.length, avgR: r3(mean(a.r)), winRate: r3(a.r.length ? a.r.filter((x) => x > 0).length / a.r.length : NaN), t: r3(tStat(a.r, 2)) },
    months: { up: [...months.values()].filter((x) => x > 0).length, of: months.size },
    when: whenOf(L, instances(occ, gateOf({ wknd: true }, model), t0, t1, cool), p),
  };
}

/** a bracket's neighbours (one step of the stop padding, the minimum stop, the target or the hold) */
export function bracketNeighbours(g, model, style, hasOwn) {
  const sp = geneSpace(model, style);
  const T = targets(sp, hasOwn);
  const p = paramsOf(g);
  const out = [];
  const step = (list, v, s) => {
    const i = list.indexOf(v);
    return i < 0 || i + s < 0 || i + s >= list.length ? undefined : list[i + s];
  };
  for (const s of [-1, 1]) {
    for (const k of ['pad', 'minStop', 'hold']) {
      const v = step(sp[k], p[k], s);
      if (v !== undefined) out.push({ ...p, [k]: v });
    }
    const ti = T.findIndex((x) => famOf(x) === famOf(p) && x.tgt === p.tgt && (x.fam === 'rr' ? x.rr === p.rr : x.minRR === p.minRR));
    const nx = ti >= 0 ? T[ti + s] : undefined;
    if (nx && nx.fam === T[ti].fam) {
      const q = { ...p, ...nx };
      delete q.fam;
      out.push(q);
    }
  }
  return out;
}

/**
 * The gauntlet's pattern test, on data the fit never saw:
 *   repeats  the pattern still occurs, out of sample, at least half as often a week as in training
 *   edge     its instances, traded with the fitted bracket, are still in profit out of sample
 *   plateau  at least two thirds of the neighbouring brackets are in profit there too
 * Also gives the bracket grid's segment scores for the probability of overfitting.
 */
export function patternTest(datas, occ, g, model, style, w, { costs = FORGE_COSTS, minOos = 5 } = {}) {
  const lab = new Lab(datas, occ, model, style, costs);
  const cool = 3 * (g.tf ?? 1);
  const G = gateOf(g, model);
  const p = paramsOf(g);
  const isI = instances(occ, G, w.tFrom, w.tSplit, cool);
  const oosI = instances(occ, G, w.tSplit, w.tTo, cool);
  const allI = instances(occ, G, w.tFrom, w.tTo, cool);
  const isW = Math.max(1 / 7, (w.tSplit - w.tFrom) / WEEK);
  const oosW = Math.max(1 / 7, (w.tTo - w.tSplit) / WEEK);
  const repeat = { is: isI.length / isW, oos: oosI.length / oosW, nOos: oosI.length };
  const oosR = lab.rs(oosI, p).r;
  const edge = { n: oosR.length, avgR: mean(oosR) };
  const hasOwn = allI.filter((it) => it.oc.far || (it.oc.tgt > 0 && (it.oc.tgt - it.oc.entry) * it.oc.dir > 0)).length >= 0.3 * allI.length;
  // the neighbouring brackets, on the held-out data: the edge is the pattern's, not one exact bracket's
  const nb = bracketNeighbours(g, model, style, hasOwn).map((q) => mean(lab.rs(oosI, q).r));
  const good = nb.filter((x) => x > 0).length;
  // the probability of overfitting: every stop × target the fit chose among, scored by eighths of the history
  const sp = geneSpace(model, style);
  const span = (w.tTo - w.tFrom) / 8;
  const matrix = [];
  const grid = [];
  for (const pad of sp.pad)
    for (const minStop of sp.minStop)
      for (const T of targets(sp, hasOwn)) {
        const q = { ...p, pad, minStop, ...T };
        delete q.fam;
        grid.push(q);
      }
  lab.prefill(allI, grid);
  for (const q of grid) {
    const a = lab.rs(allI, q);
    const row = new Array(8).fill(0);
    a.t.forEach((t, k) => {
      const s = Math.floor((t - w.tFrom) / span);
      if (s >= 0 && s < 8) row[s] += a.r[k];
    });
    matrix.push(row);
  }
  const ok = repeat.nOos >= minOos && repeat.oos >= 0.5 * repeat.is && edge.avgR > 0 && nb.length > 0 && good >= Math.ceil((2 / 3) * nb.length);
  return { ok, repeat, edge, plateau: { good, of: nb.length, avg: nb.length ? mean(nb.map((x) => (Number.isFinite(x) ? x : -0.2))) : NaN, cells: nb.map((x) => (Number.isFinite(x) ? +x.toFixed(3) : null)) }, matrix, oosCard: cardOf(datas, occ, g, model, style, { costs, t0: w.tSplit, t1: w.tTo, lab }) };
}

/**
 * Walk-forward of the lab itself: on each anchored fold the execution and conditions are fitted again from
 * the pattern's statistics up to that fold, then traded on the fold after.
 */
export function patternWalk(datas, occ, spec, model, style, w, { costs = FORGE_COSTS, minN = 15, folds = 5 } = {}) {
  const span = (w.tTo - w.tFrom) / (folds + 1);
  let oosSum = 0;
  let oosN = 0;
  let isAvg = 0;
  let oosAvg = 0;
  let used = 0;
  // purged: the fit stops an embargo before each test fold, so no training trade is still open in it
  const emb = embargoMs(spec);
  const lab = new Lab(datas, occ, model, style, costs);
  for (let k = 1; k <= folds; k++) {
    const tIs = w.tFrom + k * span;
    const f = fitPattern(datas, occ, spec, model, style, { costs, t0: w.tFrom, t1: tIs - emb, minN: Math.max(5, Math.round(minN / 3)), lab });
    if (!f) continue;
    const is = statsOf(replay(datas, occ, f.g, model, { costs, t0: w.tFrom, t1: tIs - emb }));
    const o = statsOf(replay(datas, occ, f.g, model, { costs, t0: tIs, t1: tIs + span }));
    if (!o.trades || !is.trades) continue;
    used++;
    oosSum += o.sumR;
    oosN += o.trades;
    isAvg += is.avgR;
    oosAvg += o.avgR;
  }
  const wfe = used && isAvg > 0 ? oosAvg / isAvg : NaN;
  return { folds: used, oosSumR: oosSum, oosTrades: oosN, oosAvgR: oosN ? oosSum / oosN : NaN, wfe, ok: used >= 3 && oosSum > 0 && wfe >= 0.4 };
}

/**
 * How long a trade of a bot can stay open: its order life plus its longest hold (an hour at least). The
 * purge and embargo of every fit/test split: training stops this long before the test begins.
 */
export function embargoMs(g) {
  return Math.max(60, (Number(g?.ttl) || 0) + (Number(g?.hold) || 0)) * MIN;
}

/** the pattern genes of a bot (what the breeder breeds and what identifies the pattern) */
export function patternKey(model, g) {
  return `${model}:${Object.keys(g)
    .filter((k) => !FIT_KEYS.has(k))
    .sort()
    .map((k) => `${k}=${g[k]}`)
    .join(',')}`;
}

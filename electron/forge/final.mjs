// The final check before live money: the four robustness tests too heavy for every re-tune, run once for a
// bot's settings in the Forge's background thread, one small step at a time (so re-tunes come first and the
// terminal never waits on it):
//
//   1  entry delay   every entry one bar late — an edge that needs the perfect bar is not one
//   2  jitter        100 runs with each setting nudged a grid step at random (a 20% chance each): a plateau
//                    holds, a peak falls off
//   3  price noise   12 runs on candles with noise of 15% of a bar's range added to every price, the pattern
//                    found again and traded with the same settings
//   4  permutation   Masters' test: the minutes of each time of day shuffled between days (the market's daily
//                    rhythm kept, any real sequence destroyed), the pattern found and fitted again — the real
//                    fit must beat the shuffled ones: p = (k + 1) / (m + 1) < 0.05 over 60 shuffles, stopping
//                    as soon as it cannot pass
import { forgetGauge } from './gauge.mjs';
import { statsOf, FORGE_COSTS } from './sim.mjs';
import { MIN_TRADES, windows } from './gauntlet.mjs';
import { scanMany, fitPattern, replay, embargoMs, FIT_KEYS } from './patterns.mjs';
import { geneSpace } from './models.mjs';

const MIN = 60_000;
const DAY = 86_400_000;

export const FINAL = {
  perms: 60,
  /** shuffles beating the real fit at which the test stops: (3 + 1) / 61 ≥ 0.05 */
  permFail: 3,
  alpha: 0.05,
  noise: 12,
  noiseK: 0.15,
  noiseUp: 0.75,
  jitter: 100,
  jitterP: 0.2,
  /** the share of the original edge the median noisy and jittered runs must keep */
  keep: 0.5,
  /** the lockbox share of the window (as the optimisation's): the permutation test fits on the rest */
  lockbox: 0.2,
};

function rng(seed = 1) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const median = (a) => {
  if (!a.length) return NaN;
  const s = a.slice().sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const num = (x, d = 3) => (Number.isFinite(x) ? +x.toFixed(d) : null);
const key = (bot) => JSON.stringify(bot.g);
export const finalKey = key;

/** the scan of one bot's pattern on a basket */
const scan = (datas, bot, shouldStop) => scanMany(datas, [{ id: 'x', model: bot.model, g: bot.g }], { shouldStop })?.get('x') ?? null;

/** the shuffled or noisy copies are written into these, one set per coin, made once */
export function buffers(datas) {
  const out = new Map();
  for (const [coin, d] of datas) {
    const n = d.t.length;
    const b = { ...d, o: new Float32Array(n), h: new Float32Array(n), l: new Float32Array(n), c: new Float32Array(n), v: new Float32Array(n) };
    if (d.pc) {
      b.ph = new Float32Array(n);
      b.pl = new Float32Array(n);
      b.pc = new Float32Array(n);
    }
    out.set(coin, b);
  }
  return out;
}

/** the minutes of each time of day (indices from 1), for the shuffle; and each bar's typical range, for the noise */
export function prep(datas) {
  const out = new Map();
  for (const [coin, d] of datas) {
    const n = d.t.length;
    const byMin = new Map();
    for (let x = 1; x < n; x++) {
      const m = Math.floor((d.t[x] % DAY) / MIN);
      let a = byMin.get(m);
      if (!a) byMin.set(m, (a = []));
      a.push(x);
    }
    const rng = new Float32Array(n);
    let s = 0;
    const W = 30;
    for (let x = 0; x < n; x++) {
      s += d.h[x] - d.l[x];
      if (x >= W) s -= d.h[x - W] - d.l[x - W];
      rng[x] = s / Math.min(x + 1, W);
    }
    out.set(coin, { groups: [...byMin.values()].map((a) => Int32Array.from(a)), rng });
  }
  return out;
}

/** a copy of the basket with each time of day's minutes shuffled between days (returns and bar shapes kept) */
export function permute(datas, P, B, r) {
  for (const [coin, d] of datas) {
    const b = B.get(coin);
    forgetGauge(b);
    const { groups } = P.get(coin);
    const n = d.t.length;
    const map = new Int32Array(n);
    for (let x = 0; x < n; x++) map[x] = x;
    for (const g of groups) {
      // Fisher-Yates on the group's slots
      const a = Array.from(g);
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(r() * (i + 1));
        const t = a[i];
        a[i] = a[j];
        a[j] = t;
      }
      for (let i = 0; i < g.length; i++) map[g[i]] = a[i];
    }
    b.o[0] = d.o[0];
    b.h[0] = d.h[0];
    b.l[0] = d.l[0];
    b.c[0] = d.c[0];
    b.v[0] = d.v ? d.v[0] : 0;
    let pPrev = d.pc ? d.pc[0] : NaN;
    if (d.pc) {
      b.ph[0] = d.ph[0];
      b.pl[0] = d.pl[0];
      b.pc[0] = d.pc[0];
    }
    for (let x = 1; x < n; x++) {
      const j = map[x];
      const base = b.c[x - 1];
      const ref = d.c[j - 1];
      if (!(ref > 0) || !(base > 0)) {
        b.o[x] = b.h[x] = b.l[x] = b.c[x] = base;
      } else {
        const k = base / ref;
        b.o[x] = d.o[j] * k;
        b.h[x] = d.h[j] * k;
        b.l[x] = d.l[j] * k;
        b.c[x] = d.c[j] * k;
      }
      b.v[x] = d.v ? d.v[j] : 0;
      if (d.pc) {
        const pr = d.pc[j - 1];
        if (d.pc[j] > 0 && pr > 0 && pPrev > 0) {
          const k = pPrev / pr;
          b.ph[x] = d.ph[j] * k;
          b.pl[x] = d.pl[j] * k;
          b.pc[x] = d.pc[j] * k;
          pPrev = b.pc[x];
        } else {
          b.ph[x] = b.pl[x] = b.pc[x] = NaN;
          if (d.pc[x] > 0 && !(pPrev > 0)) pPrev = d.pc[x];
        }
      }
    }
  }
  return B;
}

/** a copy of the basket with noise of `k` × the bar's typical range added to each price */
export function noisy(datas, P, B, r, k) {
  const gauss = () => {
    const u = Math.max(1e-12, r());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
  };
  for (const [coin, d] of datas) {
    const b = B.get(coin);
    forgetGauge(b);
    const { rng: R } = P.get(coin);
    const n = d.t.length;
    for (let x = 0; x < n; x++) {
      const s = k * R[x];
      const o = d.o[x] + gauss() * s;
      const c = d.c[x] + gauss() * s;
      const h = d.h[x] + gauss() * s;
      const l = d.l[x] + gauss() * s;
      b.o[x] = o;
      b.c[x] = c;
      b.h[x] = Math.max(o, c, h, l);
      b.l[x] = Math.min(o, c, h, l);
      b.v[x] = d.v ? d.v[x] : 0;
      if (d.pc) {
        b.ph[x] = d.ph[x];
        b.pl[x] = d.pl[x];
        b.pc[x] = d.pc[x];
      }
    }
  }
  return B;
}

/** each numeric setting moved a grid step up or down, each with chance p */
export function jitterGenes(g, model, style, r, p = FINAL.jitterP) {
  const sp = geneSpace(model, style);
  const out = { ...g };
  for (const k of FIT_KEYS) {
    const list = sp[k];
    if (!Array.isArray(list) || list.length < 2 || !list.every((v) => typeof v === 'number')) continue;
    const i = list.indexOf(g[k]);
    if (i < 0 || r() >= p) continue;
    const j = Math.max(0, Math.min(list.length - 1, i + (r() < 0.5 ? -1 : 1)));
    out[k] = list[j];
  }
  return out;
}

/** every occurrence one bar later */
function delayed(datas, occ) {
  const out = new Map();
  for (const [coin, list] of occ) {
    const d = datas.get(coin);
    if (!list || !d) continue;
    const n = d.t.length;
    out.set(
      coin,
      list.filter((oc) => oc.x + 2 < n).map((oc) => ({ ...oc, x: oc.x + 1, t: d.t[oc.x + 1] })),
    );
  }
  return out;
}

/**
 * A new final check for one bot on a basket: `{ bot, datas, phase, ... }`. Step it with finalStep() until
 * `done`; each step is one unit of work (a scan, a fit, or a batch of replays).
 */
export function newFinal(datas, bot, { costs = FORGE_COSTS, seed = 7 } = {}) {
  const w = windows(datas);
  const t0 = w.tFrom;
  const t1 = w.tTo;
  const tH = t0 + (t1 - t0) * (1 - FINAL.lockbox);
  return {
    bot,
    gKey: key(bot),
    datas,
    costs,
    w: { t0, tH, t1 },
    emb: embargoMs(bot.g),
    minN: MIN_TRADES[bot.style ?? 'scalp'] ?? 15,
    r: rng(seed),
    phase: 'base',
    occ: null,
    base: null,
    real: NaN,
    delay: null,
    jit: [],
    noise: [],
    perm: { m: 0, k: 0, scores: [] },
    P: null,
    B: null,
    done: false,
    result: null,
    started: Date.now(),
  };
}

/** the units of work in all (for the progress bar) */
export const finalUnits = () => 2 + Math.ceil(FINAL.jitter / 25) + FINAL.noise + FINAL.perms;

/** the fitted score of the procedure: the in-sample t of the settings its fit chooses */
function fitScore(st, datas, occ) {
  if (!occ) return -Infinity;
  const { bot, costs, w, emb, minN } = st;
  const f = fitPattern(datas, occ, bot.g, bot.model, bot.style ?? 'scalp', { costs, t0: w.t0, t1: w.tH - emb, minN, card: false });
  if (!f) return -Infinity;
  const s = statsOf(replay(datas, occ, f.g, bot.model, { costs, t0: w.t0, t1: w.tH }));
  return Number.isFinite(s.t) ? s.t : -Infinity;
}

/** one unit of work; returns the progress { done, of } */
export function finalStep(st, { shouldStop = null } = {}) {
  if (st.done) return progress(st);
  const { bot, datas, costs, w } = st;
  const model = bot.model;
  const style = bot.style ?? 'scalp';
  const runAll = (g, occ) => statsOf(replay(datas, occ, g, model, { costs, t0: w.t0, t1: w.t1 }));
  if (st.phase === 'base') {
    st.occ = scan(datas, bot, shouldStop);
    if (!st.occ) return finish(st, 'its pattern could not be found on the candles');
    st.base = runAll(bot.g, st.occ);
    if (!(st.base.trades >= st.minN) || !(st.base.avgR > 0)) return finish(st, 'its settings do not make money on the whole window');
    st.real = fitScore(st, datas, st.occ);
    if (!Number.isFinite(st.real)) return finish(st, 'its pattern is too rare to fit');
    st.phase = 'delay';
  } else if (st.phase === 'delay') {
    const s = statsOf(replay(datas, delayed(datas, st.occ), bot.g, model, { costs, t0: w.t0, t1: w.t1 }));
    st.delay = { avgR: s.avgR, trades: s.trades };
    st.phase = 'jitter';
  } else if (st.phase === 'jitter') {
    for (let i = 0; i < 25 && st.jit.length < FINAL.jitter; i++) {
      const s = runAll(jitterGenes(bot.g, model, style, st.r), st.occ);
      st.jit.push(s.trades ? s.avgR : 0);
    }
    if (st.jit.length >= FINAL.jitter) {
      st.phase = 'noise';
      st.P = prep(datas);
      st.B = buffers(datas);
    }
  } else if (st.phase === 'noise') {
    const B = noisy(datas, st.P, st.B, st.r, FINAL.noiseK);
    const occ = scan(B, bot, shouldStop);
    const s = occ ? statsOf(replay(B, occ, bot.g, model, { costs, t0: w.t0, t1: w.t1 })) : { trades: 0, avgR: NaN };
    st.noise.push(s.trades ? s.avgR : 0);
    if (st.noise.length >= FINAL.noise) st.phase = 'perm';
  } else if (st.phase === 'perm') {
    const B = permute(datas, st.P, st.B, st.r);
    const score = fitScore(st, B, scan(B, bot, shouldStop));
    st.perm.m++;
    st.perm.scores.push(Number.isFinite(score) ? +score.toFixed(2) : null);
    if (score >= st.real) st.perm.k++;
    if (st.perm.k >= FINAL.permFail || st.perm.m >= FINAL.perms) return finish(st);
  }
  return progress(st);
}

function progress(st) {
  const of = finalUnits();
  const done = st.done ? of : st.phase === 'base' ? 0 : st.phase === 'delay' ? 1 : st.phase === 'jitter' ? 2 + Math.floor(st.jit.length / 25) : st.phase === 'noise' ? 2 + Math.ceil(FINAL.jitter / 25) + st.noise.length : 2 + Math.ceil(FINAL.jitter / 25) + FINAL.noise + st.perm.m;
  return { done, of, phase: st.phase };
}

function finish(st, fail = null) {
  const base = st.base?.avgR ?? NaN;
  const tests = [];
  if (!fail) {
    const d = st.delay;
    tests.push({ k: 'delay', label: 'Entry one bar late', v: `${num(d.avgR)}R · ${base > 0 ? Math.round((d.avgR / base) * 100) : 0}%`, need: '> 0', ok: d.avgR > 0 });
    const jm = median(st.jit);
    const jUp = st.jit.filter((x) => x > 0).length;
    tests.push({ k: 'jitter', label: `Settings jittered ×${st.jit.length}`, v: `${num(jm)}R · ${jUp}/${st.jit.length} up`, need: `median > 0 · ≥ ${Math.round(FINAL.keep * 100)}%`, ok: jm > 0 && jm >= FINAL.keep * base });
    const nm = median(st.noise);
    const nUp = st.noise.filter((x) => x > 0).length;
    tests.push({ k: 'noise', label: `Price noise ${Math.round(FINAL.noiseK * 100)}% ×${st.noise.length}`, v: `${num(nm)}R · ${nUp}/${st.noise.length} up`, need: `≥ ${Math.round(FINAL.noiseUp * 100)}% up · median ≥ ${Math.round(FINAL.keep * 100)}%`, ok: nUp >= Math.ceil(FINAL.noiseUp * st.noise.length) && nm >= FINAL.keep * base });
    const p = (st.perm.k + 1) / (st.perm.m + 1);
    tests.push({ k: 'perm', label: `Permutation (${st.perm.m} shuffles)`, v: `p ${num(p, 3)} · ${st.perm.k} beat it`, need: `p < ${FINAL.alpha}`, ok: st.perm.m >= FINAL.perms && p < FINAL.alpha });
  }
  st.result = {
    gKey: st.gKey,
    pass: !fail && tests.every((t) => t.ok),
    why: fail ?? (tests.every((t) => t.ok) ? 'passed every final test' : `failed: ${tests.filter((t) => !t.ok).map((t) => t.label.toLowerCase()).join(', ')}`),
    tests,
    base: { avgR: num(base), trades: st.base?.trades ?? 0 },
    real: num(st.real, 2),
    p: st.perm.m ? num((st.perm.k + 1) / (st.perm.m + 1), 3) : null,
    ms: Date.now() - st.started,
  };
  st.done = true;
  // let the copies go
  st.P = null;
  st.B = null;
  st.occ = null;
  return progress(st);
}

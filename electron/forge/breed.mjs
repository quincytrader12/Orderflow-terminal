// The Forge breeder: an island per trade model (so CRT never crowds out Quarterly Theory). What it breeds
// is the pattern — the model's own genes and the engine's structure (timeframes, swing size, displacement):
// each generation's children are drawn from the island's best patterns, mutated or crossed, with a share of
// fresh random ones so the search never stops exploring. The execution — stop, target, hold, breakeven,
// order life — and the conditions — sessions, bias, news, weekends — are not bred or nudged: the pattern lab
// (patterns.mjs) finds every occurrence of the pattern, measures how often it repeats and how it resolves,
// and fits them from those statistics. Everything is chosen on the training window only; the held-out
// window is looked at only by the gauntlet.
import { modelsFor, randomGenes, mutate, cross, STRUCT, engineKey, fixGenes } from './models.mjs';
import { runMany, slice } from './backtest.mjs';
import { statsOf, FORGE_COSTS } from './sim.mjs';
import { windows, trainScore, passesTrained, judge, stageAt, MIN_TRADES, MIN_OOS } from './gauntlet.mjs';
import { scanMany, fitPattern, replay, cardOf, FIT_KEYS, patternKey } from './patterns.mjs';

const ELITE = 6;

/** the fitted execution holds up on the part of the training window it was not fitted on */
export function validates(val, style) {
  return val.trades >= MIN_OOS[style] && val.avgR > 0 && val.t >= 1 && val.pf >= 1.1;
}

export class Breeder {
  /**
   * @param o.datas  Map coin → 1-minute data (the basket every bot trades)
   * @param o.style  'scalp' | 'intraday'
   * @param o.models the models to breed (all by default)
   */
  constructor({ datas, style = 'scalp', models = modelsFor(style), costs = FORGE_COSTS, seed = Date.now(), perGen = 72 } = {}) {
    this.datas = datas;
    this.style = style;
    this.costs = costs;
    // every island gets at least two children a generation: the generation grows with the models
    this.perGen = Math.max(perGen, models.length * 3);
    let s = seed >>> 0 || 1;
    this.rnd = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    this.w = windows(datas);
    this.islands = new Map(models.map((m) => [m, { elite: [], tried: 0, seen: new Set(), best: -Infinity, passed: 0 }]));
    this.gen = 0;
    this.tested = 0;
    /** the latest bots past training, whatever became of them (what the desk shows as near misses) */
    this.near = [];
    this.nextId = 1;
  }

  /** newer candles: the same parents, the windows of the new data */
  setData(datas) {
    this.datas = datas;
    this.w = windows(datas);
  }

  /** a share of the generation for each island: better islands get more, none gets fewer than two */
  shares() {
    const isl = [...this.islands.entries()];
    const w = isl.map(([, x]) => Math.exp(Math.max(-2, Math.min(3, Number.isFinite(x.best) ? x.best : 0)) / 1.5));
    const tot = w.reduce((a, b) => a + b, 0);
    return isl.map(([m], k) => [m, Math.max(2, Math.round((this.perGen * w[k]) / tot))]);
  }

  /**
   * The generation's engines: every concept engine costs a full pass over the history, so a generation
   * shares a few — the structures of the best parents, one of them nudged, and one new.
   */
  structs(n = 4) {
    const r = this.rnd;
    const sp = STRUCT[this.style];
    const pickS = (g) => fixGenes({ tf: g.tf, htf: g.htf, anchor: g.anchor, k: g.k, dispK: g.dispK }, this.style);
    const ranked = [...this.islands.values()].flatMap((I) => I.elite).sort((a, b) => b.score - a.score);
    const out = new Map();
    for (const e of ranked) {
      if (out.size >= n - 2) break;
      const s0 = pickS(e.g);
      out.set(engineKey(s0), s0);
    }
    const randomS = () => pickS(Object.fromEntries(Object.entries(sp).map(([k, v]) => [k, v[Math.floor(r() * v.length)]])));
    if (out.size) {
      const base = [...out.values()][Math.floor(r() * out.size)];
      const keys = Object.keys(sp);
      const k = keys[Math.floor(r() * keys.length)];
      const list = sp[k];
      const at = list.indexOf(base[k]);
      const m = pickS({ ...base, [k]: list[(at + 1 + Math.floor(r() * (list.length - 1))) % list.length] });
      out.set(engineKey(m), m);
    }
    for (let tries = 0; out.size < n && tries < 20; tries++) {
      const x = randomS();
      out.set(engineKey(x), x);
    }
    return [...out.values()];
  }

  children() {
    const out = [];
    const r = this.rnd;
    const structs = this.structs();
    const keys = new Set(structs.map(engineKey));
    for (const [model, n] of this.shares()) {
      const I = this.islands.get(model);
      for (let k = 0, tries = 0; k < n && tries < n * 6; tries++) {
        let g;
        const roll = r();
        if (I.elite.length && roll < 0.55) g = mutate(I.elite[Math.floor(r() * I.elite.length)].g, model, this.style, r, 1 + (r() < 0.3 ? 1 : 0), FIT_KEYS);
        else if (I.elite.length > 1 && roll < 0.8) {
          const a = I.elite[Math.floor(r() * I.elite.length)];
          const b = I.elite[Math.floor(r() * I.elite.length)];
          g = mutate(cross(a.g, b.g, model, this.style, r), model, this.style, r, 1, FIT_KEYS);
        } else g = randomGenes(model, this.style, r);
        // onto one of the generation's engines
        if (!keys.has(engineKey(g))) Object.assign(g, structs[Math.floor(r() * structs.length)]);
        // the same pattern is the same bot: its execution is fitted, not drawn
        const key = patternKey(model, g);
        if (I.seen.has(key)) continue;
        I.seen.add(key);
        if (I.seen.size > 20_000) I.seen.clear();
        out.push({ id: `f${this.nextId++}`, model, style: this.style, g });
        k++;
      }
    }
    return out;
  }

  /**
   * One generation: breed patterns, find every occurrence of each, fit each one's execution and conditions
   * from its statistics on the training window, keep the best as parents, and take every bot with the
   * barest result through the gauntlet. Returns the bots that reached at least `minStage`.
   */
  step({ shouldStop = null, minStage = 'trained' } = {}) {
    const kids = this.children();
    // one engine group at a time (bots that share an engine share its pass): only one group's
    // occurrences are held at once, and afterwards only those of the bots going on to the gauntlet
    const groups = new Map();
    for (const b of kids) {
      const k = engineKey(b.g);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(b);
    }
    const occ = new Map();
    const w = this.w;
    const days = (w.tSplit - w.tFrom) / 86_400_000;
    const minN = MIN_TRADES[this.style];
    // the training window in two: the execution is fitted on the first two thirds and must prove itself on
    // the last third (choosing the best of many brackets flatters the data it was chosen on)
    const tFit = w.tFrom + (w.tSplit - w.tFrom) * (2 / 3);
    const ready = [];
    for (const group of groups.values()) {
      const got = scanMany(this.datas, group, { shouldStop });
      if (!got) return null;
      for (const b of group) {
        const I = this.islands.get(b.model);
        I.tried++;
        const o = got.get(b.id);
        const fit = o ? fitPattern(this.datas, o, b.g, b.model, this.style, { costs: this.costs, t0: w.tFrom, t1: tFit, minN: Math.max(5, Math.round(minN * (2 / 3))) }) : null;
        if (!fit) {
          b.score = -Infinity;
          continue;
        }
        b.g = fit.g;
        b.card = fit.card;
        const trades = replay(this.datas, o, b.g, b.model, { costs: this.costs, t0: w.tFrom, t1: w.tSplit });
        const is = statsOf(trades, days);
        const val = statsOf(slice(trades, tFit, w.tSplit));
        b.val = val;
        const valid = validates(val, this.style);
        // parents are ranked by the whole training window, discounted when the fit did not hold up
        const sc = trainScore(is, this.style, trades, w) * (valid ? 1 : 0.3);
        b.score = sc;
        b.is = is;
        if (Number.isFinite(sc)) {
          I.elite.push({ g: b.g, score: sc });
          I.elite.sort((x, y) => y.score - x.score);
          if (I.elite.length > ELITE) I.elite.length = ELITE;
          I.best = I.elite[0].score;
        }
        if (passesTrained(is, this.style) && valid) {
          ready.push(b);
          occ.set(b.id, o);
        }
      }
    }
    this.gen++;
    this.tested += kids.length;
    const found = [];
    if (!ready.length) return { gen: this.gen, tested: kids.length, found };
    // the bots past training are run through the real backtest (the occurrences were for the statistics)
    const res = runMany(this.datas, ready, { costs: this.costs, shouldStop });
    if (!res) return null;
    for (const b of ready) {
      const I = this.islands.get(b.model);
      I.passed++;
      const trades = res.get(b.id);
      const j = judge(this.datas, b, { trades }, { trials: I.tried, costs: this.costs, rnd: this.rnd, shouldStop, pattern: { occ: occ.get(b.id), card: b.card } });
      this.near.push({ model: b.model, stage: j.stage, is: j.report.is, oos: j.report.oos });
      if (this.near.length > 40) this.near.shift();
      if (stageAt(j.stage) >= stageAt(minStage)) found.push({ ...b, stage: j.stage, report: j.report, trades: trades.slice(-200) });
    }
    return { gen: this.gen, tested: kids.length, found };
  }

  /** a summary of the islands for the desk */
  summary() {
    return [...this.islands.entries()].map(([m, x]) => ({ model: m, tried: x.tried, passed: x.passed, best: Number.isFinite(x.best) ? +x.best.toFixed(2) : null }));
  }
}

/**
 * Re-tune a bot on the newest data: its pattern's occurrences are found again over the whole history the
 * desk holds (the newest days included), and its execution and conditions fitted again from the pattern's
 * statistics. The bot's genes change only if the re-fit is clearly better on those statistics (a fifth
 * more t and no fewer than two thirds the trades), and the choice must still pass parameter optimisation
 * in the real backtest — over the whole window, enough trades, in profit, profit factor and t as in training.
 */
export function retune(datas, bot, { costs = FORGE_COSTS, recentDays = 21, shouldStop = null, onStep = () => {} } = {}) {
  const style = bot.style ?? 'scalp';
  const w = windows(datas);
  const spec = [{ id: 'p', model: bot.model, g: bot.g }];
  onStep('scan');
  const occAll = scanMany(datas, spec, { shouldStop });
  if (!occAll) return null;
  const occ = occAll.get('p');
  onStep('fit');
  const fit = occ ? fitPattern(datas, occ, bot.g, bot.model, style, { costs, t0: w.tFrom, t1: w.tTo, minN: MIN_TRADES[style] }) : null;
  const cands = [{ id: 'me', model: bot.model, g: bot.g }];
  let better = false;
  if (fit && JSON.stringify(fit.g) !== JSON.stringify(bot.g)) {
    const rMe = statsOf(replay(datas, occ, bot.g, bot.model, { costs, t0: w.tFrom, t1: w.tTo }));
    const rNew = statsOf(replay(datas, occ, fit.g, bot.model, { costs, t0: w.tFrom, t1: w.tTo }));
    const tMe = Number.isFinite(rMe.t) ? rMe.t : -Infinity;
    better = rNew.trades >= rMe.trades * 0.66 && rNew.t > (tMe > 0 ? tMe * 1.2 : tMe) + 0.1;
    cands.push({ id: 'fit', model: bot.model, g: fit.g });
  }
  onStep('backtest');
  const res = runMany(datas, cands, { costs, shouldStop });
  if (!res) return null;
  onStep('judge');
  const t0 = Math.max(w.tFrom, w.tTo - recentDays * 86_400_000);
  const st = new Map(cands.map((c) => [c.id, { rec: statsOf(slice(res.get(c.id), t0, w.tTo)), all: statsOf(slice(res.get(c.id), w.tFrom, w.tTo)) }]));
  const ok = (id) => passesTrained(st.get(id).all, style);
  // the re-fit is taken when it is clearly better and passes in the real backtest, or when only it passes
  let pick = 'me';
  if (st.has('fit') && ok('fit') && (better || !ok('me'))) pick = 'fit';
  const best = pick === 'fit' ? cands[1] : null;
  const pa = st.get(pick).all;
  const card = occ ? cardOf(datas, occ, best ? best.g : bot.g, bot.model, style, { costs, t0: w.tFrom, t1: w.tTo }) : null;
  return {
    changed: !!best,
    passes: ok(pick),
    best: { trades: pa.trades, avgR: pa.avgR, pf: pa.pf, t: pa.t },
    g: best ? best.g : bot.g,
    card,
    before: { rec: st.get('me').rec.avgR, all: st.get('me').all.avgR },
    after: best ? { rec: st.get('fit').rec.avgR, all: st.get('fit').all.avgR } : null,
    // what the optimisation desk shows: the backtest of the bot it settled on, and its equity in R
    stats: slimStats(pa),
    held: slimStats(statsOf(slice(res.get(pick), w.tSplit, w.tTo))),
    curve: curveOf(slice(res.get(pick), w.tFrom, w.tTo)),
    window: { from: w.tFrom, split: w.tSplit, to: w.tTo },
  };
}

const slimStats = (s) => ({ trades: s.trades, winRate: s.winRate, avgR: s.avgR, sumR: s.sumR, pf: s.pf, t: s.t, maxDD: s.maxDD, perDay: s.perDay });

/** a trade list's equity in R, at most `n` points: [[time, cumulative R], ...] */
export function curveOf(trades, n = 160) {
  const out = [];
  let cum = 0;
  const step = Math.max(1, Math.ceil(trades.length / n));
  trades.forEach((x, i) => {
    cum += x.r;
    if (i % step === step - 1 || i === trades.length - 1) out.push([x.t1 ?? x.t0, +cum.toFixed(3)]);
  });
  return out;
}

/**
 * A lesson from a bot's losing paper trades, tested before it is taken: the bot as it is against the bot
 * with the lesson (a direction or session it stops trading, `no`, or a coin it drops), on the whole history
 * and on the held-out last 30%. Taken only when it still passes training, does better on the held-out
 * data, and is in profit there — a lesson that only fits the losses already seen is refused.
 */
export function learn(datas, bot, lesson, { costs = FORGE_COSTS, shouldStop = null } = {}) {
  const style = bot.style ?? 'scalp';
  const w = windows(datas);
  const no = lesson.no ? { ...(bot.g.no ?? {}), ...lesson.no, sess: [...new Set([...(bot.g.no?.sess ?? []), ...(lesson.no.sess ?? [])])] } : bot.g.no;
  if (no && !no.sess?.length) delete no.sess;
  const g = no ? { ...bot.g, no } : { ...bot.g };
  const res = runMany(datas, [{ id: 'me', model: bot.model, g: bot.g }, { id: 'new', model: bot.model, g }], { costs, shouldStop });
  if (!res) return null;
  const mine = res.get('me');
  const next = lesson.dropCoin ? res.get('new').filter((x) => x.coin !== lesson.dropCoin) : res.get('new');
  const of = (tr) => ({ all: statsOf(slice(tr, w.tFrom, w.tTo)), ho: statsOf(slice(tr, w.tSplit, w.tTo)) });
  const before = of(mine);
  const after = of(next);
  const num = (x) => (Number.isFinite(x) ? x : -Infinity);
  const ok = passesTrained(after.all, style) && after.ho.trades >= 5 && num(after.ho.avgR) > 0 && num(after.ho.avgR) > num(before.ho.avgR) && num(after.all.t) >= num(before.all.t);
  const pick = (s) => ({ trades: s.trades, avgR: s.avgR, pf: s.pf, t: s.t });
  return { ok, g, dropCoin: lesson.dropCoin ?? null, before: { all: pick(before.all), ho: pick(before.ho) }, after: { all: pick(after.all), ho: pick(after.ho) } };
}

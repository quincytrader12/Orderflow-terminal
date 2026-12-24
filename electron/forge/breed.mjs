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
import { optimise } from './optimise.mjs';

const ELITE = 6;
/** parents scored again on newer candles, a generation */
const RETEST = 12;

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
  constructor({ datas, style = 'scalp', models = modelsFor(style), costs = FORGE_COSTS, seed = Date.now(), perGen = 72, quick = null } = {}) {
    this.quick = quick;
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
    /** what paper taught (forge.mjs paperNews): patterns that failed there, and each model's record */
    this.paper = { bench: new Set(), models: {} };
    /** when the data was last read: a parent scored before it is scored again */
    this.dataAt = 1;
  }

  /**
   * Paper is the only test nobody chose. A pattern that failed there is no parent any more and is not bred
   * again; a model whose bots make money there gets more of each generation, one whose bots lose gets less.
   */
  setPaper({ bench = [], models = {} } = {}) {
    this.paper = { bench: new Set(bench), models };
    if (!this.paper.bench.size) return;
    for (const [m, I] of this.islands) {
      I.elite = I.elite.filter((e) => !this.paper.bench.has(patternKey(m, e.g)));
      I.best = I.elite.length ? I.elite[0].score : -Infinity;
    }
  }

  /** how much paper favours a model: about 0.4 (losing) to 2.5 (winning), 1 while it has shown little */
  paperWeight(model) {
    const m = this.paper.models[model];
    if (!m?.n) return 1;
    return Math.exp(Math.max(-0.9, Math.min(0.9, (m.r / (m.n + 25)) * 4)));
  }

  /** newer candles: the same parents, the windows of the new data */
  setData(datas) {
    this.datas = datas;
    this.w = windows(datas);
    this.dataAt++;
  }

  /** a share of the generation for each island: better islands get more, none gets fewer than two */
  shares() {
    const isl = [...this.islands.entries()];
    const w = isl.map(([m, x]) => Math.exp(Math.max(-2, Math.min(3, Number.isFinite(x.best) ? x.best : 0)) / 1.5) * this.paperWeight(m));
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
    // parents scored on older candles are scored again on the newest ones (those whose engine runs this
    // generation anyway): a pattern that has stopped working must not go on fathering bots
    const old = [];
    for (const [model, I] of this.islands) for (const e of I.elite) if ((e.v ?? 0) < this.dataAt && keys.has(engineKey(e.g))) old.push([model, e]);
    old.sort((a, b) => (a[1].v ?? 0) - (b[1].v ?? 0) || b[1].score - a[1].score);
    for (const [model, e] of old.slice(0, RETEST)) out.push({ id: `f${this.nextId++}`, model, style: this.style, g: { ...e.g }, again: e });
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
        if (I.seen.has(key) || this.paper.bench.has(key)) continue;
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
    const whole = [];
    for (const group of groups.values()) {
      const got = scanMany(this.datas, group, { shouldStop });
      if (!got) return null;
      for (const b of group) {
        const I = this.islands.get(b.model);
        if (b.again) {
          I.elite = I.elite.filter((e) => e !== b.again);
          I.best = I.elite.length ? I.elite[0].score : -Infinity;
        } else I.tried++;
        const o = got.get(b.id);
        const spec = b.g;
        const fit = o ? fitPattern(this.datas, o, b.g, b.model, this.style, { costs: this.costs, t0: w.tFrom, t1: tFit, minN: Math.max(5, Math.round(minN * (2 / 3))), quick: this.quick }) : null;
        if (!fit) {
          b.score = -Infinity;
          if (o) this.forExam(b, spec, o, whole);
          continue;
        }
        b.g = fit.g;
        b.card = fit.card;
        b.rough = fit.rough;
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
          const pk = patternKey(b.model, b.g);
          I.elite = I.elite.filter((e) => patternKey(b.model, e.g) !== pk);
          I.elite.push({ g: b.g, score: sc, v: this.dataAt });
          I.elite.sort((x, y) => y.score - x.score);
          if (I.elite.length > ELITE) I.elite.length = ELITE;
        }
        I.best = I.elite.length ? I.elite[0].score : -Infinity;
        if (passesTrained(is, this.style) && valid) {
          ready.push(b);
          occ.set(b.id, o);
        } else this.forExam(b, spec, o, whole);
      }
    }
    this.gen++;
    this.tested += kids.length;
    const found = whole;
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

  /**
   * A bot the held-out days of its own sixty said no to is fitted on all sixty and sent to the exam (exam.mjs) if
   * it pays there: twenty days say little (bots that held up on them did no better afterwards), six unseen months
   * more. It is found about ten times as often, over many more models, and most of these fail the exam.
   */
  forExam(b, spec, o, out) {
    const w = this.w;
    const fit = fitPattern(this.datas, o, spec, b.model, this.style, { costs: this.costs, t0: w.tFrom, t1: w.tTo, minN: MIN_TRADES[this.style], quick: this.quick });
    if (!fit) return;
    const tr = replay(this.datas, o, fit.g, b.model, { costs: this.costs, t0: w.tFrom, t1: w.tTo });
    const days = (w.tTo - w.tFrom) / 86_400_000;
    const all = statsOf(tr, days);
    if (!passesTrained(all, this.style)) return;
    const part = (a, z) => statsOf(slice(tr, a, z), (z - a) / 86_400_000);
    out.push({ id: b.id, model: b.model, style: this.style, g: fit.g, exam: true, stage: 'trained', report: { tested: Date.now(), is: part(w.tFrom, w.tSplit), oos: part(w.tSplit, w.tTo), all, pattern: fit.card }, trades: [] });
  }

  /** a summary of the islands for the desk */
  summary() {
    return [...this.islands.entries()].map(([m, x]) => ({ model: m, tried: x.tried, passed: x.passed, best: Number.isFinite(x.best) ? +x.best.toFixed(2) : null }));
  }
}

/**
 * Re-tune a bot on the newest data, through the optimisation pipeline (optimise.mjs): the newest 20% held
 * back as a lockbox, a purged walk-forward of the fit, the challenger fitted on the rest and held near a
 * healthy champion, both put through the same robustness and overfitting tests, and the challenger taken
 * only when it passes and beats the champion on the lockbox. The settings it ends on are then run once more
 * through the real backtest, which must agree.
 */
export function retune(datas, bot, { costs = FORGE_COSTS, recentDays = 21, shouldStop = null, onStep = () => {}, now = Date.now() } = {}) {
  const style = bot.style ?? 'scalp';
  const w = windows(datas);
  const spec = [{ id: 'p', model: bot.model, g: bot.g }];
  onStep('scan');
  const occAll = scanMany(datas, spec, { shouldStop });
  if (!occAll) return null;
  const occ = occAll.get('p');
  const op = occ ? optimise(datas, occ, bot, w, { costs, now, onStep }) : null;
  const g = op ? op.g : bot.g;
  onStep('backtest');
  const res = runMany(datas, [{ id: 'pick', model: bot.model, g }], { costs, shouldStop });
  if (!res) return null;
  const tr = res.get('pick');
  const pa = statsOf(slice(tr, w.tFrom, w.tTo));
  // the real backtest must agree with the pipeline (and, with no pattern found, it is all there is)
  const real = passesTrained(pa, style);
  const passes = real && (op ? op.passes : false);
  const t0 = Math.max(w.tFrom, w.tTo - recentDays * 86_400_000);
  const recent = (gg) => (occ ? statsOf(replay(datas, occ, gg, bot.model, { costs, t0, t1: w.tTo })).avgR : NaN);
  const allOf = (a) => (a ? a.tot.avgR : NaN);
  const card = occ ? cardOf(datas, occ, g, bot.model, style, { costs, t0: w.tFrom, t1: w.tTo }) : null;
  const report = op ? { ...op.report } : { grade: 'F', decision: 'its pattern was not found in the newest data' };
  if (op && !real) {
    report.grade = 'F';
    report.decision = `${report.decision}; the real backtest disagreed (${pa.trades} trades, ${Number.isFinite(pa.avgR) ? pa.avgR.toFixed(2) : '—'}R a trade)`;
  }
  const split = op ? op.report.lockboxFrom : w.tSplit;
  return {
    changed: !!op?.changed,
    passes,
    best: { trades: pa.trades, avgR: pa.avgR, pf: pa.pf, t: pa.t },
    g,
    card,
    before: { rec: recent(bot.g), all: op ? allOf(op.champ) : pa.avgR },
    after: op?.changed ? { rec: recent(g), all: allOf(op.chall) } : null,
    // what the optimisation desk shows: the backtest of the bot it settled on, and its equity in R
    stats: slimStats(pa),
    held: slimStats(statsOf(slice(tr, split, w.tTo))),
    curve: curveOf(slice(tr, w.tFrom, w.tTo)),
    window: { from: w.tFrom, split, to: w.tTo },
    report,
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

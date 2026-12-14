// The Forge breeder: an island per trade model (so CRT never crowds out Quarterly Theory), each
// generation's children drawn from the island's best — mutated one or two genes, or crossed with
// another parent — and a share of fresh random bots so the search never stops exploring. Parents are
// chosen on the training window only; the held-out window is looked at only by the gauntlet.
import { modelsFor, randomGenes, mutate, cross, STRUCT, engineKey, fixGenes } from './models.mjs';
import { runMany, slice } from './backtest.mjs';
import { statsOf, FORGE_COSTS } from './sim.mjs';
import { windows, trainScore, passesTrained, judge, stageAt } from './gauntlet.mjs';

const ELITE = 6;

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
        if (I.elite.length && roll < 0.55) g = mutate(I.elite[Math.floor(r() * I.elite.length)].g, model, this.style, r, 1 + (r() < 0.3 ? 1 : 0));
        else if (I.elite.length > 1 && roll < 0.8) {
          const a = I.elite[Math.floor(r() * I.elite.length)];
          const b = I.elite[Math.floor(r() * I.elite.length)];
          g = mutate(cross(a.g, b.g, model, this.style, r), model, this.style, r, 1);
        } else g = randomGenes(model, this.style, r);
        // onto one of the generation's engines
        if (!keys.has(engineKey(g))) Object.assign(g, structs[Math.floor(r() * structs.length)]);
        const key = JSON.stringify(g);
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
   * One generation: breed, test on the training window, keep the best as parents, and take every bot
   * with the barest result through the gauntlet. Returns the bots that reached at least 'holdout'.
   */
  step({ shouldStop = null, minStage = 'trained' } = {}) {
    const kids = this.children();
    const res = runMany(this.datas, kids, { costs: this.costs, shouldStop });
    if (!res) return null;
    this.gen++;
    this.tested += kids.length;
    const w = this.w;
    const found = [];
    const days = (w.tSplit - w.tFrom) / 86_400_000;
    for (const b of kids) {
      const trades = res.get(b.id);
      const is = statsOf(slice(trades, w.tFrom, w.tSplit), days);
      const I = this.islands.get(b.model);
      I.tried++;
      const sc = trainScore(is, this.style, trades, w);
      b.score = sc;
      b.is = is;
      if (Number.isFinite(sc)) {
        I.elite.push({ g: b.g, score: sc });
        I.elite.sort((x, y) => y.score - x.score);
        if (I.elite.length > ELITE) I.elite.length = ELITE;
        I.best = I.elite[0].score;
      }
      if (!passesTrained(is, this.style)) continue;
      I.passed++;
      const j = judge(this.datas, b, { trades }, { trials: I.tried, costs: this.costs, rnd: this.rnd, shouldStop });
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
 * Re-tune a bot on the newest data: it and twelve neighbours, each judged on the recent window, the
 * winner chosen by the average of itself and the plateau around it. The bot's genes change only if
 * the winner is clearly better (a fifth more R per trade and no fewer than two thirds the trades).
 */
export function retune(datas, bot, { costs = FORGE_COSTS, rnd = Math.random, recentDays = 21, shouldStop = null } = {}) {
  const cands = [{ id: 'me', model: bot.model, g: bot.g }];
  const seen = new Set([JSON.stringify(bot.g)]);
  for (let k = 0; cands.length < 13 && k < 80; k++) {
    const g = mutate(bot.g, bot.model, bot.style, rnd, 1 + (k % 3 === 2 ? 1 : 0));
    const key = JSON.stringify(g);
    if (seen.has(key)) continue;
    seen.add(key);
    cands.push({ id: `c${k}`, model: bot.model, g });
  }
  const res = runMany(datas, cands, { costs, shouldStop });
  if (!res) return null;
  const w = windows(datas);
  const t0 = Math.max(w.tFrom, w.tTo - recentDays * 86_400_000);
  const st = new Map(cands.map((c) => [c.id, { rec: statsOf(slice(res.get(c.id), t0, w.tTo)), all: statsOf(slice(res.get(c.id), w.tFrom, w.tTo)) }]));
  const val = (x) => (x.rec.trades >= 5 ? x.rec.avgR : -1) * 0.6 + (x.all.trades >= 10 ? x.all.avgR : -1) * 0.4;
  const me = st.get('me');
  const style = bot.style ?? 'scalp';
  let best = null;
  let bestV = val(me);
  for (const c of cands.slice(1)) {
    const x = st.get(c.id);
    if (x.all.trades < me.all.trades * 0.66) continue;
    const v = val(x);
    if (v > bestV * 1.2 + 0.01 && x.rec.avgR > 0 && x.all.avgR > 0) {
      best = c;
      bestV = v;
    }
  }
  // the optimisation must still pass: enough trades, in profit, profit factor and t as in training, over
  // the whole window with the newest data. If the pick does not, the best of the rest that does is taken.
  const ok = (id) => passesTrained(st.get(id).all, style);
  if (!ok(best ? best.id : 'me')) {
    const alt = cands.filter((c) => ok(c.id)).sort((a, b) => val(st.get(b.id)) - val(st.get(a.id)))[0];
    if (alt) best = alt.id === 'me' ? null : alt;
  }
  const pick = best ? best.id : 'me';
  const pa = st.get(pick).all;
  return {
    changed: !!best,
    passes: ok(pick),
    best: { trades: pa.trades, avgR: pa.avgR, pf: pa.pf, t: pa.t },
    g: best ? best.g : bot.g,
    before: { rec: me.rec.avgR, all: me.all.avgR },
    after: best ? { rec: st.get(best.id).rec.avgR, all: st.get(best.id).all.avgR } : null,
  };
}

// Run many bots over one coin's 1-minute history: bots that share their structural genes share one
// concept engine, so a generation of a hundred bots costs a few engine passes, not a hundred.
import { Engine } from './concepts.mjs';
import { Bot, engineKey } from './models.mjs';
import { BotSim, FORGE_COSTS, warmFrom } from './sim.mjs';
import { gaugeOf } from './gauge.mjs';

const MIN = 60_000;

/**
 * @param data   { t, o, h, l, c, v, ph, pl, pc } typed arrays of 1-minute candles (p*: the correlated market, NaN when missing)
 * @param bots   [{ id, model, g }]
 * @param o.from / o.to   the minutes to trade (the engine warms up on everything before `from`)
 * @param o.costs
 * @returns Map id → { trades, tot }
 */
export function runBots(data, bots, { from = 0, to = data.t.length, costs = FORGE_COSTS, keep = 100_000, shouldStop = null } = {}) {
  const groups = new Map();
  for (const b of bots) {
    const k = engineKey(b.g);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b);
  }
  const out = new Map();
  for (const list of groups.values()) {
    const g0 = list[0].g;
    const e = new Engine({ tf: g0.tf, htf: g0.htf, anchor: g0.anchor, k: g0.k, dispK: g0.dispK });
    const run = list.map((b) => ({ b, bot: new Bot(b.model, b.g), sim: new BotSim({ costs, keep }) }));
    const pair = { h: NaN, l: NaN, c: NaN };
    const hasPair = !!data.pc;
    const { t, o, h, l, c, v } = data;
    const turn = gaugeOf(data);
    const g = { L: 0, S: 0 };
    for (let x = 0; x < to; x++) {
      if (shouldStop && (x & 0x3fff) === 0 && shouldStop()) return null;
      const live = x >= from;
      if (live) {
        g.L = turn.L[x];
        g.S = turn.S[x];
        for (const r of run) if (r.sim.state !== 'flat') r.sim.bar(t[x], o[x], h[x], l[x], c[x], g);
      }
      let p = null;
      if (hasPair && data.pc[x] > 0) {
        pair.h = data.ph[x];
        pair.l = data.pl[x];
        pair.c = data.pc[x];
        p = pair;
      }
      if (!e.push(t[x], o[x], h[x], l[x], c[x], v ? v[x] : 0, p) || !live) continue;
      for (const r of run) {
        // read on every bar, in a trade or not: what a model remembers must not depend on its open trade
        const ord = r.bot.decide(e);
        if (ord && r.sim.state === 'flat') r.sim.place(ord, t[x]);
      }
    }
    for (const r of run) out.set(r.b.id, { trades: r.sim.trades, tot: r.sim.tot });
  }
  return out;
}

/** a bot's trades in [t0, t1) */
export const slice = (trades, t0, t1) => trades.filter((x) => x.t0 >= t0 && x.t0 < t1);

export { MIN };

/**
 * Run bots over several coins (each bot trades every coin of the basket with the same genes): the
 * trades of all coins, tagged and in time order. Pooling coins gives a selective model enough trades
 * to judge, and a bot that works on one coin only is fitted to that coin's noise.
 * @param datas  Map coin → data
 */
export function runMany(datas, bots, { costs = FORGE_COSTS, shouldStop = null, warmDays = 3 } = {}) {
  const out = new Map(bots.map((b) => [b.id, []]));
  for (const [coin, data] of datas) {
    const from = warmFrom(data.t, warmDays);
    const res = runBots(data, bots, { from, costs, shouldStop });
    if (!res) return null;
    for (const b of bots) for (const tr of res.get(b.id).trades) out.get(b.id).push({ ...tr, coin });
  }
  for (const list of out.values()) list.sort((a, b) => a.t0 - b.t0);
  return out;
}

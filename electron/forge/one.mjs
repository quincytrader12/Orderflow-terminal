// One position a bot. Its setup is watched on every coin it trades, but the coins move together: four longs on
// four coins are one bet made four times. So a bot has one order or one position at a time, on one coin, and while
// it has, the other coins are left alone. Which one: the setup must be strong (concepts.mjs Engine.strength, at
// least ONE.min), and when several show on the same minute the strongest is taken.
// Measured on 204 fresh bots over five periods (2018 to 2026): every coin at once +0.037 R a trade, 2.7 trades a week;
// one position, whichever came first, +0.026 R; one position, strong setups only, +0.034 R, 1.0 a week (error about
// 0.01). The average trade is about the same; there are fewer of them, so a bot's total is about a third.
// The breeder and the exam's verdict still read the pattern on every coin: more trades tell more about it.
import { play, passesAll, paramsOf } from './patterns.mjs';
import { FORGE_COSTS } from './sim.mjs';

export const ONE = { min: 1 };

/** strong enough to be taken; a coin whose strength is not known yet (its first three days) is not held back */
export const strong = (q, min = ONE.min) => q === null || !(q < min);

/** the strongest of the setups that showed on one minute ({ coin, q, … }), or null */
export function pickOne(list, min = ONE.min) {
  let best = null;
  for (const x of list) if (strong(x.q, min) && (!best || (x.q ?? 0) > (best.q ?? 0))) best = x;
  return best;
}

/** every order one coin's occurrences could have made: { t, q, end, tr } (tr null: it lapsed unfilled) */
export function offersOf(data, list, g, model, coin, { costs = FORGE_COSTS, t0 = -Infinity, t1 = Infinity, min = ONE.min } = {}) {
  const p = paramsOf(g);
  const ok = passesAll(g, model);
  const C = { ...FORGE_COSTS, ...costs };
  const out = [];
  for (const oc of list ?? []) {
    if (oc.t < t0) continue;
    if (oc.t >= t1) break;
    if (!ok(oc) || !strong(oc.q, min)) continue;
    const R = play(data, oc, p, C);
    if (R.kind === 0) continue;
    const tr = R.kind === 2 ? { t0: R.at, t1: R.t1, dir: oc.dir, r: R.r, why: R.why, coin, peak: +(R.peak ?? 0).toFixed(2) } : null;
    out.push({ t: data.t[oc.x], q: oc.q, coin, end: R.kind === 3 ? Infinity : data.t[R.end], tr });
  }
  return out;
}

/** the trades of a bot that has one order or position at a time, from the offers of all its coins */
export function takeOne(offers) {
  const all = offers.slice().sort((a, b) => a.t - b.t || (b.q ?? 0) - (a.q ?? 0));
  const out = [];
  let free = -Infinity;
  for (const x of all) {
    if (x.t < free) continue;
    free = x.end;
    if (x.tr) out.push(x.tr);
  }
  return out;
}

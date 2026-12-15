// The HFT breeder and its gauntlet. Strategies are bred on the first 70 % of the recorded tape and
// must then survive, on the last 30 % they never saw:
//
//   held up        made money net of every cost, at least half as well as in training
//   pace           at least HFT_MIN_PER_DAY trades a day — a constant in-and-out, not a sniper that
//                  waits all night (the scalpers that never fired are exactly what this keeps out)
//   steady         in profit in at least two of the three thirds, and still with its best 5 % of
//                  trades taken away
//   worse fills    three times the slippage and half again the latency (the fees are known exactly;
//                  what is uncertain at this speed is how and when an order is filled)
//   random         beat at least 75 of 100 random strategies that trade as often, hold as long
//   nudged         most of its settings nudged ±20 % still make money
//   proof          the deflated Sharpe (Bailey & López de Prado 2014): the chance its edge is real,
//                  allowing for every strategy tried before it
import { createHash } from 'node:crypto';
import { HFT_COSTS, statsOf } from './runner.mjs';
import { coverage, replay } from './sim.mjs';
import { describe, FAMILIES, FAMILY_IDS, mutateParams, nameOf, nudgeParams, randomParams } from './families.mjs';
import { expectedMaxSharpe, psr } from '../../src/lab/stats.ts';
import { LEAD, REC } from './tape.mjs';
import { modelsFor } from './learn.mjs';

export const HFT_MIN_PER_DAY = 10;
export const HFT_STAGES = [
  { id: 'bred', name: 'Bred', plain: 'Every strategy tried, scored on the first 70 % of the recorded tape.' },
  { id: 'trained', name: 'Good in training', plain: 'In profit net of costs on the training tape, with at least 20 trades and a t of 1.5 or more.' },
  { id: 'holdout', name: 'Held up on the unseen 30 %', plain: 'Made money net of every cost on the last 30 % it never saw, at least half as well per trade as in training.' },
  { id: 'pace', name: `Trades all day (${HFT_MIN_PER_DAY}+ a day)`, plain: `A constant in-and-out: at least ${HFT_MIN_PER_DAY} trades a day on the unseen tape. A strategy that waits all night for its moment is not HFT.` },
  { id: 'steady', name: 'Not one lucky stretch', plain: 'In profit in at least two of the three thirds of the unseen tape, and still in profit with its best 5 % of trades taken away.' },
  { id: 'costs', name: 'Survived worse fills', plain: 'Tested again with three times the slippage and half again the time an order takes to reach the exchange. The fees are known exactly; at this speed what is uncertain is how and when you get filled.' },
  { id: 'random', name: 'Beat 75 of 100 random bots', plain: 'Random strategies trading as often and holding as long, at the same costs: it had to beat at least 75 of them.' },
  { id: 'nudge', name: 'Survived its settings nudged', plain: 'Six copies with every setting moved up to ±20 %: at least four of them still in profit.' },
  { id: 'proof', name: 'Significant (deflated Sharpe)', plain: 'The chance its edge is real is 90 % or more, allowing for every strategy tried on this coin (Bailey & López de Prado 2014).' },
];
export const STAGE_IDS = HFT_STAGES.map((s) => s.id);
export const stageRank = (id) => STAGE_IDS.indexOf(id);

export const idOf = (fam, coin, p) => createHash('sha1').update(JSON.stringify([fam, coin, p])).digest('hex').slice(0, 12);

/** a seeded random number generator */
export function rngOf(seed) {
  let a = seed >>> 0 || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** does the tape carry the leader market's ticks? */
export function hasLead(tape) {
  for (const d of tape.days) {
    const n = Math.floor(d.buf.length / REC);
    for (let i = 0; i < Math.min(n, 20_000); i++) if (d.buf.readUInt8(i * REC + 4) === LEAD) return true;
  }
  return false;
}

/** the families that can trade this tape */
export function familiesFor(tape) {
  const lead = hasLead(tape);
  return FAMILY_IDS.filter((f) => (!FAMILIES[f].lead || lead) && (!FAMILIES[f].bench || (tape.coin !== 'BTC' && tape.benchDays.size > 0)));
}

/** random strategies trading as often and holding as long: how many of 100 the strategy beat */
export function randomBeat(trades, samples, costs, from, to, seed = 7) {
  const n = trades.length;
  const T = samples.t;
  if (n < 5 || T.length < 60) return 0;
  const actual = trades.reduce((s, x) => s + x.net, 0);
  const rng = rngOf(seed);
  const idxAt = (t) => {
    let lo = 0;
    let hi = T.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (T[m] <= t) lo = m;
      else hi = m - 1;
    }
    return lo;
  };
  const fee = 2 * costs.takerBps;
  let beat = 0;
  for (let k = 0; k < 100; k++) {
    let sum = 0;
    for (const x of trades) {
      const hold = Math.max(1000, x.t1 - x.t0);
      const t0 = from + rng() * Math.max(1, to - from - hold);
      const i = idxAt(t0);
      const j = idxAt(t0 + hold);
      const dir = rng() < 0.5 ? 1 : -1;
      const entry = dir > 0 ? samples.ask[i] : samples.bid[i];
      const exit = dir > 0 ? samples.bid[j] : samples.ask[j];
      sum += ((exit - entry) / entry) * dir * 1e4 - fee;
    }
    if (actual > sum) beat++;
  }
  return beat;
}

/** the gauntlet on one strategy's replay, up to (not including) the extra replays */
export function firstStages(trades, cov, splitT, pace = HFT_MIN_PER_DAY) {
  const is = statsOf(trades, -Infinity, splitT, cov.between(cov.from, splitT));
  const oos = statsOf(trades, splitT, Infinity, cov.between(splitT, cov.to));
  const out = { is, oos, stage: 'bred', why: '' };
  if (!(is.trades >= 20 && is.avgNet > 0 && is.t >= 1.5)) return { ...out, why: is.trades < 20 ? `only ${is.trades} trades in training` : `training: ${is.avgNet.toFixed(2)} bps a trade, t ${Number.isFinite(is.t) ? is.t.toFixed(1) : '—'}` };
  out.stage = 'trained';
  if (!(oos.trades >= 20 && oos.avgNet > 0 && oos.avgNet >= 0.5 * is.avgNet)) return { ...out, why: oos.trades < 20 ? `only ${oos.trades} trades on the unseen tape` : `unseen tape: ${oos.avgNet.toFixed(2)} bps a trade against ${is.avgNet.toFixed(2)} in training` };
  out.stage = 'holdout';
  if (!(oos.perDay >= pace)) return { ...out, why: `${oos.perDay.toFixed(1)} trades a day — under ${pace}` };
  out.stage = 'pace';
  const xs = trades.filter((x) => x.t0 >= splitT);
  const third = (cov.to - splitT) / 3;
  let up = 0;
  for (let k = 0; k < 3; k++) {
    const s = xs.filter((x) => x.t0 >= splitT + k * third && x.t0 < splitT + (k + 1) * third).reduce((a, x) => a + x.net, 0);
    if (s > 0) up++;
  }
  const sorted = xs.map((x) => x.net).sort((a, b) => b - a);
  const trimmed = sorted.slice(Math.ceil(sorted.length * 0.05)).reduce((a, b) => a + b, 0);
  if (up < 2 || trimmed <= 0) return { ...out, why: up < 2 ? `in profit in only ${up} of 3 thirds` : 'its best 5 % of trades carried it' };
  out.stage = 'steady';
  return out;
}

/**
 * The breeder: rounds of strategies on one coin's tape. Pure apart from the tape it is given;
 * `state` (per coin: tried, the spread of the trial Sharpes, the candidates) is kept by the caller.
 */
/** the tape a coin needs before the breeder starts on it (its tests firm up as the tape grows) */
export const HFT_MIN_TAPE = 3_600_000;

export function breedRound(tape, state, { batch = 24, seed = Date.now() & 0xffff, costs = HFT_COSTS, pace = HFT_MIN_PER_DAY, keep = 40, now = Date.now() } = {}) {
  const cov = coverage(tape.days);
  if (cov.covered < HFT_MIN_TAPE) return { ok: false, why: `${(cov.covered / 3_600_000).toFixed(1)} h of tape (starts at ${HFT_MIN_TAPE / 3_600_000} h)`, cov };
  const splitT = cov.at(0.7);
  const fams = familiesFor(tape);
  const rng = rngOf(seed);
  const cands = state.cands ?? [];
  // children of the best so far, the rest new
  const parents = cands.filter((c) => stageRank(c.stage) >= 1).slice(0, 8);
  const specs = [];
  for (let i = 0; i < batch; i++) {
    const par = parents.length && i < batch / 3 ? parents[Math.floor(rng() * parents.length)] : null;
    const fam = par && fams.includes(par.fam) ? par.fam : fams[Math.floor(rng() * fams.length)];
    const p = par && par.fam === fam ? mutateParams(fam, par.p, rng) : randomParams(fam, rng);
    specs.push({ fam, p });
  }
  // the learned family: the model fitted on this tape's training part only (never a parent's, which
  // may have seen what is now the unseen part); none when there is too little tape to fit it
  if (specs.some((s) => FAMILIES[s.fam].learned)) {
    const models = modelsFor(tape, state, cov, splitT, now);
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      if (!FAMILIES[s.fam].learned) continue;
      const m = models?.[s.p.hz];
      if (m) s.p = { ...s.p, m };
      else {
        const other = fams.filter((f) => !FAMILIES[f].learned);
        const fam = other[Math.floor(rng() * other.length)];
        specs[i] = { fam, p: randomParams(fam, rng) };
      }
    }
  }
  for (const s of specs) s.id = idOf(s.fam, tape.coin, s.p);
  const { runners, samples } = replay(tape, specs, { costs, sampleFrom: splitT });
  state.tried = (state.tried ?? 0) + specs.length;
  const results = [];
  for (const r of runners) {
    const fs = firstStages(r.trades, cov, splitT, pace);
    // the spread of the trial Sharpes (per trade, training), for the deflated Sharpe
    const sr = fs.is.sdNet > 0 ? fs.is.avgNet / fs.is.sdNet : 0;
    const w = state.sr ?? { n: 0, mean: 0, m2: 0 };
    w.n++;
    const d = sr - w.mean;
    w.mean += d / w.n;
    w.m2 += d * (sr - w.mean);
    state.sr = w;
    results.push({ r, fs });
  }
  // the rest of the gauntlet for those still standing: double costs, random bots, nudges, proof
  const alive = results.filter((x) => stageRank(x.fs.stage) >= stageRank('steady'));
  if (alive.length) {
    const dbl = { ...costs, slipBps: Math.max(1, costs.slipBps * 3), latMs: costs.latMs * 1.5 };
    const two = replay(tape, alive.map((x) => ({ fam: x.r.fam, p: x.r.p })), { costs: dbl, from: splitT });
    const nudges = alive.flatMap((x) => Array.from({ length: 6 }, (_, k) => ({ fam: x.r.fam, p: nudgeParams(x.r.fam, x.r.p, rngOf(seed + 31 * k + 1)) })));
    const nud = replay(tape, nudges, { costs, from: splitT });
    alive.forEach((x, i) => {
      const fs = x.fs;
      const dc = statsOf(two.runners[i].trades, splitT, Infinity, cov.between(splitT, cov.to));
      fs.double = dc;
      if (!(dc.trades >= 10 && dc.sumNet > 0)) return void (fs.why = `worse fills: ${dc.sumNet.toFixed(0)} bps over ${dc.trades} trades`);
      fs.stage = 'costs';
      const oosTrades = x.r.trades.filter((t) => t.t0 >= splitT);
      fs.beat = randomBeat(oosTrades, samples, costs, splitT, cov.to, seed + i);
      if (fs.beat < 75) return void (fs.why = `beat ${fs.beat} of 100 random bots`);
      fs.stage = 'random';
      const kept = nud.runners.slice(i * 6, i * 6 + 6).filter((n) => n.trades.reduce((a, t) => a + t.net, 0) > 0).length;
      fs.nudge = { kept, tried: 6 };
      if (kept < 4) return void (fs.why = `${kept} of 6 nudged copies in profit`);
      fs.stage = 'nudge';
    });
  }
  // the deflated Sharpe (Bailey & López de Prado) for every candidate that held up: the bar is the best
  // per-trade Sharpe luck alone would show over every strategy tried, at this many trades — a strategy
  // with no edge has a measured Sharpe spread of about 1/(n−1). (The spread of the trials' own Sharpes
  // is no measure of luck here: strategies that lose their fees every trade have very steady, very
  // negative Sharpes, and that spread would set a bar nothing real could clear.)
  for (const { fs } of results) {
    if (stageRank(fs.stage) < stageRank('holdout')) continue;
    const o = fs.oos;
    const sr = o.sdNet > 0 ? o.avgNet / o.sdNet : 0;
    const sr0 = state.tried > 1 && o.trades > 2 ? expectedMaxSharpe(state.tried, 1 / (o.trades - 1)) : 0;
    fs.dsr = o.trades > 2 ? psr(sr, o.trades, o.skew, o.kurt, sr0) : 0;
    if (fs.stage === 'nudge' && fs.dsr >= 0.9) fs.stage = 'proof';
  }
  // the candidates kept: anything that got past training, best first
  for (const { r, fs } of results) {
    if (stageRank(fs.stage) < 1) continue;
    const c = {
      id: r.id || idOf(r.fam, tape.coin, r.p),
      fam: r.fam,
      coin: tape.coin,
      p: r.p,
      name: nameOf(r.fam, tape.coin, r.p),
      rule: describe(r.fam, r.p),
      papers: FAMILIES[r.fam].papers,
      stage: fs.stage,
      why: fs.why,
      is: pick(fs.is),
      oos: pick(fs.oos),
      double: fs.double ? pick(fs.double) : null,
      beat: fs.beat ?? null,
      nudge: fs.nudge ?? null,
      dsr: fs.dsr ?? null,
      fillRate: r.tot.restTried ? r.tot.restFilled / r.tot.restTried : null,
      missed: r.tot.iocMissed,
      hours: cov.covered / 3_600_000,
      tried: state.tried,
      at: now,
    };
    // one of each behaviour: settings that trade exactly alike are the same strategy
    c.like = `${c.fam}|${c.is.trades}|${c.oos.trades}|${Math.round((c.oos.avgNet ?? 0) * 100)}`;
    const old = cands.findIndex((x) => x.id === c.id);
    if (old >= 0) cands.splice(old, 1);
    else if (cands.some((x) => x.like === c.like)) continue;
    cands.push(c);
  }
  cands.sort((a, b) => stageRank(b.stage) - stageRank(a.stage) || (b.oos.t || 0) - (a.oos.t || 0));
  state.cands = cands.slice(0, keep);
  state.hours = cov.covered / 3_600_000;
  state.at = now;
  return { ok: true, cov, splitT, tried: specs.length, best: state.cands[0] ?? null };
}

const keys = ['trades', 'perDay', 'days', 'winRate', 'avgNet', 'avgGross', 'pf', 'sharpe', 't', 'maxDD', 'retDay', 'holdS', 'makerIn'];
const pick = (s) => Object.fromEntries(keys.map((k) => [k, Number.isFinite(s[k]) ? Math.round(s[k] * 1e4) / 1e4 : s[k] === Infinity ? 999 : null]));

/** re-test kept candidates on the newest tape (the market moves on: what passed last week may not now) */
export function retest(tape, cands, { costs = HFT_COSTS, pace = HFT_MIN_PER_DAY } = {}) {
  if (!cands.length) return [];
  const cov = coverage(tape.days);
  const splitT = cov.at(0.7);
  const { runners } = replay(tape, cands.map((c) => ({ fam: c.fam, p: c.p })), { costs });
  return runners.map((r, i) => ({ id: cands[i].id, ...firstStages(r.trades, cov, splitT, pace) }));
}

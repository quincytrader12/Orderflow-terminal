// How the paper desk ranks its bots and when it lets one go.
//
// A bot reaches paper on the strength of its test. From its first paper trade on, what counts is what it does
// there: a test is chosen from thousands of tries and flatters; the paper record is trades nobody chose. So
// the desk's order is: bots in profit on paper, then bots with nothing to show yet, then bots losing — and
// within each, the evidence (average R a trade, held back while there are few trades, times the root of how
// many there are), so twenty steady trades rank above one lucky one.
import { stageAt, rankScore } from './gauntlet.mjs';

/** the test counts for this many trades of the record */
const PRIOR_N = 6;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const num = (x, d = 0) => (Number.isFinite(x) ? x : d);

/** what the test says a trade should make: half of the held-out result (nothing when it failed there) */
export function priorR(b) {
  const oos = num(b.report?.oos?.avgR);
  return stageAt(b.stage) >= stageAt('holdout') ? clamp(oos * 0.5, 0, 0.3) : clamp(oos * 0.5, -0.2, 0);
}

/** 2 in profit on paper · 1 nothing to show yet · 0 losing */
export function paperTier(life) {
  if (life.trades > 0 && life.sumR > 0) return 2;
  return life.trades < 3 ? 1 : 0;
}

/** a bot's place on the paper desk: its record first, its test only while there is little record */
export function paperScore(b, life) {
  const n = life.trades ?? 0;
  const m = (PRIOR_N * priorR(b) + num(life.sumR)) / (PRIOR_N + n);
  return paperTier(life) * 100 + clamp(m * Math.sqrt(PRIOR_N + n) * 10, -45, 45) + clamp(rankScore(b), -20, 90) * 0.02;
}

/**
 * The share of the live risk a bot has earned, by its record since it started: paper trades and live ones,
 * a live one counting double. A record two standard errors in profit earns all of the risk you set; none
 * to speak of, half; a losing one, less. Never more than you set.
 */
export const PROOF = { min: 0.4, none: 0.5, full: 2 };
export function proofShare(paper, live = null) {
  const zOf = (x) => (x && x.trades >= 3 ? clamp(num(x.t), -4, 4) : 0);
  const a = paper?.trades ?? 0;
  const b = 2 * (live?.trades ?? 0);
  if (!(a + b > 0)) return PROOF.none;
  const z = (zOf(paper) * Math.sqrt(a) + zOf(live) * Math.sqrt(b)) / Math.sqrt(a + b);
  return clamp(PROOF.none + ((1 - PROOF.none) * z) / PROOF.full, PROOF.min, 1);
}

/**
 * The live trades' real cost against the one the test charged: once `n` trades are measured, a bot that
 * pays this much more (of the price, and of its risk) is not the bot that was tested.
 */
export const COSTGAP = { n: 8, keep: 20, bps: 4, r: 0.03 };
export function costGap(cost) {
  const xs = (cost?.last ?? []).slice(-COSTGAP.keep);
  if (!xs.length) return null;
  const m = (k) => xs.reduce((a, x) => a + x[k], 0) / xs.length;
  const real = m('real');
  const assumed = m('assumed');
  const gapR = xs.reduce((a, x) => a + (x.riskBps > 0 ? (x.real - x.assumed) / x.riskBps : 0), 0) / xs.length;
  return { n: xs.length, real, assumed, gapR, over: xs.length >= COSTGAP.n && real - assumed >= COSTGAP.bps && gapR >= COSTGAP.r };
}

/**
 * When a paper record is already enough to say no. Each rule asks how likely the record would be if the test
 * were true, so a bot is not dropped for an ordinary bad day, nor kept for days on a record its test rules out.
 */
export const EARLY = {
  /** no win yet: dropped once a bot with its tested win rate would do that less than one time in twenty */
  winless: { p: 0.05, min: 4, max: 8 },
  /** losing, and this many standard errors under its test */
  under: { trades: 8, z: -2 },
  /** down more than its test's worst run (its 95 % drawdown), held between these */
  drawdown: { trades: 6, min: 6, max: 12 },
  /** its test says it should have traded this often by now, and it has hardly traded */
  idle: { expect: 8, share: 0.15, days: 2 },
};

/**
 * @param tr     its paper trades since it started (or since its rules last changed)
 * @param report its test sheet
 * @param days   days it was actually running on paper (not the app's time off)
 * @returns why it should go, or null
 */
export function failing(tr, report, days = 0) {
  const n = tr.length;
  const all = report?.all ?? {};
  if (n) {
    const wins = tr.filter((x) => x.r > 0).length;
    const wr = clamp(num(all.winRate, 0.4), 0.15, 0.85);
    const need = clamp(Math.ceil(Math.log(EARLY.winless.p) / Math.log(1 - wr)), EARLY.winless.min, EARLY.winless.max);
    if (!wins && n >= need) return `lost every one of its ${n} trades`;
    const sum = tr.reduce((a, x) => a + x.r, 0);
    const avg = sum / n;
    if (sum < 0 && n >= EARLY.under.trades) {
      const sd = Math.sqrt(tr.reduce((a, x) => a + (x.r - avg) ** 2, 0) / Math.max(1, n - 1));
      const tested = clamp(num(all.avgR, 0.1), 0.05, 0.6);
      const z = (avg - tested) / (Math.max(sd, 0.9) / Math.sqrt(n));
      if (z <= EARLY.under.z) return `${avg.toFixed(2)} R a trade over ${n} trades, against ${tested.toFixed(2)} in its test`;
    }
    if (n >= EARLY.drawdown.trades && sum < 0) {
      let cum = 0;
      let top = 0;
      let dd = 0;
      for (const x of tr) {
        cum += x.r;
        top = Math.max(top, cum);
        dd = Math.max(dd, top - cum);
      }
      const lim = clamp(num(report?.mcDD, 8), EARLY.drawdown.min, EARLY.drawdown.max);
      if (dd > lim) return `down ${dd.toFixed(1)} R, more than its test's worst run`;
    }
  }
  const expect = num(all.perDay) * days;
  if (days >= EARLY.idle.days && expect >= EARLY.idle.expect && n <= expect * EARLY.idle.share) return `${n} trade${n === 1 ? '' : 's'} where its test expected about ${Math.round(expect)}`;
  return null;
}

// The exam: a bot tried on the six months before the sixty days it was fitted on, which neither its fit nor the
// gauntlet ever saw. It takes the place of weeks on paper: a year of waiting for trades is on disk already, and
// paper is then left to show what history cannot, that the bot trades here and now as it did there.
//
// Measured on fitted bots over 91 months of five separate periods (2018 to 2026, ten coins), the 30 days after:
//   20 paper trades (half waited 41 days or more)  +0.061 R a trade (error 0.019), 17% of the bots
//   this exam and 4 to 7 days on paper (median 5)  +0.060 R a trade (error 0.026), 23% of them
// and of bots known to lose, 6.3% got through the first and 4.3% the second. Neither way tells the better bots from the merely sound ones: the edge is small and shared by all that pass.
//
// The same trades teach the bot: with 240 days of its own trades, the sessions and weekdays it loses in
// (t <= -2) went on to lose, -0.018 R a trade (error 0.028) against +0.040 for the rest; on sixty days they did not.
// That is rare enough that a bot's result hardly changes with it: it keeps the bad hours out, it is not the edge.
import { coinData } from './bars.mjs';
import { scanMany, replay } from './patterns.mjs';
import { MODELS, SESSIONS, sessionOf } from './models.mjs';
import { statsOf } from './sim.mjs';
import { offersOf, takeOne } from './one.mjs';

const DAY = 86_400_000;

export const EXAM = {
  /** the exam window: this many days, ending where the fit's sixty begin */
  days: 180,
  fit: 60,
  trades: 40,
  pf: 1.1,
  t: 1,
  /** a coin counts with this share of the window on disk; the basket with this share of its coins */
  cover: 0.9,
  coins: 0.6,
  /** learning: a session or weekday is left out at this t, with this many trades, while this share of all trades stays */
  cutT: -2,
  cutN: 25,
  keep: 0.5,
  /** a row of the table is called on this many trades, at this many errors from nothing */
  few: 15,
  wins: 1.5,
};

/** the settings an exam is of: what it learns to leave out does not make it another bot */
export const examKey = (g) => JSON.stringify({ ...g, cut: null });

/** mean and error with a day's trades drawn together (they move together) */
export function byDay(tr) {
  const n = tr.length;
  if (!n) return { n: 0, avg: NaN, t: 0 };
  const avg = tr.reduce((a, x) => a + x.r, 0) / n;
  const days = new Map();
  for (const x of tr) {
    const d = Math.floor(x.t0 / DAY);
    days.set(d, (days.get(d) ?? 0) + x.r - avg);
  }
  let ss = 0;
  for (const v of days.values()) ss += v * v;
  return { n, avg, t: ss > 0 ? (avg * n) / Math.sqrt(ss) : 0 };
}

const dow = (x) => new Date(x.t0).getUTCDay();
const slices = (coins) => [
  ...Object.keys(SESSIONS).map((k) => ({ kind: 'session', id: k, test: (x) => sessionOf(x.t0) === k })),
  ...[1, 2, 3, 4, 5, 6, 0].map((k) => ({ kind: 'day', id: String(k), test: (x) => dow(x) === k })),
  ...[1, -1].map((k) => ({ kind: 'side', id: k > 0 ? 'long' : 'short', test: (x) => x.dir === k })),
  ...coins.map((c) => ({ kind: 'coin', id: c, test: (x) => x.coin === c })),
];

/** when a bot's own trades win, lose or break even */
export function whenTrades(tr) {
  return slices([...new Set(tr.map((x) => x.coin))]).flatMap(({ kind, id, test }) => {
    const x = tr.filter(test);
    if (!x.length) return [];
    const s = byDay(x);
    const v = s.n < EXAM.few ? 'few' : s.t >= EXAM.wins ? 'win' : s.t <= -EXAM.wins ? 'lose' : 'even';
    return [{ kind, id, n: s.n, avgR: +s.avg.toFixed(3), win: +(x.filter((y) => y.r > 0).length / s.n).toFixed(3), v }];
  });
}

/** the sessions and weekdays a bot stops trading, worst first, or null; `own`: the model keeps its own hours */
export function learnCuts(tr, own = false) {
  const bad = slices([])
    .filter((s) => s.kind === 'day' || (s.kind === 'session' && !own))
    .map((s) => ({ ...s, ...byDay(tr.filter(s.test)) }))
    .filter((s) => s.n >= EXAM.cutN && s.avg < 0 && s.t <= EXAM.cutT)
    .sort((a, b) => a.t - b.t);
  const cut = {};
  let rest = tr;
  for (const s of bad) {
    const left = rest.filter((x) => !s.test(x));
    if (left.length < tr.length * EXAM.keep) continue;
    rest = left;
    if (s.kind === 'session') (cut.sess ??= []).push(s.id);
    else (cut.dow ??= []).push(Number(s.id));
  }
  return cut.sess || cut.dow ? cut : null;
}

/** how its losing trades were lost: what each kind cost, and how often */
export function mistakesOf(tr) {
  const kinds = [
    ['straight', (x) => x.r < 0 && x.peak < 0.5],
    ['gave', (x) => x.r <= 0 && x.peak >= 1],
    ['stalled', (x) => x.r <= 0 && x.peak >= 0.5 && x.peak < 1],
  ];
  return kinds.map(([id, test]) => {
    const x = tr.filter(test);
    return { id, n: x.length, share: tr.length ? +(x.length / tr.length).toFixed(3) : 0, sumR: +x.reduce((a, y) => a + y.r, 0).toFixed(1) };
  });
}

/** passed · failed · thin (too few trades to tell) */
export function verdict(s) {
  if (!(s.trades >= EXAM.trades)) return 'thin';
  return s.avgR > 0 && s.pf >= EXAM.pf && s.t >= EXAM.t ? 'passed' : 'failed';
}

const curve = (tr, n = 120) => {
  const out = [];
  const step = Math.max(1, Math.ceil(tr.length / n));
  let cum = 0;
  tr.forEach((x, i) => {
    cum += x.r;
    if (i % step === step - 1 || i === tr.length - 1) out.push([x.t1, +cum.toFixed(2)]);
  });
  return out;
};

/**
 * Examine bots together, a coin at a time (one coin's candles are held at once). `now`: the end of the fit's data.
 * Returns id → result, or null when stopped part-way or when too little history is on disk.
 */
export function examine({ dir, past, bots, costs, now = Date.now(), shouldStop = null, load = coinData }) {
  const t1 = now - EXAM.fit * DAY;
  const t0 = t1 - EXAM.days * DAY;
  const trades = new Map(bots.map((b) => [b.id, []]));
  // the same months as the bot trades them: one position at a time over all its coins (one.mjs)
  const offers = new Map(bots.map((b) => [b.id, []]));
  const seen = new Set();
  const all = [...new Set(bots.flatMap((b) => b.coins))];
  for (const coin of all) {
    if (shouldStop?.()) return null;
    const data = load(dir, past, coin, t0 - 8 * DAY);
    if (!data || data.t[0] > t0 + (1 - EXAM.cover) * EXAM.days * DAY || data.t[data.t.length - 1] < t1) continue;
    seen.add(coin);
    const one = new Map([[coin, data]]);
    const list = bots.filter((b) => b.coins.includes(coin)).map((b) => ({ ...b, g: { ...b.g, cut: null } }));
    const occ = scanMany(one, list, { warmDays: 8, shouldStop });
    if (!occ) return null;
    for (const b of list) {
      const o = occ.get(b.id);
      if (!o) continue;
      trades.get(b.id).push(...replay(one, o, b.g, b.model, { costs, t0, t1: now }));
      offers.get(b.id).push(...offersOf(data, o.get(coin), b.g, b.model, coin, { costs, t0, t1 }));
    }
  }
  const out = new Map();
  for (const b of bots) {
    const have = b.coins.filter((c) => seen.has(c)).length;
    if (!have || have < b.coins.length * EXAM.coins) continue;
    const tr = trades.get(b.id).sort((x, y) => x.t0 - y.t0);
    // the verdict on the unseen months alone, and before anything learned from them is left out
    const ex = tr.filter((x) => x.t1 <= t1);
    const s = statsOf(ex, EXAM.days);
    const d = byDay(ex);
    const months = new Map();
    for (const x of ex) months.set(Math.floor((x.t0 - t0) / (30 * DAY)), (months.get(Math.floor((x.t0 - t0) / (30 * DAY))) ?? 0) + x.r);
    const res = { trades: s.trades, winRate: s.winRate, avgR: s.avgR, sumR: s.sumR, sd: s.sdR, pf: s.pf, t: d.t, maxDD: s.maxDD, perDay: s.perDay };
    const asOne = byDay(takeOne(offers.get(b.id)).filter((x) => x.t1 <= t1));
    out.set(b.id, {
      one: { n: asOne.n, avgR: asOne.n ? +asOne.avg.toFixed(3) : null },
      key: examKey(b.g),
      state: verdict(res),
      at: now,
      from: t0,
      to: t1,
      coins: have,
      ...res,
      up: [...months.values()].filter((x) => x > 0).length,
      of: Math.round(EXAM.days / 30),
      cut: learnCuts(tr, !!MODELS[b.model]?.ownTime),
      when: whenTrades(tr),
      mistakes: mistakesOf(tr),
      n: tr.length,
      curve: curve(ex),
    });
  }
  return out;
}

/** how long a passed bot stays on paper: enough trades after `days`, or one after `most` */
export const WEEK = { days: 4, trades: 3, most: 7, least: 1, z: -1.65 };

/** what is still missing from the paper days of a bot that passed its exam (empty: nothing) */
export function weekGaps(exam, tr, days) {
  const n = tr.length;
  const out = [];
  const whole = (x) => Math.max(0, Math.floor(x));
  if (days < WEEK.days) out.push(`day ${whole(days) + 1} of ${WEEK.days} on paper`);
  else if (days < WEEK.most && n < WEEK.trades) out.push(`${n} of ${WEEK.trades} paper trades by day ${WEEK.most} (day ${whole(days) + 1})`);
  else if (n < WEEK.least) out.push('no paper trade yet');
  if (n) {
    // the paper trades against the exam's: worse than one bot in twenty would do by bad luck
    const sum = tr.reduce((a, x) => a + x.r, 0);
    const z = (sum - exam.avgR * n) / (Math.max(0.5, exam.sd || 1) * Math.sqrt(n));
    if (z <= WEEK.z) out.push(`paper ${sum >= 0 ? '+' : ''}${sum.toFixed(1)} R over ${n} trades, well under its exam`);
  }
  return out;
}

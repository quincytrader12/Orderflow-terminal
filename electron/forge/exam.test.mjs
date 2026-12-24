import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeDesk } from './forge.mjs';
import { addPast, barsFile, coinData, mergeBars, readRows, spanOf } from './bars.mjs';
import { EXAM, examine, examKey, learnCuts, mistakesOf, verdict, weekGaps, whenTrades } from './exam.mjs';
import { randomGenes, sessionOf } from './models.mjs';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 6, 14, 12, 0);
const dirs = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});
const tmp = () => {
  dirs.push(mkdtempSync(join(tmpdir(), 'exam-')));
  return dirs[dirs.length - 1];
};
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const px = (t) => 100 + 8 * Math.sin(t / (5 * DAY)) + 1.5 * Math.sin(t / (3 * HOUR)) + 0.4 * Math.sin(t / (11 * MIN));
const bars = (from, to) => {
  const out = [];
  for (let t = Math.ceil(from / MIN) * MIN; t < to; t += MIN) out.push({ time: t, open: px(t), high: px(t) + 0.15, low: px(t) - 0.15, close: px(t + MIN), volume: 1 });
  return out;
};

describe('the exam', () => {
  /** a trade every five hours over 200 days, whose result depends on its session */
  const trades = (f) => {
    const r = rng(3);
    return Array.from({ length: 960 }, (_, i) => {
      const t0 = T0 - 200 * DAY + i * 5 * HOUR;
      const v = f(sessionOf(t0)) + (r() < 0.5 ? 1 : -1);
      return { t0, t1: t0 + HOUR, dir: i % 2 ? 1 : -1, coin: 'BTC', r: v, peak: v > 0 ? 2 : 0.2 };
    });
  };

  it('learns the session a bot loses in, says when it wins, and leaves a bot alone that loses nowhere', () => {
    const tr = trades((s) => (s === 'late' ? -0.7 : 0.3));
    expect(learnCuts(tr)?.sess).toEqual(['late']);
    // a model with hours of its own keeps them
    expect(learnCuts(tr, true)?.sess).toBeUndefined();
    const when = whenTrades(tr);
    expect(when.find((x) => x.id === 'late').v).toBe('lose');
    expect(when.find((x) => x.id === 'london').v).toBe('win');
    expect(learnCuts(trades(() => 0.3))).toBe(null);
    // losing everywhere: never more than half of its trades are left out
    const all = trades(() => -0.6);
    const cut = learnCuts(all);
    const left = all.filter((x) => !cut?.sess?.includes(sessionOf(x.t0)) && !cut?.dow?.includes(new Date(x.t0).getUTCDay()));
    expect(left.length).toBeGreaterThanOrEqual(all.length * EXAM.keep);
  });

  it('sorts how the losing trades were lost', () => {
    const m = mistakesOf([{ r: -1, peak: 0.1 }, { r: -1, peak: 0.7 }, { r: -0.2, peak: 1.4 }, { r: 2, peak: 3 }]);
    expect(m.map((x) => [x.id, x.n, x.sumR])).toEqual([['straight', 1, -1], ['gave', 1, -0.2], ['stalled', 1, -1]]);
  });

  it('passes a clear profit on enough trades only', () => {
    expect(verdict({ trades: 80, avgR: 0.1, pf: 1.3, t: 1.4 })).toBe('passed');
    expect(verdict({ trades: 80, avgR: 0.1, pf: 1.3, t: 0.6 })).toBe('failed');
    expect(verdict({ trades: 80, avgR: -0.1, pf: 0.8, t: -1 })).toBe('failed');
    expect(verdict({ trades: 20, avgR: 0.5, pf: 3, t: 3 })).toBe('thin');
  });

  it('four days with three trades are enough, seven with one; a record its exam rules out is not', () => {
    const e = { avgR: 0.1, sd: 1.2 };
    const t = (...rs) => rs.map((r) => ({ r }));
    expect(weekGaps(e, t(1, -1, 1), 3.5)).toEqual(['day 4 of 4 on paper']);
    expect(weekGaps(e, t(1, -1, 1), 4)).toEqual([]);
    expect(weekGaps(e, t(1), 5)).toEqual(['1 of 3 paper trades by day 7 (day 6)']);
    expect(weekGaps(e, t(1), 7)).toEqual([]);
    expect(weekGaps(e, [], 7)).toEqual(['no paper trade yet']);
    expect(weekGaps(e, t(-1, -1, -1, -1, -1), 6)[0]).toMatch(/well under its exam/);
  });

  it('is judged on the months before the fit alone, on the past and the present joined', () => {
    const dir = tmp();
    const past = join(dir, 'past');
    const now = T0;
    // the exam itself on made-up candles, a coin at a time
    const asked = [];
    const load = (d, p, coin, from) => {
      asked.push([coin, from]);
      const list = bars(now - 40 * DAY, now);
      return { t: Float64Array.from(list, (b) => b.time) };
    };
    const g = randomGenes('crt', 'scalp', rng(1));
    // forty days are not six months: no verdict, rather than one on what is there
    expect(examine({ dir, past, bots: [{ id: 'a', model: 'crt', g, coins: ['BTC', 'ETH'] }], now, load }).size).toBe(0);
    expect(asked.map((x) => x[0])).toEqual(['BTC', 'ETH']);
    expect(asked[0][1]).toBe(now - (EXAM.fit + EXAM.days + 8) * DAY);
    // the two files read as one, without a hole or a minute twice
    for (const c of ['BTC', 'ETH']) {
      addPast(past, c, bars(now - 6 * DAY, now - 3 * DAY + 60 * MIN));
      mergeBars(dir, c, bars(now - 3 * DAY, now));
    }
    const d = coinData(dir, past, 'BTC', now - 5 * DAY);
    expect(d.t.length).toBe(5 * 1440);
    expect([...d.t].every((t, i) => !i || t - d.t[i - 1] === MIN)).toBe(true);
    expect(d.pc.some(Number.isNaN)).toBe(false);
    // what it learns to leave out does not make it another bot
    expect(examKey({ ...g, cut: { sess: ['asia'] } })).toBe(examKey({ ...g, cut: null }));
  });

  it('the past grows at both ends, survives a write cut off by the power, and is kept to its span', () => {
    const dir = tmp();
    addPast(dir, 'BTC', bars(T0 - 5 * DAY, T0 - 4 * DAY));
    addPast(dir, 'BTC', bars(T0 - 6 * DAY, T0 - 5 * DAY + 10 * MIN));
    const file = barsFile(dir, 'BTC');
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.alloc(20)]));
    addPast(dir, 'BTC', bars(T0 - 4 * DAY - 10 * MIN, T0 - 3 * DAY));
    const rows = readRows(file);
    expect(rows.length / 6).toBe(3 * 1440);
    for (let i = 6; i < rows.length; i += 6) expect(rows[i] - rows[i - 6]).toBe(MIN);
    addPast(dir, 'BTC', bars(T0 - 3 * DAY, T0 - 2 * DAY), 2, 1);
    expect(spanOf(file).first).toBeGreaterThanOrEqual(T0 - 4 * DAY - MIN);
  });
});

describe('proving a bot in days', () => {
  const desk = (dir = tmp(), extra = {}) => {
    let now = extra.at ?? T0;
    const sent = [];
    const fd = new ForgeDesk({ ccxt: { subscribe() {}, unsubscribe() {}, ohlcv: async () => [], history: async () => [], ...extra.ccxt }, dir, now: () => now, log: () => {} });
    fd.worker = { postMessage: (m) => sent.push(m), terminate: async () => undefined };
    fd.cfg.basket = { scalp: ['BTC', 'ETH'], intraday: ['BTC', 'ETH'] };
    return { fd, sent, dir, tick: (ms) => (now += ms), now: () => now };
  };
  const ready = (fd) => (fd.history.past = { BTC: { share: 1 }, ETH: { share: 1 } });
  const cand = (model, seed, stage = 'trained') => ({ model, style: 'scalp', g: { ...randomGenes(model, 'scalp', rng(seed)), cut: null }, stage, report: { all: { trades: 60, avgR: 0.2, pf: 1.5, t: 2, winRate: 0.5 }, is: { trades: 40, avgR: 0.2, t: 2 }, oos: { trades: 20, avgR: 0.2, t: 1 } } });
  const result = (x, over = {}) => ({ id: x.id, key: examKey(x.g), state: 'passed', at: T0, from: 0, to: 1, coins: 2, trades: 90, winRate: 0.5, avgR: 0.12, sumR: 11, sd: 1.2, pf: 1.3, t: 1.5, maxDD: 6, perDay: 0.5, up: 4, of: 6, cut: null, when: [], mistakes: [], n: 120, curve: [[1, 2]], ...over });
  const paper = (fd, d, r) => fd.paperTrade(d, 'BTC', { t0: fd.now() - HOUR, t1: fd.now(), dir: 1, entry: 100, exit: 101, net: r * 100, gross: r * 100, r, why: r > 0 ? 'target' : 'stop' });

  it('examines what it finds before it goes on paper: a failed one never does, a passed one goes first', () => {
    const { fd, sent } = desk();
    ready(fd);
    fd.cfg.chartsN = 0;
    // three patterns read off one engine, and one that needs another: that one waits its turn
    const eng = { tf: 5, htf: 60, anchor: 'ny', k: 2, dispK: 1.5 };
    for (let i = 0; i < 3; i++) {
      const c = cand(['crt', 'qt', 'ote'][i], i + 1);
      fd.addCand({ ...c, g: { ...c.g, ...eng } }, ['BTC', 'ETH']);
    }
    const far = cand('breaker', 9);
    fd.addCand({ ...far, g: { ...far.g, ...eng, tf: 15, htf: 240 }, report: {} }, ['BTC', 'ETH']);
    fd.roster();
    expect(fd.deployed.length).toBe(0);
    fd.examChores();
    const q = sent.find((m) => m.type === 'exam');
    expect(q.bots.length).toBe(3);
    // one batch at a time
    fd.examChores();
    expect(sent.filter((m) => m.type === 'exam').length).toBe(1);
    const [a, b, c] = q.bots.map((x) => fd.cands.find((y) => y.id === x.id));
    fd.onExams({ reqId: q.reqId, ids: q.bots.map((x) => x.id), results: [result(a, { state: 'failed', avgR: -0.1 }), result(b), result(c, { state: 'thin', trades: 12 })] });
    expect(fd.deployed.map((d) => d.model)).toEqual([b.model]);
    expect(fd.examOk(fd.deployed[0])).toBe(true);
    // the other engine's bot is asked for next, and the breeder finding the failed one again changes nothing
    expect(sent.filter((m) => m.type === 'exam').at(-1).bots.length).toBe(1);
    const n = fd.cands.length;
    fd.addCand({ model: a.model, style: a.style, g: a.g, stage: a.stage, report: a.report }, ['BTC', 'ETH']);
    expect(fd.cands.length).toBe(n);
    fd.stop();
  });

  it('is confirmed after four days that agree with its exam, with its settings held, and may then go live', () => {
    const { fd, sent, tick } = desk();
    ready(fd);
    fd.addCand(cand('crt', 1), ['BTC', 'ETH']);
    fd.roster();
    const d = fd.deployed[0];
    expect(fd.gaps(d)[0]).toMatch(/exam on six unseen months: queued/);
    fd.applyExam(d, result(d));
    expect(fd.gaps(d)).toEqual(['day 1 of 4 on paper', 'final check queued']);
    // the final check runs at once, not at the end
    fd.bootAt = 0;
    // even with a re-test of another bot under way
    fd.waiting.set(999, null);
    fd.finalChores();
    fd.waiting.clear();
    expect(sent.some((m) => m.type === 'final' && m.bot.id === d.id)).toBe(true);
    fd.applyFinal(d, { gKey: JSON.stringify(d.g), pass: true, why: 'passed', tests: [], ms: 1 });
    // no scheduled re-fit while it proves itself, and a late one changes nothing and drops nothing
    tick(7 * HOUR);
    sent.length = 0;
    fd.minuteChores();
    expect(sent.some((m) => m.type === 'retune')).toBe(false);
    const g = d.g;
    fd.applyRetune(d.id, { changed: true, passes: false, g: { ...g, rr: 2 }, best: { trades: 9, avgR: -0.1, pf: 0.8, t: -1 } });
    expect([fd.deployed.includes(d), d.g]).toEqual([true, g]);
    for (const r of [1, -1, 1.5]) {
      tick(29 * HOUR);
      paper(fd, d, r);
    }
    tick(3 * HOUR);
    expect(fd.gaps(d)).toEqual([]);
    fd.checkConfirmed(d, fd.lifeOf(d));
    expect(d.confirmed).toBe(true);
    fd.setMode(d.id, 'live');
    expect(d.mode).toBe('live');
    fd.stop();
  });

  it('new settings are examined again and start their days again; what it learns to leave out changes neither', () => {
    const { fd, tick } = desk();
    fd.addCand(cand('crt', 1), ['BTC', 'ETH']);
    fd.roster();
    const d = fd.deployed[0];
    fd.applyExam(d, result(d));
    tick(5 * DAY);
    fd.applyExam(d, result(d, { state: 'failed', cut: { sess: ['late'] }, when: [{ kind: 'day', id: '1', n: 30, avgR: -0.2, win: 0.3, v: 'lose' }] }));
    // within the month the pass stands; it learned, and its days go on
    expect(fd.examOf(d).state).toBe('passed');
    expect(d.g.cut).toEqual({ sess: ['late'] });
    expect(fd.examView(d).days).toBe(5);
    d.reoptWhy = 'asked by you';
    fd.applyRetune(d.id, { changed: true, passes: true, g: { ...d.g, rr: d.g.rr === 2 ? 3 : 2 }, best: { trades: 60, avgR: 0.2, pf: 1.4, t: 1.6 } });
    expect(fd.examOf(d)).toBe(null);
    expect(fd.examView(d).days).toBe(0);
    fd.stop();
  });

  it('downloads the exam months behind the desk\'s own window, in blocks, and fills what falls between', async () => {
    const calls = [];
    let now = T0;
    const { fd, dir } = desk(tmp(), { ccxt: { history: async (id, sym, tf, since, max) => (calls.push([since, max]), bars(since, Math.min(now, since + max * MIN))) } });
    fd.now = () => now;
    fd.cfg.days = 2;
    const main = barsFile(join(dir, 'bars'), 'BTC');
    mergeBars(join(dir, 'bars'), 'BTC', bars(now - 2 * DAY, now));
    fd.history.coins.BTC = {};
    await fd.pastUp('BTC', now + HOUR);
    const file = barsFile(join(dir, 'past'), 'BTC');
    expect(spanOf(file).first).toBeLessThanOrEqual(now - (EXAM.days + EXAM.fit) * DAY);
    expect(spanOf(file).last).toBe(spanOf(main).first - MIN);
    expect(fd.history.past.BTC.share).toBeGreaterThan(0.99);
    // five days later the desk's own file starts later: the days between are fetched
    now += 5 * DAY;
    rmSync(main);
    mergeBars(join(dir, 'bars'), 'BTC', bars(now - 2 * DAY, now));
    calls.length = 0;
    await fd.pastUp('BTC', now + HOUR);
    expect(calls.length).toBe(1);
    expect(spanOf(file).last).toBe(spanOf(main).first - MIN);
    fd.stop();
  }, 30_000);
});

describe('when the power goes', () => {
  const start = (dir, now, done) => {
    const subs = new Map();
    const fd = new ForgeDesk({ ccxt: { subscribe: (id, e, s, cb) => subs.set(id.slice(6), cb), unsubscribe() {}, ohlcv: async () => done?.() ?? [], history: async () => [] }, dir, now: () => now(), log: () => {} });
    fd.cfg.breed = false;
    fd.cfg.basket = { scalp: ['BTC'], intraday: [] };
    return { fd, subs };
  };
  const until = async (f) => {
    for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(f()).toBe(true);
  };

  it('an open paper trade is carried on, and the minutes missed are played to it, stop and target included', async () => {
    const dir = tmp();
    let now = T0;
    for (const c of ['BTC', 'ETH']) mergeBars(join(dir, 'bars'), c, bars(T0 - 9 * DAY, T0));
    const { fd } = start(dir, () => now);
    fd.addCand({ model: 'crt', style: 'scalp', g: randomGenes('crt', 'scalp', rng(1)), stage: 'holdout', report: {} }, ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    const sim = fd.run.get(d.id).sims.get('BTC');
    const p0 = px(T0);
    Object.assign(sim, { state: 'in', pos: { dir: 1, entry: p0, stop: p0 - 50, stop0: p0 - 50, target: Math.max(...bars(T0, T0 + 5 * HOUR).map((b) => b.high)) - 0.1, at: T0 - HOUR, until: T0 + 20 * HOUR, maker: true, peak: 0, risk: 50, pm: false, why: '' } });
    // (a price reached while the app is away)
    const target = sim.pos.target;
    fd.seen = { BTC: T0 - MIN, ETH: T0 - MIN };
    fd.save();
    // the power goes here: nothing else is written. Five hours later the app starts again
    now = T0 + 5 * HOUR;
    for (const c of ['BTC', 'ETH']) mergeBars(join(dir, 'bars'), c, bars(T0, now));
    const { fd: b } = start(dir, () => now);
    b.start();
    // nothing is lost if it goes again before the bots have loaded
    b.save();
    expect(JSON.parse(readFileSync(join(dir, 'forge.json'), 'utf8')).open.length).toBe(1);
    await until(() => b.records[d.id].trades.length > 0);
    const tr = b.records[d.id].trades[0];
    expect(tr.why).toBe('target');
    expect(tr.exit).toBeCloseTo(target, 6);
    expect(tr.t1).toBeLessThanOrEqual(now);
    await until(() => b.seen.BTC === now - MIN);
    b.stop();
  }, 30_000);

  it('a state file cut off in the middle of a write: the copy made just before stands in', async () => {
    const dir = tmp();
    const { fd } = start(dir, () => T0);
    fd.stats.found = 77;
    fd.save();
    await fd.backup();
    writeFileSync(join(dir, 'forge.json'), '{"v":1,"cfg":{"on":tr');
    const { fd: b } = start(dir, () => T0);
    expect(b.stats.found).toBe(77);
  });
});

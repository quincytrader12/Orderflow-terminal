// The paper desk's order and its rotation: what a bot does on paper decides, not the test that got it there.
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeDesk } from './forge.mjs';
import { Breeder } from './breed.mjs';
import { failing, paperScore } from './rank.mjs';
import { patternKey } from './patterns.mjs';
import { randomGenes } from './models.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const rng = (s) => () => {
  s = (s * 1664525 + 1013904223) >>> 0;
  return s / 4294967296;
};
const report = (o = {}) => ({ all: { trades: 80, avgR: 0.2, pf: 1.5, t: 2.4, winRate: 0.45, perDay: 2 }, is: { trades: 56, avgR: 0.2, t: 2 }, oos: { trades: 24, avgR: 0.2, t: 1.4 }, mcDD: 7, ...o });
const cand = (model, seed, stage = 'holdout', o) => ({ model, style: 'scalp', g: randomGenes(model, 'scalp', rng(seed)), stage, report: report(o) });
const life = (rs) => ({ trades: rs.length, sumR: rs.reduce((a, b) => a + b, 0) });
const trades = (rs, t = 0) => rs.map((r, i) => ({ coin: 'BTC', t0: t + i * MIN, t1: t + (i + 1) * MIN, dir: 1, r, net: r }));

function desk(ccxt = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rank-'));
  dirs.push(dir);
  let now = Date.UTC(2026, 6, 14, 12, 0);
  const subs = new Map();
  const fd = new ForgeDesk({ ccxt: { subscribe: (id, e, s, cb) => subs.set(id.slice(6), cb), unsubscribe() {}, ohlcv: async () => [], history: async () => [], ...ccxt }, dir, now: () => now, log: () => {} });
  /** a bot's paper record, trade by trade */
  const paper = (d, rs) => {
    for (const x of trades(rs, now)) fd.paperTrade(d, 'BTC', { ...x, why: 'x' });
    now += rs.length * MIN + MIN;
  };
  return { fd, subs, paper, tick: (ms) => (now += ms), at: () => now, set: (t) => (now = t) };
}

describe('the order of the paper desk', () => {
  it('a bot in profit on paper ranks above a proven one that has lost every trade', () => {
    const loser = { stage: 'proof', report: report({ all: { ...report().all, t: 6 } }) };
    const winner = { stage: 'holdout', report: report({ all: { ...report().all, t: 1.2 } }) };
    expect(paperScore(winner, life([1.5, -1, 1.2]))).toBeGreaterThan(paperScore(loser, life([-1, -1, -1])));
    // and a bot with nothing to show yet sits between them
    expect(paperScore(winner, life([]))).toBeGreaterThan(paperScore(loser, life([-1, -1, -1])));
    expect(paperScore(winner, life([1.5, -1, 1.2]))).toBeGreaterThan(paperScore(loser, life([])));
  });

  it('many steady trades rank above one lucky one', () => {
    const b = { stage: 'holdout', report: report() };
    expect(paperScore(b, life(Array.from({ length: 24 }, (_, i) => (i % 2 ? 1.4 : -0.9))))).toBeGreaterThan(paperScore(b, life([2])));
  });

  it('the desk shows it: the charts on top are the best on paper', () => {
    const { fd, paper } = desk();
    fd.addCand(cand('crt', 1, 'proof'), ['BTC']);
    fd.addCand(cand('qt', 11, 'holdout'), ['BTC']);
    fd.roster();
    const [a, b] = ['crt', 'qt'].map((m) => fd.deployed.find((d) => d.model === m));
    paper(a, [-1, -1, -1]);
    paper(b, [1.8, -1, 1.1]);
    expect(fd.view().deployed.map((d) => d.model)).toEqual(['qt', 'crt']);
    fd.stop();
  });
});

describe('when a paper record is enough to say no', () => {
  const R = report();
  it('no win in as many trades as its test makes unlikely', () => {
    expect(failing(trades([-1, -1, -1]), R)).toBeNull();
    expect(failing(trades([-1, -1, -1, -1, -1, -1]), R)).toMatch(/lost every one of its 6/);
    // a bot that wins one trade in five is given more of them
    expect(failing(trades([-1, -1, -1, -1, -1, -1]), report({ all: { ...R.all, winRate: 0.2 } }))).toBeNull();
  });
  it('far under its test, or down more than its worst run; an ordinary bad patch is not', () => {
    expect(failing(trades([1, -1, -1, -1, -1, 0.5, -1, -1, -1]), R)).toMatch(/against 0\.20 in its test/);
    expect(failing(trades([1.5, -1, -1, 1.5, -1, -1, 1.2, -1]), R)).toBeNull();
    expect(failing(trades([2, 2, 2, -1, -1, -1, 0.1, -1, -1, -1, -1, 0.1, -1, -1, -1, -1]), report({ mcDD: 7 }))).toMatch(/worst run/);
  });
  it('hardly trading where its test traded often — counted in hours it was running', () => {
    expect(failing([], R, 1)).toBeNull();
    expect(failing([], R, 5)).toMatch(/0 trades where its test expected about 10/);
  });
});

describe('the rotation', () => {
  it('drops a bot that lost every trade within a minute, benches its pattern and gives its place to the next', () => {
    const { fd, paper } = desk();
    fd.cfg.paperN = 1;
    fd.addCand(cand('crt', 1, 'proof'), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    fd.addCand(cand('ote', 3), ['BTC']);
    paper(d, [-1, -1, -1, -1, -1, -1]);
    fd.minuteChores();
    expect(fd.deployed.map((x) => x.model)).toEqual(['ote']);
    // found again by the breeder, even with another stop: still benched
    fd.addCand({ ...cand('crt', 1, 'proof'), g: { ...d.g, minStop: 99 } }, ['BTC']);
    fd.cfg.paperN = 5;
    fd.roster();
    expect(fd.deployed.map((x) => x.model)).toEqual(['ote']);
    expect(fd.paperNews().bench).toContain(patternKey('crt', d.g));
    expect(fd.paperNews().models.crt.r).toBeLessThan(-5);
    fd.stop();
  });

  it('a full desk swaps its weakest loser for a waiting bot; pinned and winning ones stay', () => {
    const { fd, paper } = desk();
    fd.cfg.paperN = 3;
    for (const [m, s] of [['crt', 1], ['qt', 11], ['turtle', 5]]) fd.addCand(cand(m, s, 'proof'), ['BTC']);
    fd.roster();
    const by = (m) => fd.deployed.find((d) => d.model === m);
    paper(by('crt'), [1, -1, -1, 0.4, -1]);
    paper(by('qt'), [1.5, -1, 1.5, -1, 1]);
    paper(by('turtle'), [1, -1, -1, 0.3, -1]);
    by('turtle').pinned = true;
    fd.addCand(cand('ote', 3), ['BTC']);
    fd.minuteChores();
    expect(fd.deployed.map((d) => d.model).sort()).toEqual(['ote', 'qt', 'turtle']);
    fd.stop();
  });

  it('a bot that failed on unseen data only fills the desk up to the charts', () => {
    const { fd } = desk();
    fd.cfg.paperN = 6;
    fd.cfg.chartsN = 2;
    for (const [m, s] of [['crt', 1], ['qt', 11], ['turtle', 5]]) fd.addCand(cand(m, s, 'trained'), ['BTC']);
    fd.roster();
    expect(fd.deployed.length).toBe(2);
    fd.addCand(cand('ote', 3, 'holdout'), ['BTC']);
    fd.roster();
    expect(fd.deployed.length).toBe(3);
    fd.stop();
  });

  it('keeps the bench and the models\' record across a restart', () => {
    const { fd, paper } = desk();
    fd.addCand(cand('crt', 1), ['BTC']);
    fd.roster();
    paper(fd.deployed[0], [-1, -1, -1, -1, -1, -1]);
    fd.minuteChores();
    fd.save();
    const again = new ForgeDesk({ ccxt: fd.ccxt, dir: fd.dir, now: fd.now, log: () => {} });
    expect(Object.keys(again.bench)).toEqual(Object.keys(fd.bench));
    expect(again.modelLife.crt.n).toBeGreaterThan(5);
    fd.stop();
  });
});

describe('the live minutes', () => {
  const T = Date.UTC(2026, 6, 14, 12, 0);
  const setup = (ccxt) => {
    const D = desk(ccxt);
    D.fd.addCand(cand('smt', 1), ['ETH']);
    D.fd.roster();
    for (const cb of D.subs.values()) cb({ kind: 'status', state: 'open' });
    const seen = [];
    D.fd.onMinute = (coin, b) => seen.push([coin, b.t, D.fd.pairBar(coin, b.t)?.c ?? null]);
    const print = (coin, t, p) => D.subs.get(coin)({ kind: 'trades', trades: [{ t, p, q: 1 }] });
    return { ...D, seen, print };
  };

  it('a coin\'s minute waits for its correlated coin\'s: the SMT bots never read it blind', () => {
    const { fd, seen, print, set } = setup();
    set(T + 1000);
    print('ETH', T + 1000, 10);
    print('BTC', T + 1000, 100);
    // ETH prints in the next minute first
    set(T + MIN + 200);
    print('ETH', T + MIN + 200, 11);
    expect(seen.filter((x) => x[0] === 'ETH')).toEqual([]);
    print('BTC', T + MIN + 300, 101);
    expect(seen.find((x) => x[0] === 'ETH')).toEqual(['ETH', T, 100]);
    // one that never comes is not waited for past a few seconds
    set(T + 2 * MIN + 100);
    print('ETH', T + 2 * MIN + 100, 12);
    fd.feeds.get('BTC').cur = null;
    fd.feeds.get('BTC').last = NaN;
    set(T + 2 * MIN + 4500);
    fd.closeMinutes();
    expect(seen.filter((x) => x[0] === 'ETH').at(-1)).toEqual(['ETH', T + MIN, null]);
    fd.stop();
  });

  it('minutes close on the exchange\'s clock when this computer\'s is out', () => {
    const { fd, seen, print, set } = setup();
    const off = 25_000; // this computer is 25 s ahead
    for (const [s, p] of [[2, 100], [30, 101], [58, 105]]) {
      set(T + s * 1000 + off);
      print('BTC', T + s * 1000, p);
      fd.closeMinutes();
    }
    expect(seen).toEqual([]);
    set(T + MIN + 2000 + off);
    fd.closeMinutes();
    expect(fd.feeds.get('BTC').byT.get(T).c).toBe(105);
    fd.stop();
  });

  it('a gap is filled in order from Hyperliquid before the minute after it', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ time: T + i * MIN, open: 1, high: 2, low: 1, close: 1 + i / 100, volume: 1 }));
    const { fd, seen, print, set } = setup({ ohlcv: async () => rows });
    set(T + 1000);
    print('BTC', T + 1000, 100);
    set(T + 31 * MIN);
    print('BTC', T + 30 * MIN + 1000, 130);
    print('BTC', T + 31 * MIN, 131);
    await new Promise((r) => setTimeout(r, 5));
    set(T + 33 * MIN);
    fd.closeMinutes();
    // (the last one waited a moment for its correlated coin)
    set(T + 33 * MIN + 5000);
    fd.closeMinutes();
    const btc = seen.filter((x) => x[0] === 'BTC').map((x) => (x[1] - T) / MIN);
    expect(btc).toEqual(Array.from({ length: 32 }, (_, i) => i));
    fd.stop();
  });

  it('a live entry is never sent on a minute from before', () => {
    const { fd, set } = desk();
    fd.addCand(cand('turtle', 5), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    d.mode = 'live';
    const sent = [];
    fd.liveEntry = async (x, c) => sent.push(c);
    const r = fd.run.get(d.id);
    r.bots.get('BTC').decide = () => ({ type: 'market', dir: 1, entry: 100, stop: 99, target: 103, hold: 60, ttl: 1 });
    const step = d.g.tf * MIN;
    const go = (from) => {
      for (let i = 0; i <= d.g.tf; i++) fd.onMinute('BTC', { t: from + i * MIN, o: 100, h: 101, l: 99.5, c: 100, v: 1 });
    };
    set(T + 5 * HOUR);
    go(T);
    expect(sent).toEqual([]);
    r.sims.get('BTC').state = 'flat';
    set(T + 2 * step + MIN + 1000);
    go(T + step + MIN);
    expect(sent.length).toBeGreaterThan(0);
    fd.stop();
  });
});

describe('the breeder learns from paper', () => {
  const datas = new Map([['BTC', { t: Float64Array.from({ length: 1440 * 8 }, (_, i) => i * MIN) }]]);
  it('a failed pattern is no parent and not bred again; a losing model gets a smaller share', () => {
    const br = new Breeder({ datas, style: 'scalp', models: ['crt', 'qt'], seed: 3, perGen: 60 });
    const g = randomGenes('crt', 'scalp', rng(4));
    br.islands.get('crt').elite = [{ g, score: 3 }];
    br.islands.get('crt').best = 3;
    br.setPaper({ bench: [patternKey('crt', g)], models: { crt: { n: 60, r: -30 }, qt: { n: 60, r: 20 } } });
    expect(br.islands.get('crt').elite).toEqual([]);
    const sh = Object.fromEntries(br.shares());
    expect(sh.qt).toBeGreaterThan(sh.crt * 2);
  });
  it('parents scored on older candles are scored again', () => {
    const br = new Breeder({ datas, style: 'scalp', models: ['crt'], seed: 3 });
    const e = { g: randomGenes('crt', 'scalp', rng(4)), score: 3, v: br.dataAt };
    br.islands.get('crt').elite = [e];
    expect(br.children().some((b) => b.again)).toBe(false);
    br.setData(datas);
    expect(br.children().find((b) => b.again)?.again).toBe(e);
  });
});

describe('wider stops', () => {
  it('an older desk\'s tight bots are widened and re-fitted next; tight finds go; a live bot is left alone', () => {
    const { fd } = desk();
    for (const [m, s] of [['crt', 1], ['qt', 11]]) fd.addCand(cand(m, s, 'proof'), ['BTC']);
    fd.roster();
    const [a, b] = fd.deployed;
    for (const d of [a, b]) d.g = { ...d.g, minStop: 6 };
    a.mode = 'live';
    fd.cands = [{ ...cand('ote', 3), id: 'x', g: { ...randomGenes('ote', 'scalp', rng(3)), minStop: 10 } }, { ...cand('turtle', 5), id: 'y' }];
    fd.widenStops();
    expect(a.g.minStop).toBe(6);
    expect([b.g.minStop, b.retunedAt, b.reoptWhy]).toEqual([200, 0, 'wider stops']);
    expect(fd.cands.map((c) => c.id)).toEqual(['y']);
    fd.stop();
  });
});

describe('the charts follow the price', () => {
  const T = Date.UTC(2026, 6, 14, 12, 0);
  const setup = (ccxt) => {
    const D = desk(ccxt);
    D.fd.addCand(cand('turtle', 5), ['ETH']);
    D.fd.roster();
    const d = D.fd.deployed[0];
    const send = (ev) => D.subs.get('ETH')(ev);
    const print = (t, p) => send({ kind: 'trades', trades: [{ t, p, q: 1 }] });
    return { ...D, d, send, print, last: (tf = 5) => D.fd.chart(d.id, 0, 'ETH', tf).bars.at(-1) };
  };

  it('between trades the forming candle follows the middle of the book; the bots\' minutes do not', () => {
    const { fd, send, print, set, last } = setup();
    set(T + 1000);
    print(T + 1000, 100);
    set(T + 3000);
    send({ kind: 'mid', p: 101 });
    expect(last()).toEqual([T, 100, 101, 100, 101]);
    expect(fd.prices().ETH).toBe(101);
    expect(fd.feeds.get('ETH').cur).toMatchObject({ h: 100, l: 100, c: 100 });
    // a trade after it is the newer price; an old middle is not trusted
    set(T + 9000);
    print(T + 9000, 99);
    expect(last()[4]).toBe(99);
    set(T + 40_000);
    expect(fd.prices().ETH).toBe(99);
    fd.stop();
  });

  it('a new candle opens on time, before its first trade', () => {
    const { fd, send, print, set, last } = setup();
    set(T + 1000);
    print(T + 1000, 100);
    set(T + 5 * MIN + 500);
    expect(last()).toEqual([T + 5 * MIN, 100, 100, 100, 100]);
    send({ kind: 'mid', p: 100.5 });
    expect(last()).toEqual([T + 5 * MIN, 100, 100.5, 100, 100.5]);
    fd.stop();
  });

  it('the minutes missed while closed are asked for on the first trade, not a minute later', async () => {
    const asked = [];
    const rows = Array.from({ length: 30 }, (_, i) => ({ time: T + i * MIN, open: 1, high: 2, low: 1, close: 1.5, volume: 1 }));
    const { fd, print, set } = setup({ ohlcv: async (...a) => (asked.push(a), rows) });
    fd.feeds.get('ETH').lastT = T;
    set(T + 20 * MIN + 1000);
    print(T + 20 * MIN + 1000, 1.6);
    expect(asked.length).toBe(1);
    await new Promise((r) => setTimeout(r, 5));
    expect(fd.feeds.get('ETH').lastT).toBe(T + 19 * MIN);
    expect(fd.feeds.get('ETH').cur.t).toBe(T + 20 * MIN);
    fd.stop();
  });

  it('a silent feed: the charts follow the exchange\'s price list', async () => {
    let n = 0;
    const { fd, set, print } = setup({ tickers: async () => (n++, [{ symbol: 'ETH/USDC:USDC', last: 123 }]) });
    set(T + 1000);
    print(T + 1000, 100);
    for (const f of fd.feeds.values()) f.tickAt = T + 1000;
    await fd.followSilent();
    expect(n).toBe(0);
    set(T + 15_000);
    await fd.followSilent();
    expect([n, fd.prices().ETH]).toEqual([1, 123]);
    fd.stop();
  });

  it('the stream down: the charts follow every price in one small question, and leave a dead line alone for a while', async () => {
    let n = 0;
    let dead = false;
    const { fd, set, print } = setup({ mids: async () => (n++, dead ? Promise.reject(new Error('no line')) : { ETH: 100 + n, BTC: 5 }) });
    set(T + 1000);
    print(T + 1000, 100);
    for (const f of fd.feeds.values()) Object.assign(f, { tickAt: T + 1000, state: 'error' });
    set(T + 8000);
    await fd.followSilent();
    expect(fd.prices().ETH).toBe(101);
    await fd.followSilent(); // just asked
    set(T + 10_000);
    await fd.followSilent();
    expect([n, fd.prices().ETH]).toEqual([2, 102]);
    // the bots' own minute is made of trades only
    expect(fd.feeds.get('ETH').cur?.c).toBe(100);
    dead = true;
    for (const at of [12_000, 14_000, 15_000]) {
      set(T + at);
      await fd.followSilent();
    }
    expect(n).toBe(3);
    fd.stop();
  });

  it('the stream down: every finished minute comes from the exchange\'s candles, in order, and the bots get it', async () => {
    let asks = 0;
    const row = (time, c) => ({ time, open: c, high: c + 1, low: c - 1, close: c, volume: 3 });
    const { fd, set, print } = setup({ ohlcv: async () => (asks++, [row(T, 100), row(T + MIN, 101), row(T + 3 * MIN, 103), row(T + 4 * MIN, 104)]) });
    const got = [];
    fd.onMinute = (coin, b) => coin === 'ETH' && got.push([(b.t - T) / MIN, b.c]);
    print(T + 1000, 100);
    const f = fd.feeds.get('ETH');
    f.lastT = T - MIN;
    Object.assign(f, { state: 'error', downAt: T });
    // a blink: left to the reconnect
    set(T + 5000);
    fd.closeMinutes();
    expect(asks).toBe(0);
    set(T + 4 * MIN + 5000);
    fd.closeMinutes();
    fd.closeMinutes(); // (one question at a time)
    await new Promise((r) => setTimeout(r, 5));
    fd.drain();
    // the minute nobody traded in is a flat one, the forming one is left out
    expect(got).toEqual([[0, 100], [1, 101], [2, 103], [3, 103]]);
    expect(f.cur).toBe(null);
    fd.stop();
  });

  it('a minute the stream broke in is read from the exchange before a bot sees it, else from what was seen', async () => {
    let rows = [{ time: T, open: 100, high: 109, low: 95, close: 101, volume: 9 }];
    const { fd, set, print, send } = setup({ ohlcv: async () => rows });
    const got = [];
    fd.onMinute = (coin, b) => coin === 'ETH' && got.push([(b.t - T) / MIN, b.h, b.l]);
    const f = fd.feeds.get('ETH');
    f.lastT = T - MIN;
    const at = async (ms, p) => (set(T + ms), print(T + ms, p), fd.closeMinutes(), await new Promise((r) => setTimeout(r, 5)), fd.drain());
    set(T + 1000);
    send({ kind: 'status', state: 'open' });
    await at(2000, 100);
    await at(MIN + 2000, 101); // joined during the first minute
    expect(got).toEqual([[0, 109, 95]]);
    await at(2 * MIN + 2000, 102); // a whole minute seen: its own trades
    expect(got.at(-1)).toEqual([1, 101, 101]);
    set(T + 2 * MIN + 40_000);
    send({ kind: 'status', state: 'error' });
    set(T + 2 * MIN + 44_000);
    send({ kind: 'status', state: 'open' });
    rows = [];
    await at(3 * MIN + 2000, 103);
    expect(got.at(-1)).toEqual([2, 102, 102]); // no candle to be had
    fd.stop();
  });

  it('a live position is managed on the newest price while the stream is down', () => {
    const { fd, set, print, send } = setup();
    set(T + 1000);
    print(T + 1000, 100);
    set(T + 2000);
    send({ kind: 'mid', p: 105 });
    expect(fd.live.priceOf('ETH')).toBe(100);
    set(T + 30_000);
    send({ kind: 'mid', p: 106 });
    expect(fd.live.priceOf('ETH')).toBe(106);
    set(T + 55_000);
    expect(fd.live.priceOf('ETH')).toBe(100);
    fd.stop();
  });
});

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeDesk, changes, slimReport, lessonFrom, CYCLE } from './forge.mjs';
import { ForgeLive, PART_MS } from './live.mjs';
import { PM } from './sim.mjs';
import { GONE, TIRED_BIT } from './gauge.mjs';
import { randomGenes, blockedBy, sessionOf, lessonWords } from './models.mjs';
import { barsFile, readRows, loadBasket } from './bars.mjs';
import { mergeBars } from './bars.mjs';

const MIN = 60_000;
const HOUR = 3_600_000;
const dirs = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** a pretend exchange service: records orders, answers statuses from a table */
function mockCcxt() {
  const subs = new Map();
  const orders = [];
  const status = new Map();
  let seq = 1;
  return {
    subs,
    orders,
    status,
    closed: [],
    cancelled: [],
    subscribe(id, ex, sym, emit) {
      subs.set(id, emit);
    },
    unsubscribe(id) {
      subs.delete(id);
    },
    async ohlcv() {
      return [];
    },
    async history() {
      return [];
    },
    async placeOrder(secret, req) {
      if (req.fail) throw new Error('refused');
      const id = `o${seq++}`;
      orders.push({ id, ...req });
      if (this.failStop && req.type === 'stop-market') throw new Error('trigger on the wrong side');
      return { id, amount: req.size, filled: req.type === 'market' ? req.size : 0, average: req.type === 'market' ? req.refPx : undefined };
    },
    async orderStatus(secret, id) {
      return status.get(id) ?? { status: 'open', filled: 0 };
    },
    async cancelOrder(secret, id) {
      this.cancelled.push(id);
    },
    async positionContracts() {
      return 1;
    },
    async closePosition(secret, sym, side) {
      this.closed.push({ sym, side });
    },
  };
}

function desk(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'forge-'));
  dirs.push(dir);
  const ccxt = extra.ccxt ?? mockCcxt();
  let now = Date.UTC(2026, 6, 14, 12, 0);
  const notes = [];
  const fd = new ForgeDesk({ ccxt, dir, now: () => now, log: () => {}, emit: (ch, p) => ch === 'note' && notes.push(p.text), ...extra });
  return { fd, ccxt, dir, notes, tick: (ms) => (now += ms), at: () => now };
}

function cand(model, seed, stage = 'holdout', score = {}) {
  const g = randomGenes(model, 'scalp', rng(seed));
  return { model, style: 'scalp', g, stage, report: { all: { trades: 80, avgR: 0.3, pf: 1.6, t: 2.4, winRate: 0.5 }, is: { trades: 56, avgR: 0.3, t: 2 }, oos: { trades: 24, avgR: 0.25, t: 1.4 }, wf: { wfe: 0.6 }, pbo: 0.2, dsr: 0.95, ...score } };
}

describe('Bot Forge desk', () => {
  it('puts the strongest on paper, a few of each model, never more than the paper desk holds', () => {
    const { fd } = desk();
    fd.cfg.paperN = 5;
    fd.cfg.perModel = 2;
    for (let i = 0; i < 4; i++) fd.addCand(cand('crt', i + 1), ['BTC', 'ETH']);
    for (let i = 0; i < 4; i++) fd.addCand(cand('qt', i + 11), ['BTC', 'ETH']);
    fd.addCand(cand('ote', 21, 'trained'), ['BTC']);
    fd.addCand(cand('smt', 31, 'bred'), ['BTC']);
    fd.roster();
    expect(fd.deployed.length).toBe(5);
    expect(fd.deployed.filter((d) => d.model === 'crt').length).toBe(2);
    expect(fd.deployed.filter((d) => d.model === 'qt').length).toBe(2);
    // signs of life: a bot through parameter optimisation (trained) is loaded too; one that failed it is not
    expect(fd.deployed.some((d) => d.model === 'ote')).toBe(true);
    expect(fd.deployed.some((d) => d.model === 'smt')).toBe(false);
    // the same genes found twice are one candidate
    const n = fd.cands.length;
    fd.addCand(cand('crt', 1), ['BTC', 'ETH']);
    expect(fd.cands.length).toBe(n);
    fd.stop();
  });

  it('drops a bot only when it fails re-optimisation; a stronger one never pushes it out', () => {
    const { fd, tick } = desk();
    fd.cfg.paperN = 2;
    fd.addCand(cand('crt', 1, 'trained'), ['BTC']);
    fd.addCand(cand('qt', 2, 'trained'), ['BTC']);
    fd.roster();
    expect(fd.deployed.length).toBe(2);
    const first = fd.deployed.map((d) => d.id).sort();
    // a far stronger challenger waits: the desk is full and nobody failed
    fd.addCand(cand('ote', 3, 'proof'), ['BTC']);
    tick(30 * HOUR);
    fd.roster();
    expect(fd.deployed.map((d) => d.id).sort()).toEqual(first);
    // re-optimisation passes: it stays (and may change its settings)
    const a = fd.deployed[0];
    fd.applyRetune(a.id, { changed: false, passes: true, g: a.g, best: { trades: 60, avgR: 0.2, pf: 1.4, t: 1.6 } });
    expect(fd.deployed.some((d) => d.id === a.id)).toBe(true);
    // re-optimisation fails: dropped, and the waiting challenger takes the place
    fd.applyRetune(a.id, { changed: false, passes: false, g: a.g, best: { trades: 60, avgR: -0.05, pf: 0.9, t: -0.4 } });
    expect(fd.deployed.some((d) => d.id === a.id)).toBe(false);
    fd.roster();
    expect(fd.deployed.some((d) => d.model === 'ote')).toBe(true);
    // the dropped bot is not loaded straight back
    fd.cfg.paperN = 5;
    fd.roster();
    expect(fd.deployed.some((d) => d.key === a.key)).toBe(false);
    // pinned or yours: kept, with a warning
    const b = fd.deployed.find((d) => d.model !== 'ote');
    b.pinned = true;
    fd.applyRetune(b.id, { changed: false, passes: false, g: b.g, best: { trades: 10, avgR: -0.2, pf: 0.7, t: -1 } });
    expect(fd.deployed.some((d) => d.id === b.id)).toBe(true);
    expect(b.failedOpt).toBeTruthy();
    fd.stop();
  });

  it('one bot a pattern: a second bot of the same pattern, or with the same trades as another, is retired', () => {
    const { fd } = desk();
    fd.cfg.paperN = 6;
    const a = cand('crt', 1, 'trained');
    const b = { ...cand('crt', 1, 'trained'), g: { ...a.g, be: a.g.be ? 0 : 1, lk: 0.3 } };
    fd.addCand(a, ['BTC']);
    fd.cands.push({ ...b, id: 'twin', key: fd.keyOf('crt', b.g), name: 'twin', coins: ['BTC'], score: 1, report: a.report });
    fd.roster();
    expect(fd.deployed.length).toBe(1);
    // already on paper twice (from an older version): the weaker goes
    fd.deploy({ ...fd.cands.find((c) => c.id === 'twin') });
    expect(fd.deployed.length).toBe(2);
    fd.roster();
    expect(fd.deployed.length).toBe(1);
    // different patterns but the same paper trades
    fd.addCand(cand('qt', 11, 'holdout'), ['BTC']);
    fd.roster();
    const [x, y] = fd.deployed;
    expect(y).toBeTruthy();
    const tr = Array.from({ length: 6 }, (_, i) => ({ coin: 'BTC', t0: 1000 + i, t1: 2000 + i, dir: 1, r: 1, net: 1 }));
    fd.records[x.id].trades = tr.map((t) => ({ ...t }));
    fd.records[y.id].trades = tr.map((t) => ({ ...t }));
    fd.roster();
    expect(fd.deployed.filter((d) => d.id === x.id || d.id === y.id).length).toBe(1);
    fd.stop();
  });

  it('a losing paper record brings re-optimisation forward instead of retiring the bot', () => {
    const { fd, tick } = desk();
    fd.addCand(cand('crt', 1, 'trained', { all: { trades: 80, avgR: 0.08, pf: 1.2, t: 1.1, winRate: 0.4 } }), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    d.retunedAt = fd.now();
    tick(2 * HOUR);
    const rec = fd.records[d.id];
    for (let i = 0; i < 13; i++) rec.trades.push({ t0: fd.now() - (40 - i) * MIN, t1: fd.now() - (39 - i) * MIN, coin: 'BTC', dir: 1, r: i % 4 === 0 ? 0.9 : -0.9, net: 0 });
    fd.lifeOf = () => ({ trades: 30, wins: 8, losses: 22, avgR: -0.4, t: -3, sumR: -12, pf: 0.4, winRate: 0.27 });
    fd.minuteChores();
    expect(fd.deployed.some((x) => x.id === d.id)).toBe(true);
    expect(d.retunedAt).toBe(0);
    expect(d.reoptWhy).toMatch(/losing/);
    fd.stop();
  });

  /** a bot on paper with `n` closed trades of `r` each */
  const withRecord = (fd, tick, n, r) => {
    fd.addCand(cand('crt', 1, 'nudge'), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    for (let i = 0; i < n; i++) {
      tick(60 * MIN);
      fd.paperTrade(d, 'BTC', { t0: fd.now() - 30 * MIN, t1: fd.now(), dir: 1, entry: 100, exit: 101, stop: 99, target: 102, r: i % 2 ? r + 0.5 : r - 0.5, net: r * 100, why: 'target' });
    }
    return d;
  };
  const refit = (d, over = {}) => ({ changed: true, passes: true, g: { ...d.g, hold: d.g.hold + 30 }, best: { trades: 90, avgR: 0.3, pf: 1.6, t: 2.6 }, before: { rec: 0.1, all: 0.2 }, after: { rec: 0.3, all: 0.3 }, ...over });

  it('a bot in profit on paper keeps its settings through a scheduled re-fit, and is not dropped when one fails', () => {
    const { fd, tick } = desk();
    const d = withRecord(fd, tick, 6, 0.4);
    const g = d.g;
    fd.applyRetune(d.id, refit(d));
    expect(d.g).toBe(g);
    expect(d.settledAt).toBeUndefined();
    expect(fd.optLog[0].note).toMatch(/settings stay/);
    fd.applyRetune(d.id, refit(d, { changed: false, passes: false }));
    expect(fd.deployed).toContain(d);
    expect(fd.gaps(d).join()).toMatch(/failed its latest re-fit/);
    expect(() => fd.setMode(d.id, 'live')).toThrow(/failed its latest/);
    // asked by you: taken — and the record stays
    d.reoptWhy = 'asked by you';
    fd.applyRetune(d.id, refit(d));
    expect(d.g.hold).toBe(g.hold + 30);
    expect([fd.lifeOf(d).trades, d.failedOpt]).toEqual([6, null]);
    fd.stop();
  });

  it('a losing bot is still re-fitted and dropped as before', () => {
    const { fd, tick } = desk();
    const d = withRecord(fd, tick, 6, -0.4);
    const hold = d.g.hold;
    fd.applyRetune(d.id, refit(d));
    expect(d.g.hold).toBe(hold + 30);
    fd.applyRetune(d.id, refit(d, { changed: false, passes: false }));
    expect(fd.deployed).not.toContain(d);
    fd.stop();
  });

  it('a pattern that leaves the desk and comes back carries on with its paper record, its time away not counted', () => {
    const { fd, tick } = desk();
    const d = withRecord(fd, tick, 6, -0.1);
    d.mins = 300;
    const from = fd.records[d.id].from;
    fd.undeploy(d.id, 'dropped');
    fd.cands = [];
    tick(5 * 86_400_000);
    // found again with another fit: another bot id, the same pattern
    const again = cand('crt', 1, 'nudge');
    again.g = { ...again.g, hold: again.g.hold + 60 };
    fd.addCand(again, ['BTC']);
    fd.roster();
    const e = fd.deployed[0];
    expect(e.id).not.toBe(d.id);
    expect([fd.lifeOf(e).trades, e.mins, fd.records[e.id].from - from]).toEqual([6, 300, 5 * 86_400_000]);
    expect(fd.lifeOf(e).sumR).toBeCloseTo(-0.6);
    fd.stop();
  });

  it('a lesson does not set the record back to nothing', () => {
    const { fd, tick } = desk();
    const d = withRecord(fd, tick, 10, 0.2);
    tick(MIN);
    d.lessonAt = fd.now();
    expect(fd.confirmLife(d).trades).toBe(10);
    fd.stop();
  });

  it('an open paper trade runs on through a change of settings', () => {
    const { fd } = desk();
    fd.addCand(cand('crt', 1, 'nudge'), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    const sim = fd.run.get(d.id).sims.get('BTC');
    sim.place({ dir: 1, type: 'market', entry: 100, stop: 99, target: 102, hold: 60, ttl: fd.now() + 10 * MIN }, fd.now());
    sim.bar(fd.now(), 100, 100.1, 99.9, 100);
    expect(sim.state).toBe('in');
    d.reoptWhy = 'asked by you';
    fd.applyRetune(d.id, refit(d));
    expect(fd.run.get(d.id).sims.get('BTC')).toBe(sim);
    fd.stop();
  });

  it('a real position is shown on its bot’s chart as it is on the exchange, and a closed minute that says so closes it at once', async () => {
    const { fd, ccxt, at } = desk();
    fd.addCand(cand('crt', 1, 'nudge'), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    fd.secretOf = () => 'k';
    const t = Math.floor(at() / 60_000) * 60_000 - 60_000;
    fd.live.pos.set('BTC', { id: d.id, name: d.name, coin: 'BTC', dir: 1, state: 'open', at: t - 60_000, until: t - 60_000 + 600 * 60_000, hold: 600, stop: 100.76, stop0: 98, target: 106, pm: true, peak: 1.2, locked: true, riskUsd: 2.5, size: 5, filled: 5, entryPx: 100, stopId: 's', tgtId: 't', maker: true });
    fd.live.priceOf = () => 101;
    expect(fd.chart(d.id, 60, 'BTC', 5).pos).toMatchObject({ live: true, entry: 100, stop: 100.76, locked: true, riskUsd: 2.5 });
    fd.gaugeAt = () => ({ L: GONE, S: 0 });
    fd.onMinute('BTC', { t, o: 101, h: 101, l: 101, c: 101, v: 1 });
    for (let k = 0; k < 20 && !ccxt.closed.length; k++) await new Promise((r) => setTimeout(r, 5));
    expect(ccxt.closed.length).toBe(1);
    fd.stop();
  });

  it('one position manager: bots saved with fitted exits take it, settings and record otherwise untouched', () => {
    const { fd } = desk();
    fd.addCand(cand('crt', 1, 'nudge'), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    d.g = { ...d.g, be: 1.5, lk: 0.3, lkAt: 1, mo: 30 };
    d.finalCheck = { gKey: 'x', state: 'passed' };
    const { be, lk, lkAt, mo, ...rest } = d.g;
    fd.oneManager();
    expect(d.g).toEqual({ ...rest, be: PM.be, lk: PM.lk, lkAt: PM.lkAt, mo: 0 });
    expect(fd.finalOf(d).state).toBe('none');
    fd.stop();
  });

  it('a losing bot learns where its losses cluster, is put on probation, and is dropped for the next strongest if it still loses', () => {
    const { fd, tick } = desk();
    fd.cfg.paperN = 1;
    fd.addCand(cand('crt', 1, 'trained'), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    const asked = [];
    fd.worker = { postMessage: (m) => asked.push(m), terminate() {} };
    tick(2 * HOUR);
    const rec = fd.records[d.id];
    // the shorts lose, the longs make money
    for (let i = 0; i < 30; i++) rec.trades.push({ t0: fd.now() - (60 - i) * MIN, t1: fd.now() - (59 - i) * MIN, coin: 'BTC', dir: i % 3 === 0 ? 1 : -1, r: i % 3 === 0 ? (i % 2 ? 1.2 : 1.5) : -1, net: 0 });
    fd.minuteChores();
    const q = asked.find((m) => m.type === 'learn');
    expect(q?.lesson?.no?.dir).toBe(-1);
    expect(d.cycle.state).toBe('learning');
    // the lesson held on history and held-out data: taken, and the bot is on probation
    fd.applyLesson(d.id, q.lesson, { ok: true, g: { ...d.g, no: { dir: -1 } }, dropCoin: null, before: { all: {}, ho: { avgR: -0.2 } }, after: { all: {}, ho: { avgR: 0.15 } } });
    expect(d.g.no).toEqual({ dir: -1 });
    expect(d.cycle.state).toBe('probation');
    expect(d.params.at(-1).why).toMatch(/learned from its losses: stop taking shorts/);
    // a stronger bot waits; the probation's trades still lose: dropped, and the waiting bot takes the slot
    fd.addCand(cand('ote', 3, 'proof'), ['BTC']);
    tick(HOUR);
    for (let i = 0; i < CYCLE.trades; i++) rec.trades.push({ t0: fd.now() + i * MIN, t1: fd.now() + (i + 1) * MIN, coin: 'BTC', dir: 1, r: i % 3 ? -1 : 0.5, net: 0 });
    tick(CYCLE.trades * MIN + MIN);
    fd.minuteChores();
    expect(fd.deployed.some((x) => x.id === d.id)).toBe(false);
    expect(fd.deployed.some((x) => x.model === 'ote')).toBe(true);
    fd.worker = null;
    fd.stop();
  });

  it('a lesson blocks its direction or session, in a trader\'s words', () => {
    const t = Date.UTC(2026, 0, 5, 3); // 03:00 UTC: Asia
    expect(sessionOf(t)).toBe('asia');
    expect(blockedBy({ dir: -1 }, -1, t)).toBe(true);
    expect(blockedBy({ dir: -1 }, 1, t)).toBe(false);
    expect(blockedBy({ sess: ['asia'] }, 1, t)).toBe(true);
    expect(blockedBy({ sess: ['ny'] }, 1, t)).toBe(false);
    expect(lessonWords({ dir: 1, sess: ['london'] })).toBe('no longs, not in London');
  });

  it('a lesson is only proposed where the losses clearly cluster', () => {
    const d = { g: {}, coins: ['BTC'] };
    const spread = Array.from({ length: 30 }, (_, i) => ({ t0: i * HOUR, dir: i % 2 ? 1 : -1, coin: 'BTC', r: i % 3 ? -0.5 : 0.4 }));
    expect(lessonFrom(spread, d)).toBeNull();
  });

  it('builds minutes from Hyperliquid trades, paper-trades them, and keeps everything across a restart', async () => {
    const { fd, ccxt, dir, tick, at } = desk();
    fd.addCand(cand('turtle', 5), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    expect(d).toBeTruthy();
    // the coin and its SMT pair are fed
    expect([...ccxt.subs.keys()].sort()).toEqual(['forge:BTC', 'forge:ETH']);
    const feed = ccxt.subs.get('forge:BTC');
    feed({ kind: 'status', state: 'open' });
    const r = rng(9);
    let p = 60_000;
    for (let m = 0; m < 400; m++) {
      for (let k = 0; k < 4; k++) {
        p *= 1 + (r() - 0.5) * 0.002;
        feed({ kind: 'trades', trades: [{ p, q: 0.1, s: r() > 0.5 ? 'buy' : 'sell', t: at() + k * 10_000 }] });
      }
      tick(MIN);
    }
    fd.closeMinutes();
    const f = fd.feeds.get('BTC');
    expect(f.done.length).toBeGreaterThan(390);
    // minutes are consecutive
    for (let i = 1; i < f.done.length; i++) expect(f.done[i].t - f.done[i - 1].t).toBe(MIN);
    const ch = fd.chart(d.id, 240);
    expect(ch.coin).toBe('BTC');
    expect(ch.bars.length).toBeGreaterThan(70);
    expect(ch.unit).toBe('R');
    // a timeframe: candles on its boundaries, one every 5 minutes, the newest the forming one
    const c5 = fd.chart(d.id, 500, null, 5);
    expect(c5.tf).toBe(5);
    expect(c5.barMs).toBe(5 * MIN);
    expect(c5.bars.length).toBeGreaterThan(50);
    expect(c5.bars.length).toBeLessThanOrEqual(100);
    for (let i = 0; i < c5.bars.length; i++) {
      expect(c5.bars[i][0] % (5 * MIN)).toBe(0);
      if (i) expect(c5.bars[i][0] - c5.bars[i - 1][0]).toBe(5 * MIN);
      expect(c5.bars[i][2]).toBeGreaterThanOrEqual(Math.max(c5.bars[i][1], c5.bars[i][4]));
      expect(c5.bars[i][3]).toBeLessThanOrEqual(Math.min(c5.bars[i][1], c5.bars[i][4]));
    }
    expect(c5.now).toBeGreaterThanOrEqual(c5.bars.at(-1)[0] + 5 * MIN);
    // the minutes are set to Hyperliquid's own candles
    const m = f.done.at(-3);
    ccxt.ohlcv = async () => [{ time: m.t, open: m.o, high: m.h * 1.01, low: m.l * 0.99, close: m.c, volume: 5 }];
    await fd.reconcile();
    expect(f.done.at(-3).h).toBeCloseTo(m.h, 6);
    expect(f.byT.get(m.t).v).toBe(5);
    const v = fd.view();
    expect(v.deployed[0].id).toBe(d.id);
    expect(v.feeds.BTC.state).toBe('open');
    fd.stop();
    // a new desk on the same folder finds the bot, its record and the saved minutes
    const again = new ForgeDesk({ ccxt: mockCcxt(), dir, now: at, log: () => {} });
    expect(again.deployed.map((x) => x.id)).toEqual([d.id]);
    expect(again.deployed[0].g).toEqual(d.g);
    again.start();
    expect(again.feeds.get('BTC').lastT).toBe(f.lastT);
    again.stop();
  });

  it('answers the phone buttons: keep on paper, retire, lapsed, already answered', () => {
    const { fd, tick } = desk();
    fd.addCand(cand('crt', 3), ['BTC']);
    fd.addCand(cand('qt', 4), ['BTC']);
    fd.roster();
    const [a, b] = fd.deployed;
    fd.offers.aaaaaaaaaaaa = { id: a.id, name: a.name, kind: 'ready', at: fd.now() };
    fd.offers.bbbbbbbbbbbb = { id: b.id, name: b.name, kind: 'ready', at: fd.now() };
    expect(fd.tap('fg:aaaaaaaaaaaa:k')).toContain('Kept on paper');
    expect(fd.tap('fg:aaaaaaaaaaaa:k')).toContain('Already answered');
    // set live needs a confirmed record: this one has none yet
    expect(fd.tap('fg:bbbbbbbbbbbb:l')).toContain('Not set live');
    expect(fd.deployed.find((x) => x.id === b.id).mode).toBe('paper');
    expect(fd.tap('fg:bbbbbbbbbbbb:x')).toContain('Retired');
    expect(fd.deployed.some((x) => x.id === b.id)).toBe(false);
    expect(fd.tap('nonsense')).toBe(null);
    fd.offers.cccccccccccc = { id: a.id, name: a.name, kind: 'ready', at: fd.now() };
    tick(8 * 86_400_000);
    expect(fd.tap('fg:cccccccccccc:l')).toContain('lapsed');
    fd.stop();
  });

  it('a higher bar: bots on paper are judged afresh and can be offered again; a live bot is left alone', () => {
    const { fd } = desk();
    fd.addCand(cand('crt', 7, 'nudge'), ['BTC']);
    fd.addCand(cand('turtle', 5, 'nudge'), ['ETH']);
    fd.roster();
    const [a, b] = fd.deployed;
    for (const d of [a, b]) Object.assign(d, { confirmed: true, offeredAt: 5 });
    b.mode = 'live';
    fd.raiseBar();
    expect([a.confirmed, a.offeredAt]).toEqual([false, null]);
    expect([b.confirmed, b.offeredAt, b.mode]).toEqual([true, 5, 'live']);
    fd.stop();
  });

  it('confirms only with enough paper trades, time, profit and settled parameters — then offers it once', () => {
    const offered = [];
    const { fd, tick } = desk({ onReady: (info) => offered.push(info) });
    fd.addCand(cand('crt', 7, 'nudge'), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    expect(fd.gaps(d).length).toBeGreaterThan(0);
    // 40 paper trades over eight days, profitable and steady; fifteen are not enough, and few trades need a higher t
    for (let i = 0; i < 40; i++) {
      if (i === 15) expect(fd.gaps(d)).toContain('15 of 20 paper trades');
      if (i === 21) expect(fd.gaps(d).join()).toMatch(/needs 2\.5/);
      if (i === 39) expect(fd.gaps(d).join()).not.toMatch(/paper trades/);
      tick(5 * 3_600_000);
      const r = i % 3 === 2 ? -1 : 1;
      fd.paperTrade(d, 'BTC', { t0: fd.now() - MIN, t1: fd.now(), dir: 1, entry: 100, exit: 101, net: r * 20, gross: r * 22, r, why: r > 0 ? 'target' : 'stop' });
    }
    expect(fd.gaps(d)).toEqual([]);
    fd.checkConfirmed(d, fd.lifeOf(d));
    fd.checkConfirmed(d, fd.lifeOf(d));
    expect(offered.length).toBe(1);
    expect(offered[0].keyboard.flat().map((k) => k.callback_data.slice(-1))).toEqual(['l', 'k', 'x']);
    const token = offered[0].keyboard[0][0].callback_data.slice(3, 15);
    // the final check before live (permutation, noise, entry delay, jitter) has not run: asked for, first in line
    const posted = [];
    fd.worker = { postMessage: (m) => posted.push(m), terminate: async () => undefined };
    expect(fd.tap(`fg:${token}:l`)).toContain('final check');
    expect(d.mode).toBe('paper');
    const fin = posted.filter((m) => m.type === 'final').at(-1);
    expect(fin).toMatchObject({ first: true, bot: { id: d.id } });
    fd.onWorker({ type: 'finalProgress', reqId: fin.reqId, id: d.id, gKey: JSON.stringify(d.g), done: 40, of: 76, phase: 'perm' });
    expect(fd.view().opt.ready.find((r) => r.id === d.id).final).toMatchObject({ state: 'running', done: 40, of: 76 });
    fd.onWorker({ type: 'finalDone', reqId: fin.reqId, id: d.id, result: { gKey: JSON.stringify(d.g), pass: true, why: 'passed every final test', tests: [], p: 0.016, ms: 30_000 } });
    expect(fd.view().deployed.find((x) => x.id === d.id).final).toMatchObject({ state: 'passed', p: 0.016 });
    // the final check is on the log, and leaves the latest optimisation as it was
    expect(fd.view().opt.log[0]).toMatchObject({ kind: 'final', outcome: 'final · passed' });
    expect(fd.tap(`fg:${token}:l`)).toContain('Set live');
    expect(d.mode).toBe('live');
    expect(d.trial.state).toBe('trial');
    fd.stop();
  });

  it('arming needs a key; the gate keeps off coins others hold; the kill switch puts every bot back on paper', async () => {
    let held = false;
    let key = '';
    const { fd, notes } = desk({ othersHold: () => held, secretOf: () => key });
    expect(() => fd.arm(true)).toThrow(/API wallet/);
    key = 'k1';
    // nothing live: nothing to arm
    expect(() => fd.arm(true)).toThrow(/nothing is live/);
    fd.addCand(cand('crt', 8), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    expect(() => fd.setMode(d.id, 'live')).toThrow(/final check before live/);
    fd.onWorker({ type: 'finalDone', id: d.id, result: { gKey: JSON.stringify(d.g), pass: false, why: 'failed: permutation (60 shuffles)', tests: [], p: 0.2 } });
    expect(() => fd.setMode(d.id, 'live')).toThrow(/failed the final check before live — permutation/);
    fd.onWorker({ type: 'finalDone', id: d.id, result: { gKey: JSON.stringify(d.g), pass: true, why: 'passed every final test', tests: [], p: 0.01 } });
    fd.setMode(d.id, 'live');
    // set live: disarmed until you arm it — no real order, not even a gate check
    expect(d.armed).toBe(false);
    expect(fd.armed).toBe(false);
    held = true;
    await fd.liveEntry(d, 'BTC', { dir: 1, type: 'market', entry: 100, stop: 99, target: 103, hold: 30, ttl: fd.now() + MIN });
    expect(notes.some((t) => /keeps off it/.test(t))).toBe(false);
    // armed: it goes through the gate
    fd.armBot(d.id, true);
    expect(fd.armed).toBe(true);
    expect(fd.view().deployed.find((x) => x.id === d.id).armed).toBe(true);
    expect(fd.brief()).toMatchObject({ live: 1, armedBots: 1, armed: true });
    await fd.liveEntry(d, 'BTC', { dir: 1, type: 'market', entry: 100, stop: 99, target: 103, hold: 30, ttl: fd.now() + MIN });
    expect(notes.some((t) => /keeps off it/.test(t))).toBe(true);
    // arm/disarm all
    fd.arm(false);
    expect(d.armed).toBe(false);
    fd.arm(true);
    expect(d.armed).toBe(true);
    expect(fd.live.open.length).toBe(0);
    await fd.kill();
    expect(fd.armed).toBe(false);
    expect(d.armed).toBe(false);
    expect(d.mode).toBe('paper');
    expect(() => fd.armBot(d.id, true)).toThrow(/not live/);
    fd.stop();
  });

  it('settings are clamped', () => {
    const { fd } = desk();
    fd.started = true;
    fd.setCfg({ paperN: 99, gate: { riskUsd: -5, maxOpen: 50 }, basket: { scalp: ['btc', 'e$th', 'btc'] }, pace: 'warp' });
    expect(fd.cfg.paperN).toBe(96);
    expect(fd.cfg.gate.riskUsd).toBe(1);
    expect(fd.cfg.gate.maxOpen).toBe(12);
    expect(fd.cfg.basket.scalp).toEqual(['BTC', 'ETH']);
    expect(fd.cfg.pace).toBe('full');
    fd.stop();
  });

  it('helpers: changes in words, slim reports', () => {
    expect(changes({ rr: 2, kz: 'ny' }, { rr: 3, kz: 'ny' })).toBe('R:R 2 → 3');
    expect(changes({ rr: 2 }, { rr: 2 })).toBe('no change');
    expect(slimReport(null)).toBe(null);
    expect(slimReport({ is: { trades: 3, avgR: 1, junk: 5 } }).is).toEqual({ trades: 3, avgR: 1, winRate: undefined, pf: undefined, t: undefined, perDay: undefined, maxDD: undefined, sumR: undefined, holdMin: undefined });
  });
});

describe('Bot Forge history', () => {
  const DAY = 86_400_000;
  /** minutes [from, to) of a made-up market */
  const bars = (from, to) => {
    const out = [];
    for (let t = Math.ceil(from / MIN) * MIN; t < to; t += MIN) out.push({ time: t, open: 100, high: 101, low: 99, close: 100 + Math.sin(t / 3e6), volume: 1 });
    return out;
  };
  /** Binance, Bybit and OKX refuse, spot and futures (as they do in the US), Coinbase has every minute, Hyperliquid its newest 5,000 */
  function usCcxt(now, { cutOnce = false, noOld = [] } = {}) {
    const calls = [];
    let cut = cutOnce;
    return {
      calls,
      async history(id, sym, tf, since, max) {
        calls.push(id);
        if (['binance', 'binanceusdm', 'bybit', 'okx'].includes(id)) throw new Error('451 restricted location');
        if (id === 'hyperliquid') return bars(Math.max(since, now() - 5000 * MIN), now());
        if (id === 'bitstamp') throw new Error(`${sym} is not listed on Bitstamp`);
        const coin = sym.split('/')[0];
        if (noOld.includes(coin)) return [];
        const got = bars(since, Math.min(now(), since + max * MIN));
        if (cut && got.length > 100) {
          // a download that ran out of time: the first part only
          cut = false;
          const part = got.slice(0, got.length >> 1);
          part.partial = true;
          return part;
        }
        return got;
      },
    };
  }
  const gaps = (rows) => {
    let worst = 0;
    for (let i = 6; i < rows.length; i += 6) worst = Math.max(worst, rows[i] - rows[i - 6]);
    return worst;
  };

  it('loads from the exchanges in reach, several coins at once, Hyperliquid only as the last resort', async () => {
    let now = Date.UTC(2026, 6, 14, 12, 0);
    const ccxt = usCcxt(() => now);
    const { fd, dir } = desk({ ccxt, now: () => now });
    fd.cfg.days = 12;
    fd.cfg.basket = { scalp: ['BTC'], intraday: ['BTC'] };
    fd.history.pauseMs = 0;
    await fd.topUp();
    for (const coin of ['BTC', 'ETH']) {
      const rows = readRows(barsFile(join(dir, 'bars'), coin));
      expect(rows[0]).toBeLessThanOrEqual(now - 12 * DAY + 2 * HOUR);
      expect(gaps(rows)).toBe(MIN);
      expect(fd.history.coins[coin].state).toBe('ok');
      expect(fd.history.coins[coin].backDone).toBe(true);
    }
    // a blocked exchange is asked by the first wave of coins only, not on every block; Hyperliquid not at all
    expect(ccxt.calls.filter((c) => c === 'binance').length).toBeLessThanOrEqual(3);
    expect(ccxt.calls).not.toContain('hyperliquid');
    expect(fd.history.coins.BTC.src).toBe('coinbase BTC/USD');
    // the next round asks for the newest minutes only, straight from the exchange that answered
    ccxt.calls.length = 0;
    now += 30 * MIN;
    fd.history.coins.BTC.at = 0;
    fd.history.coins.ETH.at = 0;
    await fd.topUp();
    expect(ccxt.calls).toEqual(['coinbase', 'coinbase']);
    fd.stop();
  });

  it('with no other exchange in reach, Hyperliquid\'s newest days still start the breeder', async () => {
    const now = Date.UTC(2026, 6, 14, 12, 0);
    const ccxt = usCcxt(() => now);
    const real = ccxt.history;
    ccxt.history = async (id, ...a) => (id === 'coinbase' ? Promise.reject(new Error('fetch failed')) : real(id, ...a));
    const { fd, dir } = desk({ ccxt, now: () => now });
    fd.cfg.days = 12;
    fd.cfg.basket = { scalp: ['BTC'], intraday: ['BTC'] };
    fd.history.pauseMs = 0;
    await fd.topUp();
    const rows = readRows(barsFile(join(dir, 'bars'), 'BTC'));
    expect(rows.length / 6).toBeGreaterThan(3 * 1440);
    expect(fd.history.coins.BTC.state).toBe('ok');
    fd.stop();
  });

  it('a backfill cut short leaves no hole: the block is dropped and fetched again', async () => {
    let now = Date.UTC(2026, 6, 14, 12, 0);
    const ccxt = usCcxt(() => now, { cutOnce: true });
    const { fd, dir } = desk({ ccxt, now: () => now });
    fd.cfg.days = 9;
    fd.cfg.basket = { scalp: ['BTC'], intraday: ['BTC'] };
    fd.history.pauseMs = 0;
    await fd.topUp();
    const file = barsFile(join(dir, 'bars'), 'BTC');
    expect(gaps(readRows(file))).toBe(MIN);
    // the cut block stopped this coin's backfill for the hour; the next round carries on, still without holes
    now += 61 * MIN;
    await fd.topUp();
    const rows = readRows(file);
    expect(gaps(rows)).toBe(MIN);
    expect(rows[0]).toBeLessThanOrEqual(now - 9 * DAY + 2 * HOUR);
    fd.stop();
  });

  it('a coin no exchange in reach has older minutes of waits instead of cutting the basket down to its few days', async () => {
    let now = Date.UTC(2026, 6, 14, 12, 0);
    const ccxt = usCcxt(() => now, { noOld: ['HYPE'] });
    const { fd, dir } = desk({ ccxt, now: () => now });
    fd.cfg.days = 12;
    fd.cfg.basket = { scalp: ['BTC', 'HYPE'], intraday: ['BTC'] };
    fd.history.pauseMs = 0;
    await fd.topUp();
    expect(fd.history.coins.HYPE.state).toBe('ok');
    const b = loadBasket(join(dir, 'bars'), ['BTC', 'ETH', 'HYPE'], 12, 3);
    expect([...b.keys()].sort()).toEqual(['BTC', 'ETH']);
    // with only Hyperliquid's days on disk for every coin, all of them are used (the breeder starts at once)
    const d2 = mkdtempSync(join(tmpdir(), 'forge-'));
    dirs.push(d2);
    for (const c of ['BTC', 'ETH', 'HYPE']) mergeBars(d2, c, bars(now - 5000 * MIN, now), 30);
    expect(loadBasket(d2, ['BTC', 'ETH', 'HYPE'], 60, 3).size).toBe(3);
    fd.stop();
  });
});

describe('Bot Forge start-up', () => {
  const DAY = 86_400_000;
  const mk = (from, to, p = 100) => {
    const out = [];
    for (let t = from; t < to; t += MIN) out.push({ time: t, open: p, high: p + 1, low: p - 1, close: p + Math.sin(t / 7e6), volume: 1 });
    return out;
  };

  it('candles added after the end or before the start of a file land as a full merge would put them', () => {
    const d1 = mkdtempSync(join(tmpdir(), 'forge-'));
    const d2 = mkdtempSync(join(tmpdir(), 'forge-'));
    dirs.push(d1, d2);
    const t0 = Date.UTC(2026, 5, 1);
    const mid = mk(t0 + 5 * DAY, t0 + 8 * DAY);
    const after = mk(t0 + 8 * DAY, t0 + 8 * DAY + 600 * MIN);
    const before = mk(t0 + 2 * DAY, t0 + 5 * DAY);
    mergeBars(d1, 'BTC', mid, 30);
    expect(mergeBars(d1, 'BTC', after, 30).rows).toBe(mid.length + after.length);
    expect(mergeBars(d1, 'BTC', before, 30).first).toBe(before[0].time);
    // the same candles merged in one go
    mergeBars(d2, 'BTC', [...before, ...mid, ...after], 30);
    expect([...readRows(barsFile(d1, 'BTC'))]).toEqual([...readRows(barsFile(d2, 'BTC'))]);
    // an overlap still merges (the newer copy of a minute wins)
    mergeBars(d1, 'BTC', [{ ...after[5], close: 7 }], 30);
    const rows = readRows(barsFile(d1, 'BTC'));
    const k = (after[5].time - before[0].time) / MIN;
    expect(rows[k * 6]).toBe(after[5].time);
    expect(rows[k * 6 + 4]).toBe(7);
  });

  it('a full desk loads its bots a little at a time: start() returns at once, every bot ends up trading', async () => {
    const { fd, dir, at } = desk();
    fd.cfg.paperN = 12;
    const now = at();
    for (const c of ['BTC', 'ETH', 'SOL']) mergeBars(join(dir, 'bars'), c, mk(now - 6 * DAY, now - MIN), 30);
    for (let i = 0; i < 12; i++) fd.addCand(cand(['crt', 'qt', 'ote', 'smt'][i % 4], i + 1), ['BTC', 'ETH', 'SOL']);
    fd.roster();
    fd.save();
    fd.stop();
    const again = new ForgeDesk({ ccxt: mockCcxt(), dir, now: () => now, log: () => {} });
    again.history.pauseMs = 0;
    const t = performance.now();
    again.start();
    expect(performance.now() - t).toBeLessThan(50);
    expect(again.run.size).toBeLessThan(again.deployed.length);
    for (let k = 0; k < 400 && (again.attachQ?.length || again.warmQ?.length); k++) await new Promise((r) => setTimeout(r, 15));
    expect(again.deployed.length).toBeGreaterThan(0);
    for (const d of again.deployed) expect(again.run.get(d.id)?.keys.size).toBe(d.coins.length);
    // warm: each engine has the stored minutes up to the newest
    for (const E of again.engines.values()) {
      expect(E.warm).toBe(null);
      expect(E.lastT).toBe(now - 2 * MIN);
    }
    // a generation sending more bots to paper while the desk runs: they load in the background too
    again.cfg.paperN = 18;
    for (let i = 12; i < 18; i++) again.addCand(cand(['crt', 'qt', 'ote', 'smt'][i % 4], i + 1), ['BTC', 'ETH', 'SOL']);
    const n0 = again.deployed.length;
    const t2 = performance.now();
    again.roster();
    expect(performance.now() - t2).toBeLessThan(50);
    expect(again.deployed.length).toBeGreaterThan(n0);
    for (let k = 0; k < 400 && (again.attachQ?.length || again.warmQ?.length); k++) await new Promise((r) => setTimeout(r, 15));
    for (const d of again.deployed) expect(again.run.get(d.id)?.keys.size).toBe(d.coins.length);
    for (const E of again.engines.values()) expect(E.warm).toBe(null);
    again.stop();
  });
});

describe('Bot Forge live orders', () => {
  const bot = { id: 'b1', name: 'CRT · 5m/1h' };
  const setup = (px = 100) => {
    const ccxt = mockCcxt();
    let now = 1_000_000;
    const closed = [];
    const live = new ForgeLive({ ccxt, secretOf: () => 'k', priceOf: () => px, onClosed: (t) => closed.push(t), now: () => now });
    return { ccxt, live, closed, tick: (ms) => (now += ms), setPx: (p) => (px = p) };
  };

  it('sizes by risk, protects a fill with a stop and a target on the exchange, and books the target', async () => {
    const { ccxt, live, closed } = setup();
    const p = await live.enter(bot, 'BTC', { dir: 1, type: 'limit', entry: 100, stop: 99, target: 102, hold: 60, ttl: 2_000_000 }, { riskUsd: 5, maxUsd: 10_000 });
    expect(p.size).toBeCloseTo(5);
    expect(ccxt.orders[0]).toMatchObject({ type: 'limit', postOnly: true, side: 'buy' });
    // just behind the price: a post-only order at it could be refused
    expect(ccxt.orders[0].price).toBeCloseTo(99.995, 6);
    ccxt.status.set(ccxt.orders[0].id, { status: 'closed', filled: 5, average: 100 });
    await live.tick();
    const stop = ccxt.orders.find((o) => o.type === 'stop-market');
    const tgt = ccxt.orders.find((o) => o.type === 'limit' && o.reduceOnly);
    expect(stop).toMatchObject({ triggerPrice: 99, reduceOnly: true, side: 'sell', size: 5 });
    expect(tgt).toMatchObject({ price: 102, side: 'sell', size: 5 });
    expect(live.pos.get('BTC').state).toBe('open');
    ccxt.status.set(tgt.id, { status: 'closed', filled: 5, average: 102 });
    await live.tick();
    expect(closed.length).toBe(1);
    expect(closed[0].why).toBe('target');
    expect(closed[0].r).toBeGreaterThan(1.9);
    expect(ccxt.cancelled).toContain(stop.id);
    expect(live.open.length).toBe(0);
  });

  it('caps the size, refuses orders under the minimum, and closes at once when the stop cannot be placed', async () => {
    const { ccxt, live, closed } = setup();
    const p = await live.enter(bot, 'ETH', { dir: -1, type: 'market', stop: 100.01, target: 99, hold: 60 }, { riskUsd: 50, maxUsd: 200 });
    expect(p.size * 100).toBeCloseTo(200);
    await expect(live.enter(bot, 'SOL', { dir: 1, type: 'market', stop: 50, target: 150, hold: 60 }, { riskUsd: 1, maxUsd: 200 })).rejects.toThrow(/minimum/);
    ccxt.failStop = true;
    await live.tick();
    expect(ccxt.closed).toEqual([{ sym: 'ETH/USDC:USDC', side: 'short' }]);
    expect(closed[0].why).toBe('no stop: closed');
  });

  /** a long of 5 from 100, stop 98 (1 R = 2), target 106 (3 R), protected on the exchange */
  const inTrade = async () => {
    const x = setup();
    x.moved = 0;
    x.live.onMoved = () => x.moved++;
    await x.live.enter(bot, 'BTC', { dir: 1, type: 'market', stop: 98, target: 106, hold: 600 }, { riskUsd: 10, maxUsd: 10_000 });
    x.ccxt.status.set(x.ccxt.orders[0].id, { status: 'closed', filled: 5, average: 100 });
    await x.live.tick();
    x.stops = () => x.ccxt.orders.filter((o) => o.type === 'stop-market');
    x.at = async (px) => (x.setPx(px), await x.live.tick());
    return x;
  };
  const minute = (x, c, g = null, h = c, l = c) => x.live.minute('BTC', { t: 1_000_000 + 60_000, h, l, c }, g);

  it('live: the exchange’s own stop follows the run, a new one placed before the old one goes, and is saved at once', async () => {
    const x = await inTrade();
    expect(x.stops()[0].triggerPrice).toBe(98);
    await x.at(101.4); // +0.7 R: its room
    expect(x.stops().length).toBe(1);
    await x.at(101.9); // +0.95 R: 0.38 R locked
    expect(x.stops()[1]).toMatchObject({ reduceOnly: true, side: 'sell', size: 5 });
    expect(x.stops()[1].triggerPrice).toBeCloseTo(100.76);
    expect(x.ccxt.cancelled).toEqual([x.stops()[0].id]);
    expect(x.moved).toBe(1);
    await x.at(102); // not an order for every tick
    expect(x.stops().length).toBe(2);
    await x.at(105.5); // 2.75 R of 3 R: gives back 15% at most
    expect(x.stops().at(-1).triggerPrice).toBeCloseTo(100 + 2 * 2.75 * 0.85);
    // it comes back: the stop on the exchange fills, and that is what is booked
    x.ccxt.status.set(x.stops().at(-1).id, { status: 'closed', filled: 5, average: 104.67 });
    await x.at(104.6);
    expect(x.closed[0]).toMatchObject({ why: 'profit lock', exit: 104.67 });
    expect(x.ccxt.closed.length).toBe(0);
    expect(x.live.open.length).toBe(0);
  });

  it('live: a stop that cannot be moved stays, is tried again, and a price already behind the lock is closed at market', async () => {
    const x = await inTrade();
    x.ccxt.failStop = true;
    await x.at(102);
    expect(x.live.pos.get('BTC')).toMatchObject({ stop: 98, locked: false });
    expect(x.ccxt.cancelled).toEqual([]);
    x.ccxt.failStop = false;
    await x.at(101.9);
    expect(x.live.pos.get('BTC').stop).toBeCloseTo(100.8);
    const y = await inTrade();
    y.ccxt.failStop = true;
    await y.at(102);
    await y.at(100.5);
    expect(y.ccxt.closed.length).toBe(1);
    expect(y.closed[0].why).toBe('profit lock');
  });

  it('live: a spent move is banked and a dead loser cut, decided as on paper', async () => {
    const x = await inTrade();
    expect(minute(x, 100.8, { L: GONE, S: 0 }, 100.9)).toBe(false); // it has not run half an R
    expect(minute(x, 100.8, { L: TIRED_BIT, S: 0 }, 101.2)).toBe(false);
    expect(minute(x, 100.8, { L: GONE, S: 0 })).toBe(true);
    await x.at(100.8);
    expect(x.closed[0]).toMatchObject({ why: 'profit banked', peak: 0.6 });
    const y = await inTrade();
    const late = (min) => y.live.minute('BTC', { t: 1_000_000 + min * 60_000, h: 99, l: 98.9, c: 99 }, { L: GONE, S: 0 });
    expect([late(100), late(361)]).toEqual([false, true]);
    await y.at(99);
    expect(y.closed[0].why).toBe('loss cut');
    expect(y.closed[0].r).toBeGreaterThan(-0.6);
  });

  it('live: a close that fails keeps the stop on the exchange and is tried again', async () => {
    const x = await inTrade();
    const close = x.ccxt.closePosition;
    x.ccxt.closePosition = async () => {
      throw new Error('timeout');
    };
    minute(x, 101, { L: GONE, S: 0 }, 101.2);
    await x.at(101);
    expect(x.live.pos.get('BTC')).toMatchObject({ state: 'open', lastError: 'timeout' });
    expect(x.ccxt.cancelled).toEqual([]);
    // the kill switch says so too, and does not lose sight of it
    await x.live.flattenAll();
    expect(x.live.open.length).toBe(1);
    x.ccxt.closePosition = close;
    await x.at(101);
    expect(x.closed.length).toBe(1);
  });

  it('live: after a restart the stop is found again, put back if it is gone, and the minutes missed count towards the lock', async () => {
    const x = await inTrade();
    const saved = JSON.parse(JSON.stringify(x.live.snapshot()));
    const live = new ForgeLive({ ccxt: x.ccxt, secretOf: () => 'k', priceOf: () => 101.5, onClosed: (t) => x.closed.push(t), now: () => 1_300_000 });
    live.restore(saved);
    const until = live.pos.get('BTC').until;
    const was = saved[0].stopId;
    x.ccxt.status.set(was, { status: 'canceled', filled: 0 });
    await live.tick();
    expect(live.pos.get('BTC')).toMatchObject({ state: 'open', stop: 98, until });
    expect(live.pos.get('BTC').stopId).not.toBe(was);
    // it ran 0.95 R while the app was away: nothing is decided on old minutes, but the run is protected
    expect(live.minute('BTC', { t: 1_060_000, h: 101.9, l: 100, c: 101.5 }, { L: GONE, S: 0 }, false)).toBe(false);
    await live.tick();
    expect(live.pos.get('BTC').stop).toBeCloseTo(100.76);
  });

  it('live: an entry filled in part does not wait unprotected for the rest', async () => {
    const { ccxt, live, tick } = setup();
    await live.enter(bot, 'BTC', { dir: 1, type: 'limit', entry: 100, stop: 98, target: 106, hold: 600, ttl: 9_000_000 }, { riskUsd: 10, maxUsd: 10_000 });
    ccxt.status.set(ccxt.orders[0].id, { status: 'open', filled: 2, average: 100 });
    await live.tick();
    tick(PART_MS);
    await live.tick();
    expect(ccxt.cancelled).toEqual([ccxt.orders[0].id]);
    expect(ccxt.orders.find((o) => o.type === 'stop-market')).toMatchObject({ size: 2, triggerPrice: 98 });
  });

  it('an unfilled entry is cancelled when its time is up; the kill switch closes what is held', async () => {
    const { ccxt, live, tick } = setup();
    await live.enter(bot, 'BTC', { dir: 1, type: 'limit', entry: 99.5, stop: 99, target: 101, hold: 60, ttl: 1_100_000 }, { riskUsd: 5, maxUsd: 10_000 });
    tick(200_000);
    await live.tick();
    expect(ccxt.cancelled.length).toBe(1);
    expect(live.open.length).toBe(0);
    await live.enter(bot, 'ETH', { dir: 1, type: 'market', stop: 99, target: 102, hold: 60 }, { riskUsd: 5, maxUsd: 10_000 });
    ccxt.status.set(ccxt.orders[ccxt.orders.length - 1].id, { status: 'closed', filled: 5, average: 100 });
    expect(await live.flattenAll()).toBe(1);
    expect(ccxt.closed.length).toBe(1);
  });
});

describe('Bot Forge optimisation desk', () => {
  it('shows the running optimisation, logs what came out, keeps a failed bot from going live, rejects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-'));
    dirs.push(dir);
    const posted = [];
    const fd = new ForgeDesk({ ccxt: mockCcxt(), dir, now: () => Date.UTC(2026, 6, 14, 12, 0), log: () => {}, emit: () => {} });
    fd.worker = { postMessage: (m) => posted.push(m), terminate() {} };
    fd.addCand(cand('crt', 1, 'trained'), ['BTC']);
    fd.roster();
    const d = fd.deployed[0];
    d.reoptWhy = 'asked by you';
    expect(fd.ask('retune', d)).toBe(true);
    const req = posted.at(-1).reqId;
    expect(fd.view().opt.job).toMatchObject({ id: d.id, type: 'retune', why: 'asked by you' });
    fd.onWorker({ type: 'progress', reqId: req, id: d.id, step: 'fit' });
    expect(fd.view().opt.job.step).toBe('fit');
    const g2 = { ...d.g, hold: d.g.hold + 30 };
    fd.onWorker({ type: 'retuned', reqId: req, id: d.id, result: { changed: true, passes: true, g: g2, best: { trades: 90, avgR: 0.3, pf: 1.6, t: 2.6 }, stats: { trades: 90, avgR: 0.3, pf: 1.6, t: 2.6, winRate: 0.5 }, curve: [[1, 0.3], [2, 0.9]], before: { rec: 0.1, all: 0.2 }, after: { rec: 0.3, all: 0.3 } } });
    const v = fd.view().opt;
    expect(v.job).toBe(null);
    expect(v.log[0]).toMatchObject({ name: d.name, outcome: 'passed · re-fitted', why: 'asked by you' });
    expect(v.log[0].changes).toMatch(/hold/);
    expect(v.ready.find((r) => r.id === d.id)?.opt.curve.length).toBe(2);
    // a failed optimisation: not allowed live
    d.lastRetune = { passes: false };
    expect(() => fd.setMode(d.id, 'live')).toThrow(/failed its latest optimisation/);
    d.lastRetune = { passes: true };
    fd.reject(d.id);
    expect(fd.deployed.some((x) => x.id === d.id)).toBe(false);
    fd.roster();
    expect(fd.deployed.some((x) => x.key === d.key)).toBe(false);
    fd.stop();
  });
});

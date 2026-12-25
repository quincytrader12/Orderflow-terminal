import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeDesk } from './forge.mjs';
import { ForgeLive } from './live.mjs';
import { randomGenes } from './models.mjs';
import { BOOK, bookRule } from './book.mjs';

const MIN = 60_000;
const C = { makerBps: 1.5, takerBps: 4.5, slipBps: 1 };
const dirs = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
/** 1 R is 2 of price; the target 3 R away */
const pos = (o = {}) => ({ dir: 1, entry: 100, stop: 98, stop0: 98, target: 106, maker: true, locked: false, peak: 0, ...o });
const lockedAt = (r) => pos({ stop: 100 + 2 * r, locked: true, peak: 1.5 });

describe('the book: one bot’s positions managed together', () => {
  it('nothing is touched until a profit is kept, and a locked position is left to its own lock', () => {
    expect(bookRule(pos(), [], 99, C)).toBe(null);
    expect(bookRule(pos(), [pos({ peak: 0.6 }), pos()], 99, C)).toBe(null);
    expect(bookRule(lockedAt(0.6), [lockedAt(0.5)], 102, C)).toBe(null);
    // one was cut and cost more than the lock keeps: the next still gets no more than the least room
    expect((bookRule(pos({ got: -1 }), [lockedAt(0.6)], 100, C).stop - 100) / 2).toBeCloseTo(-BOOK.room);
    // nothing kept and nothing locked: a losing book is left to its own stops
    expect(bookRule(pos({ got: -1 }), [pos()], 99, C)).toBe(null);
  });

  it('one locks: the others may lose their share of it and no more, and one already further under goes', () => {
    const x = bookRule(pos(), [lockedAt(0.6)], 100, C);
    const lv = (x.stop - 100) / 2;
    expect(lv).toBeLessThan(-BOOK.room);
    expect(lv).toBeGreaterThan(-0.6);
    // three share it: never less room than BOOK.room
    expect((bookRule(pos(), [lockedAt(0.6), pos(), pos()], 100, C).stop - 100) / 2).toBeCloseTo(-BOOK.room);
    expect(bookRule(pos(), [lockedAt(0.6), pos(), pos()], 98.9, C)).toEqual({ out: 'risk cut' });
    // a short, the mirror of it
    const s = bookRule(pos({ dir: -1, stop: 102, stop0: 102, target: 94 }), [pos({ dir: -1, stop: 98.8, stop0: 102, locked: true })], 100, C);
    expect((100 - s.stop) / 2).toBeCloseTo(lv, 2);
  });

  it('a stop is never moved back', () => {
    expect(bookRule(pos({ stop: 99.8 }), [lockedAt(0.6), pos(), pos()], 100, C)).toBe(null);
  });
});

/** a bot on four coins, long all of them on paper from 100 */
function desk() {
  const dir = mkdtempSync(join(tmpdir(), 'book-'));
  dirs.push(dir);
  const now = Date.UTC(2026, 6, 14, 12, 0);
  const COINS = ['BTC', 'SOL', 'XRP', 'DOGE'];
  const fd = new ForgeDesk({ ccxt: { subscribe() {}, unsubscribe() {} }, dir, now: () => now, log: () => {}, emit: () => {} });
  let s = 7;
  const g = randomGenes('crt', 'scalp', () => (s = (s * 16807) % 2147483647) / 2147483647);
  fd.addCand({ model: 'crt', style: 'scalp', g, stage: 'nudge', report: { all: { trades: 80, avgR: 0.3, pf: 1.6, t: 2.4, winRate: 0.5 }, is: { trades: 56, avgR: 0.3, t: 2 }, oos: { trades: 24, avgR: 0.25, t: 1.4 }, wf: { wfe: 0.6 }, pbo: 0.2, dsr: 0.95 } }, COINS);
  fd.roster();
  const d = fd.deployed[0];
  const r = fd.run.get(d.id);
  fd.engines.clear();
  fd.gaugeAt = () => ({ L: 0, S: 0 });
  let t = now - 60 * MIN;
  const open = (c) => r.sims.get(c).place({ dir: 1, type: 'market', entry: 100, stop: 98, target: 106, hold: 600, ttl: Infinity }, t);
  const minute = (px) => {
    t += MIN;
    for (const [c, p] of Object.entries(px)) fd.onMinute(c, { t, o: p, h: p, l: p, c: p, v: 1 });
  };
  return { fd, d, r, open, minute, sim: (c) => r.sims.get(c), closed: () => fd.records[d.id]?.trades ?? [] };
}

describe('on paper', () => {
  it('BTC locks while SOL, XRP and DOGE lag: none of them may run the profit back into a loss', () => {
    const x = desk();
    for (const c of ['BTC', 'SOL', 'XRP', 'DOGE']) x.open(c);
    x.minute({ BTC: 100, SOL: 100, XRP: 100, DOGE: 100 });
    x.minute({ BTC: 101, SOL: 100.2, XRP: 99, DOGE: 101.3 });
    expect(['SOL', 'XRP', 'DOGE'].map((c) => x.sim(c).pos.stop)).toEqual([98, 98, 98]);
    x.minute({ BTC: 103.2, SOL: 100.2, XRP: 98.9, DOGE: 101.3 });
    expect(x.sim('BTC').pos.locked).toBe(true);
    // XRP was further under than its share: gone at once; SOL and DOGE get little room
    expect(x.sim('XRP').state).toBe('flat');
    expect(x.closed()[0]).toMatchObject({ coin: 'XRP', why: 'risk cut' });
    expect(x.sim('SOL').pos.stop).toBeGreaterThan(99);
    expect(x.sim('DOGE').pos.stop).toBeGreaterThan(99);
    // everything falls: BTC pays, and the book ends in profit
    x.minute({ BTC: 98, SOL: 98, XRP: 98, DOGE: 98 });
    expect(x.closed().length).toBe(4);
    x.fd.stop();
  });

  it('the whole move fades slowly: the bot ends about even, not two stops down, and a coin bought after the lock is held to it too', () => {
    const x = desk();
    for (const c of ['BTC', 'XRP']) x.open(c);
    x.minute({ BTC: 100, XRP: 100, SOL: 100 });
    x.minute({ BTC: 104, XRP: 100.4, SOL: 100 });
    x.open('SOL');
    for (let k = 0; k <= 60; k++) x.minute({ BTC: 104 - k * 0.1, XRP: 100.4 - k * 0.05, SOL: 100 - k * 0.05 });
    expect(x.closed().length).toBe(3);
    expect(x.closed().find((t) => t.coin === 'SOL')).toMatchObject({ why: 'risk cut' });
    // (without the book: +1 R on BTC, and a full stop on each of the others)
    expect(x.closed().reduce((a, t) => a + t.r, 0)).toBeGreaterThan(-0.1);
    x.fd.stop();
  });

  it('what a closed winner made still pays for the others, also after a restart, and a losing book is left alone', () => {
    const x = desk();
    for (const c of ['BTC', 'SOL']) x.open(c);
    x.minute({ BTC: 100, SOL: 100 });
    x.minute({ BTC: 106.2, SOL: 100 }); // BTC at its target
    expect(x.sim('BTC').state).toBe('flat');
    expect(x.sim('SOL').pos.got).toBeGreaterThan(2);
    expect(JSON.parse(JSON.stringify(x.fd.openSims()))[0].pos.got).toBeGreaterThan(2);
    x.fd.stop();
    const y = desk();
    for (const c of ['BTC', 'SOL']) y.open(c);
    y.minute({ BTC: 100, SOL: 100 });
    y.minute({ BTC: 97.9, SOL: 99 });
    y.minute({ SOL: 99 });
    expect(y.sim('SOL').pos).toMatchObject({ stop: 98 });
    y.fd.stop();
  });
});

describe('live', () => {
  /** BTC and SOL long 5 from 100, stop 98, target 106, open on a pretend exchange */
  async function book() {
    const orders = [];
    const status = new Map();
    const closed = [];
    const px = { BTC: 100, SOL: 100 };
    let n = 0;
    const ccxt = {
      placeOrder: async (_, o) => (orders.push({ ...o, id: `o${++n}` }), { id: `o${n}`, filled: 0 }),
      orderStatus: async (_, id) => status.get(id) ?? { status: 'open', filled: 0 },
      cancelOrder: async (_, id) => void status.set(id, { status: 'canceled', filled: 0 }),
      positionContracts: async () => 5,
      closePosition: async (_, sym) => void closed.push(sym),
    };
    const done = [];
    let now = 10_000 * MIN;
    const live = new ForgeLive({ ccxt, secretOf: () => 'k', priceOf: (c) => px[c], now: () => now, say: () => {}, onClosed: (t) => done.push(t) });
    for (const coin of ['BTC', 'SOL']) {
      await live.enter({ id: 'b1', name: 'bot', style: 'scalp' }, coin, { dir: 1, type: 'market', stop: 98, target: 106, hold: 600 }, { riskUsd: 10, maxUsd: 10_000 });
      status.set(orders.at(-1).id, { status: 'closed', filled: 5, average: 100 });
      await live.tick();
    }
    const minute = async (at, mask = 0, later = 0) => {
      now += later;
      Object.assign(px, at);
      await live.tick();
      for (const [c, p] of Object.entries(at)) live.minute(c, { t: now + MIN, h: p, l: p, c: p }, { L: mask, S: mask });
      await live.tick();
    };
    return { live, orders, status, closed, done, minute };
  }
  const stops = (x, coin) => x.orders.filter((o) => o.type === 'stop-market' && o.symbol.startsWith(coin));

  it('BTC locks: SOL’s own stop on the exchange moves up at once', async () => {
    const x = await book();
    await x.minute({ BTC: 100.5, SOL: 99.8 });
    expect(stops(x, 'SOL').length).toBe(1);
    await x.minute({ BTC: 103, SOL: 99.8 });
    expect(x.live.pos.get('BTC').locked).toBe(true);
    expect(stops(x, 'SOL').length).toBe(2);
    expect(stops(x, 'SOL')[1]).toMatchObject({ reduceOnly: true, side: 'sell' });
    expect(stops(x, 'SOL')[1].triggerPrice).toBeGreaterThan(98.8);
    // it fills there: a small loss, booked for what it is, and the pair is still up
    x.status.set(stops(x, 'SOL')[1].id, { status: 'closed', filled: 5, average: stops(x, 'SOL')[1].triggerPrice });
    await x.live.tick();
    expect(x.done[0]).toMatchObject({ coin: 'SOL', why: 'risk cut' });
    expect(x.live.pos.get('BTC').got).toBeLessThan(0);
  });

  it('the lock on the exchange follows the strength of the move, and never goes back', async () => {
    const last = (x) => stops(x, 'BTC').at(-1).triggerPrice;
    const x = await book();
    // +0.9 R of 3 R: 40% kept
    await x.minute({ BTC: 101.8 });
    expect(last(x)).toBeCloseTo(100.72);
    await x.minute({ BTC: 101.7 }, 1);
    expect(stops(x, 'BTC').length).toBe(2);
    // two signs against it: 55%
    await x.minute({ BTC: 101.6 }, 6);
    expect(last(x)).toBeCloseTo(100.99);
    // the move picks up again: the stop stays, until the run itself earns more
    await x.minute({ BTC: 102 });
    expect(stops(x, 'BTC').length).toBe(3);
    await x.minute({ BTC: 103 });
    expect(last(x)).toBeCloseTo(101.2);
    // no new best for 8 hours
    await x.minute({ BTC: 102.8 }, 0, 481 * MIN);
    expect(last(x)).toBeCloseTo(101.65);
    expect(x.closed).toEqual([]);
  });

  it('SOL already further under when BTC locks: closed at market', async () => {
    const x = await book();
    await x.minute({ BTC: 103, SOL: 98.6 });
    expect(x.closed.length).toBe(1);
    expect(x.done[0]).toMatchObject({ coin: 'SOL', why: 'risk cut' });
    expect(x.live.pos.get('BTC')?.state).toBe('open');
  });

  it('another bot’s position is not touched', async () => {
    const x = await book();
    x.live.pos.get('SOL').id = 'b2';
    await x.minute({ BTC: 103, SOL: 98.6 });
    expect(x.closed.length).toBe(0);
    expect(stops(x, 'SOL').length).toBe(1);
  });
});

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeDesk } from './forge.mjs';
import { randomGenes } from './models.mjs';
import { Engine } from './concepts.mjs';
import { ONE, pickOne, takeOne } from './one.mjs';

const MIN = 60_000;
const dirs = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const COINS = ['BTC', 'SOL', 'XRP', 'DOGE'];

/** a bot on four coins whose engines and signals are set by the test: `show[coin]` = strength of a long, this minute */
function desk({ live = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'one-'));
  dirs.push(dir);
  const now = Date.UTC(2026, 6, 14, 12, 0);
  const ccxt = { subscribe() {}, unsubscribe() {} };
  const clock = { at: now };
  const fd = new ForgeDesk({ ccxt, dir, now: () => clock.at, log: () => {}, emit: () => {} });
  const seed = (() => {
    let s = 7;
    return () => (s = (s * 16807) % 2147483647) / 2147483647;
  })();
  fd.addCand({ model: 'crt', style: 'scalp', g: randomGenes('crt', 'scalp', seed), stage: 'nudge', report: { all: { trades: 80, avgR: 0.3, pf: 1.6, t: 2.4, winRate: 0.5 }, is: { trades: 56, avgR: 0.3, t: 2 }, oos: { trades: 24, avgR: 0.25, t: 1.4 }, wf: { wfe: 0.6 }, pbo: 0.2, dsr: 0.95 } }, COINS);
  fd.roster();
  const d = fd.deployed[0];
  if (live) d.mode = 'live';
  const r = fd.run.get(d.id);
  const show = {};
  const order = (dir = 1) => ({ dir, type: 'market', entry: 100, stop: 98, target: 106, hold: 600, ttl: now + 1e9 });
  fd.engines.clear();
  for (const c of COINS) {
    const key = r.keys.get(c);
    fd.engines.set(key, { coin: c, e: { push: () => true, strength: () => show[c] ?? null }, lastT: 0, users: new Set([d.id]), warm: null });
    r.bots.set(c, { decide: () => (c in show ? order() : null) });
    fd.feeds.set(c, { ...(fd.feeds.get(c) ?? {}), coin: c, state: 'open', byT: new Map(), last: 100, lastT: 0 });
  }
  fd.gaugeAt = () => null;
  const sent = [];
  fd.liveEntry = async (_, coin) => void sent.push(coin);
  let t = now - 10 * MIN;
  const minute = (coins = COINS, px = 100) => {
    t += MIN;
    clock.at = t + MIN + 500;
    for (const c of coins) fd.onMinute(c, { t, o: px, h: px + 0.1, l: px - 0.1, c: px, v: 1 });
  };
  const states = () => Object.fromEntries(COINS.map((c) => [c, r.sims.get(c).state]));
  return { fd, d, r, show, minute, states, sent };
}

describe('one position a bot', () => {
  it('four coins show the setup on one minute: the strongest is taken, once, on paper and live', () => {
    const x = desk({ live: true });
    Object.assign(x.show, { BTC: 1.2, SOL: 2.4, XRP: 1.9, DOGE: 0.4 });
    x.minute();
    expect(x.states()).toEqual({ BTC: 'flat', SOL: 'pending', XRP: 'flat', DOGE: 'flat' });
    expect(x.sent).toEqual(['SOL']);
    // it is in, and the setups that keep showing on the other coins are left alone
    for (let k = 0; k < 5; k++) x.minute();
    expect(x.states()).toEqual({ BTC: 'flat', SOL: 'in', XRP: 'flat', DOGE: 'flat' });
    expect(x.sent).toEqual(['SOL']);
    x.fd.stop();
  });

  it('a weak setup is waited out, and after a trade closes the next strong one is free to go', () => {
    const x = desk();
    Object.assign(x.show, { BTC: ONE.min - 0.1 });
    x.minute();
    expect(x.states().BTC).toBe('flat');
    x.show.BTC = 1.5;
    x.minute();
    delete x.show.BTC;
    x.minute();
    expect(x.states().BTC).toBe('in');
    x.show.XRP = 3;
    x.minute(COINS, 90); // BTC is stopped out on this minute, before XRP closes it
    expect(x.states()).toMatchObject({ BTC: 'flat', XRP: 'pending' });
    x.minute();
    expect(x.states()).toMatchObject({ BTC: 'flat', XRP: 'in' });
    x.fd.stop();
  });

  it('a coin whose minute is late does not hold the entry past the next minute, and a stopped feed is not waited for', () => {
    const x = desk();
    x.show.BTC = 1.5;
    x.minute(['BTC']);
    expect(x.states().BTC).toBe('flat');
    delete x.show.BTC;
    x.minute(['BTC']);
    expect(x.states().BTC).toBe('in');
    x.fd.stop();
    const y = desk();
    y.show.BTC = 1.5;
    for (const c of ['SOL', 'XRP', 'DOGE']) y.fd.feeds.get(c).state = 'closed';
    y.minute(['BTC']);
    expect(y.states().BTC).toBe('pending');
    y.fd.stop();
  });

  it('a real position still open keeps the bot from taking another, whatever its paper twin did', () => {
    const x = desk({ live: true });
    x.fd.live.pos.set('SOL', { id: x.d.id, coin: 'SOL', dir: 1, state: 'closing' });
    x.show.BTC = 2;
    x.fd.live.minute = () => false;
    x.minute();
    expect(x.states().BTC).toBe('flat');
    expect(x.sent).toEqual([]);
    x.fd.stop();
  });

  it('positions open from before the rule are managed to their end, each on its own coin', () => {
    const x = desk();
    for (const c of ['BTC', 'SOL']) x.r.sims.get(c).place({ dir: 1, type: 'market', entry: 100, stop: 98, target: 106, hold: 600, ttl: Infinity }, 0);
    x.minute();
    expect(x.states()).toMatchObject({ BTC: 'in', SOL: 'in' });
    x.minute(COINS, 90);
    expect(x.states()).toMatchObject({ BTC: 'flat', SOL: 'flat' });
    expect(x.fd.records[x.d.id].trades.length).toBe(2);
    x.fd.stop();
  });

  it('it is not dropped as idle for trading one coin at a time', () => {
    const x = desk();
    x.d.report.all.perDay = 2;
    expect(x.fd.sheet(x.d).all.perDay).toBeCloseTo(2 / COINS.length);
    x.fd.examOk = () => true;
    x.fd.examOf = () => ({ trades: 400, perDay: 2.2, one: { n: 36, avgR: 0.05 } });
    expect(x.fd.sheet(x.d).all.perDay).toBeCloseTo(0.2);
    x.fd.stop();
  });

  it('the exam trades the same way: the strongest of a minute, nothing else until it is over', () => {
    expect(pickOne([{ q: 0.2 }, { q: 0.9 }])).toBe(null);
    expect(pickOne([{ coin: 'A', q: null }, { coin: 'B', q: 1.1 }]).coin).toBe('B');
    const tr = (id) => ({ id });
    const got = takeOne([
      { t: 0, q: 1.2, end: 50, tr: tr('a') },
      { t: 0, q: 2, end: 10, tr: tr('b') },
      { t: 5, q: 9, end: 20, tr: tr('c') },
      { t: 10, q: 1, end: 12, tr: null },
      { t: 11, q: 5, end: 30, tr: tr('d') },
      { t: 12, q: 1, end: 40, tr: tr('e') },
    ]);
    expect(got.map((x) => x.id)).toEqual(['b', 'e']);
  });

  it('strength: positive with the move, the same against it, unknown for the first three days', () => {
    const e = new Engine({ tf: 5, htf: 60, anchor: 0, k: 2, dispK: 1.5 });
    let px = 100;
    let early;
    for (let i = 0; i < 5 * 1440; i++) {
      px *= 1 + (i % 2 ? 0.0004 : -0.00035);
      e.push(i * MIN, px, px * 1.0002, px * 0.9998, px, 10, null);
      if (i === 1440) early = e.strength(1);
    }
    expect(early).toBe(null);
    expect(e.strength(1)).toBeGreaterThan(0);
    expect(e.strength(-1)).toBeCloseTo(-e.strength(1));
  });
});

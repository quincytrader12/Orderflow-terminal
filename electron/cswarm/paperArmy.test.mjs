import { describe, expect, it } from 'vitest';
import { PaperArmy } from './paperArmy.mjs';

const T = Date.UTC(2026, 11, 6, 9);
const MIN = 60_000;
const sig = (side, price, stop, target) => ({ side, price, stop, target, bar: 1 });

describe('the army’s recruits, paper-traded live', () => {
  it('enters on a signal, exits at the stop, the target or the time limit — charged the taker fee and slippage on both sides', () => {
    const p = new PaperArmy({ feeBps: 4.5, slipBps: 2 });
    expect(p.enter('r', 'BTC', sig('buy', 100, 99, 102), 100, 30 * MIN, T)).toBe(true);
    // one trade per recruit per coin at a time
    expect(p.enter('r', 'BTC', sig('buy', 100, 99, 102), 100, 30 * MIN, T)).toBe(false);
    expect(p.enter('r', 'ETH', sig('sell', 10, 10.2, 9.5), 10, 30 * MIN, T)).toBe(true);
    const px = { BTC: 101, ETH: 10 };
    expect(p.tick((c) => px[c], T + MIN)).toEqual([]);
    px.BTC = 102.5;
    px.ETH = 10.3;
    const closed = p.tick((c) => px[c], T + 2 * MIN);
    expect(closed.map((x) => [x.coin, x.why, x.exit])).toEqual([
      ['BTC', 'target', 102],
      ['ETH', 'stop', 10.3],
    ]);
    const costs = (2 * 6.5) / 1e4;
    expect(closed[0].ret).toBeCloseTo(0.02 - costs, 9);
    expect(closed[1].ret).toBeCloseTo(-0.03 - costs, 9);
    // the time limit
    p.enter('r', 'BTC', sig('buy', 100, 90, 120), 100, 5 * MIN, T + 3 * MIN);
    expect(p.tick(() => 100.5, T + 9 * MIN).map((x) => x.why)).toEqual(['time']);
    const rec = p.records(T + 10 * MIN).r;
    expect(rec.trades).toBe(3);
    expect(rec.winRate).toBeCloseTo(2 / 3, 9);
    expect(rec.ret).toBeCloseTo(0.02 - 0.03 + 0.005 - 3 * costs, 9);
  });

  it('a signal taken at a moved price keeps its stop and target the same distance away', () => {
    const p = new PaperArmy();
    p.enter('r', 'SOL', sig('buy', 100, 98, 104), 101, 60 * MIN, T);
    expect(p.open[0]).toMatchObject({ entry: 101, stop: 99, target: 105 });
  });

  it('its record survives a restart, and a recruit that has gone is forgotten', () => {
    const p = new PaperArmy();
    p.enter('a', 'BTC', sig('buy', 100, 99, 101), 100, MIN, T);
    p.enter('b', 'BTC', sig('buy', 100, 99, 101), 100, MIN, T);
    p.tick(() => 101, T + MIN);
    const again = new PaperArmy({}, JSON.parse(JSON.stringify(p)));
    expect(Object.keys(again.records(T + MIN))).toEqual(['a', 'b']);
    again.keepOnly(new Set(['b']));
    expect(Object.keys(again.records(T + MIN))).toEqual(['b']);
  });

  it('v2.8: while the swarm is stopped, open paper trades are followed on 1-minute candles — the careful way', () => {
    const p = new PaperArmy({ feeBps: 0, slipBps: 0 });
    const bar = (t, o, h, l, c) => ({ time: t, open: o, high: h, low: l, close: c, volume: 1 });
    // a candle that touched both the stop and the target counts as the stop
    p.enter('r', 'BTC', sig('buy', 100, 99, 102), 100, 60 * MIN, T);
    expect(p.tickBars('BTC', [bar(T, 100, 100.5, 99.8, 100), bar(T + MIN, 100, 102.5, 98.5, 101)], MIN, T + 3 * MIN).map((x) => [x.why, x.exit])).toEqual([['stop', 99]]);
    // the minute it opened in (part of it before the entry) can stop it out but never reach its target
    p.enter('r', 'BTC', sig('buy', 100, 99, 102), 100, 60 * MIN, T + 30_000);
    expect(p.tickBars('BTC', [bar(T, 100, 103, 99.5, 100)], MIN, T + MIN)).toEqual([]);
    expect(p.tickBars('BTC', [bar(T, 100, 103, 98, 100)], MIN, T + MIN).map((x) => [x.why, x.exit])).toEqual([['stop', 99]]);
    // a candle that opened past the stop fills at its open
    p.enter('r', 'BTC', sig('buy', 100, 99, 102), 100, 60 * MIN, T);
    expect(p.tickBars('BTC', [bar(T + MIN, 97, 98, 96, 97.5)], MIN, T + 3 * MIN).map((x) => x.exit)).toEqual([97]);
    // the target; then the time limit, closed at the candle the time ran out in
    p.enter('r', 'BTC', sig('sell', 100, 101, 98), 100, 60 * MIN, T);
    expect(p.tickBars('BTC', [bar(T + MIN, 100, 100.2, 97.9, 98.5)], MIN, T + 3 * MIN).map((x) => [x.why, x.exit])).toEqual([['target', 98]]);
    p.enter('r', 'BTC', sig('buy', 100, 90, 120), 100, 2 * MIN, T);
    expect(p.tickBars('BTC', [bar(T, 100, 101, 99, 100.5)], MIN, T + MIN)).toEqual([]);
    expect(p.tickBars('BTC', [bar(T, 100, 101, 99, 100.5), bar(T + MIN, 100.5, 101, 100, 100.8)], MIN, T + 2 * MIN).map((x) => [x.why, x.exit])).toEqual([['time', 100.8]]);
    // other coins' trades are left alone
    p.enter('r', 'ETH', sig('buy', 10, 9, 12), 10, 60 * MIN, T);
    expect(p.tickBars('BTC', [bar(T + MIN, 1, 1, 1, 1)], MIN, T + 2 * MIN)).toEqual([]);
    expect(p.open).toHaveLength(1);
  });

  it('v2.8: a signal is taken once, whoever sees it — the marks survive a restart and go with a recruit that is dropped', () => {
    const p = new PaperArmy();
    expect(p.fresh('r', 'BTC', 5)).toBe(true);
    p.markSeen('r', 'BTC', 5);
    p.markSeen('gone', 'BTC', 5);
    expect(p.fresh('r', 'BTC', 5)).toBe(false);
    expect(p.fresh('r', 'BTC', 6)).toBe(true);
    const again = new PaperArmy({}, JSON.parse(JSON.stringify(p)));
    expect(again.fresh('r', 'BTC', 5)).toBe(false);
    again.keepOnly(new Set(['r']));
    expect(Object.keys(again.seen)).toEqual(['r|BTC']);
  });
});

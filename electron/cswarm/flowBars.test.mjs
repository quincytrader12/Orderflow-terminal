// The 10-second order-flow candles: built from trades, quiet stretches flat, stretches not covered left out.
import { describe, expect, it } from 'vitest';
import { FLOW_MS, FlowBars, flowFromTrades, joinFlow } from './flowBars.mjs';

const T0 = 1_700_000_000_000 - (1_700_000_000_000 % FLOW_MS);

describe('FlowBars (the live stream)', () => {
  it('splits trades into 10-second candles with aggressive buying, fills a quiet one flat, hands each over once', () => {
    const f = new FlowBars();
    f.opened(T0 - 1);
    f.onTrade(T0 + 1000, 100, 2, true);
    f.onTrade(T0 + 2000, 101, 1, false);
    f.onTrade(T0 + 9000, 99, 3, true);
    // nothing in the second candle; one trade in the third
    f.onTrade(T0 + 2 * FLOW_MS + 500, 102, 1, false);
    const got = f.take(T0 + 3 * FLOW_MS);
    expect(got.map((b) => b.time)).toEqual([T0, T0 + FLOW_MS, T0 + 2 * FLOW_MS]);
    expect(got[0]).toMatchObject({ open: 100, high: 101, low: 99, close: 99, volume: 6, buyVol: 5 });
    expect(got[1]).toMatchObject({ open: 99, high: 99, low: 99, close: 99, volume: 0, buyVol: 0 });
    expect(got[2]).toMatchObject({ open: 102, close: 102, volume: 1, buyVol: 0 });
    // the candle still open is not handed over, and none twice
    f.onTrade(T0 + 3 * FLOW_MS + 100, 103, 1, true);
    expect(f.take(T0 + 3 * FLOW_MS + 5000)).toEqual([]);
    expect(f.take(T0 + 4 * FLOW_MS).map((b) => b.time)).toEqual([T0 + 3 * FLOW_MS]);
    // a late trade for a candle already handed over is dropped
    f.onTrade(T0 + 500, 50, 9, true);
    expect(f.take(T0 + 5 * FLOW_MS).every((b) => b.close !== 50)).toBe(true);
  });

  it('a stretch the stream did not cover is never guessed', () => {
    const f = new FlowBars();
    f.onTrade(T0 + 1000, 100, 1, true); // not opened yet: ignored
    expect(f.take(T0 + FLOW_MS)).toEqual([]);
    f.opened(T0 + 5000); // covered from the next candle on
    f.onTrade(T0 + 6000, 100, 1, true); // inside a candle that was only partly seen: ignored
    f.onTrade(T0 + FLOW_MS + 1, 100, 1, true);
    expect(f.take(T0 + 2 * FLOW_MS).map((b) => b.time)).toEqual([T0 + FLOW_MS]);
    f.broke();
    f.onTrade(T0 + 3 * FLOW_MS, 100, 1, true);
    expect(f.take(T0 + 10 * FLOW_MS)).toEqual([]);
  });
});

describe('flowFromTrades (the recorded trades) and joinFlow', () => {
  it('builds candles from typed columns; a short quiet is flat, a long silence is a gap', () => {
    const t = [T0 + 100, T0 + 200, T0 + 2 * FLOW_MS + 1, T0 + 2 * FLOW_MS + 600_000];
    const cols = { t: Float64Array.from(t), p: Float64Array.from([10, 11, 12, 13]), q: Float64Array.from([1, 2, 3, 4]), s: Int8Array.from([1, -1, 1, -1]) };
    const bars = flowFromTrades(cols);
    expect(bars.map((b) => b.time)).toEqual([T0, T0 + FLOW_MS, T0 + 2 * FLOW_MS, T0 + 2 * FLOW_MS + 600_000 - ((T0 + 2 * FLOW_MS + 600_000) % FLOW_MS) ]);
    expect(bars[0]).toMatchObject({ open: 10, close: 11, volume: 3, buyVol: 1 });
    expect(bars[1]).toMatchObject({ volume: 0, close: 11 });
    expect(bars[3]).toMatchObject({ volume: 4, buyVol: 0 });
  });
  it('joins two runs, the later one winning where both have a candle', () => {
    const a = [{ time: 1, close: 1 }, { time: 2, close: 2 }];
    const b = [{ time: 2, close: 20 }, { time: 3, close: 3 }];
    expect(joinFlow(a, b).map((x) => x.close)).toEqual([1, 20, 3]);
    expect(joinFlow([], b)).toBe(b);
  });
});

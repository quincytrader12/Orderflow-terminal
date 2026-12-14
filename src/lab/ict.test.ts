// The ICT and Candle Range Theory rules, each on a hand-built pattern.
import { describe, expect, it } from 'vitest';
import { ctxOf, FILTER_MAP, nyHour, nyOffset, SIGNAL_MAP } from './library';
import { STRATEGIES, MODELS } from './flow';
import { PAPERS } from './papers';

const HOUR = 3_600_000;
type B = { time: number; open: number; high: number; low: number; close: number; volume: number };
/** hourly bars from t0, each [open, high, low, close] */
const bars = (t0: number, rows: number[][]): B[] => rows.map(([o, h, l, c], i) => ({ time: t0 + i * HOUR, open: o, high: h, low: l, close: c, volume: 100 }));
const flat = (n: number, px = 100): number[][] => Array.from({ length: n }, () => [px, px + 0.5, px - 0.5, px]);
const ctx = (b: B[], tfH = 1) => ctxOf({ coin: 'BTC', tfH, bars: b, funding: null } as never);
const at = (sig: Int8Array) => [...sig].map((x, i) => [i, x]).filter(([, x]) => x !== 0);

describe('the New York clock', () => {
  it('knows daylight saving', () => {
    expect(nyOffset(Date.UTC(2026, 0, 15, 12))).toBe(-5);
    expect(nyOffset(Date.UTC(2026, 6, 1, 12))).toBe(-4);
    // 2026: daylight saving starts Sunday 8 March at 07:00 UTC and ends Sunday 1 November at 06:00 UTC
    expect(nyOffset(Date.UTC(2026, 2, 8, 6, 59))).toBe(-5);
    expect(nyOffset(Date.UTC(2026, 2, 8, 7))).toBe(-4);
    expect(nyOffset(Date.UTC(2026, 10, 1, 5, 59))).toBe(-4);
    expect(nyOffset(Date.UTC(2026, 10, 1, 6))).toBe(-5);
    expect(nyHour(Date.UTC(2026, 6, 1, 14))).toBe(10);
    expect(nyHour(Date.UTC(2026, 0, 15, 15))).toBe(10);
  });
});

describe('Candle Range Theory', () => {
  it('a sweep of the last 4-hour candle that closes back inside is sold', () => {
    // a 4-hour candle from 00:00 with range 99.5–101, then the next one runs to 103 and closes back at 100.5
    const t0 = Date.UTC(2026, 0, 5);
    const rows = [...flat(4).map((r, i) => (i === 2 ? [100, 101, 99.5, 100.5] : r)), [100.5, 103, 100.4, 100.6], [100.6, 100.8, 100, 100.2]];
    const pre = flat(20).map((r) => r);
    const b = bars(t0 - 20 * HOUR, [...pre, ...rows]);
    const s = SIGNAL_MAP.crt.compute(ctx(b), { htf: 4, depth: 0 });
    // bar 23 already swept the 20:00 candle (its 101 high, then a close at 100); bar 24 sweeps the 00:00 one
    expect(at(s)).toEqual([[23, -1], [24, -1]]);
    // on 4-hour candles a 4-hour range means nothing
    expect(at(SIGNAL_MAP.crt.compute(ctx(b, 4), { htf: 4, depth: 0 }))).toEqual([]);
  });

  it('the Monday range: a false break later in the week is faded; a true break is followed', () => {
    // Monday 5 January 2026: 24 hourly candles between 99 and 101
    const mon = Date.UTC(2026, 0, 5);
    const rows = [...Array.from({ length: 24 }, () => [100, 101, 99, 100]), [100, 102, 99.8, 100.5], [100.5, 100.7, 100, 100.2], [100.2, 103, 100, 102]];
    const b = bars(mon, rows);
    expect(at(SIGNAL_MAP.monday.compute(ctx(b), { mode: 0 }))).toEqual([[24, -1]]);
    expect(at(SIGNAL_MAP.monday.compute(ctx(b), { mode: 1 }))).toEqual([[26, 1]]);
  });
});

describe('ICT', () => {
  it('a liquidity sweep of the recent high that closes back below is sold', () => {
    const b = bars(Date.UTC(2026, 0, 5), [...flat(30), [100, 102, 99.8, 100.2]]);
    expect(at(SIGNAL_MAP.sweep.compute(ctx(b), { lookback: 24 }))).toEqual([[30, -1]]);
  });

  it('a fair value gap is bought on its first retrace', () => {
    // a displacement: candle 31's low (103) far above candle 29's high (100.5), then price comes back to 102.8
    const rows = [...flat(30), [100, 101, 99.8, 100.9], [101, 104, 101, 103.8], [103.8, 105, 103, 104.5], [104.5, 104.6, 102.8, 103.5]];
    const b = bars(Date.UTC(2026, 0, 5), rows);
    const s = SIGNAL_MAP.fvg.compute(ctx(b), { k: 0.3, age: 12 });
    expect(at(s)).toEqual([[33, 1]]);
  });

  it('a market structure shift: a sweep of the low, then a close above the swing high before it', () => {
    const rows = [...flat(30), [100, 100.2, 98, 99], [99, 100.4, 98.8, 100.3], [100.3, 101.5, 100.2, 101.2]];
    const b = bars(Date.UTC(2026, 0, 5), rows);
    expect(at(SIGNAL_MAP.mss.compute(ctx(b), { lookback: 24, window: 6 }))).toEqual([[32, 1]]);
  });

  it('the London Judas swing: a false run above the Asian range that closes back inside is sold', () => {
    const day = Date.UTC(2026, 0, 6);
    // 00–05 UTC: the Asian range 99.5–100.5; 07:00 runs to 101.5 and closes back at 100.2
    const rows = [...flat(6), [100, 100.3, 99.8, 100.1], [100.1, 101.5, 100, 100.2], [100.2, 100.4, 99.6, 99.8]];
    const b = bars(day - 20 * HOUR, [...flat(20), ...rows]);
    expect(at(SIGNAL_MAP.judas.compute(ctx(b), { depth: 0 }))).toEqual([[27, -1]]);
  });

  it('the Silver Bullet trades the first fair value gap in its New York window, once a day', () => {
    // 15:00 UTC on 15 January is 10:00 in New York (winter)
    const t0 = Date.UTC(2026, 0, 15, 0);
    const rows = flat(40);
    // bars 14, 15, 16 (14:00–16:00 UTC): a bullish gap whose third candle opens at 15:00 UTC = 10:00 New York
    rows[13] = [100, 100.4, 99.6, 100.2];
    rows[15] = [101.5, 102, 101.2, 101.8];
    rows[16] = [101.8, 103, 101.6, 102.9];
    const s = SIGNAL_MAP.silver.compute(ctx(bars(t0, rows)), { win: 1, k: 0.1 });
    expect(at(s)).toEqual([[15, 1]]);
  });

  it('the kill zones, premium and discount, and the bias from the open', () => {
    const t0 = Date.UTC(2026, 0, 15, 0);
    const b = bars(t0, flat(30));
    const kz = FILTER_MAP.killzone.compute(ctx(b), { z: 1 });
    // 07:00–10:00 New York is 12:00–15:00 UTC in winter
    expect([...kz.long].map((x, i) => (x ? i : -1)).filter((i) => i >= 0)).toEqual([12, 13, 14]);
    const up = bars(t0, [...flat(30), [100, 106, 100, 105]]);
    const pd = FILTER_MAP.pd.compute(ctx(up), { lookback: 24 });
    expect([pd.long[30], pd.short[30]]).toEqual([0, 1]);
    const bias = FILTER_MAP.bias.compute(ctx(up), { anchor: 0 });
    expect([bias.long[30], bias.short[30]]).toEqual([1, 0]);
  });

  it('every new block is in the bot builder, describes itself and cites its sources', () => {
    for (const id of ['crt', 'monday', 'sweep', 'fvg', 'mss', 'silver', 'judas']) {
      const sig = SIGNAL_MAP[id];
      expect(STRATEGIES.some((s) => s.signal === id)).toBe(true);
      expect(sig.papers.every((p) => PAPERS[p])).toBe(true);
      expect(sig.rationale).toMatch(/not a peer-reviewed one/);
      for (const [k, vs] of Object.entries(sig.grid)) expect(sig.describe({ ...Object.fromEntries(Object.entries(sig.grid).map(([a, v]) => [a, v[0]])), [k]: vs[vs.length - 1] }).length).toBeGreaterThan(20);
    }
    for (const id of ['killzone', 'pd', 'bias']) {
      expect(FILTER_MAP[id].papers.every((p) => PAPERS[p])).toBe(true);
      expect(MODELS.some((m) => (typeof m.filter === 'function' ? m.filter({ L: 24 } as never).id : m.filter.id) === id)).toBe(true);
    }
  });
});

describe('more ICT, Candle Range Theory and price action', () => {
  const t0 = Date.UTC(2026, 0, 5);
  it('CRT: the expansion style follows a close beyond the last candle; weekly and New York candles are their own ranges', () => {
    const rows = [...flat(24), [100, 100.4, 99.6, 100.1], [100.1, 102, 100, 101.8]];
    const b = bars(t0, rows);
    // 00:00–03:00 UTC is a 4-hour candle (99.5–100.5); 04:00 is inside the next one; at 25 a close of 101.8 is beyond the last one's high
    expect(at(SIGNAL_MAP.crt.compute(ctx(b), { htf: 4, depth: 0, mode: 1 }))).toEqual([[25, 1]]);
    // the sweep style does not fire: it closed outside
    expect(at(SIGNAL_MAP.crt.compute(ctx(b), { htf: 4, depth: 0, mode: 0 }))).toEqual([]);
    // a whole week of flat candles, then Monday runs above last week's high and closes back inside
    const w = bars(t0, [...flat(168), [100, 102, 99.9, 100.2]]);
    expect(at(SIGNAL_MAP.crt.compute(ctx(w), { htf: 168, depth: 0 }))).toEqual([[168, -1]]);
    // the New York clock moves the candle edges, so the same bars give different candles
    const ny = SIGNAL_MAP.crt.compute(ctx(b), { htf: 4, depth: 0, ny: 1, mode: 1 });
    expect(at(ny).length).toBeLessThanOrEqual(1);
  });

  it('the London breakout and the New York reversal of London', () => {
    const day = Date.UTC(2026, 0, 6);
    const rows = [...flat(6), [100, 100.3, 99.8, 100.1], [100.1, 101.5, 100, 101.2]];
    const b = bars(day - 20 * HOUR, [...flat(20), ...rows]);
    expect(at(SIGNAL_MAP.judas.compute(ctx(b), { depth: 0, mode: 1 }))).toEqual([[27, 1]]);
    // winter: London 02–07 New York is 07–12 UTC; New York 08–11 is 13–16 UTC
    const nr = flat(24);
    nr[14] = [100, 101.2, 99.9, 100.1];
    const nb = bars(day, nr);
    expect(at(SIGNAL_MAP.nyrev.compute(ctx(nb), { mode: 0 }))).toEqual([[14, -1]]);
    nr[14] = [100, 101.2, 99.9, 101];
    expect(at(SIGNAL_MAP.nyrev.compute(ctx(bars(day, nr)), { mode: 1 }))).toEqual([[14, 1]]);
  });

  it('order blocks: the retest of the last down candle before a displacement is bought; a failed one is a breaker', () => {
    const rows = [...flat(30), [100, 100.2, 99.4, 99.6], [99.6, 104, 99.6, 103.8], [103.8, 104.2, 103, 103.5], [103.5, 103.6, 100, 100.4]];
    const b = bars(t0, rows);
    // candle 31 is a displacement (a 4.2 body, ATR ≈ 1) that closes above the 12-hour high; candle 30 is its order block (99.4–100.2)
    expect(at(SIGNAL_MAP.ob.compute(ctx(b), { k: 1, age: 24 }))).toEqual([[33, 1]]);
    // the order block fails (a close below 99.4), then price comes back up into it: sold
    const br = bars(t0, [...rows.slice(0, 33), [103.5, 103.6, 99, 99.1], [99.1, 99.8, 98.9, 99.5]]);
    expect(at(SIGNAL_MAP.breaker.compute(ctx(br), { k: 1, age: 24 }))).toEqual([[34, -1]]);
  });

  it('an inverted fair value gap is traded the other way on its retest', () => {
    const rows = [...flat(30), [100, 101, 99.8, 100.9], [101, 104, 101, 103.8], [103.8, 105, 103, 104.5], [104.5, 104.6, 99.5, 99.8], [99.8, 101.5, 99.6, 100.2]];
    const b = bars(t0, rows);
    // the gap 101–103 (third candle 32) is closed through at 33, then retested from below at 34
    expect(at(SIGNAL_MAP.ifvg.compute(ctx(b), { k: 0.3, age: 12 }))).toEqual([[34, -1]]);
  });

  it('the optimal trade entry buys the 62–79 % pullback of a fresh leg', () => {
    const rows = [...flat(30), [100, 103, 100, 102.8], [102.8, 106, 102.7, 105.8], [105.8, 105.9, 102, 102.4]];
    const b = bars(t0, rows);
    // the leg runs 99.5 → 106 (6.5); 62 % back is 101.97, 79 % back is 100.87: a low of 102 does not reach, so nothing yet
    expect(at(SIGNAL_MAP.ote.compute(ctx(b), { lookback: 24, k: 2 }))).toEqual([]);
    const b2 = bars(t0, [...rows.slice(0, 32), [105.8, 105.9, 101.5, 101.9]]);
    expect(at(SIGNAL_MAP.ote.compute(ctx(b2), { lookback: 24, k: 2 }))).toEqual([[32, 1]]);
  });

  it('equal highs swept, and SMT divergence against bitcoin', () => {
    const rows = flat(40);
    rows[10] = [100, 102, 99.8, 100];
    rows[20] = [100, 102.1, 99.8, 100];
    rows[30] = [100, 102.6, 99.9, 101.5];
    const b = bars(t0, rows);
    expect(at(SIGNAL_MAP.eqhl.compute(ctx(b), { lookback: 24, tol: 0.25 }))).toEqual([[30, -1]]);
    const coin = bars(t0, [...flat(30), [100, 100, 98, 98.5]]);
    const m = { coin: 'ETH', tfH: 1, bars: coin, funding: null, bench: Float64Array.from([...Array(30).fill(100), 100.2]) };
    expect(at(SIGNAL_MAP.smt.compute(ctxOf(m as never), { lookback: 24 }))).toEqual([[30, 1]]);
  });

  it('inside bars, engulfing, pin bars, narrow ranges, round numbers and the Wyckoff spring', () => {
    const ib = bars(t0, [...flat(10), [100, 102, 98, 100], [100, 101, 99, 100.5], [100.5, 103, 100, 102.5]]);
    expect(at(SIGNAL_MAP.insidebar.compute(ctx(ib), { n: 1 }))).toEqual([[12, 1]]);
    const en = bars(t0, [...flat(30), [100, 100.1, 98.5, 98.8], [98.6, 100.6, 98.4, 100.5]]);
    expect(at(SIGNAL_MAP.engulf.compute(ctx(en), { lookback: 24 }))).toEqual([[31, 1]]);
    const pin = bars(t0, [...flat(30), [100, 100.2, 97, 100.1]]);
    expect(at(SIGNAL_MAP.pinbar.compute(ctx(pin), { r: 2, lookback: 24 }))).toEqual([[30, 1]]);
    const nrb = bars(t0, [[100, 102, 98, 100], [100, 102, 98, 100], [100, 102, 98, 100], [100, 102, 98, 100], [100, 102, 98, 100], [100, 102, 98, 100], [100, 100.3, 99.8, 100], [100, 101, 99.5, 100.8]]);
    expect(at(SIGNAL_MAP.nr.compute(ctx(nrb), { n: 7 }))).toEqual([[7, 1]]);
    // bitcoin near 60,000: round steps of 500 (5 in the third digit)
    const rd = bars(t0, [[59_800, 60_100, 59_700, 59_900]]);
    expect(at(SIGNAL_MAP.round.compute(ctx(rd), { m: 5 }))).toEqual([[0, -1]]);
    const sp = bars(t0, [...flat(30), [100, 100.2, 99, 100.1]]);
    expect(at(SIGNAL_MAP.spring.compute(ctx(sp), { lookback: 24, w: 4 }))).toEqual([[30, 1]]);
  });

  it('kill zone in Asia, the macros, and the bias from the last candle', () => {
    const t = Date.UTC(2026, 0, 15, 0);
    const b = bars(t, flat(48));
    const asia = FILTER_MAP.killzone.compute(ctx(b), { z: 4 });
    // 20:00–24:00 New York is 01:00–05:00 UTC in winter
    expect([...asia.long].map((x, i) => (x ? i : -1)).filter((i) => i >= 0 && i < 24)).toEqual([1, 2, 3, 4]);
    const mac = FILTER_MAP.macro.compute(ctx(b), { set: 1 });
    // hourly candles that overlap 08:50–09:10, 09:50–10:10, 10:50–11:10 New York: 13:00 to 16:00 UTC
    expect([...mac.long].map((x, i) => (x ? i : -1)).filter((i) => i >= 0 && i < 24)).toEqual([13, 14, 15, 16]);
    // yesterday green: longs only today
    const days = bars(t, [...Array.from({ length: 24 }, (_, i) => [100 + i * 0.1, 100.2 + i * 0.1, 99.9 + i * 0.1, 100.1 + i * 0.1]), ...flat(5, 102)]);
    const by = FILTER_MAP.bias.compute(ctx(days), { anchor: 3 });
    expect([by.long[25], by.short[25], by.long[10]]).toEqual([1, 0, 0]);
  });

  it('every new block is in the bot builder, describes itself, cites its sources, and runs fast', () => {
    const ids = ['ob', 'breaker', 'ifvg', 'ote', 'eqhl', 'nyrev', 'smt', 'insidebar', 'engulf', 'pinbar', 'nr', 'round', 'spring'];
    for (const id of ids) {
      const sig = SIGNAL_MAP[id];
      expect(STRATEGIES.some((s) => s.signal === id)).toBe(true);
      expect(sig.papers.every((p) => PAPERS[p])).toBe(true);
      for (const [k, vs] of Object.entries(sig.grid)) expect(sig.describe({ ...Object.fromEntries(Object.entries(sig.grid).map(([a, v]) => [a, v[0]])), [k]: vs[vs.length - 1] }).length).toBeGreaterThan(20);
    }
    for (const id of ['ob', 'breaker', 'ifvg', 'ote', 'eqhl', 'nyrev', 'smt']) expect(SIGNAL_MAP[id].rationale).toMatch(/not a peer-reviewed one/);
    expect(SIGNAL_MAP.spring.rationale).toMatch(/not a peer-reviewed one/);
    expect(FILTER_MAP.macro.papers.every((p) => PAPERS[p])).toBe(true);
    // two years of 15-minute candles: every new rule, every setting, in well under a few seconds
    let s = 11;
    let p = 100;
    const n = 70_000;
    const walk = Array.from({ length: n }, (_, i) => {
      s = (s * 16807) % 2147483647;
      const o = p;
      p *= 1 + (s / 2147483647 - 0.5) * 0.006;
      return { time: t0 + i * 900_000, open: o, high: Math.max(o, p) * 1.001, low: Math.min(o, p) * 0.999, close: p, volume: 100 };
    });
    const c = ctxOf({ coin: 'ETH', tfH: 0.25, bars: walk, funding: null, bench: Float64Array.from(walk, (x) => x.close * 1.01) } as never);
    const started = performance.now();
    for (const id of [...ids, 'crt', 'judas']) {
      const sig = SIGNAL_MAP[id];
      for (const pr of Object.entries(sig.grid).reduce<Record<string, number>[]>((acc, [k, vs]) => acc.flatMap((x) => vs.map((v) => ({ ...x, [k]: v }))), [{}])) {
        const out = sig.compute(c, pr);
        expect(out.length).toBe(n);
      }
    }
    expect(performance.now() - started).toBeLessThan(8000);
  });
});

describe('Smart Money Concepts and Wyckoff', () => {
  const t0 = Date.UTC(2026, 0, 5);
  /** volumes that vary a little (a flat volume has no spread to measure a surge against), with a surge where asked */
  const vol = (b: B[], surge: number[] = []) => b.map((x, i) => ({ ...x, volume: surge.includes(i) ? 2000 : 100 + (i % 5) * 7 }));
  it('market structure: a break down, a change of character up, then a break of structure up', () => {
    const rows = [
      ...flat(10),
      [100, 100.2, 99, 99.2],
      [99.2, 99.8, 99.1, 99.6],
      [99.6, 100, 99.3, 99.8],
      [99.8, 99.9, 98.5, 98.6],
      [98.6, 99.5, 98.4, 99.4],
      [99.4, 100.4, 99.2, 100.2],
      [100.2, 100.3, 99.6, 99.8],
      [99.8, 100.1, 99.5, 99.7],
      [99.7, 101, 99.6, 100.9],
      [100.9, 101.2, 100.5, 100.7],
      [100.7, 100.9, 100.2, 100.4],
      [100.4, 100.8, 100.1, 100.6],
      [100.6, 101.8, 100.5, 101.6],
    ];
    const b = bars(t0, rows);
    expect(at(SIGNAL_MAP.choch.compute(ctx(b), { k: 2 }))).toEqual([[18, 1]]);
    expect(at(SIGNAL_MAP.bos.compute(ctx(b), { k: 2 }))).toEqual([[22, 1]]);
    const f = FILTER_MAP.structure.compute(ctx(b), { k: 2 });
    expect([f.long[15], f.short[15], f.long[20], f.short[20]]).toEqual([0, 1, 1, 0]);
  });

  it('a demand zone: the first return to the base under a strong move is bought', () => {
    const rows = flat(30);
    rows[28] = [100, 100.2, 99.9, 100.1];
    rows[29] = [100.1, 100.2, 99.95, 100.1];
    const b = bars(t0, [...rows, [100.1, 102.5, 100, 102.4], [102.4, 102.6, 101.5, 101.8], [101.8, 101.9, 100.1, 100.5]]);
    expect(at(SIGNAL_MAP.sdzone.compute(ctx(b), { k: 1.5, age: 48 }))).toEqual([[32, 1]]);
  });

  it('Wyckoff: a sign of strength out of a tight range, its last point of support, a selling climax, stopping volume', () => {
    const sos = vol(bars(t0, [...flat(60), [100, 102, 99.9, 101.8], [101.8, 102, 101.2, 101.5], [101.5, 101.6, 100.6, 100.9]]), [60]);
    expect(at(SIGNAL_MAP.wysos.compute(ctx(sos), { lookback: 48, w: 5, mode: 0 }))).toEqual([[60, 1]]);
    expect(at(SIGNAL_MAP.wysos.compute(ctx(sos), { lookback: 48, w: 5, mode: 1 }))).toEqual([[62, 1]]);
    const sc = vol(bars(t0, [...flat(80), [100, 100.2, 97.5, 97.8], [97.8, 99, 97.6, 98.8], [98.8, 100.6, 98.7, 100.5]]), [80]);
    expect(at(SIGNAL_MAP.climax.compute(ctx(sc), { lookback: 72, v: 2 }))).toEqual([[82, 1]]);
    const ef = vol(bars(t0, [...flat(60), [99.8, 99.9, 99.2, 99.7]]), [60]);
    expect(at(SIGNAL_MAP.effort.compute(ctx(ef), { lookback: 24, v: 1.5 }))).toEqual([[60, 1]]);
    // the same narrow candle on ordinary volume is nothing
    expect(at(SIGNAL_MAP.effort.compute(ctx(vol(bars(t0, [...flat(60), [99.8, 99.9, 99.2, 99.7]]))), { lookback: 24, v: 1.5 }))).toEqual([]);
  });

  it('every new block is in the bot builder, cites its sources, says it is a practitioner method, and runs fast', () => {
    const ids = ['bos', 'choch', 'idm', 'sdzone', 'wysos', 'climax', 'effort'];
    for (const id of ids) {
      const sig = SIGNAL_MAP[id];
      expect(STRATEGIES.some((s) => s.signal === id)).toBe(true);
      expect(sig.papers.every((p) => PAPERS[p])).toBe(true);
      expect(sig.rationale).toMatch(/not a peer-reviewed one/);
      for (const [k, vs] of Object.entries(sig.grid)) expect(sig.describe({ ...Object.fromEntries(Object.entries(sig.grid).map(([a, v]) => [a, v[0]])), [k]: vs[vs.length - 1] }).length).toBeGreaterThan(20);
    }
    expect(FILTER_MAP.structure.papers.every((p) => PAPERS[p])).toBe(true);
    expect(MODELS.some((m) => (typeof m.filter === 'function' ? m.filter({ L: 24 } as never).id : m.filter.id) === 'structure')).toBe(true);
    // two years of 15-minute candles, every setting
    let s = 17;
    let p = 100;
    const n = 70_000;
    const walk = Array.from({ length: n }, (_, i) => {
      s = (s * 16807) % 2147483647;
      const o = p;
      p *= 1 + (s / 2147483647 - 0.5) * 0.006;
      return { time: t0 + i * 900_000, open: o, high: Math.max(o, p) * 1.001, low: Math.min(o, p) * 0.999, close: p, volume: 100 + (s % 97) };
    });
    const c = ctxOf({ coin: 'ETH', tfH: 0.25, bars: walk, funding: null } as never);
    const started = performance.now();
    let fired = 0;
    for (const id of ids) {
      const sig = SIGNAL_MAP[id];
      for (const pr of Object.entries(sig.grid).reduce<Record<string, number>[]>((acc, [k, vs]) => acc.flatMap((x) => vs.map((v) => ({ ...x, [k]: v }))), [{}])) {
        const out = sig.compute(c, pr);
        expect(out.length).toBe(n);
        fired += out.some((x) => x !== 0) ? 1 : 0;
      }
    }
    expect(performance.now() - started).toBeLessThan(8000);
    expect(fired).toBeGreaterThan(10);
  });
});

describe('the strategy library keeps its memory in bounds', () => {
  it('kept series stay under the budget, the least recently used going first, and are worked out again when needed', async () => {
    const { setCacheCap, cacheUse, releaseCtx } = await import('./library');
    setCacheCap(2_000_000);
    try {
      const t0 = Date.UTC(2026, 0, 5);
      const b = bars(t0, Array.from({ length: 20_000 }, (_, i) => [100 + Math.sin(i / 50), 101 + Math.sin(i / 50), 99 + Math.sin(i / 50), 100 + Math.sin(i / 50)]));
      const c = ctx(b);
      const first = SIGNAL_MAP.sweep.compute(c, { lookback: 24 });
      for (const lookback of [72, 168, 24, 72, 168]) SIGNAL_MAP.sweep.compute(c, { lookback });
      for (const lookback of [24, 120, 480]) FILTER_MAP.pd.compute(c, { lookback });
      expect(cacheUse().bytes).toBeLessThanOrEqual(2_000_000);
      // the same answer after its series were let go
      expect([...SIGNAL_MAP.sweep.compute(c, { lookback: 24 })]).toEqual([...first]);
      releaseCtx(c);
      expect(c.cache.size).toBe(0);
    } finally {
      setCacheCap(0);
    }
  });
});

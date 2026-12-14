// The second-level order-flow rules: read straight from who was aggressive in each 10-second
// candle — absorption, stop sweeps, delta divergence — and run only on those candles.
import { describe, expect, it } from 'vitest';
import { ctxOf, SIGNAL_MAP, type Market } from './library';
import { PAPERS } from './papers';
import { STRATEGIES, STYLE_MAP } from './flow';
import { rngOf } from './ml';
import type { Bar } from './series';

const S = 10_000;
const TFH = S / 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

/** quiet 10-second candles: small random moves, steady volume, half of it buying */
function tape(n: number, seed = 1): Bar[] {
  const r = rngOf(seed);
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p *= 1 + (r() - 0.5) * 0.0004;
    return { time: T0 + i * S, open: o, high: Math.max(o, p) * 1.00005, low: Math.min(o, p) * 0.99995, close: p, volume: 10, buyVol: 4 + r() * 2 };
  });
}
const mk = (bars: Bar[]): Market => ({ coin: 'ETH', tfH: TFH, bars, funding: null });
const fire = (id: string, bars: Bar[], p: Record<string, number>) => SIGNAL_MAP[id].compute(ctxOf(mk(bars)), p);

describe('order-flow rules on 10-second candles', () => {
  it('absorption: three minutes of heavy selling that does not move price is a buy', () => {
    const b = tape(1200);
    const i0 = 1000;
    const p0 = b[i0 - 1].close;
    for (let i = i0; i < i0 + 18; i++) b[i] = { ...b[i], open: p0, high: p0 * 1.0001, low: p0 * 0.9999, close: p0, volume: 60, buyVol: 6 };
    const out = fire('absorb', b, { m: 3, th: 0.3, k: 1.5 });
    const hits = [...out.keys()].filter((i) => out[i] !== 0);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((i) => i >= i0 && i < i0 + 18)).toBe(true);
    expect(out[hits[0]]).toBe(1);
    // the mirror: heavy buying that cannot lift price is a sell
    const m = b.map((x) => ({ ...x, buyVol: x.volume - (x.buyVol ?? 0) }));
    const o2 = fire('absorb', m, { m: 3, th: 0.3, k: 1.5 });
    expect(o2[hits[0]]).toBe(-1);
  });

  it('stop sweep: a burst of buying through the high that closes back inside is a sell', () => {
    const b = tape(1200, 2);
    const j = 1000;
    let hi = -Infinity;
    for (let k = j - 90; k < j; k++) hi = Math.max(hi, b[k].high);
    b[j] = { ...b[j], open: b[j - 1].close, high: hi * 1.001, low: Math.min(b[j - 1].close, hi * 0.9995), close: hi * 0.9995, volume: 80, buyVol: 70 };
    const out = fire('fsweep', b, { m: 15, k: 2 });
    expect(out[j]).toBe(-1);
    // the same poke on ordinary volume is not a sweep
    b[j] = { ...b[j], volume: 10, buyVol: 5 };
    expect(fire('fsweep', b, { m: 15, k: 2 })[j]).toBe(0);
  });

  it('delta divergence: a new high made while the buyers fade is a sell', () => {
    const b = tape(800, 3);
    const i = 700;
    for (let k = i - 30; k < i; k++) b[k] = { ...b[k], open: 100, high: 100.1, low: 99.9, close: 100, volume: 10, buyVol: k < i - 20 ? 10 : 0 };
    b[i] = { ...b[i], open: 100, high: 100.2, low: 99.95, close: 100.1, volume: 10, buyVol: 5 };
    const out = fire('ddiv', b, { m: 5, th: 0.1 });
    expect(out[i]).toBe(-1);
  });

  it('without who-was-aggressive (candles from an exchange) they never fire', () => {
    const b = tape(1200).map(({ buyVol: _, ...x }) => x);
    for (const id of ['absorb', 'fsweep', 'ddiv']) {
      const g = SIGNAL_MAP[id].grid;
      const p = Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v[0]]));
      expect(fire(id, b, p).every((x) => x === 0), id).toBe(true);
    }
  });

  it('each is a listed strategy with its research, at the 10-second pace only', () => {
    for (const id of ['absorb', 'fsweep', 'ddiv']) {
      const sig = SIGNAL_MAP[id];
      expect(sig.needsFlow).toBe(true);
      expect(sig.papers.every((p) => PAPERS[p])).toBe(true);
      expect(STRATEGIES.find((s) => s.signal === id)?.suits).toEqual(['flow10']);
    }
    expect(STYLE_MAP.flow10).toMatchObject({ timeframe: '10s', farmOnly: true });
  });

});

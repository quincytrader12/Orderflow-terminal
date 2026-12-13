import { describe, expect, it } from 'vitest';
import { CAL, calibrate, keepSample } from './calibrate.mjs';
import { Runner } from './runner.mjs';
import { TickState } from './state.mjs';
import { TRADE } from './tape.mjs';

const many = (n, x) => Array.from({ length: n }, (_, i) => x + (i % 3) * 0.01);

describe('the tests checked against real fills', () => {
  it('nothing moves until there are enough fills', () => {
    const c = calibrate({ base: 0.5, live: { slips: many(5, 3), tried: 5, filled: 1 }, paper: { slips: many(5, 0.5), tried: 5, filled: 4 } });
    expect(c).toMatchObject({ slipBps: 0.5, queueX: 1, ready: { slip: false, queue: false } });
  });
  it('live entries that drift more than paper raise the assumed slippage by the gap', () => {
    const c = calibrate({ base: 0.5, live: { slips: many(30, 2.5) }, paper: { slips: many(30, 1) } });
    expect(c.ready.slip).toBe(true);
    expect(c.slipGap).toBeCloseTo(1.5, 1);
    expect(c.slipBps).toBeCloseTo(2, 1);
    // live better than paper: the assumption is never lowered below what you set
    expect(calibrate({ base: 0.5, live: { slips: many(30, 0) }, paper: { slips: many(30, 1) } }).slipBps).toBe(0.5);
    // and never past the cap
    expect(calibrate({ base: 0.5, live: { slips: many(30, 40) }, paper: { slips: many(30, 0) } }).slipBps).toBe(CAL.slipMax);
  });
  it('resting orders filling less often live than on paper scale up the queue ahead', () => {
    const c = calibrate({ base: 0.5, live: { tried: 40, filled: 10 }, paper: { tried: 100, filled: 50 } });
    expect(c.ready.queue).toBe(true);
    expect(c.queueX).toBe(2);
    expect(calibrate({ base: 0.5, live: { tried: 40, filled: 0 }, paper: { tried: 100, filled: 50 } }).queueX).toBe(CAL.queueMax);
    expect(calibrate({ base: 0.5, live: { tried: 40, filled: 30 }, paper: { tried: 100, filled: 50 } }).queueX).toBe(1);
  });
  it('keeps only the newest samples', () => {
    const a = [];
    for (let i = 0; i < CAL.keep + 50; i++) keepSample(a, i);
    expect(a.length).toBe(CAL.keep);
    expect(a[0]).toBe(50);
    keepSample(a, NaN);
    expect(a.length).toBe(CAL.keep);
  });
  it('the simulator waits behind a longer queue when the calibration says so', () => {
    const run = (queueX) => {
      const s = new TickState();
      const r = new Runner({ fam: 'qimb', coin: 'ETH', p: { th: 0.2, deep: 0, mic: 0, tp: 3, sl: 3, hold: 30, cool: 0, maxSpread: 5, maker: 1, tpMaker: 0, ttl: 10, flip: 0, bias: 'none' }, costs: { latMs: 0, queueX } });
      s.onBook(0, 100, 100.01, 9, 1);
      r.step(s, 0, { kind: 0 });
      s.onBook(10, 100, 100.01, 9, 1);
      r.step(s, 10, { kind: 0 });
      // 12 sold into our bid at 100: enough to clear 9 ahead, not 18
      s.onTrade(20, 100, 12, -1);
      r.step(s, 20, { kind: TRADE, a: 100, b: 12, c: -1 });
      return r.state;
    };
    expect(run(1)).toBe('in');
    expect(run(2)).toBe('flat');
  });
  it('paper taken entries record their drift from the trigger price, as live ones do', () => {
    const s = new TickState();
    const r = new Runner({ fam: 'qimb', coin: 'ETH', p: { th: 0.2, deep: 0, mic: 0, tp: 30, sl: 30, hold: 30, cool: 0, maxSpread: 5, maker: 0, tpMaker: 0, ttl: 2, flip: 0, bias: 'none' }, costs: { latMs: 100, slipBps: 0.5 } });
    s.onBook(0, 100, 100.01, 9, 1);
    r.step(s, 0, { kind: 0 });
    s.onBook(200, 100.01, 100.02, 9, 1);
    r.step(s, 200, { kind: 0 });
    expect(r.state).toBe('in');
    expect(r.pos.slip).toBeCloseTo(((100.02 * 1.00005 - 100.01) / 100.01) * 1e4, 4);
  });
});

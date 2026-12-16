import { describe, it, expect } from 'vitest';
import { BotSim } from './sim.mjs';

const MIN = 60_000;
const T0 = Date.UTC(2026, 5, 1);
const COSTS = { slipBps: 0, takerBps: 0, makerBps: 0, thrBps: 0 };

/** a long from 100, stop 99 (1 R = 1), target 110 (10 R): it runs to +8 R, then falls back through the stop */
function runAndReverse(sim) {
  sim.place({ dir: 1, type: 'market', entry: 100, stop: 99, target: 110, hold: 600, ttl: T0 + 10 * MIN, be: 0, lk: sim.lk, lkAt: 2, mo: sim.mo }, T0);
  let t = T0;
  const bar = (o, h, l, c) => sim.bar((t += MIN), o, h, l, c);
  bar(100, 100.2, 99.9, 100.1);
  const path = [];
  for (let k = 1; k <= 16; k++) path.push(100 + k * 0.5); // up to 108 (+8 R)
  for (let k = 1; k <= 20; k++) path.push(108 - k * 0.5); // back down to 98
  let prev = 100.1;
  for (const c of path) {
    bar(prev, Math.max(prev, c) + 0.05, Math.min(prev, c) - 0.05, c);
    prev = c;
    if (sim.state === 'flat') break;
  }
  return sim.trades.at(-1);
}

describe('position management', () => {
  it('without it, a trade at +8 R rides all the way back to its stop', () => {
    const s = new BotSim({ costs: COSTS });
    const tr = runAndReverse(s);
    expect(tr.why).toBe('stop');
    expect(tr.r).toBeCloseTo(-1, 1);
    expect(tr.peak).toBeGreaterThanOrEqual(8);
  });

  it('the profit lock keeps most of the run', () => {
    const s = new BotSim({ costs: COSTS });
    s.lk = 0.3;
    const tr = runAndReverse(s);
    expect(tr.why).toBe('profit lock');
    expect(tr.r).toBeGreaterThan(5);
  });

  it('the momentum exit gets out when the move turns', () => {
    const s = new BotSim({ costs: COSTS });
    s.mo = 10;
    const tr = runAndReverse(s);
    expect(tr.why).toBe('momentum');
    expect(tr.r).toBeGreaterThan(4);
  });
});

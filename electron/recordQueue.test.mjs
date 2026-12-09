// Live trades meet a busy database: held a moment and written in order, never lost to "locked".
import { describe, expect, it } from 'vitest';
import { makeRecordQueue } from './recordQueue.mjs';

const busy = () => {
  throw new Error('database is locked');
};

describe('recording trades while the database is busy', () => {
  it('writes at once when the database is free', () => {
    const got = [];
    const q = makeRecordQueue((v, s, r) => (got.push([v, s, r.length]), r.length), { schedule: () => null });
    expect(q.add('hl', 'BTC', [{ t: 1 }, { t: 2 }])).toBe(2);
    expect(got).toEqual([['hl', 'BTC', 2]]);
    expect(q.held).toBe(0);
  });

  it('holds batches while it is busy, then writes them in order — nothing jumps the queue', () => {
    const got = [];
    let locked = true;
    const logs = [];
    let fire = null;
    const q = makeRecordQueue((v, s, r) => (locked ? busy() : (got.push(`${s}:${r[0].t}`), r.length)), { schedule: (f) => ((fire = f), {}), log: (_l, m) => logs.push(m) });
    expect(q.add('hl', 'BTC', [{ t: 1 }])).toBe(1);
    q.add('hl', 'ETH', [{ t: 2 }]);
    expect(q.held).toBe(2);
    expect(got).toEqual([]);
    expect(logs[0]).toMatch(/busy — new trades are held/);
    // still busy at the retry: kept
    fire();
    expect(q.held).toBe(2);
    locked = false;
    // free again, but older ones wait: the new batch goes behind them
    q.add('hl', 'SOL', [{ t: 3 }]);
    expect(got).toEqual([]);
    fire();
    expect(got).toEqual(['BTC:1', 'ETH:2', 'SOL:3']);
    expect(q.held).toBe(0);
    expect(logs.at(-1)).toMatch(/trades held meanwhile are written/);
  });

  it('past the limit the oldest held trades are let go (said once it catches up)', () => {
    let locked = true;
    const logs = [];
    let fire = null;
    const q = makeRecordQueue((_v, _s, r) => (locked ? busy() : r.length), { max: 5, schedule: (f) => ((fire = f), {}), log: (_l, m) => logs.push(m) });
    for (let i = 0; i < 4; i++) q.add('hl', 'BTC', [{ t: i }, { t: i }]);
    expect(q.held).toBeLessThanOrEqual(5);
    locked = false;
    fire();
    expect(logs.at(-1)).toMatch(/4 of the oldest had to be let go/);
  });

  it('other errors are not held: they are thrown as before', () => {
    const q = makeRecordQueue(() => {
      throw new Error('no such table');
    });
    expect(() => q.add('hl', 'BTC', [{ t: 1 }])).toThrow(/no such table/);
    expect(q.held).toBe(0);
  });
});

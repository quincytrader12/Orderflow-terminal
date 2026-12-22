import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedSocket } from './ws';

/** a WebSocket whose other side never answers a close, as on a dead line */
class Fake {
  static OPEN = 1;
  static made: Fake[] = [];
  readyState = 0;
  closed = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor() {
    Fake.made.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  send() {}
  close() {
    this.closed++;
  }
}

describe('ManagedSocket on a bad line', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Fake);
    Fake.made = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const start = () => {
    const states: string[] = [];
    const got: unknown[] = [];
    const s = new ManagedSocket({ url: 'wss://x', staleMs: 20_000, onMessage: (m) => got.push(m), onState: (st) => states.push(st) });
    void s.connect();
    return { s, states, got };
  };

  it('a silent connection is replaced at once, without waiting for its close', () => {
    const { s, states, got } = start();
    Fake.made[0].open();
    vi.advanceTimersByTime(27_000);
    expect(Fake.made.length).toBe(2);
    expect(Fake.made[0].closed).toBe(1);
    Fake.made[1].open();
    Fake.made[1].onmessage?.({ data: '{"a":1}' });
    // the old one's late words change nothing
    expect(Fake.made[0].onmessage).toBe(null);
    expect(got).toEqual([{ a: 1 }]);
    expect(states[states.length - 1]).toBe('open');
    s.close();
  });

  it('a connection that never opens is given up on', () => {
    const { s } = start();
    vi.advanceTimersByTime(16_500);
    expect(Fake.made.length).toBe(2);
    s.close();
    vi.advanceTimersByTime(120_000);
    expect(Fake.made.length).toBe(2);
  });

  it('opened and closed again and again: fewer than thirty tries a minute', () => {
    const { s } = start();
    for (let t = 0; t < 60_000; t += 100) {
      const w = Fake.made[Fake.made.length - 1];
      if (w.readyState === 0) {
        w.open();
        w.readyState = 3;
        w.onclose?.({ code: 1006, reason: '' });
      }
      vi.advanceTimersByTime(100);
    }
    expect(Fake.made.length).toBeLessThan(12);
    s.close();
  });
});

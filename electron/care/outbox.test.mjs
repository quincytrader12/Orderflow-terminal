import { describe, it, expect } from 'vitest';
import { Outbox } from './outbox.mjs';

describe('Telegram outbox', () => {
  it('sends in order, a gap apart, and carries on after a failure', async () => {
    let t = 0;
    const sent = [];
    const ob = new Outbox({ gapMs: 1100, now: () => t, sleep: async (ms) => void (t += ms) });
    const a = ob.send(async () => sent.push(['a', t]));
    const b = ob.send(async () => Promise.reject(new Error('Too Many Requests')));
    const c = ob.send(async () => sent.push(['c', t]));
    await a;
    await expect(b).rejects.toThrow('Too Many');
    await c;
    expect(sent).toEqual([['a', 0], ['c', 2200]]);
    expect(ob.waiting).toBe(0);
  });
});

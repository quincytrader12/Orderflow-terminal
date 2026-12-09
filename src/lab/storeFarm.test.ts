// The edge finder panel never holds half a picture: a part that arrives before the whole is not
// shown on its own (it crashed the panel with "reading '0'"), the whole is asked for again.
import { describe, expect, it } from 'vitest';
import type { FarmView } from '../desktop/bridge';
import { mergeFarm } from './store';

describe('the edge finder panel state', () => {
  it('a part before the whole waits for the whole (and asks for it)', () => {
    let asked = 0;
    const got = mergeFarm(null, { running: true, note: 'Loading 1m history…' } as Partial<FarmView>, () => asked++);
    expect(got.farm).toBeNull();
    expect(asked).toBe(1);
  });

  it('a whole picture is taken as it is, and parts merge onto it', () => {
    let asked = 0;
    const whole = { running: true, top: [], tops: [], note: '' } as unknown as FarmView;
    const a = mergeFarm(null, whole, () => asked++);
    expect(a.farm).toBe(whole);
    const b = mergeFarm(a.farm, { note: 'x' } as Partial<FarmView>, () => asked++);
    expect(b.farm).toMatchObject({ note: 'x', top: [] });
    expect(b.farm?.top).toBe(whole.top);
    expect(asked).toBe(0);
  });
});

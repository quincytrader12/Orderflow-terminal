import { describe, it, expect } from 'vitest';
import { govern, split, GOV } from './memGov.mjs';

describe('memory governor', () => {
  it('gives way in order: the HFT breeder first, then the Forge gently, then the Forge paused', () => {
    const a = govern({ free: 2e9 });
    expect([a.hft, a.forge]).toEqual(['run', 'run']);
    const b = govern({ free: 400e6 });
    expect([b.hft, b.forge, b.level]).toEqual(['gentle', 'run', 'snug']);
    const c = govern({ free: 200e6 });
    expect([c.hft, c.forge, c.level]).toEqual(['gentle', 'gentle', 'tight']);
    const d = govern({ free: 120e6 });
    expect([d.forge, d.level]).toEqual(['pause', 'critical']);
  });

  it('steps back up only after memory stays clear for a while, one step at a time', () => {
    let st = govern({ free: 120e6 }, {}, 0).st;
    let r = govern({ free: 3e9 }, st, 1000);
    expect(r.level).toBe('critical');
    st = r.st;
    r = govern({ free: 3e9 }, st, 1000 + GOV.resumeMs);
    expect(r.level).toBe('tight');
    st = r.st;
    // a dip resets the clock
    r = govern({ free: GOV.forgeSlow + 100e6 }, st, 2000 + GOV.resumeMs);
    expect(r.level).toBe('tight');
    expect(r.st.clearSince).toBe(null);
  });

  it('splits the app: core is the main process less the breeders it carries', () => {
    const p = split({ mainRss: 900e6, renderers: 300e6, gpu: 100e6, heaps: { hft: 200e6, forge: 150e6 } });
    expect(p.find((x) => x.id === 'core').bytes).toBe(550e6);
    expect(p.find((x) => x.id === 'windows').bytes).toBe(400e6);
  });
});

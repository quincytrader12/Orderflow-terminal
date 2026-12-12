import { describe, expect, it } from 'vitest';
import { BRIGHTNESS, FILTERS, lightingCss, THEME_IDS, THEMES } from './theme';

describe('Swarm themes', () => {
  it('every theme carries a full swarm look: core lights, metal, ten distinct gauge colours', () => {
    expect(THEME_IDS).toEqual(expect.arrayContaining(['void', 'solana', 'gold', 'arctic', 'crimson', 'synthwave']));
    for (const id of THEME_IDS) {
      const s = THEMES[id].swarm;
      for (const c of [s.a, s.b, s.metal, s.up]) expect(c).toMatch(/^#[0-9a-f]{6}$/i);
      expect(s.gauges).toHaveLength(10);
      expect(new Set(s.gauges.map((g) => g.toLowerCase())).size).toBe(10);
      for (const g of s.gauges) expect(g).toMatch(/^#[0-9a-f]{6}$/i);
      expect(Object.keys(s.chrome)).toEqual(['--chrome-1', '--chrome-2', '--chrome-3', '--chrome-4', '--chrome-5', '--chrome-glow', '--chrome-halo', '--chrome-text']);
    }
  });
});

describe('lighting for the whole terminal', () => {
  it('each mode is a CSS filter with a name and what it is for; brightness adds on top, within its range', () => {
    expect(FILTERS.length).toBeGreaterThanOrEqual(12);
    for (const f of FILTERS) expect(f.name && f.hint && f.css).toBeTruthy();
    expect(new Set(FILTERS.map((f) => f.id)).size).toBe(FILTERS.length);
    expect(lightingCss('none')).toBe('none');
    expect(lightingCss('none', 100)).toBe('none');
    expect(lightingCss('none', 85)).toBe('brightness(0.85)');
    expect(lightingCss('night', 120)).toBe('brightness(0.72) contrast(1.06) saturate(0.9) brightness(1.20)');
    expect(lightingCss('none', 5)).toBe(`brightness(${(BRIGHTNESS.min / 100).toFixed(2)})`);
    expect(lightingCss('none', 999)).toBe(`brightness(${(BRIGHTNESS.max / 100).toFixed(2)})`);
    expect(lightingCss('nope' as never, 100)).toBe('none');
  });
});

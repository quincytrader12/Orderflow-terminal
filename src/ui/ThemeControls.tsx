import { useEffect, useRef, useState } from 'react';
import { useSettings } from '../store/settings';
import { Select } from './controls';
import { BRIGHTNESS, FILTERS, GLASS_LEVELS, lightingCss, THEME_IDS, THEMES } from './theme';

/** Row of glass swatches for switching theme from the top bar. */
export function ThemeSwatches() {
  const theme = useSettings((s) => s.theme);
  const set = useSettings((s) => s.set);
  return (
    <div className="swatches" role="radiogroup" aria-label="Theme">
      {THEME_IDS.map((id) => (
        <button
          key={id}
          role="radio"
          aria-checked={theme === id}
          aria-label={THEMES[id].name}
          title={THEMES[id].name}
          className={`swatch ${theme === id ? 'on' : ''}`}
          style={{ background: THEMES[id].swatch }}
          onClick={() => set({ theme: id })}
        />
      ))}
    </div>
  );
}

export function FilterSelect() {
  const filter = useSettings((s) => s.filter);
  const set = useSettings((s) => s.set);
  return <Select value={filter} options={FILTERS.map((f) => ({ value: f.id, label: `◐ ${f.name}` }))} onChange={(filter) => set({ filter })} title="Display filter" />;
}

const SunIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
    <circle cx="8" cy="8" r="3.1" fill="currentColor" />
    <g stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <path d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M3.2 12.8l1.1-1.1M11.7 4.3l1.1-1.1" />
    </g>
  </svg>
);

function BrightnessControl() {
  const brightness = useSettings((s) => s.brightness ?? 100);
  const set = useSettings((s) => s.set);
  return (
    <div className="light-bright">
      <div className="light-bright-row">
        <input
          type="range"
          min={BRIGHTNESS.min}
          max={BRIGHTNESS.max}
          step={BRIGHTNESS.step}
          value={brightness}
          onChange={(e) => set({ brightness: Number(e.target.value) })}
          aria-label="Brightness"
          data-brightness
        />
        <b className="mono">{brightness}%</b>
      </div>
      <div className="light-presets">
        {BRIGHTNESS.presets.map((b) => (
          <button key={b} className={`light-preset${brightness === b ? ' on' : ''}`} onClick={() => set({ brightness: b })}>
            {b}%
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * The lighting button beside the theme: a small round button with a list of lighting modes for the
 * whole terminal (Daylight, Night, Low blue…) and its brightness. Works on top of any theme.
 */
export function LightingButton() {
  const filter = useSettings((s) => s.filter);
  const brightness = useSettings((s) => s.brightness ?? 100);
  const set = useSettings((s) => s.set);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [open]);
  const mode = FILTERS.find((f) => f.id === filter) ?? FILTERS[0];
  const changed = filter !== 'none' || brightness !== 100;
  return (
    <div className="light-wrap" ref={ref}>
      <button
        className={`light-btn${changed ? ' changed' : ''}${open ? ' open' : ''}`}
        onClick={() => setOpen(!open)}
        title={`Lighting: ${mode.name} · brightness ${brightness}%`}
        aria-label="Lighting and brightness"
        aria-expanded={open}
        data-lighting
      >
        <SunIcon />
      </button>
      {open && (
        <div className="light-menu" role="menu" data-lighting-menu>
          <div className="pop-title">Lighting</div>
          <div className="light-list">
            {FILTERS.map((f) => (
              <button key={f.id} role="menuitemradio" aria-checked={filter === f.id} className={`light-item${filter === f.id ? ' on' : ''}`} onClick={() => set({ filter: f.id })} data-light={f.id}>
                <span className="light-swatch" style={{ filter: lightingCss(f.id) }} aria-hidden />
                <span className="light-name">{f.name}</span>
                <span className="light-hint">{f.hint}</span>
              </button>
            ))}
          </div>
          <div className="pop-title">Brightness</div>
          <BrightnessControl />
          <div className="light-foot">
            <span>For the whole terminal, on top of any theme</span>
            <button className="light-reset" disabled={!changed} onClick={() => set({ filter: 'none', brightness: 100 })}>
              Reset
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Full appearance editor used in the settings modal. */
export function AppearanceSettings() {
  const { theme, filter, glass, set } = useSettings();
  return (
    <>
      <div className="section-title">Theme</div>
      <div className="theme-cards">
        {THEME_IDS.map((id) => (
          <button key={id} className={`theme-card ${theme === id ? 'on' : ''}`} onClick={() => set({ theme: id })}>
            <span className="theme-preview" style={{ background: THEMES[id].css['--bg-image'] }}>
              <span className="theme-glass" style={{ background: THEMES[id].css['--glass'], borderColor: THEMES[id].css['--glass-border'] }}>
                <i style={{ background: THEMES[id].pal.buy }} />
                <i style={{ background: THEMES[id].pal.sell }} />
                <i style={{ background: THEMES[id].pal.accent }} />
              </span>
            </span>
            <b>{THEMES[id].name}</b>
          </button>
        ))}
      </div>
      <div className="section-title">Lighting</div>
      <div className="chip-row">
        {FILTERS.map((f) => (
          <button key={f.id} className={`chip ${filter === f.id ? 'active' : ''}`} onClick={() => set({ filter: f.id })} title={f.hint}>
            {f.name}
          </button>
        ))}
      </div>
      <div className="section-title">Brightness</div>
      <BrightnessControl />
      <div className="section-title">Glass</div>
      <div className="chip-row">
        {GLASS_LEVELS.map((g) => (
          <button key={g.id} className={`chip ${glass === g.id ? 'active' : ''}`} onClick={() => set({ glass: g.id })}>
            {g.name}
          </button>
        ))}
      </div>
    </>
  );
}

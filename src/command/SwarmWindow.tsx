// The crypto swarm in a window of its own: the swarm view on one side (or one screen), the terminal
// with the edge finder, charts and the rest on the other — both at once. The swarm itself runs in
// the desktop process, so this window only shows it: opening or closing it never starts, stops or
// restarts anything, and only the main window sends the Telegram messages.
import { useEffect, useLayoutEffect, useState } from 'react';
import { startCryptoSwarmLink } from '../cswarm/store';
import { desktop } from '../desktop/bridge';
import { startLabLink } from '../lab/store';
import { hub } from '../market/hub';
import { ScreensMenu, TileMenu, useScreens } from '../pro/Screens';
import { useSettings } from '../store/settings';
import { applyTheme, isProTheme } from '../ui/theme';
import { CommandCenter } from './CommandCenter';

/** the pop-out id of the swarm's own window */
export const SWARM_WINDOW = 'swarmview';

let entered = false;
/**
 * This window wears the swarm's look (its theme, the swarm view) without saving that as the app's
 * choice: what is saved stays what the main window had, so the terminal opens as you left it.
 */
function enterSwarmLook() {
  if (entered) return;
  entered = true;
  const s = useSettings.getState();
  const keep = { ui: s.ui, theme: s.theme, classicTheme: s.classicTheme };
  useSettings.persist.setOptions({
    partialize: (st) => ({ ...(Object.fromEntries(Object.entries(st).filter(([, v]) => typeof v !== 'function')) as typeof st), ...keep }),
  });
  useSettings.setState({ ui: 'swarm', theme: isProTheme(s.theme) ? s.classicTheme : s.theme });
}

/** open the swarm in its own window (or bring it forward), and the terminal back here */
export async function openSwarmWindow(): Promise<boolean> {
  const id = await (desktop?.screens.popout(SWARM_WINDOW, 'Crypto Swarm', {}) ?? Promise.resolve(null));
  return id !== null && id !== undefined;
}

export function SwarmWindow() {
  useState(enterSwarmLook);
  const theme = useSettings((s) => s.theme);
  const filter = useSettings((s) => s.filter);
  const glass = useSettings((s) => s.glass);
  const brightness = useSettings((s) => s.brightness);
  useLayoutEffect(() => applyTheme(theme, filter, glass, brightness), [theme, filter, glass, brightness]);
  const [self, setSelf] = useState<number | null>(null);
  useEffect(() => {
    hub();
    // the trades are told by the main window only (one message each, however many windows are open)
    startCryptoSwarmLink({ tell: false });
    startLabLink();
    void desktop?.screens.self().then(setSelf);
    document.title = 'Crypto Swarm — Novus Ordo';
  }, []);
  const me = useScreens()?.windows.find((w) => w.id === self) ?? null;
  const full = !!me?.fullScreen;
  const tiled = me?.tiled ?? null;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'F11' || (e.key === 'Escape' && full)) {
        e.preventDefault();
        void desktop?.screens.tile?.('self', 'full');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [full]);
  const clean = full || !!tiled;
  return (
    <div className={`app popout-root swarm-window${clean ? ' clean' : ''}`}>
      {clean && <div className="popout-hot" aria-hidden />}
      <div className="popout-bar" onDoubleClick={(e) => (e.target as HTMLElement).closest('button, .scr, .tile-pop') === null && void desktop?.screens.tile?.('self', 'full')} title="Drag to move · double-click: full screen">
        <b>Crypto Swarm</b>
        <span className="muted swarm-window-note">its own window — the terminal stays open beside it</span>
        <span className="grow" />
        <TileMenu tiled={tiled} full={full} />
        <ScreensMenu only={self} />
        <button className="chip" onClick={() => void desktop?.screens.dock(SWARM_WINDOW, 'Crypto Swarm', {})} title="Back into the main window: close this one and show the swarm view there (the swarm keeps running either way)">
          ⇤ Back to the main window
        </button>
        <button className="chip win-btn" onClick={() => void desktop?.screens.minimize?.()} title="Minimise">
          —
        </button>
        <button className="chip win-btn" onClick={() => window.close()} title="Close this window (the swarm keeps running)">
          ×
        </button>
      </div>
      <div className="popout-body">
        <CommandCenter inWindow />
      </div>
    </div>
  );
}

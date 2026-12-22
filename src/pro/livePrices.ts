// The prices the bot charts follow between their full reads: one small question to the desk, a few times a
// second, shared by every chart on screen (none while no chart is, or the window is hidden).
import { useSyncExternalStore } from "react";
import { desktop } from "../desktop/bridge";

const EVERY = 250;
let prices: Record<string, number> = {};
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let asked = 0; // when the question under way went out (0: none)

function pull() {
  const get = desktop?.forge?.prices;
  if (!get || document.hidden || (asked && Date.now() - asked < 5000)) return;
  const mine = (asked = Date.now());
  void get()
    .then((p) => {
      prices = p ?? {};
      for (const l of listeners) l();
    })
    .catch(() => undefined)
    .finally(() => {
      if (asked === mine) asked = 0;
    });
}

function subscribe(l: () => void) {
  listeners.add(l);
  timer ??= setInterval(pull, EVERY);
  return () => {
    listeners.delete(l);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
      prices = {}; // not shown again as if they were fresh
    }
  };
}

/** a coin's price now; `undefined` until the desk has said one. Renders again only when it changes. */
export const useLivePrice = (coin: string | undefined) => useSyncExternalStore(subscribe, () => (coin ? prices[coin] : undefined));

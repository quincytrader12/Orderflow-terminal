// The memory governor: the HFT desk, the Bot Forge and the edge finder share the computer.
//
// Each breeder is a thread with its own memory ceiling (HFT 384 MB, Forge 320 MB, the edge finder's farm
// its own); what the governor watches is what the computer has left. While there is plenty, everything
// breeds at the pace you chose. As free memory falls it gives way in a fixed order — the least urgent
// first: the edge finder's farm pauses, then the Forge's breeder slows and then pauses, and the HFT
// breeder (which waits by itself below 350 MB) last. Trading never pauses: the feeds, the paper bots
// and every live position carry on, whatever the breeders do. Each step back up needs memory to stay
// clear of the line for a few minutes, so nothing flaps on and off.

export const GOV = {
  /** free memory at which each step is taken (bytes), and the extra needed (with time) to undo it */
  farmPause: 1100e6,
  forgeSlow: 800e6,
  forgePause: 520e6,
  resumeExtra: 300e6,
  resumeMs: 5 * 60_000,
};

export const LEVELS = ['plenty', 'tight', 'low', 'critical'];

/**
 * One decision from a sample.
 * @param s { free, total }
 * @param st the governor's own state { level, since, clearSince }
 * @param now
 * @returns { level, farm: 'run'|'pause', forge: 'run'|'gentle'|'pause', why, st }
 */
export function govern(s, st = {}, now = Date.now()) {
  const free = s.free;
  // the level the memory now calls for
  const want = free < GOV.forgePause ? 3 : free < GOV.forgeSlow ? 2 : free < GOV.farmPause ? 1 : 0;
  let level = Number.isFinite(st.level) ? st.level : 0;
  let clearSince = st.clearSince ?? null;
  if (want > level) {
    // worse: at once
    level = want;
    clearSince = null;
  } else if (want < level) {
    // better: only after free memory has stayed well clear of the line for a while
    const line = [Infinity, GOV.farmPause, GOV.forgeSlow, GOV.forgePause][level];
    if (free > line + GOV.resumeExtra) {
      clearSince ??= now;
      if (now - clearSince >= GOV.resumeMs) {
        level -= 1;
        clearSince = null;
      }
    } else clearSince = null;
  } else clearSince = null;
  const mb = Math.round(free / 1e6);
  const out = {
    level: LEVELS[level],
    farm: level >= 1 ? 'pause' : 'run',
    forge: level >= 3 ? 'pause' : level >= 2 ? 'gentle' : 'run',
    why: level === 0 ? `${mb} MB free — everything runs` : level === 1 ? `${mb} MB free — the edge finder's farm waits` : level === 2 ? `${mb} MB free — the edge finder waits, the Forge breeds gently` : `${mb} MB free — only the HFT breeder and trading run`,
    st: { level, since: level !== st.level ? now : (st.since ?? now), clearSince },
  };
  return out;
}

/** the gauge's split of the app's memory: the breeders' heaps, the windows, the rest of the app */
export function split({ mainRss = 0, renderers = 0, gpu = 0, heaps = {} } = {}) {
  const parts = [];
  let inMain = 0;
  for (const [k, v] of Object.entries(heaps)) {
    if (!(v > 0)) continue;
    inMain += v;
    parts.push({ id: k, bytes: v });
  }
  parts.unshift({ id: 'core', bytes: Math.max(0, mainRss - inMain) });
  parts.push({ id: 'windows', bytes: renderers + gpu });
  return parts;
}

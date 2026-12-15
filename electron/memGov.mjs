// The memory governor: the HFT desk and the Bot Forge share the computer — the Forge comes first.
//
// Each breeder is a thread with its own memory ceiling (Forge 448 MB, HFT 384 MB); what the governor
// watches is what the computer has left. While there is plenty, both breed at their pace. As free memory
// falls the HFT breeder gives way first — it slows, then pauses (its thread waits by itself below
// 350 MB) — and only after that the Forge's breeder slows, then pauses. Trading never pauses: the feeds,
// the paper bots and every live position carry on, whatever the breeders do. Each step back up needs
// memory to stay clear of the line for a few minutes, so nothing flaps on and off.

export const GOV = {
  /** free memory at which each step is taken (bytes), and the extra needed (with time) to undo it */
  hftSlow: 500e6,
  hftPause: 350e6,
  forgeSlow: 220e6,
  forgePause: 150e6,
  resumeExtra: 250e6,
  resumeMs: 5 * 60_000,
};

export const LEVELS = ['plenty', 'snug', 'tight', 'critical'];

/**
 * One decision from a sample.
 * @param s { free, total }
 * @param st the governor's own state { level, since, clearSince }
 * @param now
 * @returns { level, hft: 'run'|'gentle', forge: 'run'|'gentle'|'pause', why, st }
 */
export function govern(s, st = {}, now = Date.now()) {
  const free = s.free;
  const lines = [Infinity, GOV.hftSlow, GOV.forgeSlow, GOV.forgePause];
  // the level the memory now calls for
  const want = free < GOV.forgePause ? 3 : free < GOV.forgeSlow ? 2 : free < GOV.hftSlow ? 1 : 0;
  let level = Number.isFinite(st.level) ? Math.min(3, st.level) : 0;
  let clearSince = st.clearSince ?? null;
  if (want > level) {
    // worse: at once
    level = want;
    clearSince = null;
  } else if (want < level) {
    // better: only after free memory has stayed well clear of the line for a while
    if (free > lines[level] + GOV.resumeExtra) {
      clearSince ??= now;
      if (now - clearSince >= GOV.resumeMs) {
        level -= 1;
        clearSince = null;
      }
    } else clearSince = null;
  } else clearSince = null;
  const mb = Math.round(free / 1e6);
  return {
    level: LEVELS[level],
    hft: level >= 1 ? 'gentle' : 'run',
    forge: level >= 3 ? 'pause' : level >= 2 ? 'gentle' : 'run',
    why: `${mb} MB free`,
    st: { level, since: level !== st.level ? now : (st.since ?? now), clearSince },
  };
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

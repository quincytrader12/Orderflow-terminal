// Who gets the computer: the HFT desk or the edge finder (candle strategies).
//
//   hftOnly  HFT only (the default): the edge finder stays off while the HFT desk runs
//   hft      HFT first: the edge finder pauses by itself when free memory runs short, and
//            comes back once there is plenty again (never sooner than half an hour after it paused)
//   share    both run as they are; nothing pauses for the other
//
// The HFT desk's own breeder waits below 350 MB free (hftWorker.mjs): the edge finder pauses well
// before that, so the desk's breeder never has to wait for it.

export const PRIORITIES = ['hftOnly', 'hft', 'share'];
/** the HFT desk is what is earning its place: by default it has the computer to itself */
export const DEFAULT_PRIORITY = 'hftOnly';
export const PRIORITY = {
  /** the edge finder pauses below this much free memory */
  yieldBelow: 900e6,
  /** and comes back only above this, */
  resumeAbove: 1600e6,
  /** and not sooner than this after it paused */
  minPauseMs: 30 * 60_000,
};

/**
 * What to do now: 'yield' (pause the edge finder for the desk), 'resume' (start it again), or null.
 * s: { mode, deskOn, free (bytes), farmOn (running or starting), yielded (paused by this, not by you), wanted (you want it on), since (ms since it paused) }
 */
export function priorityStep(s) {
  const mode = PRIORITIES.includes(s.mode) ? s.mode : DEFAULT_PRIORITY;
  const giveBack = s.yielded && !s.farmOn && s.wanted;
  // the desk off, or sharing: an edge finder paused for the desk comes back
  if (!s.deskOn || mode === 'share') return giveBack ? 'resume' : null;
  if (s.farmOn) return mode === 'hftOnly' || s.free < PRIORITY.yieldBelow ? 'yield' : null;
  if (mode === 'hft' && giveBack && s.free > PRIORITY.resumeAbove && s.since >= PRIORITY.minPauseMs) return 'resume';
  return null;
}

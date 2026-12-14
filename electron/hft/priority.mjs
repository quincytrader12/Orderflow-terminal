// Who gets the computer: the HFT desk, the Bot Forge and the edge finder (candle strategies).
//
//   smart    share smartly (the default): everything runs while memory allows; the edge finder's farm
//            gives way first when free memory runs short and comes back once there is room again
//            (memGov.mjs slows and pauses the Forge's breeder next; trading never pauses)
//   hftOnly  HFT only: the edge finder stays off while the HFT desk runs
//   hft      HFT first: the edge finder pauses by itself when free memory runs short, and
//            comes back once there is plenty again (never sooner than half an hour after it paused)
//   share    both run as they are; nothing pauses for the other
//
// The HFT desk's own breeder waits below 350 MB free (hftWorker.mjs): the edge finder pauses well
// before that, so the desk's breeder never has to wait for it.

export const PRIORITIES = ['smart', 'hftOnly', 'hft', 'share'];
/** by default they share: what gives way is decided by the memory left, not by a switch */
export const DEFAULT_PRIORITY = 'smart';
export const PRIORITY = {
  /** the edge finder pauses below this much free memory */
  yieldBelow: 900e6,
  /** and comes back only above this, */
  resumeAbove: 1600e6,
  /** and not sooner than this after it paused */
  minPauseMs: 30 * 60_000,
  /** share smartly: the farm waits below this much free, and comes back above the second after a few minutes */
  smartYield: 1100e6,
  smartResume: 1500e6,
  smartMinPauseMs: 5 * 60_000,
};

/**
 * What to do now: 'yield' (pause the edge finder for the desk), 'resume' (start it again), or null.
 * s: { mode, deskOn, free (bytes), farmOn (running or starting), yielded (paused by this, not by you), wanted (you want it on), since (ms since it paused) }
 */
export function priorityStep(s) {
  const mode = PRIORITIES.includes(s.mode) ? s.mode : DEFAULT_PRIORITY;
  const giveBack = s.yielded && !s.farmOn && s.wanted;
  // share smartly: by the memory left, whether or not the HFT desk is on
  if (mode === 'smart') {
    if (s.farmOn) return s.free < PRIORITY.smartYield ? 'yield' : null;
    return giveBack && s.free > PRIORITY.smartResume && s.since >= PRIORITY.smartMinPauseMs ? 'resume' : null;
  }
  // the desk off, or sharing: an edge finder paused for the desk comes back
  if (!s.deskOn || mode === 'share') return giveBack ? 'resume' : null;
  if (s.farmOn) return mode === 'hftOnly' || s.free < PRIORITY.yieldBelow ? 'yield' : null;
  if (mode === 'hft' && giveBack && s.free > PRIORITY.resumeAbove && s.since >= PRIORITY.minPauseMs) return 'resume';
  return null;
}

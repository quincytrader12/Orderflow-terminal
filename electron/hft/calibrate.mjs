// The tests, checked against real fills. Two numbers in the simulator are assumptions until live
// trades measure them:
//
//   slippage   a taken entry fills a little worse than the price that triggered it. Live trades and
//              the paper ones on the same feed both record that drift; the gap between them is what
//              the simulator under-assumes, and is added to its slippage.
//   queue      a resting order fills only once the size ahead of it has traded. When live resting
//              orders fill less often than the paper ones on the same feed, there is more ahead of us
//              than the book shows (others join first, hidden size): the queue ahead is scaled up.
//
// The delay is measured separately (desk.tuneLat). Nothing changes until there are enough fills.

export const CAL = {
  /** live and paper taken entries needed before the slippage moves */
  minTaken: 20,
  /** live and paper resting rounds needed before the queue moves */
  minRest: 30,
  /** the assumed slippage stays within these, bps */
  slipMin: 0.25,
  slipMax: 10,
  /** the queue ahead is scaled at most this much */
  queueMax: 4,
  /** samples kept */
  keep: 400,
};

const median = (xs) => {
  if (!xs.length) return NaN;
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

/**
 * @param c.base     the slippage you set (bps) — the measured gap is added to it, not to itself
 * @param c.live     { slips: bps[], tried, filled }  real orders
 * @param c.paper    { slips: bps[], tried, filled }  paper on the same feed
 * @returns { slipBps, queueX, slipGap, liveRate, paperRate, nLiveSlip, nPaperSlip, nLiveRest, nPaperRest, ready: { slip, queue } }
 */
export function calibrate({ base, live, paper }) {
  const ls = (live?.slips ?? []).filter(Number.isFinite);
  const ps = (paper?.slips ?? []).filter(Number.isFinite);
  const out = {
    slipBps: base,
    queueX: 1,
    slipGap: NaN,
    liveRate: live?.tried > 0 ? live.filled / live.tried : NaN,
    paperRate: paper?.tried > 0 ? paper.filled / paper.tried : NaN,
    nLiveSlip: ls.length,
    nPaperSlip: ps.length,
    nLiveRest: live?.tried ?? 0,
    nPaperRest: paper?.tried ?? 0,
    ready: { slip: false, queue: false },
  };
  if (ls.length >= CAL.minTaken && ps.length >= CAL.minTaken) {
    out.slipGap = median(ls) - median(ps);
    out.slipBps = Math.round(Math.min(CAL.slipMax, Math.max(CAL.slipMin, base + Math.max(0, out.slipGap))) * 100) / 100;
    out.ready.slip = true;
  }
  if (out.nLiveRest >= CAL.minRest && out.nPaperRest >= CAL.minRest && out.paperRate > 0) {
    const L = out.liveRate;
    out.queueX = Math.round(Math.min(CAL.queueMax, Math.max(1, L > 0 ? out.paperRate / L : CAL.queueMax)) * 100) / 100;
    out.ready.queue = true;
  }
  return out;
}

/** a sample kept (the newest CAL.keep) */
export function keepSample(arr, x) {
  if (!Number.isFinite(x)) return arr;
  arr.push(Math.round(x * 1000) / 1000);
  if (arr.length > CAL.keep) arr.splice(0, arr.length - CAL.keep);
  return arr;
}

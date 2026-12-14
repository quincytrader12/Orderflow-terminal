// The strategy library's candle strategies as the HFT desk's compass: a scalping (1-minute) or intraday
// (15-minute) rule from the strategy library, run on candles built from the same tape, says which way
// the market leans; an HFT strategy with a bias trades only that way. Each rule's last signal counts
// for a while after it fires (15 one-minute candles, 4 fifteen-minute ones).
import { ctxOf, SIGNAL_MAP } from '../../src/lab/library.ts';

const MIN = 60_000;
const HOLD = { '1m': 15, '15m': 4 };

/** 15-minute candles from 1-minute ones (only complete quarter-hours) */
export function to15m(bars) {
  const out = [];
  let cur = null;
  let n = 0;
  for (const b of bars) {
    const q = Math.floor(b.time / (15 * MIN)) * 15 * MIN;
    if (!cur || cur.time !== q) {
      if (cur && n === 15) out.push(cur);
      cur = { time: q, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 };
      n = 0;
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume ?? 0;
    }
    if (b.time === q + n * MIN) n++;
  }
  if (cur && n === 15) out.push(cur);
  return out;
}

const defaults = (grid) => Object.fromEntries(Object.entries(grid).map(([k, v]) => [k, v[Math.floor((v.length - 1) / 2)]]));

/**
 * A host rule's direction through time: { ends: candle close times, dir: the direction held then }.
 * `host` is 'emapull@1m', 'vwapband@15m', …
 */
export function hostSeries(bars1m, host) {
  const [id, tf] = String(host).split('@');
  const sig = SIGNAL_MAP[id];
  if (!sig || !HOLD[tf]) return null;
  const bars = tf === '15m' ? to15m(bars1m) : bars1m;
  const tfMs = tf === '15m' ? 15 * MIN : MIN;
  const ends = new Float64Array(bars.length);
  const dir = new Int8Array(bars.length);
  if (bars.length < 60) return { ends, dir, n: 0 };
  let raw;
  try {
    raw = sig.compute(ctxOf({ coin: 'X', tfH: tfMs / 3_600_000, bars, funding: null }), defaults(sig.grid));
  } catch {
    return null;
  }
  let last = 0;
  let at = -Infinity;
  for (let i = 0; i < bars.length; i++) {
    ends[i] = bars[i].time + tfMs;
    if (raw[i]) {
      last = raw[i];
      at = i;
    }
    dir[i] = i - at <= HOLD[tf] ? last : 0;
  }
  return { ends, dir, n: bars.length };
}

/** a lookup of a host series by time (fast when asked in time order) */
export function biasLookup(series) {
  if (!series || !series.n) return () => 0;
  let k = -1;
  return (t) => {
    const { ends, dir } = series;
    if (k >= 0 && ends[k] > t) k = -1;
    if (k < 0) {
      let lo = 0;
      let hi = ends.length - 1;
      if (ends[0] > t) return 0;
      while (lo < hi) {
        const m = (lo + hi + 1) >> 1;
        if (ends[m] <= t) lo = m;
        else hi = m - 1;
      }
      k = lo;
    }
    while (k + 1 < ends.length && ends[k + 1] <= t) k++;
    // a direction more than two candles old is stale (a gap in the candles)
    return t - ends[k] <= 2 * (series.n > 1 ? ends[1] - ends[0] : MIN) ? dir[k] : 0;
  };
}

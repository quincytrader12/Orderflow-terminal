// How much the deployed strategies are the same bet. Each strategy's results are bucketed into
// five-minute slices over the last day (its equity curve's steps); two strategies whose slices move
// together (correlation ≥ OVERLAP.rho over enough slices where either traded) are doubling up — the
// weaker of the pair is the first to make way, and you are told before setting both live.

export const OVERLAP = { bucketMs: 5 * 60_000, spanMs: 24 * 3_600_000, minShared: 20, rho: 0.7 };

/** a curve's [t, cum] points → net per bucket over the span (a Map bucket → bps) */
export function buckets(pts, now, o = OVERLAP) {
  const out = new Map();
  const from = now - o.spanMs;
  for (let i = 1; i < pts.length; i++) {
    const [t, cum] = pts[i];
    if (t < from || t > now) continue;
    const k = Math.floor(t / o.bucketMs);
    out.set(k, (out.get(k) ?? 0) + (cum - pts[i - 1][1]));
  }
  return out;
}

/** the correlation of two bucketed series over the buckets where either traded (null with too few) */
export function corrOf(a, b, o = OVERLAP) {
  const keys = new Set([...a.keys(), ...b.keys()]);
  if (keys.size < o.minShared) return null;
  let n = 0;
  let sa = 0;
  let sb = 0;
  for (const k of keys) {
    sa += a.get(k) ?? 0;
    sb += b.get(k) ?? 0;
    n++;
  }
  const ma = sa / n;
  const mb = sb / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (const k of keys) {
    const x = (a.get(k) ?? 0) - ma;
    const y = (b.get(k) ?? 0) - mb;
    cov += x * y;
    va += x * x;
    vb += y * y;
  }
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : null;
}

/**
 * Every pair of strategies that overlaps: [{ a, b, rho }] (ids), strongest first.
 * @param curves id → { pts: [[t, cum]] }
 */
export function overlaps(ids, curves, now, o = OVERLAP) {
  const b = new Map(ids.map((id) => [id, buckets(curves[id]?.pts ?? [], now, o)]));
  const out = [];
  for (let i = 0; i < ids.length; i++)
    for (let j = i + 1; j < ids.length; j++) {
      const r = corrOf(b.get(ids[i]), b.get(ids[j]), o);
      if (r !== null && r >= o.rho) out.push({ a: ids[i], b: ids[j], rho: Math.round(r * 100) / 100 });
    }
  return out.sort((x, y) => y.rho - x.rho);
}

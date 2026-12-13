// Which Hyperliquid coins the desk watches. Every perpetual is scored on what makes a coin good for
// high-frequency trading:
//
//   liquid    the day's traded value (a thin market's moves are noise and its fills are poor)
//   cheap     the cost of crossing for a real order: Hyperliquid's own impact prices (what a market
//             order of its impact size would pay either side), in bps of the mid
//   moving    the day's range: a coin that does not move cannot pay the fees
//   follows   how closely its minute returns follow the leader (Binance) market over the last two
//             hours — the lead–lag, gap and leader strategies need a leader that moves first
//
// The watched set changes slowly: a coin with a strategy on it stays, and a newcomer has to beat the
// weakest watched coin by COIN_PICK.margin.

export const COIN_PICK = {
  /** coins watched (bitcoin is always fed besides, as the pairs' bench) */
  n: 5,
  max: 8,
  /** at least this traded a day, USD */
  minVolUsd: 25e6,
  /** at most this cost to cross, bps */
  maxCostBps: 6,
  /** a newcomer must score this much more than the weakest watched coin */
  margin: 0.5,
  /** the coins checked against the leader (the best by the rest of the score) */
  followN: 10,
  everyMs: 6 * 3_600_000,
};

const COIN_RE = /^([A-Z0-9]{2,12})\/USDC:USDC$/;

/** the coin's parts of the score from a Hyperliquid ticker (null for one that is not a plain perpetual) */
export function rowOf(t) {
  const m = COIN_RE.exec(t.symbol ?? '');
  if (!m) return null;
  const last = Number(t.last);
  const bid = Number(t.bid);
  const ask = Number(t.ask);
  const mid = bid > 0 && ask > bid ? (bid + ask) / 2 : last;
  return {
    coin: m[1],
    volUsd: Number(t.volume24hUsd) || 0,
    costBps: bid > 0 && ask > bid ? ((ask - bid) / mid) * 1e4 : null,
    rangePct: last > 0 && t.high24h > 0 && t.low24h > 0 ? ((t.high24h - t.low24h) / last) * 100 : 0,
    follow: null,
  };
}

/** the score: higher is better (follow, 0 … 1, counts once it has been measured) */
export function scoreOf(r) {
  const liquid = Math.log10(Math.max(1, r.volUsd)) - 7;
  const cost = r.costBps ?? COIN_PICK.maxCostBps / 2;
  const moving = Math.min(r.rangePct, 12) / 6;
  const follows = r.follow === null ? 0 : 1.5 * Math.max(0, r.follow);
  return Math.round((liquid + moving + follows - 0.4 * cost) * 100) / 100;
}

/** the coins that may be watched at all, best first */
export function eligible(rows) {
  return rows
    .filter((r) => r && r.volUsd >= COIN_PICK.minVolUsd && (r.costBps === null || r.costBps <= COIN_PICK.maxCostBps))
    .map((r) => ({ ...r, score: scoreOf(r) }))
    .sort((a, b) => b.score - a.score);
}

/** the correlation of two candle series' minute returns, matched by time */
export function followOf(a, b) {
  const bm = new Map(b.map((x) => [x.time, x.close]));
  const xs = [];
  const ys = [];
  for (let i = 1; i < a.length; i++) {
    const p0 = bm.get(a[i - 1].time);
    const p1 = bm.get(a[i].time);
    if (!(p0 > 0 && p1 > 0 && a[i - 1].close > 0)) continue;
    xs.push(Math.log(a[i].close / a[i - 1].close));
    ys.push(Math.log(p1 / p0));
  }
  const n = xs.length;
  if (n < 30) return null;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let c = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i++) {
    c += (xs[i] - mx) * (ys[i] - my);
    vx += (xs[i] - mx) ** 2;
    vy += (ys[i] - my) ** 2;
  }
  return vx > 0 && vy > 0 ? Math.round((c / Math.sqrt(vx * vy)) * 1000) / 1000 : null;
}

/**
 * The coins to watch: those with a strategy on them first (they stay), then the best, a watched coin
 * kept unless a newcomer beats it by the margin.
 * @param scored  eligible()'s result
 * @param current the coins watched now
 * @param keep    coins that must stay (a strategy on paper or live there)
 */
export function choose(scored, current, keep, n = COIN_PICK.n) {
  n = Math.min(COIN_PICK.max, Math.max(1, n));
  const by = new Map(scored.map((r) => [r.coin, r]));
  const out = [...new Set(keep)].slice(0, COIN_PICK.max);
  // the watched coins that still qualify, best first, then the newcomers
  const cur = current.filter((c) => by.has(c) && !out.includes(c)).sort((a, b) => by.get(b).score - by.get(a).score);
  const fresh = scored.filter((r) => !out.includes(r.coin) && !current.includes(r.coin));
  for (const c of cur) if (out.length < n) out.push(c);
  for (const r of fresh) if (out.length < n) out.push(r.coin);
  // a newcomer replaces the weakest watched coin (not one kept for its strategies) only by the margin
  for (const r of fresh) {
    if (out.includes(r.coin)) continue;
    const weak = out.filter((c) => !keep.includes(c) && by.has(c)).sort((a, b) => by.get(a).score - by.get(b).score)[0];
    if (!weak || r.score < by.get(weak).score + COIN_PICK.margin) break;
    out[out.indexOf(weak)] = r.coin;
  }
  return out;
}

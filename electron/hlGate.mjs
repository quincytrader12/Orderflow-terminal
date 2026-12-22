// One budget for every request this app sends Hyperliquid.
//
// Hyperliquid allows 1,200 "weight" a minute per internet address — and nearly every information
// request weighs 20, so that is only about 60 a minute. The app talks to Hyperliquid from many
// places at once (each live feed, the swarm's candles, your account, the Lab, the edge finder),
// each with its own connection and its own idea of the limit, and a price check fetched the whole
// market list — several requests of weight 20 — every five seconds, per feed. Together they went
// over: "429 Too Many Requests", account value unavailable, candles unavailable.
//
// Now every Hyperliquid connection in the app goes through this gate:
//   • one shared budget, below Hyperliquid's limit, using its real weights;
//   • trading first: orders, the account and short candle requests take what they need; long
//     history downloads (the Lab, the edge finder) only use what is left over;
//   • the same public request from several places at once is asked once and shared, and the
//     market snapshot (prices, funding, open interest for every coin) is shared for a few seconds;
//   • a 429 puts the whole app in debt to the budget, so everyone slows down together.

export const HL_LIMIT_PER_MIN = 1200;

/** a question to Hyperliquid's own servers (its orders never come this way) */
export const isHyperliquid = (url) => /^https:\/\/api\.hyperliquid\.xyz\/info(\?|$)/.test(String(url));

/** the weight of one information request (Hyperliquid's API documentation, "Rate limits") */
export function infoWeight(req) {
  const type = req?.type;
  if (['l2Book', 'allMids', 'clearinghouseState', 'orderStatus', 'spotClearinghouseState', 'exchangeStatus'].includes(type)) return 2;
  if (type === 'userRole') return 60;
  if (type === 'candleSnapshot') return 20 + Math.ceil(candleCount(req) / 60);
  return 20;
}

/** how many candles a candle request can return (at most 5,000) */
export function candleCount(req) {
  const r = req?.req ?? {};
  const m = /^(\d+)([mhdwM])$/.exec(String(r.interval ?? ''));
  if (!m) return 5000;
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000, M: 2_592_000_000 }[m[2]];
  const span = Math.max(0, Number(r.endTime ?? Date.now()) - Number(r.startTime ?? 0));
  return Math.min(5000, Math.ceil(span / (Number(m[1]) * unit)) + 1);
}

/** extra weight charged per item a list answer returns (Hyperliquid charges these after the fact) */
const PER_ITEMS = { recentTrades: 20, historicalOrders: 20, userFills: 20, userFillsByTime: 20, fundingHistory: 20, userFunding: 20, userNonFundingLedgerUpdates: 20, twapHistory: 20 };

/** public answers that are the same for everyone, shared for this long (ms) */
const SHARE_MS = { metaAndAssetCtxs: 4000, spotMetaAndAssetCtxs: 4000, allMids: 2000, meta: 600_000, spotMeta: 600_000, perpDexs: 600_000 };

export class HlGate {
  /**
   * @param o.perMin   weight a minute this app allows itself (below the 1,200 limit: the browser
   *                   chart and anything else on this connection need some too)
   * @param o.burst    how much can be spent at once
   * @param o.reserve  what long downloads leave untouched for trading
   */
  constructor({ perMin = 900, burst = 240, reserve = 120, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.rate = perMin / 60_000;
    this.burst = burst;
    this.reserve = reserve;
    this.now = now;
    this.sleep = sleep;
    this.tokens = burst;
    this.at = now();
    this.urgentWaiting = 0;
    this.shared = new Map();
    this.flying = new Map();
    this.stats = { requests: 0, shared: 0, limited: 0, waitedMs: 0 };
  }

  refill() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + (t - this.at) * this.rate);
    this.at = t;
  }

  /** wait until `weight` can be spent; long downloads ('low') leave the reserve for trading */
  async take(weight, lane = 'high') {
    const t0 = this.now();
    const urgent = lane === 'high';
    if (urgent) this.urgentWaiting++;
    try {
      for (;;) {
        this.refill();
        // long downloads leave the reserve untouched, and hold back while trading is waiting
        const floor = urgent ? 0 : this.reserve;
        // what must be there first — never more than the budget can ever hold (a request heavier than
        // the burst would otherwise wait for ever): it goes once the budget is full, and the debt is repaid
        const need = Math.min(weight + floor, this.burst);
        if (this.tokens >= need - 0.0001 && (urgent || !this.urgentWaiting)) {
          this.tokens -= weight;
          this.stats.waitedMs += this.now() - t0;
          return;
        }
        const short = need - this.tokens;
        await this.sleep(Math.max(50, Math.min(5000, short / this.rate)));
      }
    } finally {
      if (urgent) this.urgentWaiting--;
    }
  }

  /** Hyperliquid said 429: the app owes the budget a minute's worth, so every caller slows down */
  limited() {
    this.refill();
    this.tokens = Math.min(this.tokens, 0) - this.rate * 30_000;
    this.stats.limited++;
  }

  /** extra weight for a long list answer (charged after it arrives) */
  charge(weight) {
    if (weight > 0) {
      this.refill();
      this.tokens -= weight;
    }
  }

  /**
   * One request to Hyperliquid. `send` does it; `url` and `body` say what it is.
   * `privateConn`: a connection with your key (its information requests count as trading).
   */
  async request({ url, body, privateConn = false }, send) {
    const isExchange = /\/exchange(\?|$)/.test(String(url));
    let req = null;
    if (!isExchange && body) {
      try {
        req = typeof body === 'string' ? JSON.parse(body) : body;
      } catch {
        req = null;
      }
    }
    const weight = isExchange ? 1 : infoWeight(req);
    // long downloads give way to trading; everything else (orders, the account, a few candles, prices) is urgent
    const lane = isExchange || privateConn || weight <= 25 ? 'high' : 'low';
    const key = !isExchange && req && !req.user ? String(typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const ttl = key ? SHARE_MS[req.type] : 0;
    if (ttl) {
      const hit = this.shared.get(key);
      if (hit && this.now() - hit.t < ttl) {
        this.stats.shared++;
        return structuredClone(hit.v);
      }
    }
    // the same request already on its way (several feeds starting at once): one answer for all
    const flyKey = !isExchange && body ? `${privateConn ? 'p' : 'q'}|${typeof body === 'string' ? body : JSON.stringify(body)}` : null;
    if (flyKey && this.flying.has(flyKey)) {
      this.stats.shared++;
      return structuredClone(await this.flying.get(flyKey));
    }
    const run = (async () => {
      await this.take(weight, lane);
      this.stats.requests++;
      try {
        const v = await send();
        const per = req && PER_ITEMS[req.type];
        if (per && Array.isArray(v)) this.charge(Math.floor(v.length / per));
        // a copy of its own: what a caller does with its answer never changes what the others get
        if (ttl) this.shared.set(key, { t: this.now(), v: structuredClone(v) });
        return v;
      } catch (e) {
        if (/\b429\b|too many requests/i.test(String(e?.message ?? e)) || e?.constructor?.name === 'DDoSProtection' || e?.constructor?.name === 'RateLimitExceeded') this.limited();
        throw e;
      }
    })();
    if (flyKey) this.flying.set(flyKey, run);
    try {
      return await run;
    } finally {
      if (flyKey) this.flying.delete(flyKey);
    }
  }
}

/** the app's one gate (every Hyperliquid connection shares it) */
export const hlGate = new HlGate();

/** put a CCXT Hyperliquid connection behind the gate (any other exchange is left as it is) */
export function guardHyperliquid(ex, gate = hlGate, { privateConn = false } = {}) {
  if (!ex || ex.id !== 'hyperliquid' || ex.__hlGuarded || typeof ex.fetch !== 'function') return ex;
  const send = ex.fetch.bind(ex);
  ex.fetch = (url, method, headers, body) => gate.request({ url, body, privateConn }, () => send(url, method, headers, body));
  ex.__hlGuarded = true;
  return ex;
}

/**
 * A coin's market numbers from Hyperliquid's market snapshot (shared by every feed through the
 * gate) — instead of a price check that fetched the whole market list, per feed, every 5 s.
 */
export function statsFromSnapshot(snapshot, coin) {
  const [meta, ctxs] = Array.isArray(snapshot) ? snapshot : [];
  const i = (meta?.universe ?? []).findIndex((u) => u.name === coin);
  const c = i >= 0 ? ctxs?.[i] : null;
  if (!c) return null;
  const n = (x) => (x === null || x === undefined || x === '' ? undefined : Number(x));
  const mark = n(c.markPx);
  const prev = n(c.prevDayPx);
  const oi = n(c.openInterest);
  return {
    last: n(c.midPx) ?? mark,
    markPrice: mark,
    indexPrice: n(c.oraclePx),
    change24hPct: prev && mark ? ((mark - prev) / prev) * 100 : undefined,
    volume24hUsd: n(c.dayNtlVlm),
    fundingRate: n(c.funding),
    openInterest: oi,
    openInterestUsd: oi !== undefined && mark ? oi * mark : undefined,
  };
}

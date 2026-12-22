// CCXT bridge: public market data streams for any CCXT exchange (ccxt.pro
// WebSockets with REST polling fallback) and private account endpoints that
// use API keys from the vault. Runs in the Electron main process so there are
// no CORS limits and keys never reach the renderer.
import { clockSafe } from './clock.mjs';
import { isKeyRejection, keyChecklist, publicIp } from './keyErrors.mjs';
import { buildOrder, closeOrderFor, exchangeQuirks, RateGate, sanitizeLimits, USD_QUOTES } from './trading.mjs';
import { assertAgentKey, capLeverage, HL, hyperliquidKeyChecks } from './hyperliquid.mjs';
import { guardHyperliquid, hlGate, statsFromSnapshot } from './hlGate.mjs';
import { perpFlows } from './cswarm/flows.mjs';

/** exchanges whose candles need an API key */
const AUTH_CANDLES = new Set(['luno']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BOOK_DEPTH = 500;

/** how long an exchange's market list may take, and one page of candles or funding (a whole answer, not just its start) */
export const MARKETS_MS = 30_000;
/** a market list loaded once serves every public connection and every live feed for this long */
export const MARKETS_TTL = 6 * 3_600_000;
/** Hyperliquid keeps a few lookups beside its market list; a connection given the list gets them too */
const MARKET_OPTIONS = ['cachedCurrenciesById', 'spotCurrencyMapping', 'hip3TokensByName'];
export const READ_MS = 30_000;

/**
 * A promise with a time limit. CCXT's own limit stops at the start of the answer: a connection that
 * stalls half-way through the data (a Wi-Fi or internet blip) left the request waiting for ever —
 * the "connecting" that never ended, and history that choked until the app was reloaded.
 */
export function deadline(p, ms, what) {
  let t;
  const limit = new Promise((_, reject) => {
    t = setTimeout(() => reject(Object.assign(new Error(`${what} did not answer in ${Math.round(ms / 1000)} s`), { stalled: true })), ms);
    t.unref?.();
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(t));
}

// CCXT is large (100+ exchanges, ~1,000 files): load it after the window is up
let ccxt = null;
export async function loadCcxt() {
  ccxt ??= (await import('ccxt')).default;
  return ccxt;
}

/**
 * Name, websocket support and required credentials for every exchange.
 * Building it constructs each exchange once, so it yields between them to
 * keep the app responsive, and is cached per CCXT version.
 */
export async function listExchanges(cache) {
  const lib = await loadCcxt();
  const hit = cache?.get();
  if (hit?.version === lib.version && Array.isArray(hit.list)) return hit.list;
  const out = [];
  for (const id of lib.exchanges) {
    let name = id;
    let pro = false;
    let requiredCredentials = {};
    try {
      const ex = new lib[id]();
      name = ex.name ?? id;
      requiredCredentials = ex.requiredCredentials ?? {};
      pro = Boolean(lib.pro[id]);
    } catch {
      /* exchange failed to construct */
    }
    const creds = Object.entries(requiredCredentials)
      .filter(([, v]) => v)
      .map(([k]) => k);
    out.push({ id, name, pro, credentials: creds });
    if (out.length % 8 === 0) await new Promise((r) => setImmediate(r));
  }
  cache?.set({ version: lib.version, list: out });
  return out;
}

/** a request the line lost (a timeout, a dropped connection), as against one the exchange refused */
export function isSlowLine(e) {
  if (isKeyRejection(e)) return false;
  return !!e?.stalled || /RequestTimeout|NetworkError|ExchangeNotAvailable|DDoSProtection|RateLimitExceeded/.test(e?.constructor?.name ?? '') || /timed? ?out|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|did not answer/i.test(String(e?.message ?? e));
}

/** CCXT credential field names come straight from the vault record. */
function credentialsFrom(fields) {
  const out = {};
  // a space or line break copied along with a key makes the exchange reject it
  // outright (Binance -2015); multi-line PEM keys keep their inner line breaks
  for (const k of ['apiKey', 'secret', 'password', 'uid', 'login', 'twofa', 'privateKey', 'walletAddress', 'token']) {
    const v = typeof fields[k] === 'string' ? fields[k].trim() : fields[k];
    if (v) out[k] = v;
  }
  return out;
}

export class CcxtService {
  /**
   * @param vault Vault (reveal() gives plaintext key fields)
   * @param opts.db Db for trading limits and the order audit log
   * @param opts.lib CCXT module (tests pass a fake)
   */
  constructor(vault, opts = {}) {
    this.vault = vault;
    this.db = opts.db ?? null;
    /** told when a client had to re-sync to the exchange's clock: (name, offsetMs) */
    this.onClock = opts.onClock ?? null;
    // call loadCcxt() before constructing (tests pass a fake lib)
    this.lib = opts.lib ?? ccxt;
    if (!this.lib) throw new Error('CCXT not loaded yet');
    this.publicCache = new Map();
    this.privateCache = new Map();
    this.streams = new Map();
    /** exchange (and test network) → { at, markets, currencies, options } and the load under way */
    this.marketCache = new Map();
    this.marketLoads = new Map();
    /** live feeds sharing one connection per exchange: key → { ex, refs } */
    this.sharedStreams = new Map();
    this.gate = new RateGate();
    /** every Hyperliquid request this app makes shares one budget (hlGate.mjs) */
    this.hl = opts.hlGate ?? hlGate;
  }

  /**
   * The exchange's market list, within a time limit. CCXT remembers its first attempt for good —
   * a failed or stalled one too, so one network blip broke that exchange until the app was
   * reloaded. A failure is forgotten here (and a cached connection dropped), so the next call asks
   * the exchange again.
   */
  async ready(ex, ms = this.marketsMs ?? MARKETS_MS) {
    if (ex.markets && Object.keys(ex.markets).length && !ex.marketsLoading) return ex.markets;
    // public connections and live feeds share one market list per exchange: a new connection (or a
    // reconnection) asks for nothing — Hyperliquid's list alone is about a dozen heavy requests, and
    // every feed asking for it again on a slow line is what kept feeds "connecting" for hours
    try {
      if (ex.novusShared) {
        const key = this.marketKey(ex);
        if (this.giveMarkets(ex, key)) return ex.markets;
        // a list past its age still names every market: used now, renewed behind (nobody waits for it)
        if (this.giveMarkets(ex, key, Infinity)) {
          if (!this.marketLoads.has(key)) this.renewMarkets(ex, key);
          return ex.markets;
        }
        // every feed waiting at once shares the one load under way; one that runs out of time is
        // dropped, and the next try (on a fresh connection) starts afresh
        const load = this.sharedMarkets(ex, key);
        try {
          await deadline(load, ms, `${ex.name ?? ex.id ?? 'the exchange'} (its market list)`);
        } catch (e) {
          if (this.marketLoads.get(key) === load) this.marketLoads.delete(key);
          throw e;
        }
        if (this.giveMarkets(ex, key)) return ex.markets;
      }
      return await deadline(ex.loadMarkets(), ms, `${ex.name ?? ex.id ?? 'the exchange'} (its market list)`);
    } catch (e) {
      ex.marketsLoading = undefined;
      ex.reloadingMarkets = false;
      this.forget(ex);
      throw e;
    }
  }

  marketKey(ex) {
    return `${ex.id}|${ex.isSandboxModeEnabled ? 'test' : 'live'}`;
  }

  /** a connection given the shared market list (false: none loaded yet, or too old) */
  giveMarkets(ex, key, ttl = MARKETS_TTL) {
    const c = this.marketCache.get(key);
    if (!c || Date.now() - c.at > ttl) return false;
    if (ex.markets !== c.markets) {
      ex.setMarkets(c.markets, c.currencies);
      for (const [k, v] of Object.entries(c.options)) ex.options[k] = v;
    }
    return true;
  }

  /** a newer market list, loaded on a connection of its own (the caller's keeps the list it has) */
  renewMarkets(ex, key) {
    const Cls = this.lib[ex.id];
    if (!Cls) return;
    const fresh = guardHyperliquid(new Cls({ enableRateLimit: true, timeout: 30_000 }), this.hl);
    if (ex.isSandboxModeEnabled) fresh.setSandboxMode?.(true);
    void this.sharedMarkets(fresh, key).catch(() => undefined);
  }

  /** one load of an exchange's market list at a time, kept when it arrives */
  sharedMarkets(ex, key) {
    let p = this.marketLoads.get(key);
    if (p) return p;
    p = Promise.resolve()
      .then(() => ex.loadMarkets(true))
      .then(() => {
        const options = {};
        for (const k of MARKET_OPTIONS) if (ex.options?.[k] !== undefined) options[k] = ex.options[k];
        this.marketCache.set(key, { at: Date.now(), markets: ex.markets, currencies: ex.currencies, options });
      })
      .finally(() => {
        if (this.marketLoads.get(key) === p) this.marketLoads.delete(key);
      });
    p.catch(() => undefined);
    this.marketLoads.set(key, p);
    return p;
  }

  /** a read-only request (candles, funding, prices) within a time limit; a stalled connection is dropped */
  async read(ex, fn, what, ms = this.readMs ?? READ_MS) {
    try {
      return await deadline(Promise.resolve().then(fn), ms, `${ex.name ?? ex.id ?? 'the exchange'} (${what})`);
    } catch (e) {
      if (e?.stalled) this.forget(ex);
      throw e;
    }
  }

  /** a public connection that went wrong: the next call makes a fresh one */
  forget(ex) {
    for (const [k, v] of this.publicCache) {
      if (v !== ex) continue;
      this.publicCache.delete(k);
      void Promise.resolve()
        .then(() => ex.close?.())
        .catch(() => undefined);
    }
  }

  publicExchange(id, pro = false) {
    const key = `${id}|${pro}`;
    let ex = this.publicCache.get(key);
    if (!ex) {
      const Cls = pro ? this.lib.pro[id] : this.lib[id];
      if (!Cls) throw new Error(`unknown exchange ${id}`);
      ex = guardHyperliquid(new Cls({ enableRateLimit: true }), this.hl);
      ex.novusShared = true;
      this.publicCache.set(key, ex);
    }
    return ex;
  }

  /** Authenticated exchange for a vault key, cached until the key changes. */
  privateExchange(secretId) {
    const hit = this.privateCache.get(secretId);
    if (hit) return hit;
    const s = this.vault.reveal(secretId);
    const ex = this.buildPrivate(s, s.fields.sandbox === 'true');
    this.privateCache.set(secretId, ex);
    return ex;
  }

  /** The address of a Hyperliquid private key (its API wallet). */
  agentAddress(ex, privateKey) {
    try {
      return ex.ethGetAddressFromPrivateKey(String(privateKey ?? '').trim());
    } catch {
      throw new Error('Hyperliquid: the private key is not valid — paste the API wallet’s private key (0x followed by 64 characters)');
    }
  }

  /** Is this Hyperliquid agent approved for the account? Read-only info requests. */
  async hyperliquidChecks(ex, fields) {
    const account = String(fields.walletAddress ?? '').trim();
    const agent = this.agentAddress(ex, fields.privateKey);
    const [agents, role] = await Promise.all([
      ex.publicPostInfo({ type: 'extraAgents', user: account }).catch(() => null),
      ex.publicPostInfo({ type: 'userRole', user: agent }).catch(() => null),
    ]);
    return hyperliquidKeyChecks({ account, agent, agents, role });
  }

  /** An authenticated client for a revealed key, on the live exchange or its testnet. */
  buildPrivate(s, sandbox) {
    if (s.kind !== 'exchange' || !s.exchange) throw new Error('this key is not an exchange key');
    const Cls = this.lib[s.exchange];
    if (!Cls) throw new Error(`unknown exchange ${s.exchange}`);
    const ex = guardHyperliquid(clockSafe(new Cls({ enableRateLimit: true, ...(s.exchange === HL ? { timeout: 30_000 } : {}), ...credentialsFrom(s.fields) }), (diff) => this.onClock?.(ex.name ?? s.exchange, diff)), this.hl, { privateConn: true });
    // Hyperliquid: an API wallet's key only — never the main wallet's, which can withdraw
    if (s.exchange === HL) assertAgentKey(s.fields.walletAddress, this.agentAddress(ex, s.fields.privateKey));
    // its market list is public and the same for every key: the one the feeds already loaded is used (its own load is
    // a dozen heavy requests in front of the first balance — what timed the Live desk out)
    if (s.exchange === HL) ex.novusShared = true;
    if (sandbox) {
      // never fall back to the live exchange when a testnet key was asked for
      try {
        ex.setSandboxMode(true);
      } catch {
        throw new Error(`${ex.name ?? s.exchange} has no testnet in CCXT — untick “testnet / sandbox” to use the live exchange`);
      }
    }
    return ex;
  }

  /** Drop the cached client after a key is edited or deleted. */
  invalidate(secretId) {
    const ex = this.privateCache.get(secretId);
    this.privateCache.delete(secretId);
    for (const k of this.lastAccounts?.keys() ?? []) if (k.startsWith(`${secretId}|`)) this.lastAccounts.delete(k);
    void ex?.close?.()?.catch?.(() => undefined);
  }

  async markets(id) {
    const ex = this.publicExchange(id);
    const m = await this.ready(ex);
    return Object.values(m)
      .filter((x) => x.active !== false)
      .map((x) => ({ symbol: x.symbol, base: x.base, quote: x.quote, type: x.type, contract: Boolean(x.contract), linear: x.linear, minAmount: x.limits?.amount?.min ?? null }));
  }

  /**
   * The exchange to read candles from: the public one, except where candles
   * need a key (Luno) — then the first saved key for that exchange.
   */
  candleExchange(id) {
    if (!AUTH_CANDLES.has(id)) return this.publicExchange(id);
    const k = this.vault.list().find((r) => r.kind === 'exchange' && r.exchange === id);
    if (!k) throw new Error(`${id === 'luno' ? 'Luno' : id} only shares price candles with an API key — add your Luno key under Connect → Luno`);
    return this.privateExchange(k.id);
  }

  async ohlcv(id, symbol, timeframe, limit) {
    const ex = this.candleExchange(id);
    await this.ready(ex);
    const tf = ex.timeframes && !ex.timeframes[timeframe] ? Object.keys(ex.timeframes)[0] : timeframe;
    const rows = await this.read(ex, () => ex.fetchOHLCV(symbol, tf, undefined, limit), `${symbol} candles`);
    return rows.map(([t, o, h, l, c, v]) => ({ time: t, open: o, high: h, low: l, close: c, volume: v }));
  }

  /**
   * Candles from `since` to now, paged (public data; e.g. years of daily candles for a backtest).
   * `o.stopAt` (a time): no new page is asked for after it — what came in so far is returned,
   * marked `partial`, so a long download that runs out of time keeps its progress (and stops
   * spending the exchange's request budget) instead of carrying on unseen.
   */
  async history(id, symbol, timeframe, since, max = 6000, o = {}) {
    const ex = this.candleExchange(id);
    await this.ready(ex);
    if (!ex.markets[symbol]) throw new Error(`${symbol} is not listed on ${ex.name}`);
    const step = ex.parseTimeframe(timeframe) * 1000;
    // Hyperliquid answers up to 5,000 candles at once (its whole store of them): one request, not five
    const page = ex.id === 'hyperliquid' ? 5000 : 1000;
    const out = [];
    let t = since;
    let skips = 0;
    while (out.length < max) {
      if (o.stopAt && Date.now() >= o.stopAt) {
        if (!out.length) throw new Error(`${ex.name} did not answer in time (${symbol} candles)`);
        out.partial = true;
        break;
      }
      const rows = await this.read(ex, () => ex.fetchOHLCV(symbol, timeframe, t, page), `${symbol} candles`);
      if (!rows?.length) {
        // nothing yet: asked for years before the coin was listed here (OKX and Bybit answer an empty page) — jump ahead a page and look again
        if (out.length || t + page * step >= Date.now() || ++skips > 60) break;
        t += page * step;
        continue;
      }
      for (const [time, open, high, low, close, volume] of rows) if (!out.length || time > out[out.length - 1].time) out.push({ time, open, high, low, close, volume });
      const last = rows[rows.length - 1][0];
      if (rows.length < 2 || last + step >= Date.now()) break;
      t = last + step;
    }
    return out;
  }

  /** Funding-rate history of a perpetual (public data), oldest first: { time, rate } per funding interval. */
  async fundingHistory(id, symbol, since, max = 20000, until = Infinity) {
    const ex = this.publicExchange(id);
    await this.ready(ex);
    if (!ex.has.fetchFundingRateHistory) throw new Error(`${ex.name} has no funding history`);
    if (!ex.markets[symbol]) throw new Error(`${symbol} is not listed on ${ex.name}`);
    const out = [];
    let t = since;
    while (out.length < max) {
      const rows = await this.read(ex, () => ex.fetchFundingRateHistory(symbol, t, 1000), `${symbol} funding`);
      if (!rows?.length) break;
      for (const r of rows) if (Number.isFinite(r.fundingRate) && (!out.length || r.timestamp > out[out.length - 1].time)) out.push({ time: r.timestamp, rate: r.fundingRate });
      const last = rows[rows.length - 1].timestamp;
      if (rows.length < 2 || last <= t || last >= Date.now() - 3_600_000 || last >= until) break;
      t = last + 1;
    }
    return out;
  }

  /**
   * Every Hyperliquid price at once, the lightest question there is (weight 2) and one that needs no market list:
   * what the charts follow while the trade stream is down.
   */
  async mids() {
    const ex = this.publicExchange('hyperliquid');
    const all = await ex.publicPostInfo({ type: 'allMids' });
    return Object.fromEntries(Object.entries(all ?? {}).map(([k, v]) => [k, Number(v)]).filter(([, v]) => v > 0));
  }

  async tickers(id) {
    const ex = this.publicExchange(id);
    await this.ready(ex);
    if (!ex.has.fetchTickers) return [];
    const t = await this.read(ex, () => ex.fetchTickers(), 'prices');
    return Object.values(t).map((x) => ({
      symbol: x.symbol,
      last: x.last ?? x.close,
      change24hPct: x.percentage ?? 0,
      volume24hUsd: x.quoteVolume ?? (x.baseVolume ?? 0) * (x.last ?? 0),
      high24h: x.high,
      low24h: x.low,
      // Hyperliquid: its impact prices (what a market order of its impact size pays either side)
      bid: x.bid ?? null,
      ask: x.ask ?? null,
    }));
  }

  /** One small timed request to a venue (its server clock): the round trip in ms — the HFT desk's delay. */
  async ping(id) {
    const ex = this.publicExchange(id);
    await this.ready(ex);
    if (!ex.has.fetchTime) throw new Error(`${id} has no time request`);
    const t0 = performance.now();
    const time = await ex.fetchTime();
    return { ms: performance.now() - t0, time };
  }

  async ticker(id, symbol) {
    const ex = this.publicExchange(id);
    await this.ready(ex);
    const x = await ex.fetchTicker(symbol);
    return { symbol, last: x.last ?? x.close, change24hPct: x.percentage ?? 0, volume24hUsd: x.quoteVolume ?? 0, high24h: x.high, low24h: x.low };
  }

  // ---------- streaming ----------

  /**
   * Start streaming trades, book and stats for one market. `emit` receives
   * {kind:'status'|'trades'|'book'|'stats', ...}. With `opts.tradesOnly`, only trades.
   */
  subscribe(sid, exchangeId, symbol, emit, opts = {}) {
    this.unsubscribe(sid);
    const state = { stop: false, ex: null };
    this.streams.set(sid, state);
    const status = (state_, error) => emit({ kind: 'status', state: state_, error });
    (async () => {
      // connecting never lasts for ever: a market list that does not come is given up on in 30 s and
      // asked for again — 3 s, 6 s, 12 s… up to a minute apart, with a fresh connection each time
      let ex;
      let wait = this.retryMs ?? 3000;
      for (;;) {
        if (state.stop) return;
        status('connecting');
        try {
          const pro = Boolean(this.lib.pro[exchangeId]);
          const Cls = pro ? this.lib.pro[exchangeId] : this.lib[exchangeId];
          if (!Cls) throw Object.assign(new Error(`unknown exchange ${exchangeId}`), { final: true });
          // `share`: one connection for every feed with the same key (the HFT desk: one per exchange, not one per coin)
          const sh = opts.share ? this.sharedStreams.get(`${exchangeId}|${opts.share}|${opts.sandbox ? 'test' : 'live'}`) : null;
          if (sh) {
            ex = sh.ex;
            sh.refs.add(sid);
          } else {
            // a slow line gets longer to open a connection (the default 10 s was timing out)
            ex = guardHyperliquid(new Cls({ enableRateLimit: true, newUpdates: true, timeout: 30_000 }), this.hl);
            ex.novusShared = true;
            this.patient(ex);
            // testnet bots must read testnet prices, not the live market
            if (opts.sandbox) ex.setSandboxMode(true);
            if (opts.share) this.sharedStreams.set(`${exchangeId}|${opts.share}|${opts.sandbox ? 'test' : 'live'}`, { ex, refs: new Set([sid]) });
          }
          state.ex = ex;
          state.shareKey = opts.share ? `${exchangeId}|${opts.share}|${opts.sandbox ? 'test' : 'live'}` : null;
          await this.ready(ex);
          if (!ex.markets[symbol]) throw Object.assign(new Error(`${symbol} not listed on ${ex.name}`), { final: true });
          break;
        } catch (e) {
          if (state.stop) return;
          const why = String(e?.message ?? e);
          // a market that is not there will not appear by asking again
          if (e?.final) return void status('error', why);
          status('error', `${why} — trying again in ${Math.round(wait / 1000)} s`);
          this.dropStream(sid, state, ex);
          await sleep(wait);
          wait = Math.min(wait * 2, 60_000);
        }
      }
      if (state.stop) return;
      // (with `mid`: open once something has really come over the connection — it may still be opening, or refused)
      if (!opts.mid) status('open');
      // trades only (the order-flow recorder): no order book, no price polling — the lightest feed there is
      // best bid and ask only (the HFT desk's leader market): the exchange's fastest stream, nothing else
      if (opts.topOnly) return void (await Promise.allSettled([this.topLoop(state, ex, symbol, emit, status)]));
      // the HFT desk: trades and the book, a book every `bookMs` (default 200) and `depth` levels deep — no price polling
      const loops = [this.tradeLoop(state, ex, symbol, emit, status, Boolean(opts.mid))];
      if (opts.mid && ex.has.watchTicker) loops.push(this.midLoop(state, ex, symbol, emit));
      if (!opts.tradesOnly) loops.push(this.bookLoop(state, ex, symbol, emit, opts));
      if (!opts.tradesOnly && !opts.noStats) loops.push(this.statsLoop(state, ex, symbol, emit));
      if (opts.liquidations && ex.markets[symbol].contract && ex.has.watchLiquidations) loops.push(this.liquidationLoop(state, ex, symbol, emit));
      await Promise.allSettled(loops);
    })();
  }

  async tradeLoop(state, ex, symbol, emit, status, failing = false) {
    const seen = new Set();
    let lastT = 0;
    const push = (trades) => {
      const out = [];
      for (const t of trades) {
        const key = t.id ?? `${t.timestamp}-${t.price}-${t.amount}`;
        if (t.timestamp < lastT || seen.has(key)) continue;
        seen.add(key);
        out.push({ p: t.price, q: t.amount, s: t.side === 'sell' ? 'sell' : 'buy', t: t.timestamp });
        lastT = Math.max(lastT, t.timestamp);
      }
      if (seen.size > 5000) seen.clear();
      if (out.length) emit({ kind: 'trades', trades: out });
    };
    let wait = this.retryMs ?? 3000;
    // open again once its trades arrive, or the middle of its book on the same connection (a quiet coin: midLoop)
    state.back = () => {
      if (!failing || !state.asked) return;
      failing = false;
      wait = this.retryMs ?? 3000;
      status('open');
    };
    while (!state.stop) {
      try {
        state.asked = true;
        if (ex.has.watchTrades) push(await this.unstalled(ex, state, ex.watchTrades(symbol)));
        else {
          push(await ex.fetchTrades(symbol, lastT ? lastT : undefined));
          await sleep(1500);
        }
        state.back();
      } catch (e) {
        if (state.stop) return;
        failing = true;
        state.asked = false;
        this.slower(ex, e);
        status('error', String(e?.message ?? e));
        await this.pause(ex, wait);
        // longer each time: Hyperliquid refuses an address that opens more than thirty connections a minute
        wait = Math.min(wait * 2, 15_000);
      }
    }
  }

  /**
   * How long a live connection may take to open. The library gives up after 10 seconds and starts over, so on a line
   * that needs 11 it never opened at all: 20 seconds now, and 45 once that was not enough. Everything that comes over
   * the connection counts as a sign of life (a pong, another coin's price), not this coin's trades alone.
   */
  patient(ex) {
    if (!ex.options || typeof ex.handleMessage !== 'function') return;
    const ws = (ex.options.ws ??= {});
    ws.connectionTimeout = 20_000;
    ws.maxPingPongMisses = 3;
    // the loops wait between tries themselves: the library's own pauses on top grew to a minute
    ws.backoff = { ...ws.backoff, max: 4000 };
    const handle = ex.handleMessage;
    ex.handleMessage = function (client, message) {
      ex.novusHeard = Date.now();
      return handle.call(ex, client, message);
    };
  }

  slower(ex, e) {
    const ws = ex.options?.ws;
    if (ws?.connectionTimeout && /connection timeout/i.test(String(e?.message ?? e))) ws.connectionTimeout = 45_000;
  }

  /** a wait before the next try, cut short once the shared connection is up again */
  async pause(ex, ms) {
    const t0 = Date.now();
    await sleep(Math.min(ms, 3000));
    while (Date.now() - t0 < ms && !((ex.novusHeard ?? 0) > t0)) await sleep(Math.min(500, ms));
  }

  /**
   * A connection can go quiet without closing (a router or a sleeping computer drops it): every feed on it waits for
   * ever, still "open", and the charts stand still. When nothing at all has come over a connection for a while it is
   * closed, and its feeds open a fresh one. A market that is simply quiet is given longer each time.
   */
  unstalled(ex, state, p) {
    const base = this.stallMs ?? (state.shareKey ? 30_000 : 180_000);
    ex.novusHeard ??= Date.now();
    let t;
    const quiet = new Promise((_, reject) => {
      const look = () => {
        const limit = Math.min(15 * 60_000, base * 2 ** (ex.novusStalls ?? 0));
        if (state.stop) return;
        // still opening: that has its own time limit
        if (Object.values(ex.clients ?? {}).some((c) => c && !c.isConnected)) ex.novusHeard = Date.now();
        if (Date.now() - ex.novusHeard < limit) {
          t = setTimeout(look, Math.min(15_000, limit / 3));
          return void t.unref?.();
        }
        ex.novusHeard = Date.now();
        ex.novusStalls = (ex.novusStalls ?? 0) + 1;
        void Promise.resolve()
          .then(() => ex.close?.())
          .catch(() => undefined);
        reject(Object.assign(new Error('the feed went quiet — reconnecting'), { quiet: true }));
      };
      t = setTimeout(look, Math.min(15_000, base / 3));
      t.unref?.();
    });
    p.catch(() => undefined);
    return Promise.race([p, quiet]).then(
      (v) => {
        clearTimeout(t);
        ex.novusHeard = Date.now();
        ex.novusStalls = 0;
        return v;
      },
      (e) => {
        clearTimeout(t);
        throw e;
      },
    );
  }

  /** the middle of the book as the exchange sends it: {kind:'mid', p}. A price between trades, for a chart to follow. */
  async midLoop(state, ex, symbol, emit) {
    let last = 0;
    let at = 0;
    let wait = this.retryMs ?? 3000;
    while (!state.stop) {
      try {
        const x = await ex.watchTicker(symbol);
        const p = Number(x?.info?.midPx) || (x?.bid > 0 && x?.ask > 0 ? (x.bid + x.ask) / 2 : x?.last ?? x?.close);
        // (the same price again now and then: it is still the price)
        if (p > 0 && !state.stop && (p !== last || Date.now() - at > 2000)) {
          last = p;
          at = Date.now();
          emit({ kind: 'mid', p });
        }
        if (p > 0 && !state.stop) state.back?.();
        wait = this.retryMs ?? 3000;
      } catch {
        if (state.stop) return;
        await this.pause(ex, wait);
        wait = Math.min(wait * 2, 15_000);
      }
    }
  }

  async bookLoop(state, ex, symbol, emit, opts = {}) {
    let last = 0;
    const every = Number.isFinite(opts.bookMs) ? Math.max(0, opts.bookMs) : 200;
    const depth = Number.isFinite(opts.depth) ? Math.max(1, opts.depth) : BOOK_DEPTH;
    while (!state.stop) {
      try {
        const ob = ex.has.watchOrderBook ? await ex.watchOrderBook(symbol) : await ex.fetchOrderBook(symbol, 100);
        const now = Date.now();
        // full-book snapshots, throttled (5/s by default) to keep IPC light
        if (now - last >= every) {
          last = now;
          emit({ kind: 'book', bids: ob.bids.slice(0, depth).map((l) => [l[0], l[1]]), asks: ob.asks.slice(0, depth).map((l) => [l[0], l[1]]), t: ob.timestamp ?? now });
        }
        if (!ex.has.watchOrderBook) await sleep(1000);
      } catch {
        if (state.stop) return;
        await sleep(3000);
      }
    }
  }

  /**
   * The best bid and ask only, as fast as the exchange sends them (Binance: the bookTicker stream):
   * {kind:'top', bid, ask, bq, aq, t}. Falls back to the ticker where there is no such stream.
   */
  async topLoop(state, ex, symbol, emit, status) {
    let failing = false;
    while (!state.stop) {
      try {
        let x;
        if (ex.has.watchBidsAsks) x = (await ex.watchBidsAsks([symbol]))?.[symbol];
        else if (ex.has.watchTicker) x = await ex.watchTicker(symbol);
        else {
          x = await ex.fetchTicker(symbol);
          await sleep(1000);
        }
        if (x && x.bid > 0 && x.ask > 0) emit({ kind: 'top', bid: x.bid, ask: x.ask, bq: x.bidVolume ?? 0, aq: x.askVolume ?? 0, t: x.timestamp ?? Date.now() });
        if (failing) {
          failing = false;
          status('open');
        }
      } catch (e) {
        if (state.stop) return;
        failing = true;
        status('error', String(e?.message ?? e));
        await sleep(3000);
      }
    }
  }

  /** Forced orders on this market (perpetuals): {t, p, q, side}, side 'sell' = longs liquidated. */
  async liquidationLoop(state, ex, symbol, emit) {
    let fails = 0;
    while (!state.stop) {
      try {
        const list = await ex.watchLiquidations(symbol);
        fails = 0;
        const items = list.filter((l) => l.price > 0).map((l) => ({ t: l.timestamp ?? Date.now(), p: l.price, q: l.baseValue ?? l.contracts ?? 0, side: l.side === 'buy' ? 'buy' : 'sell' }));
        if (items.length) emit({ kind: 'liquidations', items });
      } catch {
        if (state.stop || ++fails > 5) return; // not offered here: run without it
        await sleep(3000);
      }
    }
  }

  async statsLoop(state, ex, symbol, emit) {
    const market = ex.markets[symbol];
    let n = 0;
    while (!state.stop) {
      const stats = {};
      // Hyperliquid: every number from its market snapshot, one request shared by every feed (hlGate.mjs)
      if (ex.id === 'hyperliquid' && typeof ex.publicPostInfo === 'function') {
        try {
          Object.assign(stats, statsFromSnapshot(await ex.publicPostInfo({ type: 'metaAndAssetCtxs' }), market?.info?.name ?? market?.base) ?? {});
        } catch {
          /* optional */
        }
        for (const k of Object.keys(stats)) if (stats[k] === undefined || stats[k] === null) delete stats[k];
        emit({ kind: 'stats', stats });
        for (let i = 0; i < 10 && !state.stop; i++) await sleep(500);
        continue;
      }
      try {
        const t = await ex.fetchTicker(symbol);
        Object.assign(stats, { last: t.last, change24hPct: t.percentage, high24h: t.high, low24h: t.low, volume24hUsd: t.quoteVolume, markPrice: t.markPrice, indexPrice: t.indexPrice });
      } catch {
        /* ticker optional */
      }
      if (market?.contract && n % 6 === 0) {
        try {
          if (ex.has.fetchFundingRate) {
            const f = await ex.fetchFundingRate(symbol);
            Object.assign(stats, { fundingRate: f.fundingRate, nextFundingTime: f.fundingTimestamp ?? f.nextFundingTimestamp, markPrice: f.markPrice ?? stats.markPrice, indexPrice: f.indexPrice ?? stats.indexPrice });
          }
        } catch {
          /* optional */
        }
        try {
          if (ex.has.fetchOpenInterest) {
            const oi = await ex.fetchOpenInterest(symbol);
            Object.assign(stats, { openInterest: oi.openInterestAmount, openInterestUsd: oi.openInterestValue });
          }
        } catch {
          /* optional */
        }
      }
      for (const k of Object.keys(stats)) if (stats[k] === undefined || stats[k] === null) delete stats[k];
      emit({ kind: 'stats', stats });
      n++;
      for (let i = 0; i < 10 && !state.stop; i++) await sleep(500);
    }
  }

  unsubscribe(sid) {
    const s = this.streams.get(sid);
    if (!s) return;
    s.stop = true;
    this.streams.delete(sid);
    this.dropStream(sid, s, s.ex);
  }

  /** a feed's connection closed — a shared one only once no feed uses it */
  dropStream(sid, state, ex) {
    if (!ex) return;
    const key = state?.shareKey;
    const sh = key ? this.sharedStreams.get(key) : null;
    if (sh && sh.ex === ex) {
      sh.refs.delete(sid);
      if (sh.refs.size) return;
      this.sharedStreams.delete(key);
    }
    void Promise.resolve()
      .then(() => ex.close?.())
      .catch(() => undefined);
  }

  closeAll() {
    for (const sid of [...this.streams.keys()]) this.unsubscribe(sid);
  }

  // ---------- private (API keys from the vault) ----------

  /** A rejected key becomes a checklist (testnet, permissions, IP, copy errors). */
  async explainKeyError(secretId, e, { futures = false, sandbox: tested } = {}) {
    if (!isKeyRejection(e)) return e;
    let sandbox = false;
    let exchange = '';
    try {
      const s = this.vault.reveal(secretId);
      sandbox = tested ?? s.fields.sandbox === 'true';
      exchange = s.exchange ?? '';
    } catch {
      /* key gone */
    }
    const name = this.privateCache.get(secretId)?.name ?? exchange;
    return new Error(keyChecklist({ exchange: name, sandbox, futures, ip: await publicIp(), original: String(e?.message ?? e) }));
  }

  /**
   * Check a key against the live exchange or its testnet (default: as the
   * key is saved). Read-only: it never places an order. Reports the balance
   * (zero is fine before a deposit), futures access, the key's permissions
   * where the exchange publishes them (Binance), and the public IP the
   * exchange sees, for the key's IP whitelist.
   */
  async testKey(secretId, { env } = {}) {
    const s = this.vault.reveal(secretId);
    const saved = s.fields.sandbox === 'true' ? 'testnet' : 'live';
    const environment = env === 'live' || env === 'testnet' ? env : saved;
    const sandbox = environment === 'testnet';
    // the saved setting uses the cached client; the other environment a throwaway one
    const ex = environment === saved ? this.privateExchange(secretId) : this.buildPrivate(s, sandbox);
    const ipLookup = publicIp();
    try {
      let bal;
      try {
        bal = await ex.fetchBalance();
      } catch (e) {
        throw await this.explainKeyError(secretId, e, { sandbox });
      }
      const assets = Object.entries(bal.total ?? {}).filter(([, v]) => v).length;
      const out = { ok: true, exchange: ex.name, environment, saved, assets, futures: null, futuresError: null, permissions: null, ip: null, checks: null };
      if (ex.id === HL) {
        out.checks = await this.hyperliquidChecks(ex, s.fields);
        if (out.checks.some((c) => c.ok === false)) out.ok = false;
      }
      if (ex.id === 'binance') {
        try {
          await ex.fetchBalance({ type: 'future' });
          out.futures = true;
        } catch (e) {
          out.futures = false;
          out.futuresError = isKeyRejection(e)
          ? 'not enabled on this key. Binance shows the “Enable Futures” box only after you open a Futures account (Derivatives → USDⓈ-M Futures → Open now); then tick it in API Management and transfer USDT from Spot to the Futures wallet'
          : String(e?.message ?? e);
        }
        // what the key may do, straight from Binance (live only: the testnet has no such endpoint)
        if (!sandbox && typeof ex.sapiGetAccountApiRestrictions === 'function') {
          try {
            const r = await ex.sapiGetAccountApiRestrictions();
            out.permissions = {
              reading: Boolean(r.enableReading),
              spotTrading: Boolean(r.enableSpotAndMarginTrading),
              futures: Boolean(r.enableFutures),
              withdrawals: Boolean(r.enableWithdrawals),
              ipRestricted: Boolean(r.ipRestrict),
            };
          } catch {
            /* optional */
          }
        }
      }
      out.ip = await ipLookup;
      return out;
    } finally {
      if (ex !== this.privateCache.get(secretId)) void ex.close?.()?.catch?.(() => undefined);
    }
  }

  /**
   * An account's balances, positions and orders. One request at a time for a key (windows asking together share
   * it); a part that a slow line lost is asked for once more, and if it still does not come the last good one is
   * returned with `stale` (when it was read) — a blip never empties the desk.
   */
  account(secretId, symbol) {
    const key = `${secretId}|${symbol ?? ''}`;
    this.accountCalls ??= new Map();
    let p = this.accountCalls.get(key);
    if (!p) {
      p = this.readAccount(secretId, symbol).finally(() => this.accountCalls.delete(key));
      this.accountCalls.set(key, p);
    }
    return p;
  }

  async readAccount(secretId, symbol) {
    const key = `${secretId}|${symbol ?? ''}`;
    this.lastAccounts ??= new Map();
    const last = this.lastAccounts.get(key);
    let out;
    try {
      out = await this.askAccount(secretId, symbol);
    } catch (e) {
      if (!last || !isSlowLine(e)) throw e;
      return { ...last.out, errors: {}, stale: last.at, note: String(e?.message ?? e) };
    }
    const slow = Object.keys(out.errors).filter((k) => out.slow.has(k));
    delete out.slow;
    if (slow.length && last) {
      const part = { balances: 'balances', positions: 'positions', openOrders: 'openOrders', myTrades: 'myTrades' };
      const errors = { ...out.errors };
      for (const k of slow) {
        out[part[k]] = last.out[part[k]];
        delete errors[k];
      }
      return { ...out, errors, stale: last.at, note: out.errors[slow[0]] };
    }
    if (!Object.keys(out.errors).length) this.lastAccounts.set(key, { at: Date.now(), out });
    return out;
  }

  /** the last good read of an account at once (null: none yet), for a desk that opens before the exchange answers */
  accountNow(secretId, symbol) {
    const last = this.lastAccounts?.get(`${secretId}|${symbol ?? ''}`);
    return last ? { ...last.out, stale: last.at } : null;
  }

  async askAccount(secretId, symbol) {
    const ex = this.privateExchange(secretId);
    await this.ready(ex);
    const slow = new Set();
    /** a read asked once more when the line, not the exchange, failed it */
    const ask = async (name, fn) => {
      try {
        return await fn();
      } catch (e) {
        if (!isSlowLine(e)) throw e;
        await sleep(this.accountRetryMs ?? 800);
        try {
          return await fn();
        } catch (e2) {
          if (isSlowLine(e2)) slow.add(name);
          throw e2;
        }
      }
    };
    const out = { exchange: ex.name, balances: [], positions: [], openOrders: [], myTrades: [], errors: {}, slow };
    const balances = async () => {
      try {
        const bal = await ask('balances', () => ex.fetchBalance());
        out.balances = Object.keys(bal.total ?? {})
          .filter((c) => bal.total[c])
          .map((c) => ({ currency: c, total: bal.total[c], free: bal.free?.[c] ?? null, used: bal.used?.[c] ?? null }));
      } catch (e) {
        out.errors.balances = String((await this.explainKeyError(secretId, e))?.message ?? e);
      }
    };
    const positions = async () => {
      if (ex.has.fetchPositions) {
        try {
          const ps = await ask('positions', () => ex.fetchPositions());
          out.positions = ps
            .filter((p) => p.contracts || p.notional)
            .map((p) => ({ symbol: p.symbol, side: p.side, contracts: p.contracts, notional: p.notional, entryPrice: p.entryPrice, markPrice: p.markPrice, unrealizedPnl: p.unrealizedPnl, leverage: p.leverage, liquidationPrice: p.liquidationPrice }));
        } catch (e) {
          out.errors.positions = isKeyRejection(e) ? `futures access refused — tick “Enable Futures” on this API key (or check its IP restriction). (${String(e?.message ?? e)})` : String(e?.message ?? e);
        }
      }
    };
    const orders = async () => {
      if (ex.has.fetchOpenOrders) {
        try {
          // all symbols when the venue allows it (CCXT warns by throwing unless told not to)
          ex.options.warnOnFetchOpenOrdersWithoutSymbol = false;
          let os;
          try {
            os = await ask('openOrders', () => ex.fetchOpenOrders());
          } catch (e) {
            if (!symbol || !ex.markets[symbol]) throw e;
            os = await ex.fetchOpenOrders(symbol);
          }
          out.openOrders = os.map((o) => ({ id: o.id, symbol: o.symbol, side: o.side, type: o.type, price: o.price, amount: o.amount, filled: o.filled, status: o.status, time: o.timestamp }));
        } catch (e) {
          out.errors.openOrders = String(e?.message ?? e);
        }
      }
    };
    const mine = async () => {
      if (ex.has.fetchMyTrades && symbol && ex.markets[symbol]) {
        try {
          const ts = await ask('myTrades', () => ex.fetchMyTrades(symbol, undefined, 50));
          out.myTrades = ts.map((t) => ({ id: t.id, symbol: t.symbol, side: t.side, price: t.price, amount: t.amount, cost: t.cost, fee: t.fee?.cost ?? null, feeCurrency: t.fee?.currency ?? null, time: t.timestamp }));
        } catch (e) {
          out.errors.myTrades = String(e?.message ?? e);
        }
      }
    };
    // Hyperliquid answers reads without a signature order: all at once; elsewhere one by one (nonces)
    if (ex.id === HL) await Promise.all([balances(), positions(), orders(), mine()]);
    else for (const part of [balances, positions, orders, mine]) await part();
    return out;
  }

  // ---------- trading ----------

  /** The key's plaintext record, only when trading was switched on for it. */
  tradingKey(secretId) {
    const s = this.vault.reveal(secretId);
    if (s.kind !== 'exchange') throw new Error('this key is not an exchange key');
    if (s.fields.trading !== 'enabled') throw new Error('Trading is off for this key. Edit it in 🔑 Keys and tick “Allow trading”.');
    return s;
  }

  limits() {
    return sanitizeLimits(this.db?.get('tradingLimits'));
  }

  setLimits(l) {
    const v = sanitizeLimits(l);
    this.db?.set('tradingLimits', v);
    return v;
  }

  log(row) {
    try {
      this.db?.logOrder(row);
    } catch (e) {
      console.warn('order log', e?.message ?? e);
    }
  }

  async refPrice(ex, symbol) {
    const t = await ex.fetchTicker(symbol);
    const mid = t.bid && t.ask ? (t.bid + t.ask) / 2 : undefined;
    const p = t.last ?? t.close ?? mid;
    if (!(p > 0)) throw new Error(`no price for ${symbol}`);
    return { price: p, bid: t.bid ?? null, ask: t.ask ?? null };
  }

  /** USD value of one unit of a non-dollar quote currency (e.g. BTC, EUR). */
  async quoteUsd(ex, quote) {
    for (const s of [`${quote}/USDT`, `${quote}/USD`, `${quote}/USDC`]) {
      if (!ex.markets[s]) continue;
      try {
        return (await this.refPrice(ex, s)).price;
      } catch {
        /* try the next pair */
      }
    }
    const inv = [`USDT/${quote}`, `USDC/${quote}`, `USD/${quote}`].find((s) => ex.markets[s]);
    if (inv) return 1 / (await this.refPrice(ex, inv)).price;
    return NaN;
  }

  /** Everything the order ticket needs for one market on one key. */
  async marketInfo(secretId, symbol) {
    const s = this.vault.reveal(secretId);
    const ex = this.privateExchange(secretId);
    await this.ready(ex);
    const m = ex.markets[symbol];
    if (!m) throw new Error(`${symbol} is not listed on ${ex.name}`);
    const px = await this.refPrice(ex, symbol);
    const out = {
      exchange: ex.name,
      exchangeId: s.exchange,
      label: s.label,
      sandbox: s.fields.sandbox === 'true',
      trading: s.fields.trading === 'enabled',
      symbol,
      base: m.base,
      quote: m.quote,
      settle: m.settle ?? null,
      type: m.type,
      contract: Boolean(m.contract),
      inverse: Boolean(m.inverse),
      contractSize: m.contractSize ?? 1,
      minAmount: m.limits?.amount?.min ?? null,
      minCost: m.limits?.cost?.min ?? null,
      last: px.price,
      bid: px.bid,
      ask: px.ask,
      maker: m.maker ?? null,
      taker: m.taker ?? null,
      maxLeverage: m.limits?.leverage?.max ?? null,
      canLeverage: Boolean(m.contract && ex.has.setLeverage),
      stops: Boolean(ex.has.createTriggerOrder ?? ex.has.createStopOrder ?? true),
      freeBase: null,
      freeQuote: null,
      limits: this.limits(),
    };
    try {
      const bal = await ex.fetchBalance();
      out.freeBase = bal.free?.[m.base] ?? null;
      out.freeQuote = bal.free?.[m.settle ?? m.quote] ?? null;
    } catch {
      /* balances optional here */
    }
    return out;
  }

  /**
   * What a bot can size from, in quote currency: the settle-currency balance
   * on derivatives, quote plus held coins at the last price on spot.
   */
  async accountBalance(secretId, symbol) {
    const ex = this.privateExchange(secretId);
    await this.ready(ex);
    const m = ex.markets[symbol];
    if (!m) throw new Error(`${symbol} is not listed on ${ex.name}`);
    let bal;
    try {
      // Binance keeps spot and futures in separate wallets: ask for the one this market settles in
      bal = await ex.fetchBalance(m.contract && String(ex.id).startsWith('binance') ? { type: m.linear === false ? 'delivery' : 'future' } : {});
    } catch (e) {
      throw await this.explainKeyError(secretId, e, { futures: m.contract });
    }
    if (m.contract) return Number(bal.total?.[m.settle ?? m.quote] ?? 0);
    const { price } = await this.refPrice(ex, symbol);
    return Number(bal.total?.[m.quote] ?? 0) + Number(bal.total?.[m.base] ?? 0) * price;
  }

  /**
   * Money moved in or out of the account since `since` (deposits, withdrawals, transfers), from
   * the exchange's own record: [{ id, t, usd (+ in, − out), kind }]. Read-only. null where the
   * exchange has no such record here (the swarm then judges from the balance alone).
   */
  async transfers(secretId, since) {
    const ex = this.privateExchange(secretId);
    if (ex.id !== 'hyperliquid' || typeof ex.publicPostInfo !== 'function' || !ex.walletAddress) return null;
    await this.ready(ex);
    const rows = await this.read(ex, () => ex.publicPostInfo({ type: 'userNonFundingLedgerUpdates', user: ex.walletAddress, startTime: Math.max(0, Math.floor(since)) }), 'deposits and withdrawals');
    return perpFlows(rows, ex.walletAddress);
  }

  /**
   * Derivatives only: isolated margin (a position can lose at most its own
   * margin, never the rest of the account) and the given leverage. Returns
   * notes for anything the exchange would not change.
   */
  async prepareMargin(secretId, symbol, leverage) {
    const ex = this.privateExchange(secretId);
    await this.ready(ex);
    const m = ex.markets[symbol];
    if (!m?.contract) return [];
    const notes = [];
    // Hyperliquid sets isolated margin together with the leverage (below)
    if (ex.id === HL) {
      /* applyLeverage does both */
    } else if (ex.has.setMarginMode) {
      try {
        await ex.setMarginMode('isolated', symbol);
      } catch (e) {
        const msg = String(e?.message ?? e);
        if (!/no need|not modified|already|same|unchanged/i.test(msg)) notes.push(`could not switch to isolated margin: ${msg}`);
      }
    } else notes.push(`${ex.name} cannot set the margin mode through its API — choose isolated margin on the exchange`);
    try {
      await this.applyLeverage(ex, leverage, m);
    } catch (e) {
      notes.push(String(e?.message ?? e));
    }
    return notes;
  }

  async applyLeverage(ex, leverage, market) {
    const lev = Math.round(Number(leverage));
    if (!(lev >= 1 && lev <= 200)) throw new Error('leverage must be between 1 and 200');
    if (!market.contract) throw new Error('leverage applies to derivatives; this is a spot market');
    if (!ex.has.setLeverage) throw new Error(`${ex.name} does not support setting leverage through its API — set it on the exchange, then clear the leverage field`);
    try {
      // Hyperliquid: cross margin unless asked, and never above the coin's cap
      if (ex.id === HL) await ex.setLeverage(capLeverage(lev, market), market.symbol, { marginMode: 'isolated' });
      else await ex.setLeverage(lev, market.symbol);
    } catch (e) {
      const msg = String(e?.message ?? e);
      // exchanges report "already at this leverage" as an error
      if (!/not modified|no need|same|unchanged|not changed/i.test(msg)) throw new Error(`could not set leverage: ${msg}`);
    }
  }

  /**
   * opts.hft (the HFT desk only — never from the renderer): the order already passed the desk's own risk
   * gate, so the ticket's manual limits (the $ cap and orders a minute) do not hold it back.
   */
  async placeOrder(secretId, req, opts = {}) {
    const hft = opts?.hft === true;
    const row = { action: 'place', secretId, symbol: req?.symbol, side: req?.side, type: req?.type, status: 'rejected' };
    try {
      const s = this.tradingKey(secretId);
      row.exchange = s.exchange;
      row.sandbox = s.fields.sandbox === 'true';
      const limits = this.limits();
      const ex = this.privateExchange(secretId);
      await this.ready(ex);
      const market = ex.markets[req.symbol];
      // the HFT desk passes the price from its live book (it is fresher than a ticker, and saves a round trip)
      const { price } = Number(req.refPx) > 0 ? { price: Number(req.refPx) } : await this.refPrice(ex, req.symbol);
      const quoteUsd = market && !USD_QUOTES.has(market.quote) ? await this.quoteUsd(ex, market.quote) : 1;
      // a spot close sells coins you hold: it may exceed the cap, but never what is held
      let capExempt = false;
      if (req.closeSpot) {
        if (!market || market.contract || req.side !== 'sell') throw new Error('closeSpot is only for selling a spot holding');
        const bal = await ex.fetchBalance();
        const held = bal.free?.[market.base] ?? 0;
        if (!(req.size <= held * 1.000001)) throw new Error(`cannot sell ${req.size} ${market.base}: only ${held} held`);
        capExempt = true;
      }
      let o = buildOrder(req, market, {
        refPrice: price,
        quoteUsd,
        limits,
        capExempt: capExempt || hft,
        amountToPrecision: (x) => Number(ex.amountToPrecision(req.symbol, x)),
        priceToPrecision: (x) => Number(ex.priceToPrecision(req.symbol, x)),
      });
      o = exchangeQuirks(ex.id, o, price);
      // reduce-only can never be larger than the position it reduces
      if (o.params.reduceOnly && market.contract && ex.has.fetchPositions) {
        const open = await this.positionContracts(ex, req.symbol, req.side === 'sell' ? 'long' : 'short').catch(() => null);
        if (open === 0) throw new Error(`no ${req.side === 'sell' ? 'long' : 'short'} position in ${req.symbol} to reduce`);
        if (open !== null && o.amount > open) o.amount = Number(ex.amountToPrecision(req.symbol, open));
      }
      Object.assign(row, { amount: o.amount, price: o.price, triggerPrice: o.params.triggerPrice, notionalUsd: o.notionalUsd });
      // orders that only reduce risk are never held back by the rate limit
      if (!o.params.reduceOnly && !capExempt && !hft) this.gate.take(limits.maxOrdersPerMinute);
      if (req.leverage) await this.applyLeverage(ex, req.leverage, market);
      row.status = 'error';
      const res = await ex.createOrder(o.symbol, o.type, o.side, o.amount, o.price, o.params);
      row.status = 'placed';
      row.orderId = res?.id ?? null;
      return {
        id: res?.id ?? null,
        status: res?.status ?? 'open',
        symbol: o.symbol,
        side: o.side,
        type: req.type,
        amount: o.amount,
        baseQty: o.baseQty,
        price: res?.average ?? o.price ?? res?.price ?? null,
        // the exchange's own average fill and fee, when it reports them (the trade journal measures real costs from these)
        average: Number.isFinite(res?.average) && res.average > 0 ? res.average : null,
        fee: Number.isFinite(res?.fee?.cost) ? { cost: res.fee.cost, currency: res.fee.currency ?? null } : null,
        filled: res?.filled ?? null,
        notionalUsd: o.notionalUsd,
        exchange: ex.name,
        sandbox: row.sandbox,
      };
    } catch (e) {
      row.message = String(e?.message ?? e);
      throw await this.explainKeyError(secretId, e, { futures: /:/.test(String(row.symbol ?? '')) });
    } finally {
      this.log(row);
    }
  }

  /** Where an order stands (exchange units): {status, filled, amount, average}. */
  async orderStatus(secretId, orderId, symbol) {
    const ex = this.privateExchange(secretId);
    await this.ready(ex);
    const o = await ex.fetchOrder(orderId, symbol);
    return { status: o.status ?? 'open', filled: o.filled ?? 0, amount: o.amount ?? null, average: o.average ?? o.price ?? null };
  }

  /** Cancelling only removes risk, so it works even with trading switched off. */
  async cancelOrder(secretId, orderId, symbol) {
    const row = { action: 'cancel', secretId, symbol, orderId, status: 'error' };
    try {
      const s = this.vault.reveal(secretId);
      row.exchange = s.exchange;
      row.sandbox = s.fields.sandbox === 'true';
      const ex = this.privateExchange(secretId);
      await this.ready(ex);
      await ex.cancelOrder(orderId, symbol);
      row.status = 'cancelled';
      return true;
    } catch (e) {
      row.message = String(e?.message ?? e);
      throw await this.explainKeyError(secretId, e, { futures: /:/.test(String(row.symbol ?? '')) });
    } finally {
      this.log(row);
    }
  }

  async cancelAll(secretId, symbol) {
    const row = { action: 'cancel-all', secretId, symbol: symbol ?? null, status: 'error' };
    try {
      const s = this.vault.reveal(secretId);
      row.exchange = s.exchange;
      row.sandbox = s.fields.sandbox === 'true';
      const ex = this.privateExchange(secretId);
      await this.ready(ex);
      let n = 0;
      if (ex.has.cancelAllOrders && symbol) {
        const r = await ex.cancelAllOrders(symbol);
        n = Array.isArray(r) ? r.length : 0;
      } else {
        ex.options.warnOnFetchOpenOrdersWithoutSymbol = false;
        const open = await ex.fetchOpenOrders(symbol);
        for (const o of open) {
          await ex.cancelOrder(o.id, o.symbol);
          n++;
        }
      }
      row.status = 'cancelled';
      row.message = `${n} orders`;
      return n;
    } catch (e) {
      row.message = String(e?.message ?? e);
      throw await this.explainKeyError(secretId, e, { futures: /:/.test(String(row.symbol ?? '')) });
    } finally {
      this.log(row);
    }
  }

  /**
   * The account's own fills in a symbol since a moment: the exchange's record of prices, sizes,
   * fees and realised profit (read-only). null when the venue cannot list them.
   */
  async myFills(secretId, symbol, since) {
    const ex = this.privateExchange(secretId);
    await this.ready(ex);
    if (!ex.has.fetchMyTrades) return null;
    const ts = await ex.fetchMyTrades(symbol, since, 500);
    return ts.map((t) => ({
      id: t.id ?? null,
      order: t.order ?? null,
      time: t.timestamp ?? 0,
      side: t.side,
      price: t.price,
      amount: t.amount,
      fee: Number.isFinite(t.fee?.cost) ? { cost: t.fee.cost, currency: t.fee.currency ?? null } : null,
      closedPnl: Number.isFinite(Number(t.info?.closedPnl)) ? Number(t.info.closedPnl) : null,
    }));
  }

  /**
   * The account's own fee rates on a market (fractions: 0.00035 = 3.5 bps; a negative maker fee is a
   * rebate) — the volume tier, staking and referral discounts included. null when the venue can't say.
   */
  async tradingFee(secretId, symbol) {
    const ex = this.privateExchange(secretId);
    await this.ready(ex);
    if (!ex.has.fetchTradingFee) return null;
    const f = await this.read(ex, () => ex.fetchTradingFee(symbol), 'fees');
    const maker = Number(f?.maker);
    const taker = Number(f?.taker);
    return Number.isFinite(maker) && Number.isFinite(taker) ? { maker, taker } : null;
  }

  /** Open contracts in a symbol (optionally one side); null when the venue can't say. */
  async positionContracts(exOrSecret, symbol, side) {
    const ex = typeof exOrSecret === 'string' ? this.privateExchange(exOrSecret) : exOrSecret;
    await this.ready(ex);
    if (!ex.has.fetchPositions) return null;
    const ps = await ex.fetchPositions([symbol]);
    return ps.filter((p) => p.symbol === symbol && (!side || p.side === side)).reduce((a, p) => a + Math.abs(p.contracts ?? 0), 0);
  }

  /** Flatten a derivatives position with a reduce-only market order. */
  async closePosition(secretId, symbol, side) {
    const row = { action: 'close', secretId, symbol, type: 'market', status: 'rejected' };
    try {
      const s = this.tradingKey(secretId);
      row.exchange = s.exchange;
      row.sandbox = s.fields.sandbox === 'true';
      const ex = this.privateExchange(secretId);
      await this.ready(ex);
      if (!ex.has.fetchPositions) throw new Error(`${ex.name} does not report positions through CCXT`);
      const ps = await ex.fetchPositions([symbol]);
      const p = ps.find((x) => x.symbol === symbol && Math.abs(x.contracts ?? 0) > 0 && (!side || x.side === side));
      const c = closeOrderFor(p);
      c.amount = Number(ex.amountToPrecision(symbol, c.amount));
      const o = exchangeQuirks(ex.id, c, ex.id === HL ? (await this.refPrice(ex, symbol)).price : undefined);
      Object.assign(row, { side: o.side, amount: o.amount });
      row.status = 'error';
      const res = await ex.createOrder(o.symbol, o.type, o.side, o.amount, o.price, o.params);
      row.status = 'placed';
      row.orderId = res?.id ?? null;
      return { id: res?.id ?? null, side: o.side, amount: o.amount };
    } catch (e) {
      row.message = String(e?.message ?? e);
      throw await this.explainKeyError(secretId, e, { futures: /:/.test(String(row.symbol ?? '')) });
    } finally {
      this.log(row);
    }
  }
}

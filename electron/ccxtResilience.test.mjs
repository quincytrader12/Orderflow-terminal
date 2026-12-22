// An exchange that stalls or fails once never stays broken: the history loads again on the next
// try, and a live stream never says "connecting" for ever.
import { describe, expect, it } from 'vitest';
import { CcxtService, deadline } from './ccxt-service.mjs';

const HOUR = 3_600_000;
const never = () => new Promise(() => {});

// (the newest candle a minute into the current hour: the clock ticking during a test never asks for one more page)
/** a fake exchange library; `script` decides, per connection (k) and attempt, what the exchange does */
function fakeLib(script) {
  let made = 0;
  class Fake {
    constructor() {
      this.id = 'fakex';
      this.name = 'FakeX';
      this.k = made++;
      this.tries = 0;
      this.timeframes = { '1h': '1h' };
      this.has = { watchTrades: true, watchOrderBook: true };
      this.closed = false;
    }
    // as CCXT does: the first attempt is remembered — a failed or stalled one too
    setMarkets(m) {
      this.markets = m;
    }
    loadMarkets() {
      if (this.marketsLoading === undefined) this.marketsLoading = Promise.resolve(script.markets(this.k, ++this.tries)).then((m) => (this.markets = m));
      return this.marketsLoading;
    }
    parseTimeframe() {
      return 3600;
    }
    fetchOHLCV(symbol, tf, since) {
      return script.candles ? script.candles(this.k) : [[Date.now() - 2 * HOUR, 1, 2, 0.5, 1.5, 10], [Date.now() - HOUR + 60_000, 1.5, 2, 1, 1.8, 12]];
    }
    fetchTicker() {
      return { last: 1 };
    }
    watchTrades() {
      return never();
    }
    watchOrderBook() {
      return never();
    }
    close() {
      this.closed = true;
      return Promise.resolve();
    }
  }
  return { lib: { fakex: Fake, pro: { fakex: Fake } }, made: () => made };
}
const MARKETS = { 'BTC/USDT': { symbol: 'BTC/USDT' } };
const svcWith = (script, o = {}) => {
  const f = fakeLib(script);
  const svc = new CcxtService({ list: () => [] }, { lib: f.lib });
  svc.marketsMs = o.marketsMs ?? 250;
  svc.readMs = o.readMs ?? 250;
  svc.retryMs = o.retryMs ?? 10;
  return { svc, made: f.made };
};

describe('history from an exchange that stalls or fails', () => {
  it('a market list that failed once is asked for again (CCXT alone kept the failure for good)', async () => {
    const { svc } = svcWith({ markets: (k) => (k === 0 ? Promise.reject(new Error('fetch failed')) : MARKETS) });
    await expect(svc.history('fakex', 'BTC/USDT', '1h', Date.now() - 3 * HOUR)).rejects.toThrow(/fetch failed/);
    const bars = await svc.history('fakex', 'BTC/USDT', '1h', Date.now() - 3 * HOUR);
    expect(bars.length).toBe(2);
  });

  it('a market list that never comes is given up on in time, and the next try uses a fresh connection', async () => {
    const { svc, made } = svcWith({ markets: (k) => (k === 0 ? never() : MARKETS) });
    await expect(svc.history('fakex', 'BTC/USDT', '1h', Date.now() - 3 * HOUR)).rejects.toThrow(/FakeX \(its market list\) did not answer/);
    expect((await svc.history('fakex', 'BTC/USDT', '1h', Date.now() - 3 * HOUR)).length).toBe(2);
    expect(made()).toBe(2);
  });

  it('a page of candles that stalls half-way is cut off, and the next try works', async () => {
    const { svc } = svcWith({ markets: () => MARKETS, candles: (k) => (k === 0 ? never() : [[Date.now() - HOUR, 1, 1, 1, 1, 1]]) });
    await expect(svc.history('fakex', 'BTC/USDT', '1h', Date.now() - 3 * HOUR)).rejects.toThrow(/BTC\/USDT candles\) did not answer/);
    expect((await svc.history('fakex', 'BTC/USDT', '1h', Date.now() - 3 * HOUR)).length).toBe(1);
  });

  it('a long download that runs out of time stops asking and hands back what came in, marked partial', async () => {
    const { svc } = svcWith({ markets: () => MARKETS });
    // the time already up before the first page: nothing to hand back
    await expect(svc.history('fakex', 'BTC/USDT', '1h', Date.now() - 3 * HOUR, 6000, { stopAt: Date.now() - 1 })).rejects.toThrow(/FakeX did not answer in time/);
    // pages keep coming but the time runs out after the first: that page is handed back, marked partial
    let pages = 0;
    const { svc: slow } = svcWith({ markets: () => MARKETS, candles: () => (pages++, [[Date.now() - 900 * HOUR + pages * 2 * HOUR, 1, 1, 1, 1, 1], [Date.now() - 900 * HOUR + pages * 2 * HOUR + HOUR, 1, 1, 1, 1, 1]]) });
    const stopAt = Date.now() + 40;
    const t0 = Date.now();
    const got = [];
    const orig = slow.read.bind(slow);
    slow.read = async (...a) => {
      const r = await orig(...a);
      await new Promise((ok) => setTimeout(ok, 50));
      return r;
    };
    const bars = await slow.history('fakex', 'BTC/USDT', '1h', Date.now() - 900 * HOUR, 6000, { stopAt });
    got.push(...bars);
    expect(bars.partial).toBe(true);
    expect(pages).toBe(1);
    expect(got).toHaveLength(2);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('Hyperliquid is asked for up to 5,000 candles at once (its whole store): one request where five went before', async () => {
    const f = fakeLib({ markets: () => MARKETS });
    const limits = [];
    class Hl extends f.lib.fakex {
      constructor() {
        super();
        this.id = 'hyperliquid';
        this.name = 'Hyperliquid';
      }
      fetchOHLCV(symbol, tf, since, limit) {
        limits.push(limit);
        return [[Date.now() - 2 * HOUR, 1, 2, 0.5, 1.5, 10], [Date.now() - HOUR + 60_000, 1.5, 2, 1, 1.8, 12]];
      }
    }
    const svc = new CcxtService({ list: () => [] }, { lib: { hyperliquid: Hl, fakex: f.lib.fakex, pro: {} } });
    svc.marketsMs = svc.readMs = 5000;
    expect(await svc.history('hyperliquid', 'BTC/USDT', '1h', Date.now() - 3 * HOUR)).toHaveLength(2);
    expect(await svc.history('fakex', 'BTC/USDT', '1h', Date.now() - 3 * HOUR)).toHaveLength(2);
    expect(limits).toEqual([5000]);
  });

  it('the time limit lets a quick answer through untouched', async () => {
    expect(await deadline(Promise.resolve(7), 50, 'x')).toBe(7);
    await expect(deadline(Promise.reject(new Error('no')), 50, 'x')).rejects.toThrow('no');
    await expect(deadline(never(), 20, 'Binance (candles)')).rejects.toMatchObject({ stalled: true, message: 'Binance (candles) did not answer in 0 s' });
  });
});

describe('a live stream never says "connecting" for ever', () => {
  const until = async (fn, ms = 2000) => {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    return fn();
  };

  it('a stalled, then a failed market list: it says so, tries again with a fresh connection, and opens', async () => {
    const { svc, made } = svcWith({ markets: (k) => (k === 0 ? never() : k === 1 ? Promise.reject(new Error('ECONNRESET')) : MARKETS) });
    const seen = [];
    svc.subscribe('s1', 'fakex', 'BTC/USDT', (m) => m.kind === 'status' && seen.push(m.error ? `${m.state}: ${m.error}` : m.state));
    expect(await until(() => seen.includes('open'))).toBe(true);
    svc.unsubscribe('s1');
    expect(seen[0]).toBe('connecting');
    expect(seen[1]).toMatch(/^error: FakeX \(its market list\) did not answer in 0 s — trying again in 0 s$/);
    expect(seen).toContain('error: ECONNRESET — trying again in 0 s');
    expect(seen.at(-1)).toBe('open');
    expect(made()).toBe(3);
  });

  it('a market that is not listed is said once, not retried', async () => {
    const { svc, made } = svcWith({ markets: () => ({}) });
    const seen = [];
    svc.subscribe('s2', 'fakex', 'NOPE/USDT', (m) => m.kind === 'status' && seen.push(m.error ? `${m.state}: ${m.error}` : m.state));
    await until(() => seen.length >= 2);
    await new Promise((r) => setTimeout(r, 60));
    svc.unsubscribe('s2');
    expect(seen).toEqual(['connecting', 'error: NOPE/USDT not listed on FakeX']);
    expect(made()).toBe(1);
  });

  it('stops retrying once the stream is closed', async () => {
    const { svc, made } = svcWith({ markets: () => Promise.reject(new Error('down')) }, { retryMs: 30 });
    svc.subscribe('s3', 'fakex', 'BTC/USDT', () => {});
    await new Promise((r) => setTimeout(r, 15));
    svc.unsubscribe('s3');
    const n = made();
    await new Promise((r) => setTimeout(r, 120));
    expect(made()).toBe(n);
  });
});

describe('a trades-only feed (the order-flow recorder)', () => {
  const run = async (opts) => {
    const { svc } = svcWith({ markets: () => MARKETS });
    const calls = { book: 0, ticker: 0, trades: 0 };
    const P = svc.lib.fakex.prototype;
    P.watchOrderBook = () => (calls.book++, never());
    P.fetchTicker = () => (calls.ticker++, { last: 1 });
    P.watchTrades = () => (calls.trades++, never());
    const seen = [];
    svc.subscribe('t1', 'fakex', 'BTC/USDT', (m) => m.kind === 'status' && seen.push(m.state), opts);
    const end = Date.now() + 2000;
    while (!seen.includes('open') && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30));
    svc.unsubscribe('t1');
    return calls;
  };
  it('streams trades and nothing else: no order book, no price polling (a full feed asks for both)', async () => {
    expect(await run({ tradesOnly: true })).toEqual({ book: 0, ticker: 0, trades: 1 });
    const full = await run({});
    expect(full.trades).toBe(1);
    expect(full.book).toBe(1);
  });
});

describe('one market list and one connection, not one per feed (v2.11.1: the lag on a slow line)', () => {
  const until = async (fn, ms = 2000) => {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    return fn();
  };
  const counting = () => {
    let loads = 0;
    const s = svcWith({ markets: () => (loads++, { ...MARKETS, 'ETH/USDT': { symbol: 'ETH/USDT' } }) });
    return { ...s, loads: () => loads };
  };

  it('feeds sharing a key use one connection, loading the market list once, closed only when the last one goes', async () => {
    const { svc, made, loads } = counting();
    const open = new Set();
    for (const [sid, sym] of [['a', 'BTC/USDT'], ['b', 'ETH/USDT']]) svc.subscribe(sid, 'fakex', sym, (m) => m.kind === 'status' && m.state === 'open' && open.add(sid), { share: 'hft' });
    expect(await until(() => open.size === 2)).toBe(true);
    expect(made()).toBe(1);
    expect(loads()).toBe(1);
    const ex = svc.streams.get('a').ex;
    svc.unsubscribe('a');
    await new Promise((r) => setTimeout(r, 10));
    expect(ex.closed).toBe(false);
    svc.unsubscribe('b');
    await new Promise((r) => setTimeout(r, 10));
    expect(ex.closed).toBe(true);
    expect(svc.sharedStreams.size).toBe(0);
  });

  it('separate feeds still get their own connection, but the market list is downloaded once and reused', async () => {
    const { svc, made, loads } = counting();
    const open = new Set();
    for (const sid of ['x', 'y', 'z']) svc.subscribe(sid, 'fakex', 'BTC/USDT', (m) => m.kind === 'status' && m.state === 'open' && open.add(sid));
    expect(await until(() => open.size === 3)).toBe(true);
    expect(made()).toBe(3);
    expect(loads()).toBe(1);
    for (const sid of ['x', 'y', 'z']) svc.unsubscribe(sid);
  });
});

describe('the live account on a slow line', () => {
  const timeout = () => Object.assign(new Error('hyperliquid POST https://api.hyperliquid.xyz/info request timed out (30000 ms)'), { constructor: { name: 'RequestTimeout' } });
  /** a pretend Hyperliquid: `net` says what each read does, call by call */
  function desk(net = {}) {
    const calls = { markets: 0, balance: 0, positions: 0, orders: 0 };
    class Hl {
      constructor() {
        this.id = 'hyperliquid';
        this.name = 'Hyperliquid';
        this.options = {};
        this.has = { fetchPositions: true, fetchOpenOrders: true, fetchMyTrades: true, watchTrades: true };
      }
      setMarkets(m) {
        this.markets = m;
      }
      async loadMarkets() {
        calls.markets++;
        return (this.markets = MARKETS);
      }
      ethGetAddressFromPrivateKey() {
        return 'agent';
      }
      async fetchBalance() {
        if (net.balance?.(++calls.balance)) throw timeout();
        return { total: { USDC: 100 }, free: {}, used: {} };
      }
      async fetchPositions() {
        if (net.positions?.(++calls.positions)) throw timeout();
        return [];
      }
      async fetchOpenOrders() {
        calls.orders++;
        return [];
      }
      async close() {}
    }
    const svc = new CcxtService({ list: () => [], reveal: () => ({ kind: 'exchange', exchange: 'hyperliquid', fields: { walletAddress: '0x' + 'a'.repeat(40), privateKey: 'k' } }) }, { lib: { hyperliquid: Hl, pro: { hyperliquid: Hl } } });
    svc.accountRetryMs = 1;
    return { svc, calls };
  }

  it('uses the market list the feeds loaded, even an old one, instead of loading its own', async () => {
    const { svc, calls } = desk();
    await svc.ready(svc.publicExchange('hyperliquid'));
    expect(calls.markets).toBe(1);
    for (const c of svc.marketCache.values()) c.at -= 3 * 24 * HOUR;
    const a = await svc.account('k1');
    expect(a.balances).toEqual([{ currency: 'USDC', total: 100, free: null, used: null }]);
    // the renewal runs behind it, on a connection of its own
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.markets).toBe(2);
  });

  it('asks a lost read once more, and windows asking together share one read', async () => {
    const { svc, calls } = desk({ balance: (n) => n === 1 });
    const [a, b] = await Promise.all([svc.account('k1'), svc.account('k1')]);
    expect(a.errors).toEqual({});
    expect(b).toBe(a);
    expect(calls.balance).toBe(2);
  });

  it('keeps the last good balance through an outage and says how old it is', async () => {
    let down = false;
    const { svc } = desk({ balance: () => down });
    expect(svc.accountNow('k1')).toBeNull();
    await svc.account('k1');
    down = true;
    const a = await svc.account('k1');
    expect(a.balances[0].total).toBe(100);
    expect(a.stale).toBeGreaterThan(0);
    expect(a.errors.balances).toBeUndefined();
    expect(svc.accountNow('k1').balances[0].total).toBe(100);
  });
});

describe('a feed that goes quiet without closing', () => {
  it('is reconnected, and trades flow again', async () => {
    let live = false;
    let closed = 0;
    class Fx {
      constructor() {
        this.id = 'fakex';
        this.name = 'FakeX';
        this.has = { watchTrades: true };
      }
      setMarkets(m) {
        this.markets = m;
      }
      async loadMarkets() {
        return (this.markets = MARKETS);
      }
      async watchTrades() {
        if (!live) return never();
        await new Promise((r) => setTimeout(r, 5));
        return [{ id: String(Math.random()), timestamp: Date.now(), price: 1, amount: 1, side: 'buy' }];
      }
      async close() {
        closed++;
        live = true;
      }
    }
    const svc = new CcxtService({ list: () => [] }, { lib: { fakex: Fx, pro: { fakex: Fx } } });
    svc.stallMs = 60;
    svc.retryMs = 5;
    const seen = [];
    svc.subscribe('s1', 'fakex', 'BTC/USDT', (e) => seen.push(e.kind === 'status' ? e.state : e.kind), { tradesOnly: true });
    await new Promise((r) => setTimeout(r, 400));
    svc.unsubscribe('s1');
    expect(closed).toBeGreaterThan(0);
    expect(seen).toContain('error');
    expect(seen.filter((x) => x === 'trades').length).toBeGreaterThan(3);
    expect(seen.lastIndexOf('open')).toBeGreaterThan(seen.indexOf('error'));
  });
});

describe('the price between trades', () => {
  it('Hyperliquid\'s own message gives the middle of the book, passed on when it moves', async () => {
    const ccxt = (await import('ccxt')).default;
    const real = new ccxt.pro.hyperliquid();
    real.setMarkets([{ id: '0', symbol: 'ETH/USDC:USDC', base: 'ETH', quote: 'USDC', settle: 'USDC', baseName: 'ETH', type: 'swap', swap: true, spot: false, contract: true, active: true, precision: {}, limits: {} }]);
    const mids = ['3000.5', '3000.5', '3001.5'];
    let i = 0;
    let got;
    const ctx = (midPx) => ({ channel: 'activeAssetCtx', data: { coin: 'ETH', ctx: { funding: '0.00001', openInterest: '1', prevDayPx: '2900', dayNtlVlm: '1', premium: '0', oraclePx: '2999', markPx: '2998', midPx, impactPxs: ['3000', '3001'], dayBaseVlm: '1' } } });
    real.watchTicker = async () => {
      if (i >= mids.length) return never();
      real.handleActiveAssetCtx({ resolve: (t) => (got = t) }, ctx(mids[i++]));
      return got;
    };
    const svc = new CcxtService({ list: () => [] }, { lib: ccxt });
    const seen = [];
    const state = { stop: false };
    void svc.midLoop(state, real, 'ETH/USDC:USDC', (e) => seen.push(e));
    await new Promise((r) => setTimeout(r, 20));
    state.stop = true;
    expect(seen).toEqual([{ kind: 'mid', p: 3000.5 }, { kind: 'mid', p: 3001.5 }]);
  });
});

describe('a slow line to Hyperliquid', () => {
  /** a connection that times out twice before it opens; one busy coin, one that never trades */
  const lib = () => {
    const made = [];
    class Hl {
      constructor() {
        this.has = { watchTrades: true, watchTicker: true };
        this.options = {};
        this.tries = 0;
        made.push(this);
      }
      handleMessage() {}
      setMarkets(m) {
        this.markets = m;
      }
      async loadMarkets() {
        return (this.markets = { 'BTC/USDT': { symbol: 'BTC/USDT' }, 'ETH/USDT': { symbol: 'ETH/USDT' } });
      }
      async up() {
        await new Promise((r) => setTimeout(r, 5));
        if (this.options.ws.connectionTimeout < 45_000 || this.tries++ < 3) throw new Error('Connection to wss://x failed due to a connection timeout');
      }
      async watchTrades(sym) {
        await this.up();
        if (sym === 'ETH/USDT') return never();
        return [{ id: String(Math.random()), timestamp: Date.now(), price: 1, amount: 1, side: 'buy' }];
      }
      async watchTicker() {
        await this.up();
        return { info: { midPx: String(1 + Math.random()) } };
      }
    }
    return { made, lib: { fakex: Hl, pro: { fakex: Hl } } };
  };

  it('gets longer to connect after a timeout, and a coin nobody trades is live from its price', async () => {
    const { made, lib: L } = lib();
    const svc = new CcxtService({ list: () => [] }, { lib: L });
    svc.retryMs = 5;
    const seen = { BTC: [], ETH: [] };
    for (const c of ['BTC', 'ETH']) svc.subscribe(c, 'fakex', `${c}/USDT`, (e) => e.kind === 'status' && seen[c].push(e.state), { share: 'hft', tradesOnly: true, mid: true });
    await new Promise((r) => setTimeout(r, 400));
    for (const c of ['BTC', 'ETH']) svc.unsubscribe(c);
    expect(made.length).toBe(1);
    expect(made[0].options.ws.connectionTimeout).toBe(45_000);
    for (const c of ['BTC', 'ETH']) {
      // never called live before something came over the connection
      expect(seen[c].slice(0, 2)).toEqual(['connecting', 'error']);
      expect(seen[c].at(-1)).toBe('open');
    }
  });

  it('anything heard counts as a sign of life, and a connection still opening is not cut off', async () => {
    const { lib: L } = lib();
    const svc = new CcxtService({ list: () => [] }, { lib: L });
    const ex = new L.fakex();
    svc.patient(ex);
    ex.handleMessage({}, { channel: 'pong' });
    expect(Date.now() - ex.novusHeard).toBeLessThan(1000);
    let closed = 0;
    ex.close = async () => closed++;
    ex.clients = { a: { isConnected: false } };
    svc.stallMs = 40;
    svc.unstalled(ex, { stop: false }, never()).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 150));
    expect(closed).toBe(0);
    ex.clients.a.isConnected = true;
    await new Promise((r) => setTimeout(r, 150));
    expect(closed).toBeGreaterThan(0);
  });
});

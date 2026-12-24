// The Forge's live orders on Hyperliquid. A bot's entry is the order its paper twin placed (a resting
// post-only limit at its price, or an immediate order); the moment it fills, the stop and the target go
// to the exchange as reduce-only orders — a stop-market at the stop and a resting limit at the target —
// so the position is protected by the exchange itself, whether or not Novus Ordo is running. Every few
// seconds the book is checked: one side filled → the other is cancelled; the longest hold passed → both
// cancelled and the position closed; the breakeven rule moves the stop. Positions are saved, and on
// start-up each one is checked against the exchange before anything else happens.

import { managed, fading, PM, MAX_HOLD } from './sim.mjs';
import { COUNT } from './gauge.mjs';
const DONE = new Set(['closed', 'canceled', 'cancelled', 'expired', 'rejected']);

/** the price the test would have had at the exit: the stop's or the target's own, else the price then */
const exitPxOf = (p, px, makerOut) => (makerOut ? p.target : p.stopHit ? p.stop : px);

export const hlSymbol = (coin) => `${coin}/USDC:USDC`;

/**
 * @param o.ccxt      the exchange service (placeOrder, orderStatus, cancelOrder, positionContracts, closePosition)
 * @param o.secretOf  () => the Hyperliquid API-wallet key id ('' when none)
 * @param o.priceOf   (coin) => the last price (the desk's feed)
 * @param o.onClosed  (trade) => void: a live trade finished
 * @param o.onCost    ({ id, coin, real, assumed, riskBps }) => void: what a finished trade really cost, in bps of its size
 * @param o.onMissed  ({ id, coin }) => void: an entry that never filled
 * @param o.say       (text, level) => void
 */
export class ForgeLive {
  constructor({ ccxt, secretOf = () => '', priceOf = () => NaN, onClosed = () => {}, onCost = () => {}, onMissed = () => {}, say = () => {}, now = Date.now, fees = { makerBps: 1.5, takerBps: 4.5 }, slipBps = 1, settleMs = 4000 } = {}) {
    this.ccxt = ccxt;
    this.secretOf = secretOf;
    this.priceOf = priceOf;
    this.onClosed = onClosed;
    this.onCost = onCost;
    this.onMissed = onMissed;
    this.slipBps = slipBps;
    this.settleMs = settleMs;
    this.say = say;
    this.now = now;
    this.fees = fees;
    /** key → position (one per coin: Hyperliquid keeps one net position a coin) */
    this.pos = new Map();
    this.busy = false;
    this.errors = 0;
  }

  /** what is held or on its way, per coin */
  holds(coin) {
    const p = this.pos.get(coin);
    return !!p && p.state !== 'done';
  }
  get open() {
    return [...this.pos.values()].filter((p) => p.state !== 'done');
  }

  restore(list = []) {
    // a position from before the position manager gets it too
    for (const p of list) if (p && p.coin && p.state !== 'done') this.pos.set(p.coin, p.pm === undefined ? { ...p, ...managed({}), mo: undefined } : p);
  }
  snapshot() {
    return this.open.map((p) => ({ ...p }));
  }

  /**
   * Send a bot's entry. `ord` is its paper order ({ dir, type, entry, stop, target, hold, ttl, be }),
   * `riskUsd` the dollars lost if the stop is hit, `maxUsd` the most the position may be worth.
   */
  async enter(d, coin, ord, { riskUsd, maxUsd, postOnly = true }) {
    const secret = this.secretOf();
    if (!secret) throw new Error('no Hyperliquid API wallet connected');
    if (this.holds(coin)) throw new Error(`a Forge position on ${coin} is already open`);
    const px = this.priceOf(coin);
    const entry = ord.type === 'limit' ? ord.entry : px;
    if (!(entry > 0) || !(px > 0)) throw new Error(`no price for ${coin}`);
    const risk = Math.abs(entry - ord.stop);
    if (!(risk > 0)) throw new Error('the stop is at the entry');
    let size = riskUsd / risk;
    if (size * entry > maxUsd) size = maxUsd / entry;
    if (size * entry < 11) throw new Error(`$${(size * entry).toFixed(2)} is below Hyperliquid's $10 order minimum — raise the risk a trade or the position cap`);
    // what is really at risk: less than asked for when the position cap makes it smaller
    riskUsd = size * risk;
    const side = ord.dir > 0 ? 'buy' : 'sell';
    const p = {
      id: d.id,
      name: d.name,
      coin,
      dir: ord.dir,
      state: 'entering',
      at: this.now(),
      ttl: ord.ttl,
      until: NaN,
      hold: Math.min(ord.hold, MAX_HOLD),
      stop: ord.stop,
      stop0: ord.stop,
      target: ord.target,
      // every trade is managed (sim.mjs PM): the same breakeven, lock and turn as on paper
      ...managed(ord),
      style: d.style ?? 'scalp',
      beDone: false,
      peak: 0,
      locked: false,
      exitNow: false,
      riskUsd,
      size,
      filled: 0,
      entryPx: NaN,
      px0: entry,
      entryId: null,
      stopId: null,
      tgtId: null,
      maker: ord.type === 'limit' && postOnly,
      why: ord.why ?? '',
    };
    this.pos.set(coin, p);
    try {
      // a resting order the price has already passed would be refused: it rests just behind the price (a better one)
      const rest = (bps) => (postOnly ? (ord.dir > 0 ? Math.min(ord.entry, px * (1 - bps / 1e4)) : Math.max(ord.entry, px * (1 + bps / 1e4))) : ord.entry);
      const send = (bps) =>
        this.ccxt.placeOrder(
          secret,
          ord.type === 'limit'
            ? { symbol: hlSymbol(coin), side, type: 'limit', price: rest(bps), size, sizeMode: 'base', postOnly, tif: 'GTC', refPx: px }
            : { symbol: hlSymbol(coin), side, type: 'market', size, sizeMode: 'base', refPx: px },
          { hft: true },
        );
      let r;
      try {
        r = await send(0.5);
      } catch (err) {
        // the price moved while the order was on its way: once more, a little further back
        if (ord.type !== 'limit' || !postOnly || !/post.?only|immediately (have )?match/i.test(String(err?.message ?? err))) throw err;
        r = await send(3);
      }
      p.entryId = r.id;
      p.size = r.amount ?? size;
      if (r.filled > 0) {
        p.filled = r.filled;
        p.entryPx = r.average ?? r.price ?? entry;
      }
      if (ord.type !== 'limit') p.ttl = this.now() + 30_000;
    } catch (err) {
      p.state = 'done';
      this.pos.delete(coin);
      throw err;
    }
    return p;
  }

  /** one pass over every position (every few seconds) */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const p of [...this.pos.values()]) {
        try {
          await this.step(p);
        } catch (err) {
          this.errors++;
          p.lastError = String(err?.message ?? err);
          this.say(`${p.coin}: ${p.lastError}`, 'warn');
        }
        if (p.state === 'done') this.pos.delete(p.coin);
      }
    } finally {
      this.busy = false;
    }
  }

  async step(p) {
    const secret = this.secretOf();
    if (!secret) return;
    const sym = hlSymbol(p.coin);
    const now = this.now();
    if (p.state === 'entering') {
      const st = p.entryId ? await this.ccxt.orderStatus(secret, p.entryId, sym) : { status: 'canceled', filled: 0 };
      p.filled = Math.max(p.filled, st.filled ?? 0);
      if (st.average > 0) p.entryPx = st.average;
      const full = p.filled > 0 && p.size > 0 && p.filled >= p.size * 0.999;
      if (full || DONE.has(st.status)) {
        if (p.filled > 0) return this.protect(p, secret);
        p.state = 'done';
        this.say(`${p.coin}: ${p.name}'s entry was not filled (${st.status})`);
        this.onMissed({ id: p.id, coin: p.coin });
        return;
      }
      if (now >= p.ttl) {
        // the order's life is over: cancelled — what filled before that is kept and protected
        await this.ccxt.cancelOrder(secret, p.entryId, sym).catch(() => undefined);
        const again = await this.ccxt.orderStatus(secret, p.entryId, sym).catch(() => st);
        p.filled = Math.max(p.filled, again.filled ?? 0);
        if (again.average > 0) p.entryPx = again.average;
        if (p.filled > 0) return this.protect(p, secret);
        p.state = 'done';
        this.onMissed({ id: p.id, coin: p.coin });
      }
      return;
    }
    if (p.state === 'protecting') return this.protect(p, secret);
    if (p.state !== 'open') return;
    // the stop or the target filled?
    const [s, t] = await Promise.all([p.stopId ? this.ccxt.orderStatus(secret, p.stopId, sym).catch(() => null) : null, p.tgtId ? this.ccxt.orderStatus(secret, p.tgtId, sym).catch(() => null) : null]);
    if (s && s.status === 'closed') {
      if (p.tgtId) await this.ccxt.cancelOrder(secret, p.tgtId, sym).catch(() => undefined);
      p.stopHit = true;
      return this.finish(p, s.average || p.stop, p.locked ? 'profit lock' : p.beDone && p.stop === p.entryPx ? 'breakeven' : 'stop', false);
    }
    if (t && t.status === 'closed') {
      if (p.stopId) await this.ccxt.cancelOrder(secret, p.stopId, sym).catch(() => undefined);
      return this.finish(p, t.average || p.target, 'target', true);
    }
    // the position is gone on the exchange (closed by hand, or liquidated): stop watching it
    const held = await this.ccxt.positionContracts(secret, sym, p.dir > 0 ? 'long' : 'short').catch(() => null);
    if (held === 0) {
      await this.cancelBoth(p, secret);
      return this.finish(p, this.priceOf(p.coin), 'closed on the exchange', false);
    }
    // the longest hold
    if (now >= p.until) {
      await this.cancelBoth(p, secret);
      await this.ccxt.closePosition(secret, sym, p.dir > 0 ? 'long' : 'short');
      return this.finish(p, this.priceOf(p.coin), 'time', false);
    }
    const px = this.priceOf(p.coin);
    const risk = Math.abs(p.entryPx - p.stop0);
    // the move has turned (decided on a closed minute, see minute()): the profit taken at market
    if (p.exitNow) {
      await this.cancelBoth(p, secret);
      await this.ccxt.closePosition(secret, sym, p.dir > 0 ? 'long' : 'short');
      return this.finish(p, px || p.entryPx, 'momentum', false);
    }
    if (!(px > 0) || !(risk > 0)) return;
    const fav = ((px - p.entryPx) * p.dir) / risk;
    if (fav > (p.peak ?? 0)) p.peak = fav;
    // breakeven: the stop to the entry once price has run `be` R
    if (p.be > 0 && !p.beDone && p.peak >= p.be) {
      p.beDone = true;
      if ((p.entryPx - p.stop) * p.dir > 0) await this.moveStop(p, secret, p.entryPx, px, 'breakeven');
    }
    // the profit lock: once it has run `lkAt` R, the stop follows the run, giving back at most `lk` of it
    // (moved in steps of a quarter R, not on every tick)
    if (p.lk > 0 && p.peak >= p.lkAt) {
      const lvl = p.entryPx + p.dir * risk * p.peak * (1 - p.lk);
      if ((lvl - p.stop) * p.dir >= risk * 0.25 && (px - lvl) * p.dir > 0) {
        if (await this.moveStop(p, secret, lvl, px, 'the profit lock')) p.locked = true;
      }
    }
  }

  /**
   * A closed minute on a coin with the gauge's reading ({ L, S }, gauge.mjs): the paper simulator's turn, on the
   * real position — in profit after its costs, half of its run given back, and enough signs against it.
   * `verified(style, signs)`: the desk's record of what such turns were worth. The next pass closes it.
   */
  minute(coin, close, g = null, verified = () => true) {
    const p = this.pos.get(coin);
    if (!g || !p || p.state !== 'open' || p.pm === false || !(close > 0) || !(p.entryPx > 0)) return;
    const risk = Math.abs(p.entryPx - p.stop0);
    const n = COUNT[p.dir > 0 ? g.L : g.S];
    const move = (close - p.entryPx) * p.dir;
    if (!(risk > 0) || n < PM.signs || !fading(p.peak ?? 0, move / risk)) return;
    const cost = ((p.maker ? this.fees.makerBps : this.fees.takerBps) + this.fees.takerBps + this.slipBps) / 1e4;
    if (move > p.entryPx * cost && verified(p.style ?? 'scalp', n)) p.exitNow = true;
  }

  /** the stop moved on the exchange: the new one placed before the old one goes, never none */
  async moveStop(p, secret, level, px, what) {
    const sym = hlSymbol(p.coin);
    const old = p.stopId;
    try {
      const r = await this.ccxt.placeOrder(secret, { symbol: sym, side: p.dir > 0 ? 'sell' : 'buy', type: 'stop-market', triggerPrice: level, size: p.filled, sizeMode: 'base', reduceOnly: true, refPx: px }, { hft: true });
      p.stopId = r.id;
      p.stop = level;
      if (old) await this.ccxt.cancelOrder(secret, old, sym).catch(() => undefined);
      return true;
    } catch (err) {
      // the old stop stays: the position is never left without one
      this.say(`${p.coin}: could not move the stop for ${what} (${err?.message ?? err}) — the previous stop stays`, 'warn');
      return false;
    }
  }

  /** the stop and target on the exchange; if the stop cannot be placed, the position is closed at once */
  async protect(p, secret) {
    const sym = hlSymbol(p.coin);
    p.state = 'protecting';
    if (!(p.entryPx > 0)) p.entryPx = this.priceOf(p.coin);
    p.until = this.now() + p.hold * 60_000;
    const exitSide = p.dir > 0 ? 'sell' : 'buy';
    const px = this.priceOf(p.coin) || p.entryPx;
    if (!p.stopId) {
      try {
        const r = await this.ccxt.placeOrder(secret, { symbol: sym, side: exitSide, type: 'stop-market', triggerPrice: p.stop, size: p.filled, sizeMode: 'base', reduceOnly: true, refPx: px }, { hft: true });
        p.stopId = r.id;
      } catch (err) {
        this.say(`${p.coin}: the stop could not be placed (${err?.message ?? err}) — closing the position now`, 'warn');
        await this.ccxt.closePosition(secret, sym, p.dir > 0 ? 'long' : 'short').catch(() => undefined);
        return this.finish(p, this.priceOf(p.coin), 'no stop: closed', false);
      }
    }
    if (!p.tgtId) {
      try {
        const r = await this.ccxt.placeOrder(secret, { symbol: sym, side: exitSide, type: 'limit', price: p.target, size: p.filled, sizeMode: 'base', reduceOnly: true, tif: 'GTC', refPx: px }, { hft: true });
        p.tgtId = r.id;
      } catch (err) {
        // the stop protects it; the target is tried again on the next pass
        this.say(`${p.coin}: the target could not be placed yet (${err?.message ?? err})`, 'warn');
        return;
      }
    }
    p.state = 'open';
    this.say(`${p.coin}: ${p.name} is in — ${p.dir > 0 ? 'long' : 'short'} ${p.filled} at ${p.entryPx}, stop ${p.stop} and target ${p.target} rest on the exchange`);
  }

  async cancelBoth(p, secret) {
    const sym = hlSymbol(p.coin);
    for (const id of [p.stopId, p.tgtId]) if (id) await this.ccxt.cancelOrder(secret, id, sym).catch(() => undefined);
  }

  finish(p, exitPx, why, makerOut) {
    p.state = 'done';
    const exit = exitPx > 0 ? exitPx : p.entryPx;
    const gross = ((exit - p.entryPx) / p.entryPx) * p.dir * 1e4;
    const fee = (p.maker ? this.fees.makerBps : this.fees.takerBps) + (makerOut ? this.fees.makerBps : this.fees.takerBps);
    const net = gross - fee;
    const usd = (net / 1e4) * p.entryPx * p.filled;
    const tr = { id: p.id, name: p.name, coin: p.coin, dir: p.dir, t0: p.at, t1: this.now(), entry: p.entryPx, exit, size: p.filled, gross, net, usd, r: p.riskUsd > 0 ? usd / p.riskUsd : 0, why, live: true, peak: +(p.peak ?? 0).toFixed(2) };
    this.onClosed(tr);
    void this.measure(p, exitPx, makerOut).catch(() => undefined);
    return tr;
  }

  /**
   * What the trade really cost, from the exchange's own fills: the fees paid and the slippage of both ends
   * against the prices the bot's test would have had — beside what the test charges for the same trade.
   */
  async measure(p, exitPx, makerOut) {
    const secret = this.secretOf();
    if (!secret || !this.ccxt.myFills || !(p.filled > 0) || !(p.px0 > 0) || !(exitPx > 0)) return null;
    // the exchange lists a fill a moment after it happens
    if (this.settleMs > 0) await new Promise((r) => setTimeout(r, this.settleMs));
    const fills = (await this.ccxt.myFills(secret, hlSymbol(p.coin), p.at - 5000)) ?? [];
    const inSide = p.dir > 0 ? 'buy' : 'sell';
    const sum = (side) => fills.filter((f) => f.side === side && f.price > 0 && f.amount > 0).reduce((a, f) => ({ q: a.q + f.amount, usd: a.usd + f.amount * f.price, fee: a.fee + (f.fee?.cost ?? NaN) }), { q: 0, usd: 0, fee: 0 });
    const a = sum(inSide);
    const b = sum(inSide === 'buy' ? 'sell' : 'buy');
    // both ends of this trade and nothing else, with their fees — or no measure at all
    const near = (q) => Math.abs(q - p.filled) <= p.filled * 0.02;
    if (!near(a.q) || !near(b.q) || !Number.isFinite(a.fee + b.fee)) return null;
    const slipIn = ((a.usd / a.q - p.px0) / p.px0) * p.dir * 1e4;
    const slipOut = ((exitPxOf(p, exitPx, makerOut) - b.usd / b.q) / p.px0) * p.dir * 1e4;
    const real = ((a.fee + b.fee) / a.usd) * 1e4 + slipIn + slipOut;
    const leg = (maker) => (maker ? this.fees.makerBps : this.fees.takerBps + this.slipBps);
    const out = { id: p.id, coin: p.coin, real, assumed: leg(p.maker) + leg(makerOut), riskBps: (Math.abs(p.px0 - p.stop0) / p.px0) * 1e4 };
    this.onCost(out);
    return out;
  }

  /** the kill switch: every Forge entry cancelled and every Forge position closed */
  async flattenAll() {
    const secret = this.secretOf();
    if (!secret) return 0;
    let n = 0;
    for (const p of [...this.pos.values()]) {
      const sym = hlSymbol(p.coin);
      try {
        if (p.entryId && p.state === 'entering') await this.ccxt.cancelOrder(secret, p.entryId, sym).catch(() => undefined);
        await this.cancelBoth(p, secret);
        const st = p.entryId ? await this.ccxt.orderStatus(secret, p.entryId, sym).catch(() => null) : null;
        if ((st?.filled ?? p.filled) > 0) await this.ccxt.closePosition(secret, sym, p.dir > 0 ? 'long' : 'short').catch(() => undefined);
        if (p.filled > 0 || st?.filled > 0) {
          p.filled = p.filled || st.filled;
          if (!(p.entryPx > 0)) p.entryPx = st?.average || this.priceOf(p.coin);
          this.finish(p, this.priceOf(p.coin), 'kill switch', false);
        } else p.state = 'done';
        this.pos.delete(p.coin);
        n++;
      } catch (err) {
        this.say(`${p.coin}: kill switch could not close it (${err?.message ?? err}) — close it on Hyperliquid`, 'error');
      }
    }
    return n;
  }
}

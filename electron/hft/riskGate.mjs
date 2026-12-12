// The HFT desk's pre-trade risk gate and kill switch. Every live order passes every gate before it
// leaves the computer; a blocked order is counted and said, never sent.
//
//   size       the order is no bigger than the most allowed for one order
//   band       its limit price is within a few bps of the live mid (no fat-finger, no stale price)
//   position   the coin's HFT position and all HFT positions together stay within their caps
//   rate       at most so many new orders a minute
//   loss       no new trade once the day's HFT loss reaches its limit, or after a losing streak (a pause)
//   data       the book is fresh (no trading on a frozen feed) and the spread is sane
//
// Orders that only close a position pass the size, position and loss gates (getting out is never
// blocked), but still the data and band checks with a wider band.
//
// The kill switch: one call stops new orders, cancels what rests and closes every HFT position. It
// also fires by itself when the day's loss limit is hit or orders keep failing.

// 0 turns a cap off (all but the order size, the band, stale data and the failure count): v2.11.1 lets
// the desk run its top 12 at full size without throttles standing in the way.
export const GATE_DEFAULTS = {
  /** dollars in one order */
  orderUsd: 25,
  /** dollars held on one coin / on every coin together: room for the top 12 at full size */
  coinUsd: 150,
  grossUsd: 300,
  /** new orders a minute (market making sends many) */
  perMin: 600,
  /** a limit price within this many bps of the mid (closing: three times this) */
  bandBps: 8,
  /** stop for the day once the HFT loss reaches this, dollars */
  dayLossUsd: 50,
  /** losing trades in a row → a pause (0: off — a run of losses is normal at hundreds of trades a day) */
  streak: 0,
  pauseMin: 15,
  /** the book is older than this: stale */
  staleMs: 2000,
  /** a spread wider than this: no new trade (each strategy also has its own) */
  maxSpreadBps: 20,
  /** orders that fail in a row before the kill switch fires */
  maxErrors: 5,
  /** live HFT strategies holding (or entering) one coin in one direction at once (0: off — the dollar caps bound it) */
  sameDir: 0,
};

/** the defaults before v2.11.1: a saved setting still at one of these moves to the new default */
export const GATE_OLD_DEFAULTS = { coinUsd: 50, grossUsd: 100, perMin: 30, dayLossUsd: 10, streak: 6, maxSpreadBps: 6, sameDir: 1 };

const DAY = 86_400_000;

export class RiskGate {
  constructor(cfg = {}, { now = Date.now } = {}) {
    this.cfg = { ...GATE_DEFAULTS, ...cfg };
    this.now = now;
    this.sent = [];
    this.blocked = { size: 0, band: 0, position: 0, stack: 0, rate: 0, loss: 0, data: 0, killed: 0 };
    this.passed = 0;
    this.day = Math.floor(now() / DAY);
    this.dayPnl = 0;
    this.lossRun = 0;
    this.pausedUntil = 0;
    this.errors = 0;
    this.killed = null;
  }

  setConfig(patch) {
    for (const [k, v] of Object.entries(patch ?? {})) if (k in GATE_DEFAULTS && Number.isFinite(Number(v)) && Number(v) >= 0) this.cfg[k] = Number(v);
  }

  rollDay(t) {
    const d = Math.floor(t / DAY);
    if (d !== this.day) {
      this.day = d;
      this.dayPnl = 0;
    }
  }

  /**
   * May this order go? o: { coin, side: 'buy'|'sell', usd, price, closing }, m: { mid, bookAge, spreadBps },
   * pos: { coinUsd (signed, now), grossUsd (now) }. Returns { ok, gate?, why? }.
   */
  check(o, m, pos) {
    const c = this.cfg;
    const t = this.now();
    this.rollDay(t);
    const no = (gate, why) => {
      this.blocked[gate]++;
      return { ok: false, gate, why };
    };
    if (this.killed && !o.closing) return no('killed', `the kill switch is on (${this.killed.why})`);
    if (!(m?.mid > 0) || !(m.bookAge <= c.staleMs)) return no('data', `the book is ${Number.isFinite(m?.bookAge) ? `${(m.bookAge / 1000).toFixed(1)} s old` : 'missing'} — no order on a stale price`);
    // the band is measured from the best price on the order's side (half the spread past the mid)
    const dev = (Math.abs(o.price - m.mid) / m.mid) * 1e4 - (m.spreadBps ?? 0) / 2;
    // (+0.05 bps: an order placed exactly at the band must not be refused for a rounding error)
    if (dev > c.bandBps * (o.closing ? 3 : 1) + 0.05) return no('band', `limit ${dev.toFixed(1)} bps past the best price — over the ${c.bandBps * (o.closing ? 3 : 1)} bps band`);
    if (!o.closing) {
      if (m.spreadBps > c.maxSpreadBps) return no('data', `spread ${m.spreadBps.toFixed(1)} bps — over ${c.maxSpreadBps}`);
      if (o.usd > c.orderUsd * 1.0001) return no('size', `$${o.usd.toFixed(2)} order — over the $${c.orderUsd} cap`);
      const after = (pos?.coinUsd ?? 0) + (o.side === 'buy' ? o.usd : -o.usd);
      if (c.coinUsd > 0 && Math.abs(after) > c.coinUsd * 1.0001) return no('position', `$${Math.abs(after).toFixed(0)} on ${o.coin} after it — over the $${c.coinUsd} cap`);
      if (c.grossUsd > 0 && (pos?.grossUsd ?? 0) + o.usd > c.grossUsd * 1.0001) return no('position', `$${((pos?.grossUsd ?? 0) + o.usd).toFixed(0)} held across coins after it — over the $${c.grossUsd} cap`);
      if (c.dayLossUsd > 0 && this.dayPnl <= -c.dayLossUsd) return no('loss', `today's HFT result is $${this.dayPnl.toFixed(2)} — the $${c.dayLossUsd} day limit is reached`);
      if (t < this.pausedUntil) return no('loss', `${c.streak} losing trades in a row — paused until ${new Date(this.pausedUntil).toLocaleTimeString()}`);
      this.sent = this.sent.filter((x) => t - x < 60_000);
      if (c.perMin > 0 && this.sent.length >= c.perMin) return no('rate', `${c.perMin} orders in the last minute — the cap`);
      this.sent.push(t);
    }
    this.passed++;
    return { ok: true };
  }

  /** a closed live trade's result in dollars: the day's tally, the streak; the day limit fires the kill switch */
  result(usd) {
    const t = this.now();
    this.rollDay(t);
    this.dayPnl += usd;
    this.lossRun = usd < 0 ? this.lossRun + 1 : 0;
    if (this.cfg.streak > 0 && this.lossRun >= this.cfg.streak) {
      this.pausedUntil = t + this.cfg.pauseMin * 60_000;
      this.lossRun = 0;
    }
    if (this.cfg.dayLossUsd > 0 && this.dayPnl <= -this.cfg.dayLossUsd && !this.killed) return { kill: `the day's HFT loss reached $${(-this.dayPnl).toFixed(2)}` };
    return null;
  }

  /** an order failed / went through: too many failures in a row fires the kill switch */
  orderError() {
    this.errors++;
    return this.errors >= this.cfg.maxErrors && !this.killed ? { kill: `${this.errors} orders failed in a row` } : null;
  }
  orderOk() {
    this.errors = 0;
  }

  kill(why) {
    this.killed = { why, at: this.now() };
  }
  reset() {
    this.killed = null;
    this.errors = 0;
    this.pausedUntil = 0;
  }

  status() {
    return { cfg: this.cfg, blocked: this.blocked, passed: this.passed, dayPnl: this.dayPnl, pausedUntil: this.pausedUntil, killed: this.killed, perMinNow: this.sent.filter((x) => this.now() - x < 60_000).length };
  }
}

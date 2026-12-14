// The HFT desk: the always-on part of the high-frequency system, in the desktop process.
//
//   feeds      Hyperliquid's trades and order book for each HFT coin (a book every 100 ms, 20 levels)
//              and the leader market's best bid and ask (Binance's bookTicker) — its own connections,
//              whether or not the crypto swarm runs
//   recorder   every event onto the tape (tape.mjs), for the breeder
//   breeder    a thread (hftWorker.mjs) breeding and testing strategies on the tape
//   deployed   strategies taken from the breeder's list, run tick by tick on the live feed: on paper
//              always, with real orders only when you set one to live AND arm the desk — both your call
//   risk gate  every live order through every gate (riskGate.mjs); the kill switch closes every HFT
//              position and disarms
//
// Every number shown comes from the same code the backtest ran (runner.mjs): a deployed strategy's
// paper trades on the live feed are directly comparable to its test.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism, totalmem } from 'node:os';
import { TapeWriter, BOOK, LEAD, TRADE, listTapes, readM1 } from './tape.mjs';
import { TickState } from './state.mjs';
import { Runner, statsOf, lifeOf, pnlOf, HFT_COSTS } from './runner.mjs';
import { FAMILIES, describe } from './families.mjs';
import { RiskGate, GATE_DEFAULTS, GATE_OLD_DEFAULTS } from './riskGate.mjs';
import { DEFAULT_PRIORITY, PRIORITIES } from './priority.mjs';
import { HFT_MIN_PER_DAY, HFT_STAGES, stageRank } from './gauntlet.mjs';
import { hostSeries, biasLookup } from './bias.mjs';
import { PAPERS } from '../../src/lab/papers.ts';
import { randomBytes } from 'node:crypto';
import { tapText } from './readyCard.mjs';
import { calibrate, keepSample } from './calibrate.mjs';
import { overlaps as findOverlaps } from './overlap.mjs';
import { choose as chooseCoins, COIN_PICK, eligible, followOf, rowOf } from './coinPick.mjs';

const MIN = 60_000;
export const DESK_DEFAULTS = {
  /** the feeds, the recorder and the deployed strategies' paper trades */
  on: true,
  coins: ['BTC', 'ETH', 'SOL'],
  /** the market that moves first: 'binance' (its perpetuals) or 'off' */
  leader: 'binance',
  breed: true,
  /** 'auto': a whole core while the edge finder is not running, gentle while it is; or 'gentle', 'balanced', 'full' */
  pace: 'auto',
  /** the breeder reads the newest this many days of tape */
  breedDays: 2,
  minPerDay: HFT_MIN_PER_DAY,
  costs: { ...HFT_COSTS },
  maxBytes: 2.5e9,
  keepDays: 21,
  gate: { ...GATE_DEFAULTS },
  /** strategies that pass the gauntlet to this stage go on paper by themselves (never live) */
  autoPaper: true,
  autoStage: 'nudge',
  /** the desk's places: the top 12 strategies on paper (yours count too) */
  autoMax: 12,
  /** who gets the computer (priority.mjs): 'hft' — the edge finder pauses when memory is short; 'hftOnly'; 'share' */
  priority: DEFAULT_PRIORITY,
  /** the tests' slippage and queue follow what live fills measure (calibrate.mjs) */
  calAuto: true,
  /** the fees in the tests are your account's own (volume tier, staking, referral), read from Hyperliquid */
  feesAuto: true,
  /** 'confidence': each order sized by the strategy's proven edge and the market's calm (never over the cap); 'flat': every order at the cap */
  sizing: 'confidence',
  /** the coins watched are picked by the desk (coinPick.mjs): liquid, cheap to cross, moving, following the leader */
  autoCoins: true,
  /** how many coins it watches (bitcoin is fed besides) */
  coinsN: COIN_PICK.n,
  /** a summary of the desk on Telegram once a day, at this local hour (0–23) */
  daily: true,
  dailyHour: 21,
};

/**
 * Ready for live: a strategy's paper record on the live feed, the same fills and fees as the test —
 * enough trades over at least a day, in profit, clearly (t), with winners well ahead of losers (profit
 * factor), and still in profit over its latest trades. Then it is offered to you; it never goes live by itself.
 */
export const READY = { trades: 100, hours: 24, t: 2, pf: 1.2 };
/** a strategy the desk put on paper itself is retired once this many live-feed trades lose money */
export const RETIRE_TRADES = 60;
/** at most this many of one family on one coin put on paper by the desk at once (variety) */
const AUTO_PER_KIND = 3;
/** the desk's places on paper: the top 12 */
export const TOP_N = DESK_DEFAULTS.autoMax;
/**
 * A swap needs a challenger clearly stronger than the weakest of the top: test t ≥ its strength × 1.25 + 0.5,
 * after the weakest has had 2 hours on the live feed, at most one swap every 10 minutes.
 */
export const SWAP = { ratio: 1.25, plus: 0.5, graceMs: 2 * 3_600_000, coolMs: 10 * 60_000 };
/** price samples kept for the charts: one a second, an hour */
const PX_KEEP = 3600;
/** points kept on each equity curve (older ones thinned) */
const CURVE_KEEP = 1200;

/**
 * A strategy set to live starts on a trial: smaller orders, and a paper twin trading beside it on the
 * same feed. After `judge` live trades it is paused (back to paper, with a message) when live is
 * clearly worse than its twin or plainly losing, or when its fills slip well past what the tests assume;
 * after `graduate` live trades in profit and in line with the twin it trades at full size.
 */
export const TRIAL = { share: 0.4, minUsd: 11, judge: 20, graduate: 30, giveUp: 60, worseBps: 2, slipX: 2 };
/** an order's dollars on trial: 40 % of the full size, but never under Hyperliquid's $10 smallest order */
export const trialUsd = (full) => Math.min(full, Math.max(TRIAL.minUsd, full * TRIAL.share));
/** sizing by confidence: the cap's share at t = tLow (minConf) rising to all of it at t = tHigh */
export const SIZE = { minConf: 0.4, tLow: 2, tHigh: 6 };
/** an offer on the phone lapses after a week */
const OFFER_TTL = 7 * 86_400_000;
/** "not filled at the price": an IOC that found nothing, a post-only order that would have crossed */
const MISS = /could not immediately match|would have immediately matched|post.?only/i;
/** the app's own order limit (ccxt-service), not the exchange refusing */
const RATE_CAP = /order rate limit/i;
/** HFT orders pass the desk's own risk gate, not the order ticket's manual limits (⚙): no $ cap, no orders-a-minute cap */
const HFT_ORDER = { hft: true };
/** a resting order the market touched is read back at most this often; untouched, now and then */
const TOUCH_MS = 1000;
const RECHECK_MS = 10_000;
/** order read-backs a second across the desk (each costs Hyperliquid request weight) */
const CHECKS_PER_S = 3;

const quant = (xs, q) => {
  if (!xs?.length) return NaN;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(q * a.length))];
};

const hlSymbol = (coin) => `${coin}/USDC:USDC`;
const leadSymbol = (coin) => `${coin}/USDT:USDT`;

export class HftDesk {
  /**
   * @param o.ccxt   the exchange service (subscribe, unsubscribe, ohlcv, placeOrder)
   * @param o.dir    where the desk keeps its tape and its state
   * @param o.emit   (channel, payload) — to the windows
   * @param o.makeWorker () => Worker running hftWorker.mjs
   * @param o.swarmHolds (coin) => true when the swarm holds a live position on the coin (the desk keeps off it)
   * @param o.secretOf () => the exchange key the swarm trades with (the desk's default)
   * @param o.onReady (info) => a strategy's paper record just proved it ready for live (once per strategy; info.keyboard: its buttons)
   * @param o.onTrial (info) => a live trial ended: info.kind 'paused' (with buttons) or 'graduated'
   */
  constructor({ ccxt, dir, emit = () => {}, log = () => {}, makeWorker = null, now = Date.now, swarmHolds = () => false, secretOf = () => '', onTrade = () => {}, onReady = () => {}, onTrial = () => {}, onDaily = () => {}, farmBusy = () => false, cores = () => availableParallelism() }) {
    this.ccxt = ccxt;
    this.dir = dir;
    this.tapeDir = join(dir, 'tape');
    this.emitFn = emit;
    this.logFn = log;
    this.makeWorker = makeWorker;
    this.now = now;
    this.swarmHolds = swarmHolds;
    this.secretOf = secretOf;
    this.onTrade = onTrade;
    this.onReady = onReady;
    this.onTrial = onTrial;
    this.onDaily = onDaily;
    this.farmBusy = farmBusy;
    this.cores = cores;
    if (!existsSync(this.tapeDir)) mkdirSync(this.tapeDir, { recursive: true });
    const saved = this.load();
    this.cfg = { ...DESK_DEFAULTS, ...(saved.cfg ?? {}), costs: { ...HFT_COSTS, ...(saved.cfg?.costs ?? {}) }, gate: { ...GATE_DEFAULTS, ...(saved.cfg?.gate ?? {}) } };
    // v2.11.1: a gate setting still at the old default moves to the new one (yours stay as you set them)
    if (!(this.cfg.gateV >= 2)) {
      for (const [k, v] of Object.entries(GATE_OLD_DEFAULTS)) if (this.cfg.gate[k] === v) this.cfg.gate[k] = GATE_DEFAULTS[k];
      this.cfg.gateV = 2;
    }
    // coins you chose yourself before the desk could pick them stay yours (the pick is off for you)
    if (saved.cfg && saved.cfg.autoCoins === undefined && Array.isArray(saved.cfg.coins) && saved.cfg.coins.join() !== DESK_DEFAULTS.coins.join()) this.cfg.autoCoins = false;
    // v2.11.1: HFT only was the old default — the desk now shares the computer smartly with the Forge and
    // the edge finder (memGov.mjs); a setting you chose yourself after this stays yours
    if (!(this.cfg.prioV >= 2)) {
      if (this.cfg.priority === 'hftOnly') this.cfg.priority = 'smart';
      this.cfg.prioV = 2;
    }
    // the breeder's old default (gentle) becomes auto: a whole core whenever the edge finder is not running
    if (!(this.cfg.paceV >= 2)) {
      if (this.cfg.pace === 'gentle') this.cfg.pace = 'auto';
      this.cfg.paceV = 2;
    }
    this.deployed = saved.deployed ?? [];
    /** the latest coin scoring: { at, rows: [{ coin, score, volUsd, costBps, rangePct, follow }], chosen, error } */
    this.coinPick = saved.coinPick ?? null;
    /** every strategy's trades since the last daily summary: { from, by: id → { name, coin, fam, n, wins, net, gross, slip, usd, liveN, liveUsd } }, and the day it was last sent */
    this.dayAcc = saved.dayAcc ?? { from: now(), by: {} };
    this.lastDaily = saved.lastDaily ?? '';
    this.breed = saved.breed ?? {};
    this.records = saved.records ?? {};
    /** id → { cum, pts: [[t, net bps so far]] } — every deployed strategy's equity curve */
    this.curves = saved.curves ?? {};
    /** strategies the desk will not put on paper again (retired, or removed by you) */
    this.retired = saved.retired ?? [];
    /** the phone's buttons: token → { id, name, kind, at, done } */
    this.offers = saved.offers ?? {};
    /** the delay to the exchange measured: { ping: [ms], order: [ms] } */
    this.lat = { ping: saved.lat?.ping ?? [], order: saved.lat?.order ?? [] };
    /** live fills against paper ones on the same feed: { live: { slips, tried, filled }, paper: { slips }, base, at } */
    this.calib = { live: { slips: [], tried: 0, filled: 0, ...(saved.calib?.live ?? {}) }, paper: { slips: [], ...(saved.calib?.paper ?? {}) }, base: saved.calib?.base ?? null, at: saved.calib?.at ?? 0 };
    /** live strategies on trial: their paper twins, id → Runner */
    this.twins = new Map();
    /** live orders on their way or resting, key → { coin, dir, usd } (count as held) */
    this.pending = new Map();
    this.quiet = new Map();
    this.checks = [];
    this.gate = new RiskGate(this.cfg.gate, { now });
    // never armed after a restart: real orders resume only when you arm the desk again
    this.armed = false;
    this.secretId = '';
    this.writer = new TapeWriter({ dir: this.tapeDir, maxBytes: this.cfg.maxBytes, keepDays: this.cfg.keepDays, now, log });
    /** coin → { st, book feed, lead feed, last top, m1, runners, hosts } */
    this.coins = new Map();
    this.runners = new Map();
    this.livePos = {};
    this.notes = [];
    this.worker = null;
    this.breedNote = '';
    this.running = false;
    this.timers = [];
  }

  // ----- persistence -----
  load() {
    try {
      return JSON.parse(readFileSync(join(this.dir, 'desk.json'), 'utf8'));
    } catch {
      return {};
    }
  }
  save() {
    for (const [id, r] of this.runners) this.records[id] = { tot: r.tot, trades: r.trades.slice(-200) };
    for (const [id, r] of this.twins) this.records[`twin:${id}`] = { from: this.deployed.find((d) => d.id === id)?.trial?.from, tot: r.tot, trades: r.trades.slice(-200) };
    const t = this.now();
    for (const [k, o] of Object.entries(this.offers)) if (t - o.at > OFFER_TTL) delete this.offers[k];
    const body = JSON.stringify({ v: 1, cfg: this.cfg, deployed: this.deployed, breed: this.breed, records: this.records, curves: this.curves, retired: this.retired, offers: this.offers, lat: this.lat, calib: this.calib, coinPick: this.coinPick, dayAcc: this.dayAcc, lastDaily: this.lastDaily });
    try {
      const tmp = join(this.dir, 'desk.json.tmp');
      writeFileSync(tmp, body);
      renameSync(tmp, join(this.dir, 'desk.json'));
    } catch (err) {
      this.logFn('warn', `HFT desk: could not save its state (${err?.message ?? err})`);
    }
  }

  say(text, kind = 'info') {
    this.notes.push({ t: this.now(), text, kind });
    if (this.notes.length > 80) this.notes.splice(0, this.notes.length - 80);
    if (kind !== 'info') this.logFn(kind === 'error' ? 'error' : 'warn', `HFT desk: ${text}`);
  }

  // ----- start / stop -----
  start() {
    if (this.running || !this.cfg.on) return;
    this.running = true;
    for (const coin of this.feedCoins()) this.addCoin(coin);
    this.timers.push(setInterval(() => void this.writer.flush(), 5000));
    this.timers.push(
      setInterval(() => {
        try {
          const gone = this.writer.prune();
          if (gone.length) this.say(`tape kept under ${(this.cfg.maxBytes / 1e9).toFixed(1)} GB: ${gone.length} old day${gone.length > 1 ? 's' : ''} removed`);
        } catch {
          /* best effort */
        }
      }, 30 * MIN),
    );
    this.timers.push(setInterval(() => this.save(), MIN));
    this.timers.push(setInterval(() => this.push(), 2000));
    this.timers.push(setInterval(() => this.review(), 30_000));
    this.timers.push(setInterval(() => void this.ping(), MIN));
    // your account's fees: soon after the start, then every six hours (the volume tier moves daily)
    this.timers.push(setInterval(() => void this.syncFees(), 6 * 60 * MIN));
    setTimeout(() => this.running && void this.syncFees(), 20_000).unref?.();
    // the coins: scored a minute after start if never scored or due, then checked every half hour
    this.timers.push(setInterval(() => void this.pickCoins(), 30 * MIN));
    setTimeout(() => this.running && void this.pickCoins(), MIN).unref?.();
    // while a coin's live feed is down, its 1-minute prices are fetched now and then (the charts keep a price)
    this.timers.push(
      setInterval(() => {
        for (const c of this.coins.values()) if (c.feed !== 'open' || this.now() - c.pxAt > 2 * MIN) void this.backfill(c);
      }, 5 * MIN),
    );
    setTimeout(() => this.running && void this.ping(), 5000).unref?.();
    this.syncRunners();
    if (this.cfg.breed) this.startBreeder();
    this.say(`watching ${this.feedCoins().join(', ')} tick by tick${this.cfg.leader !== 'off' ? `, with ${this.cfg.leader} as the leader` : ''}`);
  }

  async stop() {
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const coin of [...this.coins.keys()]) this.dropCoin(coin);
    this.stopBreeder();
    this.save();
    await this.writer.close().catch(() => undefined);
  }

  /** the coins fed: the HFT coins and bitcoin (the pair strategies' bench) */
  feedCoins() {
    return [...new Set([...(this.cfg.coins ?? []).map((c) => String(c).toUpperCase()), 'BTC'])];
  }

  addCoin(coin) {
    const c = { coin, px: [], pxAt: 0, st: new TickState(), feed: 'connecting', leadFeed: this.cfg.leader === 'off' ? 'off' : 'connecting', top: null, lead: null, leadAt: 0, bar: null, m1: [], hosts: new Map(), lagMs: null, errors: null };
    this.coins.set(coin, c);
    // the 1-minute candles recorded so far, for the candle strategies the HFT strategies lean on
    try {
      const p = join(this.tapeDir, coin, 'm1.bin');
      if (existsSync(p)) c.m1 = readM1(readFileSync(p)).slice(-3000);
    } catch {
      /* none yet */
    }
    void this.backfill(c);
    // every coin on one connection per exchange (not one each), the top five levels (all the desk reads)
    this.ccxt.subscribe(`hft:${coin}`, 'hyperliquid', hlSymbol(coin), (m) => this.onFeed(c, m), { bookMs: 100, depth: 5, noStats: true, share: 'hft' });
    if (this.cfg.leader !== 'off') this.ccxt.subscribe(`hftL:${coin}`, this.cfg.leader, leadSymbol(coin), (m) => this.onLeadFeed(c, m), { topOnly: true, share: 'hftL' });
  }

  dropCoin(coin) {
    this.ccxt.unsubscribe(`hft:${coin}`);
    this.ccxt.unsubscribe(`hftL:${coin}`);
    this.coins.delete(coin);
  }

  /** a day of 1-minute candles from the exchange when the tape has none (the candle strategies need their history) */
  async backfill(c) {
    try {
      if (c.m1.length && this.now() - c.m1[c.m1.length - 1].time < 10 * MIN) return;
      const bars = await this.ccxt.ohlcv('hyperliquid', hlSymbol(c.coin), '1m', 1500);
      const have = new Set(c.m1.map((b) => b.time));
      const closed = bars.filter((b) => b.time + MIN <= this.now() && !have.has(b.time));
      for (const b of closed) this.writer.pushM1(c.coin, b);
      c.m1 = [...c.m1, ...closed].sort((a, b) => a.time - b.time).slice(-3000);
      c.hosts.clear();
    } catch (err) {
      this.say(`${c.coin}: 1-minute history unavailable for now (${err?.message ?? err}) — the candle filters wait for the tape`, 'warn');
    }
  }

  // ----- the feed -----
  onFeed(c, m) {
    const t = this.now();
    if (m.kind === 'status') {
      if (m.state !== 'open' && c.feed === 'open') this.gapAll(c, t);
      c.feed = m.state;
      c.errors = m.error ?? null;
      return;
    }
    if (m.kind === 'book') {
      const b = m.bids;
      const a = m.asks;
      if (!b?.length || !a?.length) return;
      let bq5 = 0;
      let aq5 = 0;
      for (let i = 0; i < 5 && i < b.length; i++) bq5 += b[i][1];
      for (let i = 0; i < 5 && i < a.length; i++) aq5 += a[i][1];
      const top = [b[0][0], a[0][0], b[0][1], a[0][1], bq5, aq5];
      if (Number.isFinite(m.t)) c.lagMs = c.lagMs === null ? t - m.t : 0.9 * c.lagMs + 0.1 * (t - m.t);
      const p = c.top;
      if (p && p.every((v, i) => v === top[i])) return;
      c.top = top;
      this.writer.push(c.coin, BOOK, t, ...top);
      c.st.onBook(t, ...top);
      // a price a second for the charts
      if (t - c.pxAt >= 1000) {
        c.pxAt = t;
        c.px.push([t, (top[0] + top[1]) / 2]);
        if (c.px.length > PX_KEEP + 300) c.px.splice(0, c.px.length - PX_KEEP);
      }
      this.stepCoin(c, t, { kind: BOOK, a: top[0], b: top[1], c: top[2] });
      // bitcoin's book is every other coin's bench (the pair strategies)
      if (c.coin === 'BTC') {
        const mid = (top[0] + top[1]) / 2;
        for (const o of this.coins.values())
          if (o !== c) {
            o.st.onBench(t, mid);
            this.stepCoin(o, t, { kind: 4 }, true);
          }
      }
    } else if (m.kind === 'trades') {
      for (const tr of m.trades) {
        const side = tr.s === 'buy' ? 1 : -1;
        this.writer.push(c.coin, TRADE, t, tr.p, tr.q, side, 0, 0, 0);
        c.st.onTrade(t, tr.p, tr.q, side);
        this.minute(c, t, tr.p, tr.q, side);
        this.stepCoin(c, t, { kind: TRADE, a: tr.p, b: tr.q, c: side });
      }
    }
  }

  onLeadFeed(c, m) {
    const t = this.now();
    if (m.kind === 'status') {
      c.leadFeed = m.state;
      return;
    }
    if (m.kind !== 'top') return;
    const p = c.lead;
    // the same thinning the tape has (and so the backtest saw): a new price, at most every 50 ms — a move of a bp or more at once
    if (p && p[0] === m.bid && p[1] === m.ask) return;
    const big = p && Math.abs((m.bid + m.ask) / (p[0] + p[1]) - 1) * 1e4 >= 1;
    if (p && !big && t - c.leadAt < 50) return;
    c.lead = [m.bid, m.ask];
    c.leadAt = t;
    this.writer.push(c.coin, LEAD, t, m.bid, m.ask, m.bq ?? 0, m.aq ?? 0, 0, 0);
    c.st.onLead(t, m.bid, m.ask);
    this.stepCoin(c, t, { kind: LEAD, a: m.bid, b: m.ask });
  }

  /** the 1-minute candle from the trades; a closed one is saved and the candle strategies read again */
  minute(c, t, p, q, side) {
    const m0 = Math.floor(t / MIN) * MIN;
    if (c.bar && c.bar.time !== m0) {
      this.writer.pushM1(c.coin, c.bar);
      c.m1.push(c.bar);
      if (c.m1.length > 3000) c.m1.splice(0, c.m1.length - 3000);
      c.hosts.clear();
      c.bar = null;
    }
    if (!c.bar) c.bar = { time: m0, open: p, high: p, low: p, close: p, volume: 0, buyVolume: 0 };
    const b = c.bar;
    b.high = Math.max(b.high, p);
    b.low = Math.min(b.low, p);
    b.close = p;
    b.volume += q;
    if (side > 0) b.buyVolume += q;
  }

  biasOf(c, host) {
    if (!host || host === 'none') return null;
    return (t) => {
      if (!c.hosts.has(host)) c.hosts.set(host, biasLookup(hostSeries(c.m1, host)));
      return c.hosts.get(host)(t);
    };
  }

  gapAll(c, t) {
    for (const r of this.runners.values())
      if (r.coin === c.coin) {
        r.gap(c.st, t);
        // the feed dropped: live resting orders are cancelled (no orders resting blind)
        if (r.live && r.rest.some((e) => e.live)) void this.settleRest(r);
      }
    for (const r of this.twins.values()) if (r.coin === c.coin) r.gap(c.st, t);
    c.st = new TickState();
    c.top = null;
  }

  stepCoin(c, t, ev, benchOnly = false) {
    for (const r of this.runners.values()) {
      if (r.coin !== c.coin) continue;
      if (benchOnly && !FAMILIES[r.fam].bench) continue;
      const before = r.trades.length;
      try {
        r.step(c.st, t, ev);
      } catch (err) {
        this.say(`${r.id}: ${err?.message ?? err}`, 'warn');
      }
      if (r.trades.length > before) this.closed(r, r.trades[r.trades.length - 1]);
      if (r.live) this.watchLive(r, c.st, t, ev);
      // its paper twin, while it trades live on trial
      const tw = this.twins.get(r.id);
      if (tw && r.live) {
        try {
          tw.step(c.st, t, ev);
        } catch {
          /* the twin is only a yardstick */
        }
      }
      if (this.liveWaiting && r.state === 'flat') this.syncLive();
    }
  }

  closed(r, tr, liveUsd = null) {
    const d = this.deployed.find((x) => x.id === r.id);
    if (!d) return;
    // taken entries' drift from the trigger price: live against paper on the same feed (the calibration)
    if (Number.isFinite(tr.slip) && !tr.makerIn) keepSample(tr.live ? this.calib.live.slips : this.calib.paper.slips, tr.slip);
    const cv = (this.curves[r.id] ??= { cum: 0, pts: [] });
    cv.cum += tr.net;
    cv.pts.push([tr.t1, cv.cum]);
    // thin the older half when it grows long (the shape stays, the newest points stay exact)
    if (cv.pts.length > CURVE_KEEP) {
      const half = Math.floor(cv.pts.length / 2);
      cv.pts = [...cv.pts.slice(0, half).filter((_, i) => i % 2 === 0), ...cv.pts.slice(half)];
    }
    const usd = Number.isFinite(liveUsd) ? liveUsd : (tr.net / 1e4) * this.sizeOf(d).usd;
    const a = (this.dayAcc.by[r.id] ??= { name: d.name, coin: d.coin, fam: d.fam, n: 0, wins: 0, net: 0, gross: 0, slip: 0, usd: 0, liveN: 0, liveUsd: 0 });
    a.n++;
    if (tr.net > 0) a.wins++;
    a.net += tr.net;
    a.gross += tr.gross;
    if (Number.isFinite(tr.slip)) a.slip += tr.slip;
    if (tr.live) {
      a.liveN++;
      a.liveUsd += Number.isFinite(usd) ? usd : 0;
    } else a.usd += Number.isFinite(usd) ? usd : 0;
    try {
      this.onTrade({ ...tr, id: r.id, name: d.name, coin: r.coin, usd, live: !!r.live });
    } catch {
      /* the journal is optional */
    }
  }

  // ----- deployed strategies -----
  syncRunners() {
    const want = new Set(this.deployed.filter((d) => d.on).map((d) => d.id));
    for (const id of [...this.runners.keys()])
      if (!want.has(id)) {
        const r = this.runners.get(id);
        if (r.live && (r.state !== 'flat' || r.rest.length)) continue; // a live position (or resting order) is finished first
        this.records[id] = { tot: r.tot, trades: r.trades.slice(-200) };
        this.runners.delete(id);
      }
    for (const d of this.deployed) {
      if (!d.on || this.runners.has(d.id)) continue;
      const c = this.coins.get(d.coin);
      if (!c) continue;
      const r = new Runner({ fam: d.fam, p: d.p, coin: d.coin, costs: this.cfg.costs, bias: this.biasOf(c, d.p.bias), keep: 300, id: d.id });
      const rec = this.records[d.id];
      if (rec) {
        r.tot = { ...r.tot, ...rec.tot };
        r.trades = rec.trades ?? [];
        // a record from before the full totals were kept: rebuilt from its kept trades (scaled to all of them)
        if (rec.tot && rec.tot.up == null && r.trades.length) {
          const k = (rec.tot.n ?? r.trades.length) / r.trades.length;
          r.tot.up = k * r.trades.reduce((a, x) => a + Math.max(0, x.net), 0);
          r.tot.dn = k * r.trades.reduce((a, x) => a + Math.max(0, -x.net), 0);
          r.tot.ss = k * r.trades.reduce((a, x) => a + x.net * x.net, 0);
        }
      }
      this.runners.set(d.id, r);
    }
    // live strategies on trial: their paper twins (kept across a restart)
    for (const d of this.deployed) {
      const want = d.on && d.mode === 'live' && d.trial && !d.trial.done && !d.trial.paused;
      if (want && !this.twins.has(d.id) && this.coins.has(d.coin)) {
        const c = this.coins.get(d.coin);
        const tw = new Runner({ fam: d.fam, p: d.p, coin: d.coin, costs: this.cfg.costs, bias: this.biasOf(c, d.p.bias), keep: 400, id: d.id });
        const rec = this.records[`twin:${d.id}`];
        if (rec && (rec.from ?? d.trial.from) === d.trial.from) {
          tw.tot = { ...tw.tot, ...rec.tot };
          tw.trades = rec.trades ?? [];
        }
        this.twins.set(d.id, tw);
      } else if (!want && this.twins.has(d.id)) this.twins.delete(d.id);
    }
    for (const id of [...this.twins.keys()])
      if (!this.deployed.some((d) => d.id === id)) {
        this.twins.delete(id);
        delete this.records[`twin:${id}`];
      }
    this.syncLive();
  }

  /** real orders: only for strategies you set to live, only while the desk is armed */
  syncLive() {
    // a strategy still in a position switches when it is next flat (stepCoin checks again)
    this.liveWaiting = false;
    for (const [id, r] of [...this.runners]) {
      const d = this.deployed.find((x) => x.id === id);
      const want = this.wantsLive(r);
      if (want && !r.live) {
        // a paper position, or paper resting orders, finish on paper first
        if (r.state !== 'flat' || r.rest.length) this.liveWaiting = true;
        else r.live = this.liveExec();
      } else if (!want && r.live) {
        const resting = r.rest.some((e) => e.live);
        if (r.state === 'flat' && !resting && !r.settling) {
          r.live = null;
          r.liveTp = null;
        } else {
          this.liveWaiting = true;
          // its resting orders are cancelled (a fill meanwhile is closed as usual)
          if (resting) void this.settleRest(r);
        }
      }
      // switched off or removed while it finished a live position: gone now
      if (!r.live && (!d || d.on === false) && r.state === 'flat' && !r.rest.length) {
        if (d) this.records[id] = { tot: r.tot, trades: r.trades.slice(-200) };
        this.runners.delete(id);
      }
    }
  }

  deploy(candId) {
    const cand = Object.values(this.breed).flatMap((b) => b.cands ?? []).find((x) => x.id === candId);
    if (!cand) throw new Error('that strategy is no longer in the breeder’s list');
    if (this.deployed.some((d) => d.id === candId)) throw new Error('already deployed');
    if (!this.feedCoins().includes(cand.coin)) throw new Error(`${cand.coin} is not one of the desk's coins`);
    this.addDeployed(cand, false);
    this.say(`deployed on paper: ${cand.name}`);
    return this.state();
  }

  /** the desk's candidates that passed the gauntlet as far as auto-paper asks, best first */
  proven() {
    const bar = stageRank(this.cfg.autoStage);
    const coins = new Set(this.feedCoins());
    return Object.values(this.breed)
      .flatMap((b) => b.cands ?? [])
      .filter((x) => stageRank(x.stage) >= bar && !x.stale && coins.has(x.coin) && !this.retired.includes(x.id))
      .sort((a, b) => stageRank(b.stage) - stageRank(a.stage) || (b.oos?.t ?? 0) - (a.oos?.t ?? 0));
  }

  /**
   * The top `n` (12): the best strategies the gauntlet has proven, all on paper at once (paper only,
   * never live) — ranked as the desk ranks them, furthest through the gauntlet then the strongest test,
   * no more than three of one kind on one coin while others are there to choose. Only proven ones take
   * a place: an empty place waits for one. The desk's own that are no longer in the top make room
   * (not yours, not one ready for live, not one in a trade). From then on the desk keeps its top `n`.
   */
  paperTop(n = TOP_N) {
    n = Math.max(1, Math.min(30, Math.round(Number(n) || TOP_N)));
    const pool = this.proven();
    if (!pool.length) throw new Error(`no strategy has passed the gauntlet to “${HFT_STAGES[stageRank(this.cfg.autoStage)]?.name ?? this.cfg.autoStage}” yet — the breeder keeps going, and the places stay free until one does`);
    const kind = (x) => `${x.coin}|${x.fam}`;
    const top = [];
    const perKind = {};
    for (const x of pool) {
      if (top.length >= n) break;
      if ((perKind[kind(x)] ?? 0) >= AUTO_PER_KIND) continue;
      perKind[kind(x)] = (perKind[kind(x)] ?? 0) + 1;
      top.push(x);
    }
    // too few kinds to keep it varied: the next best fill the rest
    for (const x of pool) if (top.length < n && !top.includes(x)) top.push(x);
    const inTop = new Set(top.map((x) => x.id));
    const out = this.deployed.filter((d) => d.auto && !inTop.has(d.id) && this.swappable(d));
    for (const d of out) this.dropDeployed(d.id);
    const have = new Set(this.deployed.map((d) => d.id));
    const added = top.filter((x) => !have.has(x.id));
    for (const x of added) this.addDeployed(x, true);
    this.cfg.autoMax = n;
    this.fullSaid = false;
    const short = top.length < n ? ` — only ${top.length} have passed the gauntlet so far; the other ${n - top.length} places wait for proven ones` : '';
    const moved = out.length ? `, ${out.length} weaker made room` : '';
    this.say(added.length ? `the top ${n} on paper: ${added.length} put on paper now${top.length - added.length ? `, ${top.length - added.length} already there` : ''}${moved}${short}` : `the top ${n} are already on paper${moved}${short}`);
    this.save();
    return this.state();
  }

  /** one of the desk's own on paper that may give up its place now: not ready for live, not live, not in a trade */
  swappable(d) {
    if (d.mode !== 'paper' || d.readyAt || d.trial) return false;
    const r = this.runners.get(d.id);
    return !r || (!r.live && r.state === 'flat' && !r.rest.length);
  }

  /** how strong a strategy on paper is: its test t, scaled by what the live feed has shown once it has 30 trades */
  fitOf(d, life) {
    const t = d.test?.t ?? 0;
    const base = !(life?.trades >= 30) ? t : t * (1 + 0.25 * (Number.isFinite(life.t) ? Math.max(-2, Math.min(2, life.t)) : 0));
    // the weaker half of a pair that is the same bet counts for half: the first to make way
    return this.overlapOf(d.id)?.weaker ? base * 0.5 : base;
  }

  /** the pairs of deployed strategies that are the same bet (worked out at most once a minute) */
  overlaps() {
    const now = this.now();
    if (this.ovl && now - this.ovl.at < MIN) return this.ovl.pairs;
    const pairs = findOverlaps(
      this.deployed.map((d) => d.id),
      this.curves,
      now,
    );
    this.ovl = { at: now, pairs };
    return pairs;
  }

  /** a strategy's overlap: who with, how closely, and whether it is the weaker of the pair */
  overlapOf(id) {
    const pairs = this.overlaps().filter((p) => p.a === id || p.b === id);
    if (!pairs.length) return null;
    const top = pairs[0];
    const other = top.a === id ? top.b : top.a;
    const me = this.deployed.find((d) => d.id === id);
    const them = this.deployed.find((d) => d.id === other);
    const strength = (d) => (d?.test?.t ?? 0) + (this.lifeOfDeployed(d)?.netBps ?? 0) / 1e3;
    return { with: other, name: them?.name ?? other, rho: top.rho, n: pairs.length, weaker: strength(me) < strength(them) };
  }

  dropDeployed(id) {
    this.deployed = this.deployed.filter((x) => x.id !== id);
    this.runners.delete(id);
    delete this.records[id];
    delete this.curves[id];
  }

  /**
   * Survival of the fittest, without churn: when the desk's places are full, its weakest strategy on
   * paper (after its grace time) gives up its place only to a challenger that is clearly stronger —
   * at least as far through the gauntlet, a test t well above the incumbent's strength, and no less
   * per trade. One swap at a time, then a pause. The one swapped out does not come back.
   */
  swapWeakest(now = this.now()) {
    if (!this.cfg.autoPaper || !(this.cfg.autoMax > 0)) return null;
    const own = this.deployed.filter((d) => d.auto);
    if (this.deployed.length < this.cfg.autoMax) return null;
    if (now - (this.lastSwap ?? -Infinity) < SWAP.coolMs) return null;
    const have = new Set(this.deployed.map((d) => d.id));
    const pool = this.proven().filter((x) => !have.has(x.id));
    if (!pool.length) return null;
    const kind = (x) => `${x.coin}|${x.fam}`;
    const inc = own
      .filter((d) => this.swappable(d) && now - d.at >= SWAP.graceMs)
      .map((d) => ({ d, fit: this.fitOf(d, this.lifeOfDeployed(d, now)) }))
      .sort((a, b) => a.fit - b.fit);
    for (const { d, fit } of inc) {
      const x = pool.find(
        (x) =>
          stageRank(x.stage) >= stageRank(d.stage) &&
          (x.oos?.t ?? 0) >= fit * SWAP.ratio + SWAP.plus &&
          (x.oos?.avgNet ?? 0) >= (d.test?.avgNet ?? 0) &&
          own.filter((o) => o.id !== d.id && kind(o) === kind(x)).length < AUTO_PER_KIND,
      );
      if (!x) continue;
      this.dropDeployed(d.id);
      this.retire(d.id);
      this.addDeployed(x, true);
      this.lastSwap = now;
      this.swaps = (this.swaps ?? 0) + 1;
      this.say(`swapped in: “${x.name}” (test t ${(x.oos?.t ?? 0).toFixed(1)}, ${(x.oos?.avgNet ?? 0).toFixed(2)} bps a trade) takes the place of “${d.name}” (strength ${fit.toFixed(1)} with its live record) — clearly stronger, so the top ${this.cfg.autoMax} stay the fittest`);
      return { in: x, out: d };
    }
    return null;
  }

  addDeployed(cand, auto) {
    this.deployed.push({ id: cand.id, fam: cand.fam, coin: cand.coin, p: cand.p, name: cand.name, rule: cand.rule, stage: cand.stage, test: cand.oos, mode: 'paper', on: true, at: this.now(), auto: !!auto });
    delete this.curves[cand.id];
    this.syncRunners();
    this.save();
  }

  undeploy(id) {
    const r = this.runners.get(id);
    if (r?.live && (r.state !== 'flat' || r.rest.length)) throw new Error('it holds a live position or a resting order — set it to paper or use the kill switch first');
    this.deployed = this.deployed.filter((d) => d.id !== id);
    this.runners.delete(id);
    this.twins.delete(id);
    delete this.records[`twin:${id}`];
    delete this.records[id];
    delete this.curves[id];
    // removed by you: the desk will not put it on paper again by itself
    this.retire(id);
    this.save();
    return this.state();
  }

  retire(id) {
    if (!this.retired.includes(id)) this.retired.push(id);
    if (this.retired.length > 500) this.retired.splice(0, this.retired.length - 500);
  }

  /**
   * Strategies that passed the gauntlet far enough go on paper by themselves — paper only, never live:
   * the best first, a few of each kind on each coin, up to the limit.
   */
  autoPaper() {
    if (!this.cfg.autoPaper || !(this.cfg.autoMax > 0)) return [];
    const bar = stageRank(this.cfg.autoStage);
    const coins = new Set(this.feedCoins());
    const have = new Set(this.deployed.map((d) => d.id));
    const kind = (x) => `${x.coin}|${x.fam}`;
    const perKind = {};
    for (const d of this.deployed) if (d.auto) perKind[kind(d)] = (perKind[kind(d)] ?? 0) + 1;
    // the places count every strategy on the desk, yours and its own: the top 12 is 12 windows
    let room = this.cfg.autoMax - this.deployed.length;
    const pool = Object.values(this.breed)
      .flatMap((b) => b.cands ?? [])
      .filter((x) => stageRank(x.stage) >= bar && !x.stale && coins.has(x.coin) && !have.has(x.id) && !this.retired.includes(x.id))
      .sort((a, b) => stageRank(b.stage) - stageRank(a.stage) || (b.oos?.t ?? 0) - (a.oos?.t ?? 0));
    const added = [];
    for (const x of pool) {
      if (room <= 0) {
        if (!this.fullSaid) this.say(`${pool.length - added.length} more strategies passed the gauntlet, but the desk's ${this.cfg.autoMax} places are full (the limit in HFT settings) — they wait for a place, or swap in once one is clearly stronger than the weakest`);
        this.fullSaid = true;
        break;
      }
      if ((perKind[kind(x)] ?? 0) >= AUTO_PER_KIND) continue;
      this.addDeployed(x, true);
      perKind[kind(x)] = (perKind[kind(x)] ?? 0) + 1;
      room--;
      added.push(x);
      this.say(`on paper by itself: “${x.name}” passed the gauntlet to “${HFT_STAGES[stageRank(x.stage)]?.name ?? x.stage}” — it now trades the live feed on paper`);
    }
    if (room > 0) this.fullSaid = false;
    return added;
  }

  /** what a strategy still needs to be ready for live (empty: ready) */
  readyGaps(d, life, recent, now) {
    const gaps = [];
    if (life.trades < READY.trades) gaps.push(`${life.trades} of ${READY.trades} trades`);
    const h = (now - d.at) / 3_600_000;
    if (h < READY.hours) gaps.push(`${Math.floor(h)} of ${READY.hours} hours on the live feed`);
    if (life.trades > 0 && !(life.avgNet > 0)) gaps.push('not in profit');
    else if (!(life.t >= READY.t)) gaps.push(`t ${Number.isFinite(life.t) ? life.t.toFixed(1) : '—'} of ${READY.t}`);
    if (life.avgNet > 0 && !(life.pf >= READY.pf)) gaps.push(`profit factor ${Number.isFinite(life.pf) ? life.pf.toFixed(2) : '—'} of ${READY.pf}`);
    if (life.trades >= READY.trades && !(recent.avgNet > 0)) gaps.push('its latest trades lose');
    return gaps;
  }

  lifeOfDeployed(d, now = this.now()) {
    const r = this.runners.get(d.id);
    const tot = r?.tot ?? this.records[d.id]?.tot ?? null;
    return lifeOf(tot, d.at, now);
  }

  /**
   * Every 30 seconds: a strategy whose paper record just proved it ready for live is offered to you
   * (once — Telegram and the desk log; it stays on paper until you set it live); a strategy the desk
   * put on paper itself that loses money on the live feed is retired; the places it leaves are filled.
   */
  review() {
    const now = this.now();
    let changed = false;
    this.dailyDue(now);
    for (const d of [...this.deployed]) {
      const r = this.runners.get(d.id);
      const life = this.lifeOfDeployed(d, now);
      const trades = r?.trades ?? this.records[d.id]?.trades ?? [];
      const recent = statsOf(trades.slice(-100));
      if (d.auto && d.mode === 'paper' && !r?.live && life.trades >= RETIRE_TRADES && !(life.avgNet > 0)) {
        this.deployed = this.deployed.filter((x) => x.id !== d.id);
        this.runners.delete(d.id);
        delete this.records[d.id];
        delete this.curves[d.id];
        this.retire(d.id);
        this.say(`retired from paper: “${d.name}” lost money on the live feed (${life.trades} trades, ${life.avgNet.toFixed(2)} bps a trade) — its place goes to the next strategy`);
        changed = true;
        continue;
      }
      const ready = this.readyGaps(d, life, recent, now).length === 0;
      if (ready && !d.readyAt) {
        d.readyAt = now;
        changed = true;
        this.say(`READY FOR LIVE: “${d.name}” — ${life.trades} paper trades on the live feed, ${(life.winRate * 100).toFixed(0)} % won, ${life.avgNet.toFixed(2)} bps a trade, profit factor ${Number.isFinite(life.pf) ? life.pf.toFixed(2) : '∞'}. It stays on paper until you set it to live.`, 'warn');
        if (!d.readySent) {
          d.readySent = now;
          try {
            const keyboard = this.offerKeys(d, 'ready');
            void Promise.resolve(this.onReady({ d: { ...d, rule: d.rule ?? describe(d.fam, d.p) }, life, recent, gate: this.gate.cfg, family: FAMILIES[d.fam]?.name ?? d.fam, papers: (FAMILIES[d.fam]?.papers ?? []).map((p) => PAPERS[p]?.cite ?? p), keyboard, trialUsd: trialUsd(this.gate.cfg.orderUsd), latMs: this.cfg.costs.latMs })).catch((err) => this.logFn('warn', `HFT desk: the ready message could not be sent (${err?.message ?? err})`));
          } catch (err) {
            this.logFn('warn', `HFT desk: the ready message could not be sent (${err?.message ?? err})`);
          }
        }
      } else if (!ready && d.readyAt) {
        d.readyAt = null;
        changed = true;
        this.say(`“${d.name}” is no longer ready for live: ${this.readyGaps(d, life, recent, now).join(', ')}`);
      }
    }
    if (this.reviewTrials(now)) changed = true;
    this.tuneCosts();
    // each coin's usual volatility (about six hours' memory, sampled every half minute): the calm in sizeOf
    for (const c of this.coins.values()) {
      const v = c.st?.sigmaBps;
      if (v > 0) c.sigUsual = c.sigUsual > 0 ? c.sigUsual + (v - c.sigUsual) / 720 : v;
    }
    if (changed) this.syncRunners();
    if (this.swapWeakest(now)) changed = true;
    if (this.autoPaper().length || changed) this.save();
  }

  /** a live strategy's trial so far: its live trades, its paper twin's over the same time, the slippage */
  trialOf(d) {
    if (!d.trial) return null;
    const r = this.runners.get(d.id);
    const from = d.trial.from;
    const lv = (r?.trades ?? this.records[d.id]?.trades ?? []).filter((x) => x.live && x.t0 >= from);
    const tw = this.twins.get(d.id);
    const pp = (tw?.trades ?? this.records[`twin:${d.id}`]?.trades ?? []).filter((x) => x.t0 >= from);
    const slips = lv.map((x) => x.slip).filter((x) => Number.isFinite(x));
    const L = statsOf(lv);
    const P = statsOf(pp);
    return {
      from,
      usd: d.trial.done ? this.sizeOf(d).usd : trialUsd(this.sizeOf(d).usd),
      done: d.trial.done ?? null,
      paused: d.trial.paused ?? null,
      live: { trades: L.trades, avgNet: L.avgNet, winRate: L.winRate, t: L.t, sumNet: L.sumNet, pf: L.pf },
      paper: { trades: P.trades, avgNet: P.avgNet, winRate: P.winRate, t: P.t, sumNet: P.sumNet, pf: P.pf },
      slipBps: slips.length ? slips.reduce((a, x) => a + x, 0) / slips.length : NaN,
      slips: slips.length,
      assumedSlip: this.cfg.costs.slipBps,
      fillRate: r?.tot?.liveOrders ? (r.tot.liveFills ?? 0) / r.tot.liveOrders : NaN,
      judge: TRIAL.judge,
      graduate: TRIAL.graduate,
    };
  }

  /** trials: paused when live is clearly worse than its twin (or plainly losing), graduated when it holds up */
  reviewTrials(now) {
    let changed = false;
    for (const d of this.deployed) {
      if (d.mode !== 'live' || !d.trial || d.trial.done || d.trial.paused) continue;
      const tr = this.trialOf(d);
      const L = tr.live;
      const P = tr.paper;
      if (L.trades < TRIAL.judge) continue;
      const worse = P.trades >= 5 ? P.avgNet - L.avgNet : NaN;
      let why = null;
      if (!(L.avgNet > 0) && worse >= TRIAL.worseBps) why = `live made ${L.avgNet.toFixed(2)} bps a trade over ${L.trades} trades — its paper twin made ${P.avgNet.toFixed(2)} on the same feed at the same time`;
      else if (L.t <= -1.5) why = `live is losing clearly: ${L.avgNet.toFixed(2)} bps a trade over ${L.trades} trades`;
      else if (tr.slips >= 10 && tr.slipBps > TRIAL.slipX * this.cfg.costs.slipBps + 1) why = `its fills slip ${tr.slipBps.toFixed(1)} bps from the price that triggered them — the tests assume ${this.cfg.costs.slipBps}`;
      else if (L.trades >= TRIAL.giveUp && !(L.avgNet > 0)) why = `no profit after ${L.trades} live trades (${L.avgNet.toFixed(2)} bps a trade)`;
      if (why) {
        d.trial.paused = { at: now, why };
        d.mode = 'paper';
        changed = true;
        this.say(`LIVE TRIAL PAUSED: “${d.name}” — ${why}. It is back on paper; set it live again only if you see why.`, 'warn');
        this.tell(this.onTrial, { kind: 'paused', d, why, trial: this.trialOf(d), keyboard: this.offerKeys(d, 'paused') });
      } else if (L.trades >= TRIAL.graduate && L.avgNet > 0 && !(worse >= TRIAL.worseBps)) {
        d.trial.done = now;
        changed = true;
        this.say(`LIVE TRIAL PASSED: “${d.name}” — ${L.trades} live trades, ${L.avgNet.toFixed(2)} bps a trade (paper twin ${Number.isFinite(P.avgNet) ? P.avgNet.toFixed(2) : '—'}). It now trades at full size ($${this.cfg.gate.orderUsd} an order).`, 'warn');
        this.tell(this.onTrial, { kind: 'graduated', d, trial: this.trialOf(d), fullUsd: this.cfg.gate.orderUsd });
      }
    }
    if (changed) this.syncLive();
    return changed;
  }

  tell(fn, info) {
    try {
      void Promise.resolve(fn(info)).catch((err) => this.logFn('warn', `HFT desk: a Telegram message could not be sent (${err?.message ?? err})`));
    } catch (err) {
      this.logFn('warn', `HFT desk: a Telegram message could not be sent (${err?.message ?? err})`);
    }
  }

  // ----- the phone's buttons -----
  /** Set live / Keep on paper / Retire under a message (each works once, for a week) */
  offerKeys(d, kind) {
    const token = randomBytes(6).toString('hex');
    this.offers[token] = { id: d.id, name: d.name, kind, at: this.now() };
    const usd = trialUsd(this.gate.cfg.orderUsd);
    return [[{ text: kind === 'paused' ? `▶ Try live again ($${usd} trial)` : `⚡ Set live ($${usd} trial)`, callback_data: `hf:${token}:l` }], [{ text: '📄 Keep on paper', callback_data: `hf:${token}:k` }], [{ text: '🗑 Retire it', callback_data: `hf:${token}:x` }]];
  }

  /** a button pressed on the phone: the answer to show there (null: not ours) */
  tap(data) {
    const m = /^hf:([0-9a-f]{12}):([lkx])$/.exec(String(data));
    if (!m) return null;
    const o = this.offers[m[1]];
    if (!o || this.now() - o.at > OFFER_TTL) return tapText('lapsed');
    if (o.done) return tapText('answered', { o });
    const d = this.deployed.find((x) => x.id === o.id);
    if (!d) {
      o.done = 'no longer deployed';
      this.save();
      return tapText('gone', { o });
    }
    let out;
    if (m[2] === 'l') {
      // checked again at the moment of the tap: a ready strategy must still be ready
      if (o.kind === 'ready') {
        const life = this.lifeOfDeployed(d);
        const trades = this.runners.get(d.id)?.trades ?? this.records[d.id]?.trades ?? [];
        const gaps = this.readyGaps(d, life, statsOf(trades.slice(-100)), this.now());
        if (gaps.length) return tapText('notReady', { o, gaps });
      }
      this.setMode(d.id, 'live');
      o.done = 'set live';
      out = tapText('live', { o, armed: this.armed, usd: trialUsd(this.gate.cfg.orderUsd), full: this.gate.cfg.orderUsd });
    } else if (m[2] === 'x') {
      try {
        this.undeploy(d.id);
      } catch (err) {
        return tapText('cannot', { o, why: err?.message ?? String(err) });
      }
      o.done = 'retired';
      out = tapText('retired', { o });
    } else {
      if (d.mode === 'live' && o.kind === 'ready') this.setMode(d.id, 'paper');
      o.done = 'kept on paper';
      out = tapText('paper', { o });
    }
    this.say(`from the phone: “${o.name}” — ${o.done}`);
    this.save();
    return out;
  }

  /** what a deployed strategy's charts show: the price with its trades and open position, and its record */
  chart(id, minutes = 30) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not deployed');
    const now = this.now();
    const from = now - Math.max(1, Math.min(60, minutes)) * MIN;
    const c = this.coins.get(d.coin);
    const r = this.runners.get(id);
    const trades = (r?.trades ?? this.records[id]?.trades ?? []).filter((x) => x.t1 >= from).map((x) => ({ t0: x.t0, t1: x.t1, dir: x.dir, entry: x.entry, exit: x.exit, net: x.net, why: x.why }));
    const pos = r?.pos ? { dir: r.pos.dir, entry: r.pos.entry, at: r.pos.at, maker: !!r.pos.maker } : null;
    const rest = (r?.rest ?? []).map((x) => ({ dir: x.dir, px: x.px }));
    // the live price a second; while it is not arriving, the 1-minute prices (recorded or fetched)
    let prices = (c?.px ?? []).filter((x) => x[0] >= from);
    let source = 'live';
    if (prices.length < 10) {
      const bars = [...(c?.m1 ?? []), ...(c?.bar ? [c.bar] : [])].filter((b) => b.time + MIN >= from);
      const m1 = bars.map((b) => [Math.min(now, b.time + MIN), b.close]);
      if (m1.length >= 2) {
        prices = [...m1, ...prices].sort((a, b) => a[0] - b[0]);
        source = 'minute';
      }
    }
    // candles: sixty to the window (5 m → 5 s candles … 60 m → 1 m), from the price a second; while
    // the feed is down, the exchange's own 1-minute candles
    const barMs = Math.max(1000, Math.round(((now - from) / 60) / 1000) * 1000);
    let bars = [];
    if (source === 'minute') {
      bars = [...(c?.m1 ?? []), ...(c?.bar ? [c.bar] : [])].filter((b) => b.time + MIN > from && b.time <= now).map((b) => [b.time, b.open, b.high, b.low, b.close]);
    } else {
      for (const [t, v] of prices) {
        const k = Math.floor(t / barMs) * barMs;
        const last = bars[bars.length - 1];
        if (last && last[0] === k) {
          if (v > last[2]) last[2] = v;
          if (v < last[3]) last[3] = v;
          last[4] = v;
        } else bars.push([k, last ? last[4] : v, Math.max(v, last ? last[4] : v), Math.min(v, last ? last[4] : v), v]);
      }
    }
    return {
      id,
      coin: d.coin,
      from,
      now,
      source,
      bars,
      barMs: source === 'minute' ? MIN : barMs,
      feed: c ? { state: c.feed, error: c.errors } : { state: 'off', error: null },
      prices: thin(prices, 900),
      trades,
      pos,
      rest,
      curve: this.curves[id]?.pts ?? [],
      life: this.lifeOfDeployed(d, now),
      orderUsd: this.cfg.gate.orderUsd,
    };
  }

  toggle(id, on) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not deployed');
    d.on = !!on;
    this.syncRunners();
    this.save();
    return this.state();
  }

  setMode(id, mode) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not deployed');
    if (mode === 'live' && !liveCapable(d)) throw new Error('this strategy cannot trade live');
    // live again after a pause (or for the first time): a new trial, at the smaller size beside its paper twin
    if (mode === 'live' && d.mode !== 'live' && (!d.trial || !d.trial.done || d.trial.paused)) {
      d.trial = { from: this.now() };
      this.twins.delete(d.id);
      delete this.records[`twin:${d.id}`];
    }
    d.mode = mode === 'live' ? 'live' : 'paper';
    this.syncRunners();
    this.save();
    return this.state();
  }

  /**
   * Several strategies to live (or back to paper) at once — your pick of the top runners. Each goes
   * through the same rules as one at a time (a new trial at the smaller size beside its paper twin);
   * none sends a real order until you arm the desk. Unknown ones are skipped and said so.
   */
  setModes(ids, mode) {
    const want = mode === 'live' ? 'live' : 'paper';
    const set = [];
    const skipped = [];
    for (const id of [...new Set((Array.isArray(ids) ? ids : []).map(String))].slice(0, 64)) {
      const d = this.deployed.find((x) => x.id === id);
      if (!d) skipped.push({ id, why: 'not on the desk' });
      else if (want === 'live' && !liveCapable(d)) skipped.push({ id, name: d.name, why: 'cannot trade live' });
      else {
        if (want === 'live' && d.mode !== 'live' && (!d.trial || !d.trial.done || d.trial.paused)) {
          d.trial = { from: this.now() };
          this.twins.delete(d.id);
          delete this.records[`twin:${d.id}`];
        }
        if (want === 'live') d.on = true;
        d.mode = want;
        set.push(d.name);
      }
    }
    if (set.length) {
      this.syncRunners();
      this.save();
      this.say(want === 'live' ? `set live (${set.length}): ${set.join(', ')} — ${this.armed ? 'the desk is armed: real orders, each on a trial at the smaller size' : 'real orders only once you arm the desk'}` : `back on paper (${set.length}): ${set.join(', ')}`, want === 'live' ? 'warn' : 'info');
    }
    return { set, skipped, state: this.state() };
  }

  arm(on, secretId = '') {
    if (on) {
      const id = secretId || this.secretOf();
      if (!id) throw new Error('choose the exchange key first (the crypto swarm’s key is used when none is given)');
      if (this.gate.killed) throw new Error(`the kill switch is on (${this.gate.killed.why}) — reset it first`);
      this.secretId = id;
      this.armed = true;
      void this.syncFees();
      this.say('armed: strategies set to live now send real orders, through the risk gate', 'warn');
    } else {
      this.armed = false;
      this.say('disarmed: every strategy is on paper (live positions are closed as they finish)');
    }
    this.syncLive();
    return this.state();
  }

  /** the kill switch: no new orders, every HFT position closed, disarmed */
  async kill(why = 'you pressed the kill switch') {
    this.gate.kill(why);
    this.armed = false;
    this.say(`KILL SWITCH: ${why} — closing every HFT position, disarmed`, 'error');
    const closing = [];
    for (const r of this.runners.values()) {
      if (!r.live) continue;
      // (an entry still travelling is closed as soon as it reports its fill — see afterOpen)
      if (r.rest.some((e) => e.live)) closing.push(this.settleRest(r));
      else if (r.state === 'in' || r.state === 'pendOut') closing.push(this.flatten(r, 'kill'));
    }
    await Promise.allSettled(closing);
    for (const r of this.runners.values()) if (r.state === 'flat' && !r.rest.length) r.live = null;
    this.save();
    return this.state();
  }

  resetKill() {
    this.gate.reset();
    this.say('kill switch reset (the desk stays disarmed until you arm it)');
    return this.state();
  }

  setConfig(patch = {}) {
    const was = { coins: this.feedCoins().join(), leader: this.cfg.leader, on: this.cfg.on, breed: this.cfg.breed, latAuto: this.cfg.latAuto };
    const next = { ...this.cfg };
    if (Array.isArray(patch.coins)) next.coins = [...new Set(patch.coins.map((c) => String(c).toUpperCase().trim()).filter((c) => /^[A-Z0-9]{2,12}$/.test(c)))].slice(0, 8);
    if (['binance', 'bybit', 'off'].includes(patch.leader)) next.leader = patch.leader;
    if (['auto', 'gentle', 'balanced', 'full'].includes(patch.pace)) next.pace = patch.pace;
    for (const k of ['on', 'breed']) if (typeof patch[k] === 'boolean') next[k] = patch[k];
    if (Number.isFinite(patch.breedDays)) next.breedDays = Math.min(4, Math.max(1, Math.round(patch.breedDays)));
    if (Number.isFinite(patch.minPerDay)) next.minPerDay = Math.min(200, Math.max(1, patch.minPerDay));
    if (typeof patch.autoPaper === 'boolean') next.autoPaper = patch.autoPaper;
    if (PRIORITIES.includes(patch.priority)) next.priority = patch.priority;
    if (typeof patch.autoStage === 'string' && stageRank(patch.autoStage) >= stageRank('holdout')) next.autoStage = patch.autoStage;
    if (Number.isFinite(patch.autoMax)) next.autoMax = Math.min(30, Math.max(0, Math.round(patch.autoMax)));
    // the measured delay on: a delay sent along with the rest of the settings is not yours to keep
    if (patch.latAuto === true && patch.costs) patch = { ...patch, costs: Object.fromEntries(Object.entries(patch.costs).filter(([k]) => k !== 'latMs')) };
    // the measured delay on: a delay sent along with the other settings is not kept
    if (patch.latAuto === true && patch.costs) patch = { ...patch, costs: Object.fromEntries(Object.entries(patch.costs).filter(([k]) => k !== 'latMs')) };
    if (patch.costs) for (const [k, v] of Object.entries(patch.costs)) if (k in HFT_COSTS && Number.isFinite(Number(v)) && Number(v) >= 0) next.costs = { ...next.costs, [k]: Number(v) };
    // a delay you type in yourself stays: the measured one stops following
    if (patch.costs && Number.isFinite(Number(patch.costs.latMs)) && Number(patch.costs.latMs) !== this.cfg.costs.latMs && patch.latAuto !== true) next.latAuto = false;
    if (typeof patch.latAuto === 'boolean') next.latAuto = patch.latAuto;
    if (typeof patch.calAuto === 'boolean') next.calAuto = patch.calAuto;
    if (typeof patch.feesAuto === 'boolean') next.feesAuto = patch.feesAuto;
    if (['confidence', 'flat'].includes(patch.sizing)) next.sizing = patch.sizing;
    if (typeof patch.autoCoins === 'boolean') next.autoCoins = patch.autoCoins;
    if (typeof patch.daily === 'boolean') next.daily = patch.daily;
    if (Number.isFinite(patch.dailyHour)) next.dailyHour = Math.min(23, Math.max(0, Math.round(patch.dailyHour)));
    if (Number.isFinite(patch.coinsN)) next.coinsN = Math.min(COIN_PICK.max, Math.max(1, Math.round(patch.coinsN)));
    // coins you type in yourself stay: the desk stops picking
    if (Array.isArray(patch.coins) && patch.autoCoins === undefined && !patch.byDesk && next.coins.join() !== (this.cfg.coins ?? []).join()) next.autoCoins = false;
    // a slippage you type in becomes the base the measured gap is added to
    if (patch.costs && Number.isFinite(Number(patch.costs.slipBps)) && Number(patch.costs.slipBps) !== this.cfg.costs.slipBps) {
      this.calib.base = Number(patch.costs.slipBps);
      this.calib.at = 0;
    }
    if (patch.gate) {
      this.gate.setConfig(patch.gate);
      next.gate = { ...this.gate.cfg };
    }
    this.cfg = next;
    const now = { coins: this.feedCoins().join(), leader: this.cfg.leader, on: this.cfg.on, breed: this.cfg.breed };
    if (this.running && (now.coins !== was.coins || now.leader !== was.leader)) {
      for (const coin of [...this.coins.keys()]) this.dropCoin(coin);
      for (const coin of this.feedCoins()) this.addCoin(coin);
      // the strategies start again on the new feeds (a live position is left to finish first)
      for (const [id, r] of [...this.runners])
        if (!(r.live && r.state !== 'flat')) {
          this.records[id] = { tot: r.tot, trades: r.trades.slice(-200) };
          this.runners.delete(id);
        }
      this.syncRunners();
    }
    if (now.on !== was.on) void (now.on ? this.start() : this.stop());
    if (next.latAuto !== false && was.latAuto === false) this.latTunedAt = 0;
    if (this.running) {
      if (this.cfg.breed && !this.worker) this.startBreeder();
      else if (!this.cfg.breed && this.worker) this.stopBreeder();
      else this.worker?.postMessage({ type: 'config', cfg: this.workerCfg() });
    }
    this.save();
    return this.state();
  }

  // ----- the breeder -----
  /** the pace the breeder runs at now: auto is a whole core unless the edge finder is running */
  breedPace() {
    if (this.cfg.pace !== 'auto') return this.cfg.pace;
    let busy = false;
    try {
      busy = !!this.farmBusy();
    } catch {
      busy = false;
    }
    // the edge finder off: as much as the computer can give without the screens stuttering
    return busy ? 'gentle' : freePace(this.cores());
  }
  /** the edge finder started or stopped: the breeder's auto pace follows */
  refreshPace() {
    const pace = this.breedPace();
    if (pace === this.sentPace || !this.worker) return pace;
    this.sentPace = pace;
    this.worker.postMessage({ type: 'config', cfg: this.workerCfg() });
    return pace;
  }
  workerCfg() {
    this.sentPace = this.breedPace();
    return { dir: this.tapeDir, coins: this.cfg.coins, pace: this.sentPace, breedDays: this.cfg.breedDays, costs: this.cfg.costs, minPerDay: this.cfg.minPerDay, tapeBytes: tapeBudget(), minFreeBytes: 350e6 };
  }
  startBreeder() {
    if (this.worker || !this.makeWorker) return;
    try {
      const w = this.makeWorker();
      this.worker = w;
      w.on('message', (m) => this.onWorker(m));
      w.on('error', (err) => {
        this.say(`the breeder stopped (${err?.message ?? err}) — starting it again in a minute`, 'warn');
        this.worker = null;
        setTimeout(() => this.running && this.cfg.breed && this.startBreeder(), MIN);
      });
      w.on('exit', () => {
        if (this.worker === w) this.worker = null;
      });
      w.postMessage({ type: 'start', cfg: this.workerCfg(), states: this.breed });
      this.breedNote = 'starting';
    } catch (err) {
      this.say(`the breeder could not start (${err?.message ?? err})`, 'warn');
    }
  }
  stopBreeder() {
    const w = this.worker;
    this.worker = null;
    if (!w) return;
    w.postMessage({ type: 'stop' });
    setTimeout(() => void w.terminate(), 3000).unref?.();
  }
  onWorker(m) {
    if (m.type === 'round') {
      const was = this.breed[m.coin]?.cands?.[0];
      this.breed[m.coin] = m.state;
      this.breedNote = m.ok ? `${m.coin}: round done in ${(m.ms / 1000).toFixed(1)} s · ${m.state.tried.toLocaleString('en-US')} tried on ${m.hours.toFixed(1)} h of tape` : `${m.coin}: ${m.why}`;
      const best = m.state.cands?.[0];
      if (best && stageRank(best.stage) >= stageRank('random') && best.id !== was?.id) this.say(`${m.coin}: “${best.name}” passed the gauntlet to “${HFT_STAGES[stageRank(best.stage)].name}” — ${best.oos.perDay.toFixed(0)} trades a day, ${best.oos.avgNet.toFixed(2)} bps a trade net, win rate ${(best.oos.winRate * 100).toFixed(0)} %`);
      this.autoPaper();
    } else if (m.type === 'note') this.breedNote = m.note;
    else if (m.type === 'error') this.say(`breeder: ${m.error}`, 'warn');
  }

  // ----- live orders -----
  liveExec() {
    const desk = this;
    return {
      enter(r, dir, px, t) {
        void desk.liveEnter(r, dir, px, t);
      },
      rest(r, orders, t) {
        void desk.liveRest(r, orders, t);
      },
      exit(r, why, t) {
        void desk.liveExit(r, why, t);
      },
    };
  }

  market(coin) {
    const c = this.coins.get(coin);
    const s = c?.st;
    return s && s.bid > 0 ? { mid: s.mid, bookAge: s.bookAge(this.now()), spreadBps: s.spreadBps, bid: s.bid, ask: s.ask } : { mid: NaN, bookAge: Infinity, spreadBps: NaN };
  }

  /**
   * What the HFT strategies hold — and, for a new order, what is on its way or resting: an order not yet
   * filled counts as held, so several strategies taking the same signal at once cannot stack past the
   * caps. `side`: count only the orders on that side of the coin (the worst case for this order).
   */
  exposure(coin, side = null) {
    let gross = 0;
    for (const v of Object.values(this.livePos)) gross += Math.abs(v.usd ?? 0);
    let coinUsd = this.livePos[coin]?.usd ?? 0;
    for (const p of this.pending.values()) {
      gross += p.usd;
      if (p.coin === coin && (!side || (side === 'buy') === p.dir > 0)) coinUsd += p.dir * p.usd;
    }
    return { coinUsd, grossUsd: gross };
  }

  /** a live HFT position, or a live order on its way or resting, on this coin (the Forge keeps off it) */
  holdsLive(coin) {
    if (Math.abs(this.livePos[coin]?.usd ?? 0) > 0) return true;
    for (const p of this.pending.values()) if (p.coin === coin) return true;
    for (const r of this.runners.values()) if (r.live && r.coin === coin && (r.pos || r.state === 'pendIn' || r.rest?.some((e) => e.live && !e.dead))) return true;
    return false;
  }

  /** live strategies other than r already in, entering or resting on this coin in this direction */
  sameWay(r, dir) {
    let n = 0;
    for (const o of this.runners.values()) {
      if (o === r || !o.live || o.coin !== r.coin) continue;
      if (o.pos) n += o.pos.dir === dir ? 1 : 0;
      else if (o.state === 'pendIn') n += o.order?.dir === dir ? 1 : 0;
      else if (!FAMILIES[o.fam]?.mm && o.rest.some((e) => e.live && !e.dead && e.dir === dir)) n++;
    }
    return n;
  }

  /** dollars an order for this strategy: less while it is on its live trial */
  liveUsd(id) {
    const d = this.deployed.find((x) => x.id === id);
    const full = this.sizeOf(d).usd;
    if (!d?.trial || d.trial.done) return full;
    return trialUsd(full);
  }

  /**
   * An order's size: the gate's order cap × confidence × calm. Confidence comes from the strategy's
   * evidence — its record on the live feed once it has 30 trades, its test before — from 40 % of the cap
   * at t = 2 to the whole cap at t = 6. Calm: when the coin moves faster than usual, orders shrink (to
   * half at twice the usual volatility). Never over the cap, never under Hyperliquid's smallest order.
   */
  sizeOf(d) {
    const cap = this.cfg.gate.orderUsd;
    if (!d || this.cfg.sizing === 'flat') return { usd: cap, conf: 1, calm: 1, from: 'flat' };
    const life = this.lifeOfDeployed(d);
    const useLife = life.trades >= 30 && Number.isFinite(life.t);
    const t = useLife ? life.t : (d.test?.t ?? NaN);
    const conf = Number.isFinite(t) ? Math.min(1, Math.max(SIZE.minConf, SIZE.minConf + ((1 - SIZE.minConf) * (t - SIZE.tLow)) / (SIZE.tHigh - SIZE.tLow))) : SIZE.minConf;
    const c = this.coins.get(d.coin);
    const now = c?.st?.sigmaBps;
    const usual = c?.sigUsual;
    const calm = now > 0 && usual > 0 ? Math.min(1, Math.max(0.5, usual / now)) : 1;
    const usd = Math.min(cap, Math.max(Math.min(cap, TRIAL.minUsd), Math.round(cap * conf * calm * 100) / 100));
    return { usd, conf, calm, from: useLife ? 'live feed' : 'test', t };
  }

  wantsLive(r) {
    const d = this.deployed.find((x) => x.id === r.id);
    return !!(this.armed && d && d.on !== false && d.mode === 'live' && liveCapable(d));
  }

  /** every check before a new live order: the swarm's coin, the stacking limit, the risk gate */
  entryOk(r, dir, usd, price) {
    if (this.swarmHolds(r.coin)) {
      this.gate.blocked.position++;
      this.sayQuiet(`${r.coin}: the crypto swarm holds a live position here — the desk keeps off it`, 'warn');
      return false;
    }
    const cap = this.cfg.gate.sameDir ?? GATE_DEFAULTS.sameDir;
    if (cap > 0 && !FAMILIES[r.fam]?.mm && this.sameWay(r, dir) >= cap) {
      this.gate.blocked.stack++;
      this.sayQuiet(`${r.coin}: ${cap} live HFT strateg${cap === 1 ? 'y is' : 'ies are'} already ${dir > 0 ? 'long' : 'short'} here — no stacking on the same signal`);
      return false;
    }
    const side = dir > 0 ? 'buy' : 'sell';
    const ok = this.gate.check({ coin: r.coin, side, usd, price, closing: false }, this.market(r.coin), this.exposure(r.coin, side));
    if (!ok.ok) {
      this.sayQuiet(`blocked by the ${ok.gate} gate: ${ok.why}`);
      return false;
    }
    return true;
  }

  /**
   * An order that did not go. Not filled at the price (a taken order that found nothing, a resting one
   * that would have crossed) is a miss, and the app's own order limit is a block — neither is a failure.
   * Anything else counts towards the kill switch.
   */
  orderFailed(err, what) {
    const msg = String(err?.message ?? err);
    if (MISS.test(msg)) {
      this.gate.orderOk();
      return 'miss';
    }
    if (RATE_CAP.test(msg)) {
      this.gate.blocked.rate++;
      this.sayQuiet(`${what}: held back by the app's order limit (${msg})`);
      return 'rate';
    }
    this.say(`${what} refused: ${msg}`, 'warn');
    const k = this.gate.orderError();
    if (k) void this.kill(k.kill);
    return 'error';
  }

  /** the coin's live HFT position after a fill (signed quantity, dollars at the fill price) */
  held(coin, dq, px) {
    const p = (this.livePos[coin] ??= { qty: 0, usd: 0 });
    p.qty += dq;
    if (Math.abs(p.qty) < 1e-12) p.qty = 0;
    p.usd = p.qty * px;
  }

  /** a taken entry: a limit at the band, filled at once or not at all */
  async liveEnter(r, dir, px, t) {
    const usd = this.liveUsd(r.id);
    const limit = px * (1 + (dir * this.cfg.costs.bandBps) / 1e4);
    if (!this.entryOk(r, dir, usd, limit)) return r.liveMissed(this.now());
    const m = this.market(r.coin);
    const key = `${r.id}:in`;
    this.pending.set(key, { coin: r.coin, dir, usd });
    let res;
    try {
      const t0 = performance.now();
      res = await this.ccxt.placeOrder(this.secretId, { symbol: hlSymbol(r.coin), side: dir > 0 ? 'buy' : 'sell', type: 'limit', tif: 'IOC', price: limit, sizeMode: 'base', size: usd / px, refPx: m.mid }, HFT_ORDER);
      this.noteLat('order', performance.now() - t0);
      this.gate.orderOk();
    } catch (err) {
      this.pending.delete(key);
      this.orderFailed(err, 'live order');
      r.liveMissed(this.now());
      return this.syncLive();
    }
    this.pending.delete(key);
    r.tot.liveOrders = (r.tot.liveOrders ?? 0) + 1;
    const filled = Number(res?.filled ?? 0);
    if (!(filled > 0)) {
      r.liveMissed(this.now());
      return this.syncLive();
    }
    r.tot.liveFills = (r.tot.liveFills ?? 0) + 1;
    const avg = Number(res.average ?? res.price ?? px);
    this.held(r.coin, dir * filled, avg);
    r.liveQty = filled;
    r.open(dir, avg, this.now(), false, null);
    // what the fill cost against the price that triggered it (the trial watches this)
    r.pos.slip = ((avg - px) / px) * dir * 1e4;
    this.say(`LIVE ${dir > 0 ? 'bought' : 'sold'} ${filled} ${r.coin} at ${avg} — ${r.id}`);
    await this.afterOpen(r);
  }

  /** resting entries: real post-only orders at the runner's prices, for its time */
  async liveRest(r, orders, t) {
    const usd = this.liveUsd(r.id);
    const m = this.market(r.coin);
    const now = this.now();
    const ttl = Math.max(1, r.p.ttl) * 1000;
    // one size for every order of the round (market making: both quotes filled leave nothing over)
    const size = usd / (m.mid > 0 ? m.mid : orders[0].px);
    for (const e of orders) Object.assign(e, { live: true, until: now + ttl, at: now, checked: null, touched: false, filled: 0 });
    const go = orders.filter((e) => {
      const ok = this.entryOk(r, e.dir, usd, e.px);
      if (!ok) e.dead = true;
      return ok;
    });
    if (go.length) this.calib.live.tried++;
    r.liveBusy = true;
    await Promise.all(
      go.map(async (e) => {
        e.key = `${r.id}:${e.dir}`;
        this.pending.set(e.key, { coin: r.coin, dir: e.dir, usd });
        try {
          const t0 = performance.now();
          const res = await this.ccxt.placeOrder(this.secretId, { symbol: hlSymbol(r.coin), side: e.dir > 0 ? 'buy' : 'sell', type: 'limit', postOnly: true, price: e.px, sizeMode: 'base', size, refPx: m.mid }, HFT_ORDER);
          this.noteLat('order', performance.now() - t0);
          this.gate.orderOk();
          r.tot.liveOrders = (r.tot.liveOrders ?? 0) + 1;
          e.oid = res?.id ?? null;
          e.qty = Number(res?.amount ?? size);
          e.filled = Number(res?.filled ?? 0);
          e.avg = Number(res?.average) > 0 ? Number(res.average) : e.px;
          if (!e.oid && !(e.filled > 0)) e.dead = true;
        } catch (err) {
          e.dead = true;
          this.pending.delete(e.key);
          this.orderFailed(err, 'resting order');
        }
      }),
    );
    r.liveBusy = false;
    if (orders.every((e) => e.dead)) {
      r.restGone(this.now());
      return this.syncLive();
    }
    // the kill switch, a disarm or a fill already while they were placed
    if (this.gate.killed || !this.wantsLive(r) || orders.some((e) => e.filled > 0)) await this.settleRest(r);
  }

  /**
   * Each tick, for a live strategy: its resting orders and resting target are read back from the
   * exchange when the market touched their price (a trade at or through it, or the book crossing it)
   * — a resting order cannot fill otherwise — and now and then in any case; resting entries are
   * cancelled when their time is up.
   */
  watchLive(r, s, t, ev) {
    if (r.liveBusy || r.settling || r.flattening) return;
    const touched = (dir, px) => (ev.kind === TRADE ? (dir > 0 ? ev.c < 0 && ev.a <= px * (1 + 1e-7) : ev.c > 0 && ev.a >= px * (1 - 1e-7)) : s.bid > 0 && (dir > 0 ? s.ask <= px : s.bid >= px));
    // a touch is remembered until the order is read back (the read-backs are spaced out)
    const hot = (o, dir) => {
      if (touched(dir, o.px)) o.touched = true;
      return o.touched && (o.checked === null || t - o.checked >= TOUCH_MS);
    };
    const due = (o) => t - (o.checked ?? o.at) >= RECHECK_MS;
    if (r.rest.some((e) => e.live)) {
      if (r.rest.some((e) => e.live && t >= e.until)) return void this.settleRest(r);
      const open = r.rest.filter((e) => e.oid && !e.dead);
      const h = open.filter((e) => hot(e, e.dir));
      const list = h.length ? h : open.filter(due);
      if (list.length && this.mayCheck(t)) void this.checkRest(r, list);
      return;
    }
    const tp = r.liveTp;
    if (tp?.oid && r.state === 'in' && (hot(tp, -r.pos.dir) || due(tp)) && this.mayCheck(t)) void this.checkTp(r);
  }

  /** at most a few order checks a second across the desk (Hyperliquid's request budget) */
  mayCheck(t) {
    this.checks = this.checks.filter((x) => t - x < 1000);
    if (this.checks.length >= CHECKS_PER_S) return false;
    this.checks.push(t);
    return true;
  }

  async checkRest(r, list) {
    r.liveBusy = true;
    let any = false;
    try {
      for (const e of list) {
        e.checked = this.now();
        e.touched = false;
        const st = await this.ccxt.orderStatus(this.secretId, e.oid, hlSymbol(r.coin));
        e.filled = Number(st?.filled ?? 0);
        if (Number(st?.average) > 0) e.avg = Number(st.average);
        if (e.filled > 0) any = true;
        else if (['canceled', 'cancelled', 'rejected', 'expired'].includes(String(st?.status))) e.dead = true;
      }
    } catch (err) {
      this.sayQuiet(`${r.coin}: could not read a resting order back (${err?.message ?? err}) — tried again shortly`, 'warn');
    } finally {
      r.liveBusy = false;
    }
    if (any || r.rest.every((e) => e.dead)) await this.settleRest(r);
  }

  /**
   * The resting entries end: every one still open is cancelled, then read back — what was filled
   * (a part fill too) is the position. One position at a time: the first fill ends the others.
   */
  settleRest(r) {
    if (r.settling) return r.settling;
    r.settling = (async () => {
      const sym = hlSymbol(r.coin);
      const live = r.rest.filter((e) => e.live && e.oid && !e.done);
      await Promise.all(
        live.map(async (e) => {
          try {
            await this.ccxt.cancelOrder(this.secretId, e.oid, sym);
          } catch {
            /* already filled or gone — read back below */
          }
          try {
            const st = await this.ccxt.orderStatus(this.secretId, e.oid, sym);
            e.filled = Math.max(e.filled ?? 0, Number(st?.filled ?? 0));
            if (Number(st?.average) > 0) e.avg = Number(st.average);
          } catch {
            e.unknown = true;
          }
          e.done = true;
        }),
      );
      for (const e of r.rest) if (e.key) this.pending.delete(e.key);
      if (r.rest.some((e) => e.unknown)) this.say(`${r.coin}: a resting order of ${r.id} could not be read back after it was cancelled — check the exchange for an open order or position`, 'error');
      const fills = r.rest.filter((e) => e.filled > 0).sort((a, b) => b.filled - a.filled);
      if (!fills.length) {
        r.restGone(this.now());
        return this.syncLive();
      }
      const a = fills[0];
      this.calib.live.filled++;
      r.tot.liveFills = (r.tot.liveFills ?? 0) + 1;
      this.held(r.coin, a.dir * a.filled, a.avg);
      r.liveQty = a.filled;
      r.restFilled(a.dir, a.avg, this.now());
      this.say(`LIVE ${a.dir > 0 ? 'bought' : 'sold'} ${a.filled} ${r.coin} at ${a.avg} (resting, maker) — ${r.id}`);
      const b = fills[1];
      if (b) {
        // both quotes were filled before one could be cancelled: the matched part is a finished round trip
        this.held(r.coin, b.dir * b.filled, b.avg);
        const left = a.filled - b.filled;
        const tr = r.close(b.avg, this.now(), 'both sides', true);
        this.liveClosed(r, tr, b.filled * a.avg, 'both sides');
        if (!(left > a.filled * 1e-6)) {
          r.liveQty = 0;
          return this.syncLive();
        }
        r.open(a.dir, a.avg, this.now(), true, null);
        r.liveQty = left;
      }
      await this.afterOpen(r);
    })().finally(() => {
      r.settling = null;
    });
    return r.settling;
  }

  /** just in: out again at once if the kill switch was pressed meanwhile; else its resting target */
  async afterOpen(r) {
    if (this.gate.killed) {
      r.state = 'pendOut';
      r.order = { why: 'kill', live: true, sent: this.now() };
      return this.flatten(r, 'kill');
    }
    if (r.p.tpMaker || FAMILIES[r.fam]?.mm) {
      r.liveTpWait = this.placeTp(r);
      await r.liveTpWait;
      r.liveTpWait = null;
    }
  }

  /** the target as a resting reduce-only order (paid the maker fee); refused → taken at the price instead */
  async placeTp(r) {
    const q = r.pos;
    if (!q || !(r.liveQty > 0)) return;
    const side = q.dir > 0 ? 'sell' : 'buy';
    const m = this.market(r.coin);
    const g = this.gate.check({ coin: r.coin, side, usd: r.liveQty * q.target, price: q.target, closing: true }, m, this.exposure(r.coin));
    if (!g.ok) return;
    r.liveTp = { placing: true };
    try {
      const res = await this.ccxt.placeOrder(this.secretId, { symbol: hlSymbol(r.coin), side, type: 'limit', postOnly: true, price: q.target, sizeMode: 'base', size: r.liveQty, reduceOnly: true, refPx: m.mid }, HFT_ORDER);
      this.gate.orderOk();
      r.liveTp = res?.id ? { oid: res.id, qty: r.liveQty, px: q.target, filled: 0, at: this.now(), checked: null, touched: false } : null;
    } catch (err) {
      r.liveTp = null;
      this.orderFailed(err, 'resting target');
    }
  }

  async checkTp(r) {
    const tp = r.liveTp;
    r.liveBusy = true;
    try {
      tp.checked = this.now();
      tp.touched = false;
      const st = await this.ccxt.orderStatus(this.secretId, tp.oid, hlSymbol(r.coin));
      if (r.liveTp !== tp || r.state !== 'in' || r.flattening) return;
      tp.filled = Number(st?.filled ?? 0);
      if (Number(st?.average) > 0) tp.avg = Number(st.average);
      if (tp.filled >= tp.qty * 0.999) {
        // filled: out at the target, as a maker
        r.liveTp = null;
        r.state = 'pendOut';
        r.order = { why: 'target', live: true, sent: this.now() };
        this.finishExit(r, 'target', [{ qty: tp.filled, px: tp.avg ?? tp.px, maker: true }]);
      } else if (['canceled', 'cancelled', 'rejected', 'expired'].includes(String(st?.status)) && !(tp.filled > 0)) r.liveTp = null;
    } catch (err) {
      this.sayQuiet(`${r.coin}: could not read the resting target back (${err?.message ?? err})`, 'warn');
    } finally {
      r.liveBusy = false;
    }
  }

  async liveExit(r, why, t) {
    // after a failed close, the next try waits a few seconds (no hammering the exchange)
    if (this.now() < (r.liveRetryAt ?? 0)) {
      r.state = 'in';
      r.order = null;
      return;
    }
    await this.flatten(r, why);
  }

  /**
   * close a live strategy's position: its resting target cancelled (what it filled counts, at the
   * maker fee), then a limit inside a wide band, then at the market for anything left
   */
  async flatten(r, why) {
    if (r.flattening) return r.flattening;
    r.flattening = (async () => {
      if (r.liveTpWait) await r.liveTpWait.catch(() => undefined);
      const q = r.pos;
      const qty = r.liveQty ?? 0;
      const tp = r.liveTp;
      r.liveTp = null;
      if (!q || !(qty > 0)) {
        if (q) r.close(this.market(r.coin).mid || q.entry, this.now(), why, false);
        return;
      }
      const sym = hlSymbol(r.coin);
      const side = q.dir > 0 ? 'sell' : 'buy';
      const parts = [];
      let left = qty;
      if (tp?.oid) {
        try {
          await this.ccxt.cancelOrder(this.secretId, tp.oid, sym);
        } catch {
          /* filled or gone */
        }
        try {
          const st = await this.ccxt.orderStatus(this.secretId, tp.oid, sym);
          tp.filled = Number(st?.filled ?? tp.filled ?? 0);
          if (Number(st?.average) > 0) tp.avg = Number(st.average);
        } catch {
          /* counted as not filled; a reduce-only close below cannot overshoot */
        }
        if (tp.filled > 0) {
          const f = Math.min(tp.filled, left);
          parts.push({ qty: f, px: tp.avg ?? tp.px, maker: true });
          left -= f;
        }
      }
      const m = this.market(r.coin);
      try {
        if (left > qty * 1e-6 && m.mid > 0) {
          const ref = q.dir > 0 ? m.bid : m.ask;
          const limit = ref * (1 - (q.dir * 3 * this.cfg.costs.bandBps) / 1e4);
          const g = this.gate.check({ coin: r.coin, side, usd: left * ref, price: limit, closing: true }, m, this.exposure(r.coin));
          if (g.ok) {
            let res = null;
            try {
              res = await this.ccxt.placeOrder(this.secretId, { symbol: sym, side, type: 'limit', tif: 'IOC', price: limit, sizeMode: 'base', size: left, reduceOnly: true, refPx: m.mid }, HFT_ORDER);
            } catch (err) {
              if (!MISS.test(String(err?.message ?? err))) throw err;
            }
            const f = Number(res?.filled ?? 0);
            if (f > 0) parts.push({ qty: f, px: Number(res.average ?? res.price ?? ref), maker: false });
            left -= f;
          }
        }
        if (left > qty * 1e-6) {
          const res = await this.ccxt.placeOrder(this.secretId, { symbol: sym, side, type: 'market', sizeMode: 'base', size: left, reduceOnly: true }, HFT_ORDER);
          const f = Number(res?.filled ?? left);
          parts.push({ qty: f, px: Number(res.average ?? res.price ?? m.mid), maker: false });
          left -= f;
        }
      } catch (err) {
        this.say(`could not close the live ${r.coin} position of ${r.id} (${err?.message ?? err}) — tried again in a few seconds; check the exchange`, 'error');
        const k = this.gate.orderError();
        if (k && why !== 'kill') void this.kill(k.kill);
        // what was closed already is kept for the trade's record; the runner keeps the rest
        r.liveParts = [...(r.liveParts ?? []), ...parts];
        const done = parts.reduce((a, x) => a + x.qty, 0);
        if (done > 0) this.held(r.coin, -q.dir * done, parts[parts.length - 1].px);
        r.liveQty = Math.max(0, qty - done);
        r.liveRetryAt = this.now() + 5000;
        r.state = 'in';
        r.order = null;
        return;
      }
      this.finishExit(r, why, parts);
    })().finally(() => {
      r.flattening = null;
    });
    return r.flattening;
  }

  /** a live trade's end: the average exit over its parts, the fee by how much rested, the record and the gate */
  finishExit(r, why, parts) {
    const q = r.pos;
    const before = r.liveParts ?? [];
    r.liveParts = null;
    const fresh = parts.reduce((a, x) => a + x.qty, 0);
    const all = [...before, ...parts];
    const done = all.reduce((a, x) => a + x.qty, 0);
    const avg = done > 0 ? all.reduce((a, x) => a + x.qty * x.px, 0) / done : this.market(r.coin).mid || q.entry;
    const mk = all.reduce((a, x) => a + (x.maker ? x.qty : 0), 0);
    const outFee = done > 0 ? (mk * this.cfg.costs.makerBps + (done - mk) * this.cfg.costs.takerBps) / done : this.cfg.costs.takerBps;
    if (fresh > 0) this.held(r.coin, -q.dir * fresh, avg);
    r.liveQty = 0;
    const tr = r.close(avg, this.now(), why, done > 0 && mk >= done / 2, outFee);
    this.liveClosed(r, tr, done * q.entry, why);
  }

  /** a closed live trade in dollars: said, journalled, the day's tally and the streak */
  liveClosed(r, tr, notional, why) {
    const usd = (tr.net / 1e4) * notional;
    this.say(`LIVE closed ${r.coin} (${why}): ${tr.net.toFixed(2)} bps net, $${usd.toFixed(2)} — ${r.id}`);
    this.closed(r, tr, usd);
    const k = this.gate.result(usd);
    if (k) void this.kill(k.kill);
    this.syncLive();
  }

  /** a note, but not the same one again within half a minute (a gate that blocks every tick) */
  sayQuiet(text, kind = 'info') {
    const t = this.now();
    const last = this.quiet.get(text);
    if (last && t - last < 30_000) return;
    this.quiet.set(text, t);
    if (this.quiet.size > 200) this.quiet.clear();
    this.say(text, kind);
  }

  // ----- latency to the exchange -----
  /** a small timed request to Hyperliquid (once a minute) */
  async ping() {
    if (typeof this.ccxt.ping !== 'function') return;
    try {
      const r = await this.ccxt.ping('hyperliquid');
      this.noteLat('ping', r?.ms);
    } catch {
      /* the next one */
    }
  }

  noteLat(kind, ms) {
    if (!(ms >= 0 && ms < 60_000)) return;
    const a = (this.lat[kind] ??= []);
    a.push(Math.round(ms));
    if (a.length > 60) a.splice(0, a.length - 60);
    this.tuneLat();
  }

  /**
   * The delay measured: real orders' round trips once there are a few (the truest), else the timed
   * requests. A round trip is about the delay the tests model — the order's way there, plus the book's
   * way back before the desk sees what happened.
   */
  latency() {
    const o = this.lat.order ?? [];
    const p = this.lat.ping ?? [];
    const feed = [...this.coins.values()].map((c) => c.lagMs).filter((x) => Number.isFinite(x));
    const measured = o.length >= 5 ? quant(o, 0.75) : p.length >= 5 ? quant(p, 0.75) : NaN;
    return {
      pingMs: quant(p, 0.5),
      pingP75: quant(p, 0.75),
      orderMs: quant(o, 0.5),
      orderP75: quant(o, 0.75),
      nPing: p.length,
      nOrder: o.length,
      from: o.length >= 5 ? 'orders' : p.length >= 5 ? 'ping' : 'none',
      measured,
      used: this.cfg.costs.latMs,
      auto: this.cfg.latAuto !== false,
      feedLagMs: feed.length ? feed.reduce((a, x) => a + x, 0) / feed.length : null,
    };
  }

  /** with the automatic setting: the delay the tests and paper trades use follows the measured one */
  tuneLat() {
    if (this.cfg.latAuto === false) return;
    const L = this.latency();
    if (!Number.isFinite(L.measured)) return;
    const want = Math.round(Math.min(2000, Math.max(50, L.measured)));
    const was = this.cfg.costs.latMs;
    if (Math.abs(want - was) <= 0.2 * was) return;
    const t = this.now();
    if (this.latTunedAt && t - this.latTunedAt < 10 * MIN) return;
    this.latTunedAt = t;
    this.cfg.costs = { ...this.cfg.costs, latMs: want };
    for (const r of [...this.runners.values(), ...this.twins.values()]) r.c.latMs = want;
    this.worker?.postMessage({ type: 'config', cfg: this.workerCfg() });
    this.say(`the delay to Hyperliquid measures ${Math.round(L.measured)} ms (${L.from === 'orders' ? 'real orders' : 'timed requests'}) — the tests and paper trades now assume ${want} ms (was ${was})`, 'warn');
    this.save();
  }

  /**
   * Your account's fees from Hyperliquid (with the automatic setting): the tests, the paper trades and
   * the breeder then price every trade at what you would really pay — a rebate on resting orders included.
   */
  async syncFees() {
    if (this.cfg.feesAuto === false || typeof this.ccxt.tradingFee !== 'function') return null;
    const id = this.secretId || this.secretOf();
    if (!id) return null;
    let f;
    try {
      f = await this.ccxt.tradingFee(id, hlSymbol(this.feedCoins()[0] ?? 'BTC'));
    } catch (err) {
      this.feeErr = String(err?.message ?? err).slice(0, 160);
      return null;
    }
    if (!f) return null;
    const want = { takerBps: Math.round(f.taker * 1e6) / 100, makerBps: Math.round(f.maker * 1e6) / 100 };
    if (!(want.takerBps >= 0 && want.takerBps < 50 && want.makerBps > -5 && want.makerBps < 50)) return null;
    this.feeErr = '';
    this.fees = { ...want, at: this.now() };
    const was = { takerBps: this.cfg.costs.takerBps, makerBps: this.cfg.costs.makerBps };
    if (Math.abs(want.takerBps - was.takerBps) < 0.01 && Math.abs(want.makerBps - was.makerBps) < 0.01) return this.fees;
    this.cfg.costs = { ...this.cfg.costs, ...want };
    for (const r of [...this.runners.values(), ...this.twins.values()]) Object.assign(r.c, want);
    this.worker?.postMessage({ type: 'config', cfg: this.workerCfg() });
    this.say(`your Hyperliquid fees: ${want.takerBps} bps taking, ${want.makerBps} bps resting${want.makerBps < 0 ? ' (a rebate)' : ''} (the tests assumed ${was.takerBps} / ${was.makerBps}) — every strategy is now priced at these`, 'warn');
    this.save();
    return this.fees;
  }

  /** the local day, as YYYY-MM-DD */
  static dayOf(t) {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /** once a day at the hour set: the summary goes out (if the desk is running and the summary is on) */
  dailyDue(now = this.now()) {
    if (!this.running || this.cfg.daily === false) return false;
    const day = HftDesk.dayOf(now);
    if (this.lastDaily === day || new Date(now).getHours() < (this.cfg.dailyHour ?? 21)) return false;
    this.lastDaily = day;
    const info = this.daySummary(now);
    this.dayAcc = { from: now, by: {} };
    this.save();
    Promise.resolve()
      .then(() => this.onDaily(info))
      .catch((err) => this.logFn('warn', `HFT desk: the daily summary was not sent (${err?.message ?? err})`));
    return true;
  }

  /**
   * The desk since the last summary: every strategy's trades, net and dollars (paper at its order size,
   * live as filled), where the result came from (edge, fees, slippage), the best and the worst, and
   * what is waiting on you.
   */
  daySummary(now = this.now()) {
    const rows = Object.entries(this.dayAcc.by).map(([id, a]) => ({ id, ...a, live: this.deployed.find((d) => d.id === id)?.mode === 'live' }));
    const sum = (k) => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
    const gross = sum('gross');
    const net = sum('net');
    const slip = sum('slip');
    const r2 = (x) => Math.round(x * 100) / 100;
    const byUsd = [...rows].sort((a, b) => b.usd + b.liveUsd - (a.usd + a.liveUsd));
    return {
      from: this.dayAcc.from,
      to: now,
      trades: sum('n'),
      wins: sum('wins'),
      liveTrades: sum('liveN'),
      paperUsd: r2(sum('usd')),
      liveUsd: r2(sum('liveUsd')),
      pnl: { edgeBps: r2(gross + slip), feesBps: r2(gross - net), slipBps: r2(slip), netBps: r2(net) },
      best: byUsd.slice(0, 5).filter((r) => r.usd + r.liveUsd > 0),
      worst: byUsd.slice(-3).reverse().filter((r) => r.usd + r.liveUsd < 0),
      strategies: rows.length,
      onDesk: this.deployed.filter((d) => d.on).length,
      liveOn: this.deployed.filter((d) => d.on && d.mode === 'live').length,
      ready: this.deployed.filter((d) => d.readyAt && d.mode !== 'live').map((d) => d.name),
      overlaps: this.overlaps().length,
      armed: !!this.armed,
      coins: this.feedCoins(),
      fees: { takerBps: this.cfg.costs.takerBps, makerBps: this.cfg.costs.makerBps },
    };
  }

  /** the coins a strategy is on (paper or live): they are never dropped by the pick */
  coinsInUse() {
    return [...new Set(this.deployed.filter((d) => d.on || d.mode === 'live').map((d) => d.coin))];
  }

  /**
   * Score every Hyperliquid perpetual and, with autoCoins on (or `apply`), watch the best. Runs when due
   * (COIN_PICK.everyMs) unless `force`. The leader check reads two hours of minute candles for the best
   * ten only, one market at a time (the request budget).
   */
  async pickCoins({ force = false, apply = false } = {}) {
    const now = this.now();
    if (this.picking) return this.coinPick;
    if (!force && !apply && this.coinPick?.at && now - this.coinPick.at < COIN_PICK.everyMs) return this.coinPick;
    if (!force && !apply && this.cfg.autoCoins === false) return this.coinPick;
    if (typeof this.ccxt.tickers !== 'function') return this.coinPick;
    this.picking = true;
    try {
      const tickers = await this.ccxt.tickers('hyperliquid');
      let rows = eligible(tickers.map(rowOf));
      if (!rows.length) throw new Error('no Hyperliquid market qualified (or none was returned)');
      if (this.cfg.leader !== 'off' && typeof this.ccxt.markets === 'function') {
        const listed = new Set((await this.ccxt.markets(this.cfg.leader).catch(() => [])).map((m) => m.symbol));
        for (const r of rows.slice(0, COIN_PICK.followN)) {
          if (listed.size && !listed.has(leadSymbol(r.coin))) {
            r.follow = 0;
            continue;
          }
          try {
            const [a, b] = [await this.ccxt.ohlcv('hyperliquid', hlSymbol(r.coin), '1m', 120), await this.ccxt.ohlcv(this.cfg.leader, leadSymbol(r.coin), '1m', 120)];
            r.follow = followOf(a, b);
          } catch {
            r.follow = null;
          }
        }
        rows = eligible(rows);
      }
      const keep = this.coinsInUse();
      const current = (this.cfg.coins ?? []).map((c) => String(c).toUpperCase());
      const chosen = chooseCoins(rows, current, keep, this.cfg.coinsN ?? COIN_PICK.n);
      this.coinPick = { at: now, rows: rows.slice(0, 16), chosen, keep, error: '' };
      const changed = chosen.join() !== current.join() && new Set(chosen).size !== 0;
      if (changed && (this.cfg.autoCoins !== false || apply)) {
        const added = chosen.filter((c) => !current.includes(c));
        const dropped = current.filter((c) => !chosen.includes(c));
        this.setConfig({ coins: chosen, byDesk: true, ...(apply ? { autoCoins: this.cfg.autoCoins } : {}) });
        this.say(`coins watched: ${chosen.join(', ')}${added.length ? ` — added ${added.join(', ')}` : ''}${dropped.length ? `, dropped ${dropped.join(', ')}` : ''} (liquid, cheap to cross, moving, following ${this.cfg.leader})`);
      }
      this.save();
    } catch (err) {
      this.coinPick = { ...(this.coinPick ?? { rows: [], chosen: [] }), at: now, error: String(err?.message ?? err).slice(0, 160) };
    } finally {
      this.picking = false;
    }
    return this.coinPick;
  }

  /** the calibration now: live fills against paper fills on the same feed */
  calibration() {
    let tried = 0;
    let filled = 0;
    for (const [id, r] of this.runners) {
      const d = this.deployed.find((x) => x.id === id);
      if (!d || d.mode !== 'paper' || r.live) continue;
      tried += r.tot.restTried ?? 0;
      filled += r.tot.restFilled ?? 0;
    }
    for (const r of this.twins.values()) {
      tried += r.tot.restTried ?? 0;
      filled += r.tot.restFilled ?? 0;
    }
    const base = Number.isFinite(this.calib.base) ? this.calib.base : this.cfg.costs.slipBps;
    return { ...calibrate({ base, live: this.calib.live, paper: { slips: this.calib.paper.slips, tried, filled } }), base, auto: this.cfg.calAuto !== false, used: { slipBps: this.cfg.costs.slipBps, queueX: this.cfg.costs.queueX ?? 1 }, at: this.calib.at };
  }

  /** with the automatic setting: the tests' slippage and queue follow the live fills (at most every half hour) */
  tuneCosts() {
    if (this.cfg.calAuto === false) return false;
    const C = this.calibration();
    if (!C.ready.slip && !C.ready.queue) return false;
    const t = this.now();
    if (this.calib.at && t - this.calib.at < 30 * MIN) return false;
    const was = { slipBps: this.cfg.costs.slipBps, queueX: this.cfg.costs.queueX ?? 1 };
    const want = { slipBps: C.ready.slip ? C.slipBps : was.slipBps, queueX: C.ready.queue ? C.queueX : was.queueX };
    if (Math.abs(want.slipBps - was.slipBps) < 0.1 && Math.abs(want.queueX - was.queueX) < 0.1) return false;
    if (!Number.isFinite(this.calib.base)) this.calib.base = C.base;
    this.calib.at = t;
    this.cfg.costs = { ...this.cfg.costs, ...want };
    for (const r of [...this.runners.values(), ...this.twins.values()]) Object.assign(r.c, want);
    this.worker?.postMessage({ type: 'config', cfg: this.workerCfg() });
    const bits = [];
    if (want.slipBps !== was.slipBps) bits.push(`slippage ${was.slipBps} → ${want.slipBps} bps (live entries drift ${C.slipGap >= 0 ? '+' : ''}${C.slipGap.toFixed(2)} bps more than paper over ${C.nLiveSlip} fills)`);
    if (want.queueX !== was.queueX) bits.push(`queue ahead ×${was.queueX} → ×${want.queueX} (live resting orders fill ${(C.liveRate * 100).toFixed(0)} % of the time, paper ${(C.paperRate * 100).toFixed(0)} %)`);
    this.say(`the tests now match the live fills: ${bits.join('; ')} — every strategy is judged on these from now on`, 'warn');
    this.save();
    return true;
  }

  // ----- what the screen shows -----
  state() {
    const tapes = listTapes(this.tapeDir);
    const now = this.now();
    const coins = {};
    for (const coin of this.feedCoins()) {
      const c = this.coins.get(coin);
      const days = tapes[coin] ?? [];
      const s = c?.st;
      coins[coin] = {
        feed: c?.feed ?? 'off',
        leadFeed: c?.leadFeed ?? 'off',
        error: c?.errors ?? null,
        lagMs: c?.lagMs ?? null,
        days: days.length,
        bytes: days.reduce((a, d) => a + d.bytes, 0),
        events: this.writer.counts[coin]?.events ?? 0,
        last: this.writer.counts[coin]?.last ?? 0,
        live: s && s.bid > 0 ? { mid: s.mid, spreadBps: s.spreadBps, imb1: s.imb1, microBps: s.microBps, ofiZ: s.ofiZ(1, now), flow: s.flowImb(1), burst: s.burst(now), vpin: s.vpin, sigmaBps: s.sigmaBps, gapBps: s.gapBps, pairZ: s.pairZ, bookAge: s.bookAge(now) } : null,
      };
    }
    const cands = Object.values(this.breed)
      .flatMap((b) => b.cands ?? [])
      .sort((a, b) => (a.stale ? 1 : 0) - (b.stale ? 1 : 0) || stageRank(b.stage) - stageRank(a.stage) || (b.oos?.t ?? 0) - (a.oos?.t ?? 0))
      .slice(0, 40);
    const deployed = this.deployed.map((d) => {
      const r = this.runners.get(d.id);
      const trades = r?.trades ?? this.records[d.id]?.trades ?? [];
      const tot = r?.tot ?? this.records[d.id]?.tot ?? null;
      const live = statsOf(trades, -Infinity, Infinity, trades.length ? Math.max(3_600_000, now - Math.min(d.at, trades[0].t0)) : 3_600_000);
      const life = lifeOf(tot, d.at, now);
      const gaps = this.readyGaps(d, life, statsOf(trades.slice(-100)), now);
      return { ...d, rule: d.rule ?? describe(d.fam, d.p), liveCapable: liveCapable(d), state: r?.state ?? 'off', live: r ? !!r.live : false, tot, stats: live, life, ready: !!d.readyAt, gaps, recent: trades.slice(-12).reverse(), lastSignal: r?.lastSignal ?? null, trial: this.trialOf(d), size: this.sizeOf(d), overlap: this.overlapOf(d.id), pnl: pnlOf(tot), resting: (r?.rest ?? []).filter((e) => e.live && !e.dead).length, liveTp: !!r?.liveTp?.oid };
    });
    return {
      on: this.cfg.on,
      running: this.running,
      cfg: this.cfg,
      armed: this.armed,
      coins,
      tapeBytes: Object.values(tapes).flat().reduce((a, d) => a + d.bytes, 0),
      tapeError: this.writer.failed,
      breeder: { on: !!this.worker, pace: this.worker ? this.breedPace() : null, note: this.breedNote, perCoin: Object.fromEntries(Object.entries(this.breed).map(([k, v]) => [k, { tried: v.tried ?? 0, hours: v.hours ?? 0, at: v.at ?? 0 }])), cands },
      deployed,
      gate: this.gate.status(),
      livePos: this.livePos,
      exposure: { ...this.exposure(''), heldUsd: Object.values(this.livePos).reduce((a, v) => a + Math.abs(v.usd ?? 0), 0), pendingUsd: [...this.pending.values()].reduce((a, p) => a + p.usd, 0), byCoin: Object.fromEntries(Object.entries(this.livePos).map(([k, v]) => [k, v.usd ?? 0])) },
      latency: this.latency(),
      calib: this.calibration(),
      coinPick: this.coinPick,
      fees: { auto: this.cfg.feesAuto !== false, takerBps: this.cfg.costs.takerBps, makerBps: this.cfg.costs.makerBps, fromAccount: this.fees ?? null, error: this.feeErr || '' },
      trialRules: TRIAL,
      notes: this.notes.slice(-30).reverse(),
      stages: HFT_STAGES,
      families: Object.fromEntries(Object.entries(FAMILIES).map(([k, f]) => [k, { name: f.name, short: f.short, plain: f.plain, papers: f.papers.map((p) => PAPERS[p]?.cite ?? p) }])),
      ready: READY,
      retireTrades: RETIRE_TRADES,
      at: now,
    };
  }

  push() {
    try {
      this.emitFn('state', this.state());
    } catch (err) {
      this.logFn('warn', `HFT desk: ${err?.message ?? err}`);
    }
  }
}

/**
 * the tape the breeder may hold for one coin in a round (bitcoin's beside it takes as much again):
 * a sixty-fourth of the computer's memory, between 24 and 192 MB — about 60 MB on a 4 GB computer
 */
/**
 * The auto pace with the edge finder off, by the computer's cores: a whole core with 6 or more, three
 * quarters of one with 3–5 (a 4 GB laptop: the windows and the live feeds keep the rest), gentle on 2.
 */
export const freePace = (n) => (n >= 6 ? 'full' : n >= 3 ? 'balanced' : 'gentle');
export const tapeBudget = (mem = totalmem()) => Math.round(Math.min(192e6, Math.max(24e6, mem / 64)));

/** at most n points, evenly spread (the last one kept) */
const thin = (xs, n) => {
  if (xs.length <= n) return xs;
  const k = xs.length / n;
  const out = [];
  for (let i = 0; i < n - 1; i++) out.push(xs[Math.floor(i * k)]);
  out.push(xs[xs.length - 1]);
  return out;
};

/** every family can trade live: taken entries as IOC limits, resting ones (maker entries, market making) as post-only orders */
export const liveCapable = (d) => !!FAMILIES[d?.fam];

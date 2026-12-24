// The Bot Forge desk: the always-on part of the Forge, in the desktop process.
//
//   candles    sixty days of 1-minute history for the basket, kept on disk, from Binance, OKX or Bybit (spot first, as
//              the edge finder did), Coinbase or Bitstamp — Hyperliquid only as the last resort; every coin's newest
//              days first, several coins at once (the breeder starts on them), the older days filled in behind;
//              Hyperliquid's trades build each new minute live
//   breeder    a thread (forgeWorker.mjs) breeding bots from the ICT, SMC, CRT, Quarterly Theory and opening range models
//              and taking them through the gauntlet (gauntlet.mjs)
//   paper      the twelve strongest on paper on Hyperliquid's live minutes — the same engine and the same
//              fill rules as their test — re-tuned every six hours on the newest data, re-tested too
//   confirmed  a bot whose paper record matches its test, with settled parameters, is offered to you on
//              Telegram (Set live / Keep on paper / Retire); it never goes live by itself
//   live       only for bots you set live AND while you have armed the Forge: a trial at half risk beside its
//              paper twin, the stop and target resting on the exchange (live.mjs); a kill switch closes all
//
// Hyperliquid keeps one position a coin: the Forge never trades a coin the swarm holds
// live, and they keep off the Forge's.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, openSync, readSync, closeSync, statSync, promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Engine } from './concepts.mjs';
import { Bot, botName, describe, engineKey, lessonWords, MODELS, MODEL_IDS, SESSIONS, sessionOf, SOURCES, MIN_STOP } from './models.mjs';
import { BotSim, lifeOf, statsOf, FORGE_COSTS, HOUSE, PM } from './sim.mjs';
import { GAUGE_WARM, GONE, gaugeNow, signNames } from './gauge.mjs';
import { STAGES, STAGE_WORD, rankScore, stageAt, MIN_TRADES } from './gauntlet.mjs';
import { addPast, mergeBars, readRows, spanOf, tailRows, barsFile, pairOf } from './bars.mjs';
import { EXAM, WEEK, examKey, weekGaps } from './exam.mjs';
import { pickOne } from './one.mjs';
import { ForgeLive, hlSymbol } from './live.mjs';
import { tapText } from './cards.mjs';
import { Calendar, refreshCalendar, setNews } from './news.mjs';
import { patternKey } from './patterns.mjs';
import { failing, paperScore, proofShare, costGap, COSTGAP } from './rank.mjs';
import { Crowd } from './crowd.mjs';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** a public page's body (20 s limit) */
async function defaultFetchText(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json, text/html;q=0.9, */*;q=0.5' } });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

export const FORGE_DEFAULTS = {
  on: true,
  breed: true,
  /** the breeder's share of a core: 'gentle', 'balanced', 'full' (the memory governor may slow it); the Forge comes first */
  pace: 'full',
  styles: ['scalp', 'intraday'],
  /** the coins every bot of a style trades (the same genes on each: a bot must work across markets) */
  basket: { scalp: ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE'], intraday: ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE'] },
  /** history the breeder reads */
  days: 60,
  /** the paper desk: every bot that passed parameter optimisation goes on paper, up to this many (yours count too) */
  paperN: 48,
  /** charts shown at the top of the desk: the strongest on paper */
  chartsN: 12,
  autoPaper: true,
  /** at most this many of one model on paper (a desk of one idea wins or loses all at once) */
  perModel: 6,
  costs: { ...FORGE_COSTS },
  /** the live gate */
  gate: { riskUsd: 5, maxUsd: 250, maxOpen: 3, dayLossUsd: 25, postOnly: true, sideR: 2 },
  daily: true,
  dailyHour: 21,
};

/**
 * Confirmed (ready for live): far enough up the gauntlet, and a paper record on Hyperliquid's live minutes
 * that matches the test — enough trades over enough time, in profit, clearly, keeping at least half its
 * tested edge — with parameters the re-tuner has stopped changing.
 * The bar is set by how often luck gets past it, on trades of unseen months redrawn at a known edge and looked at
 * after every trade up to the 60th: a bot losing 0.06 R a trade passes 1.8 times in 100, one that breaks even 4.6,
 * one making 0.2 R 54 (after about 36 trades), one making 0.3 R 85 (after about 31). Waiting for 40 trades and t 2
 * whatever the record passed 1.5, 3.9, 52 and 84: a strong record need not wait, so fewer trades ask for a higher t.
 * What it does not show: on real prices (1466 bots fitted on 60 days, 2023 to 2025) the 56 that passed made no more
 * afterwards than the rest, about -0.06 R a trade. Seven days show that a bot runs as it should, not that it has an edge.
 */
export const CONFIRM = {
  scalp: { trades: 20, hours: 7 * 24 },
  intraday: { trades: 20, hours: 7 * 24 },
  pf: 1.25,
  /** the t a record of this many trades must show */
  steps: [
    [20, 2.5],
    [30, 2.2],
    [40, 2],
  ],
  t: 2,
  keep: 0.5,
  stage: 'nudge',
  /** no parameter change in this long */
  settledMs: 12 * HOUR,
};
export const needT = (n) => CONFIRM.steps.reduce((t, [k, v]) => (n >= k ? v : t), CONFIRM.steps[0][1]);
/** a bot with this many paper trades, in profit, is proving itself: its settings are left alone */
export const PROVING = 5;
/** a pattern that comes back within this long carries on with the paper record it had */
const PAST_MS = 30 * DAY;
/**
 * A bot reaches paper as soon as it shows signs of life: it passed parameter optimisation (the breeder's
 * training step). It is dropped only when it no longer passes it: every 6 hours it is re-optimised on the
 * newest data (its pattern's occurrences found again and the execution fitted again from their statistics),
 * and a paper record that is plainly losing brings that forward.
 */
export const PAPER_FROM = 'trained';
/** …but the desk is for bots that also held up on the data they never saw; the others only fill it up to the charts */
export const PAPER_WANT = 'holdout';
/** a pattern dropped for its paper record is not tried again, in any variant, for this long */
export const BENCH_MS = 14 * DAY;
/** a full desk: a losing bot gives way to a waiting one, at most this many an hour */
export const SWAP = { trades: 5, perHour: 6 };
/** a bot waiting this long was tested on data that has gone stale: the breeder has to find it again */
const CAND_TTL = 7 * DAY;
/** the correlated coin's minute is waited for this long before a coin's own minute is read without it */
const PAIR_WAIT = 4000;
/** a live entry is only sent on a minute that closed this recently (never while catching up on missed ones) */
const FRESH_MS = 90_000;
/** how long a setup waits for the bot's other coins to finish the same minute, so that the strongest is taken */
const PICK_MS = 2000;
/** a paper record this poor asks for a re-optimisation now rather than at the next 6-hour round */
export const LOSING = { trades: 12, avgR: -0.08, t: -1 };
/**
 * The cycle a losing bot goes through: its losing trades are reviewed for where they cluster (a direction,
 * a session, a coin); the lesson is tested on history and held-out data and taken only if it holds there;
 * with no lesson that holds, it is re-optimised. Then it is on probation: `trades` more paper trades (or
 * `days`), and if it is still losing it is dropped and the strongest bot waiting takes its place.
 */
export const CYCLE = { trades: 8, days: 7, minSlice: 5, sliceR: -0.2, gapR: 0.4 };
/** two bots whose last this many paper trades are the same (coin, time, side) are one bot twice */
export const DUP_TRADES = 5;
/** optimisations kept on the Optimisation desk's log */
export const OPT_LOG = 40;
/** a bot dropped for failing re-optimisation is not loaded again for this long (unless bred again later) */
const DROP_MS = 24 * HOUR;
/** live trial: half the risk, judged against its paper twin */
export const TRIAL = { riskShare: 0.5, judge: 10, graduate: 20, worseR: 0.5, lossR: -6 };
const RETUNE_MS = 6 * HOUR;
const OFFER_TTL = 7 * DAY;
const CURVE_KEEP = 1500;
const TRADES_KEEP = 400;
/**
 * history sources, in order — the edge finder's own (spot markets first: they answer in countries where the
 * futures APIs turn connections away), then the futures, then the exchanges that serve the US
 */
const HISTORY = [
  ['binance', (c) => `${c}/USDT`],
  ['okx', (c) => `${c}/USDT`],
  ['bybit', (c) => `${c}/USDT`],
  ['binanceusdm', (c) => `${c}/USDT:USDT`],
  ['okx', (c) => `${c}/USDT:USDT`],
  ['bybit', (c) => `${c}/USDT:USDT`],
  ['coinbase', (c) => `${c}/USD`],
  ['bitstamp', (c) => `${c}/USD`],
];
/** the backfill goes back in blocks this long, each one joined to the start of the file (a cut-off download never leaves a hole) */
const BACK_BLOCK = 3 * DAY;
/** the exam's months: how far back they go (the exam, the fit, the engines' warm-up), in blocks this long */
const PAST_SPAN = (EXAM.days + EXAM.fit + 9) * DAY;
const PAST_BLOCK = 10 * DAY;
/** a coin's share of them that an exam can do with (EXAM.cover) */
const PAST_ENOUGH = 0.87;
/** bots examined together, how often a bot on paper learns from its trades again, and how long a pass holds */
const EXAM_BATCH = 16;
const RELEARN_MS = 24 * HOUR;
const EXAM_TTL = 30 * DAY;
/** bots that failed the exam leave the desk until this many are left on it */
const DESK_MIN = 8;
/** a copy of the state that is certainly on the disk, this often: what a power cut can cost */
const BACKUP_MS = 2 * MIN;
/** a coin with nothing on disk starts with its newest days (the breeder starts on these; the rest follows behind) */
const FIRST_DAYS = 4;

const firstRowTime = (file) => {
  try {
    if (statSync(file).size < 48) return 0;
    const fd = openSync(file, 'r');
    const b = Buffer.alloc(8);
    readSync(fd, b, 0, 8, 0);
    closeSync(fd);
    return b.readDoubleLE(0);
  } catch {
    return 0;
  }
};

/** the chart's timeframes (minutes) and how many candles it shows */
const CHART_TFS = [1, 3, 5, 15, 30, 60];
const CHART_BARS = 60;
/** a price between trades is trusted this long */
const MID_MS = 20_000;

const lastRowTime = (file) => {
  try {
    const size = statSync(file).size;
    if (size < 48) return 0;
    const fd = openSync(file, 'r');
    const b = Buffer.alloc(8);
    readSync(fd, b, 0, 8, size - (size % 48) - 48);
    closeSync(fd);
    return b.readDoubleLE(0);
  } catch {
    return 0;
  }
};

export class ForgeDesk {
  /**
   * @param o.ccxt   the exchange service (subscribe, ohlcv, history, placeOrder…)
   * @param o.dir    where the Forge keeps its candles and its state
   * @param o.emit   (channel, payload) to the windows
   * @param o.makeWorker () => Worker running forgeWorker.mjs
   * @param o.othersHold (coin) => true when the swarm holds or is entering a live position there
   * @param o.secretOf () => the Hyperliquid key id to trade with
   * @param o.fetchText (url) => the body of a public page (the economic calendar)
   * @param o.calendar the app's economic calendar (news.mjs), when the app keeps it; else the desk keeps its own
   */
  constructor({ ccxt, dir, emit = () => {}, log = () => {}, makeWorker = null, now = Date.now, othersHold = () => false, secretOf = () => '', onReady = () => {}, onTrial = () => {}, onDaily = () => {}, onTrade = () => {}, live = null, fetchText = defaultFetchText, calendar = null } = {}) {
    this.ccxt = ccxt;
    this.dir = dir;
    this.barsDir = join(dir, 'bars');
    this.pastDir = join(dir, 'past');
    this.emit = emit;
    this.log = log;
    this.makeWorker = makeWorker;
    this.now = now;
    this.othersHold = othersHold;
    this.secretOf = secretOf;
    this.onReady = onReady;
    this.onTrial = onTrial;
    this.onDaily = onDaily;
    this.onTrade = onTrade;
    mkdirSync(this.barsDir, { recursive: true });
    // the economic calendar behind the news filter, shared with the breeder thread through its file
    this.fetchText = fetchText;
    this.calendar = calendar ?? new Calendar(join(dir, 'calendar.json'));
    this.ownCalendar = !calendar;
    this.calFile = this.calendar.file;
    setNews(this.calendar.book());
    const s = this.load();
    this.cfg = { ...FORGE_DEFAULTS, ...(s.cfg ?? {}), gate: { ...FORGE_DEFAULTS.gate, ...(s.cfg?.gate ?? {}) }, basket: { ...FORGE_DEFAULTS.basket, ...(s.cfg?.basket ?? {}) }, costs: { ...FORGE_DEFAULTS.costs, ...(s.cfg?.costs ?? {}) } };
    // v2: the paper desk loads every bot with signs of life (48 places, not the old 12)
    if ((s.cfgV ?? 1) < 2 && s.cfg) {
      this.cfg.paperN = Math.max(this.cfg.paperN ?? 0, FORGE_DEFAULTS.paperN);
      this.cfg.perModel = Math.max(this.cfg.perModel ?? 0, FORGE_DEFAULTS.perModel);
    }
    // v3: the Forge comes first — a whole core unless you chose a slower pace yourself
    if ((s.cfgV ?? 1) < 3 && s.cfg && this.cfg.pace === 'balanced') this.cfg.pace = 'full';
    // v4: no more than a few bots a model (your own number stays)
    if ((s.cfgV ?? 1) < 4 && s.cfg && this.cfg.perModel === 16) this.cfg.perModel = FORGE_DEFAULTS.perModel;
    this.dropped = s.dropped ?? {};
    /** patterns that failed on paper: key → { until, why } */
    this.bench = s.bench ?? {};
    /** the paper record of each pattern that left the desk: it carries on if the pattern comes back */
    this.past = s.past ?? {};
    /** open paper trades kept through a change of settings: bot → coin → { sim, at } */
    this.heldSims = new Map();
    /** the paper trades open when the app went, and the last minute each coin was played to: carried on from there */
    this.openSaved = new Map((s.open ?? []).map((x) => [`${x.id}|${x.coin}`, x]));
    this.seen = s.seen ?? {};
    this.resumeTo = { ...this.seen };
    this.examOut = null;
    /** settings that failed the exam lately */
    this.examFails = new Map();
    this.gauges = new Map();
    this.swaps = [];
    /** every model's paper trades so far (kept when its bots go): what the breeder weighs its islands by */
    this.modelLife = s.modelLife ?? this.countModels(s);
    /** the exchange's clock against this computer's: the newest prints say what time it is there */
    this.skew = { now: NaN, prev: NaN, at: 0 };
    this.cands = s.cands ?? [];
    this.deployed = s.deployed ?? [];
    this.records = s.records ?? {};
    this.states = s.states ?? {};
    if ((s.cfgV ?? 1) < 5) this.widenStops();
    if ((s.cfgV ?? 1) < 6) this.houseRules();
    if ((s.cfgV ?? 1) < 7) this.raiseBar();
    if ((s.cfgV ?? 1) < 8) this.oneManager();
    if ((s.cfgV ?? 1) < 9) this.houseRules();
    if ((s.cfgV ?? 1) < 10) this.oneManager();
    this.offers = s.offers ?? {};
    this.liveDay = s.liveDay ?? { day: '', lossUsd: 0, trades: 0, usd: 0 };
    this.dailySent = s.dailySent ?? '';
    this.stats = s.stats ?? { gens: 0, tested: 0, found: 0 };
    this.summary = s.summary ?? { scalp: [], intraday: [] };
    // the live side always starts disarmed: arming is your decision, every session — the Forge and each live bot
    this.armed = false;
    for (const d of this.deployed) d.armed = false;
    this.live =
      live ??
      new ForgeLive({
        ccxt,
        secretOf: () => this.secretOf(),
        priceOf: (c) => this.tradePrice(this.feeds.get(c)),
        onClosed: (tr) => this.liveClosed(tr),
        onCost: (x) => this.liveCost(x),
        onMissed: (x) => this.liveFill(x.id, 'missed'),
        onMoved: () => this.save(),
        slipBps: this.cfg.costs.slipBps,
        say: (t, lvl) => this.say(t, lvl),
        now,
        fees: { makerBps: this.cfg.costs.makerBps, takerBps: this.cfg.costs.takerBps },
      });
    this.live.restore(s.live ?? []);
    /** the crowd's lean (crowd.mjs): bots that trade with the larger trend skip what the crowd already piled into */
    this.crowd = new Crowd({ fetchText: this.fetchText, now });
    this.worker = null;
    this.workerNote = '';
    this.workerHeap = null;
    this.workerPace = null;
    this.feeds = new Map();
    this.engines = new Map();
    this.run = new Map();
    this.notes = [];
    this.timers = [];
    this.history = { busy: false, at: 0, coins: {}, past: {} };
    this.reqSeq = 1;
    this.waiting = new Map();
    /** the optimisation running now on the breeder thread (the Optimisation desk shows it) */
    this.job = null;
    /** the latest optimisations, newest first: what was asked, why, what came out */
    this.optLog = Array.isArray(s.optLog) ? s.optLog.slice(0, OPT_LOG) : [];
    this.lastSwap = 0;
    this.started = false;
    /** the bots whose final check before live is with the breeder thread now (id → reqId) */
    this.finalsOut = new Map();
    this.bootAt = this.now();
  }

  /** the models' paper record from the saved bots' records (the first start after the update) */
  countModels(s) {
    const out = {};
    for (const d of s.deployed ?? []) {
      const T = s.records?.[d.id]?.tot;
      if (!T?.n) continue;
      const m = (out[d.model] ??= { n: 0, r: 0 });
      m.n += T.n;
      m.r += T.r;
    }
    return out;
  }

  // ----- state on disk

  load() {
    // the power can go in the middle of a write: the copy made just before then stands in
    for (const f of ['forge.json', 'forge.backup.json']) {
      try {
        const s = JSON.parse(readFileSync(join(this.dir, f), 'utf8'));
        if (s && typeof s === 'object') return s;
      } catch {
        // missing or cut off: the next one
      }
    }
    return {};
  }

  /** a copy of the state written through to the disk, off the app's own thread */
  async backup() {
    if (this.backing || !this.lastBody) return;
    this.backing = true;
    const body = this.lastBody;
    this.lastBody = null;
    const tmp = join(this.dir, 'forge.backup.tmp');
    try {
      const fh = await fsp.open(tmp, 'w');
      try {
        await fh.writeFile(body);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fsp.rename(tmp, join(this.dir, 'forge.backup.json'));
    } catch (err) {
      this.log('warn', 'Forge backup could not be written', err);
    } finally {
      this.backing = false;
    }
  }

  /** the paper trades open or waiting to fill now */
  openSims() {
    const out = [...this.openSaved.values()];
    for (const [id, r] of this.run)
      for (const [coin, s] of r.sims) if (s.state !== 'flat') out.push({ id, coin, state: s.state, order: s.order, pos: s.pos });
    return out;
  }

  /** one write for a burst of changes (a generation sending a dozen bots to paper at once) */
  saveSoon() {
    if (!this.started || this.stopped) return this.save();
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.save(), 300);
    this.saveTimer.unref?.();
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      const body = JSON.stringify({
        v: 1,
        cfgV: 10,
        cfg: this.cfg,
        dropped: this.dropped,
        bench: this.bench,
        past: this.past,
        modelLife: this.modelLife,
        cands: this.cands,
        deployed: this.deployed,
        records: this.records,
        states: this.states,
        offers: this.offers,
        live: this.live.snapshot(),
        liveDay: this.liveDay,
        dailySent: this.dailySent,
        stats: this.stats,
        summary: this.summary,
        optLog: this.optLog,
        open: this.openSims(),
        seen: this.seen,
      });
      this.lastBody = body;
      const tmp = join(this.dir, 'forge.json.tmp');
      writeFileSync(tmp, body);
      renameSync(tmp, join(this.dir, 'forge.json'));
    } catch (err) {
      this.log('warn', 'Forge state could not be saved', err);
    }
  }

  say(text, level = 'info') {
    this.notes.push({ at: this.now(), text, level });
    if (this.notes.length > 60) this.notes.splice(0, this.notes.length - 60);
    this.log(level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info', `Forge: ${text}`);
    this.emit('note', { at: this.now(), text, level });
  }

  // ----- start and stop

  start() {
    if (this.started) return;
    this.started = true;
    if (this.cfg.on === false) return;
    this.say('starting: candles, the breeder and the bots on paper');
    // the bots on paper load a coin at a time between the app's other work (live ones first): a full desk warms
    // hundreds of engines on the stored minutes, which in one go would hold the app for seconds at start-up
    // (until they have, the minutes since the app last ran wait: they are played to the bots, not skipped)
    this.booting = this.deployed.some((d) => d.coins.length);
    this.resumeTo = { ...this.seen };
    this.attachSoon([...this.deployed.filter((d) => d.mode === 'live'), ...this.deployed.filter((d) => d.mode !== 'live')]);
    this.syncFeeds();
    const every = (ms, fn) => {
      const t = setInterval(() => {
        try {
          const r = fn();
          if (r && typeof r.catch === 'function') r.catch((err) => this.log('warn', 'Forge task failed', err));
        } catch (err) {
          this.log('warn', 'Forge task failed', err);
        }
      }, ms);
      t.unref?.();
      this.timers.push(t);
    };
    // minutes close on the clock even when no trade comes
    every(1000, () => this.closeMinutes());
    every(1000, () => void this.followSilent());
    // the live minutes corrected to Hyperliquid's own 1-minute candles (a missed print leaves a wrong high or low)
    every(2 * MIN, () => this.reconcile());
    // the live positions
    every(5000, () => this.live.tick().then(() => this.persistSoon()));
    // the roster, confirmation, the trial, the day
    every(60_000, () => this.minuteChores());
    // history: the basket's candles, and Hyperliquid's own candles over any gap in the live minutes
    every(10 * MIN, () => this.topUp());
    every(30 * MIN, () => this.flushAll());
    every(BACKUP_MS, () => this.backup());
    every(10 * MIN, () => this.crowd.refresh(this.crowdCoins()));
    setTimeout(() => void this.crowd.refresh(this.crowdCoins()).catch(() => undefined), 20_000).unref?.();
    // the calendar: ForexFactory's week every four hours, the Fed's meetings daily (refreshCalendar keeps the pace)
    if (this.ownCalendar) {
      every(15 * MIN, () => this.refreshNews());
      setTimeout(() => void this.refreshNews(), 5000).unref?.();
    }
    setTimeout(() => void this.topUp().catch((err) => this.log('warn', 'Forge history failed', err)), 200).unref?.();
    // the breeder at once: it breeds on what is on disk, and picks up each coin as its candles land
    if (this.cfg.breed) this.startBreeder();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.attachTimer);
    this.attachTimer = null;
    clearTimeout(this.drainTimer);
    this.drainTimer = null;
    clearTimeout(this.tellTimer);
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const coin of this.feeds.keys()) this.ccxt.unsubscribe?.(`forge:${coin}`);
    // the live minutes to disk first, then the feeds go
    this.flushAll();
    this.feeds.clear();
    this.stopBreeder();
    this.save();
    this.started = false;
  }

  async refreshNews() {
    if (!this.fetchText || this.newsBusy) return;
    this.newsBusy = true;
    try {
      const had = this.calendar.error;
      if (await refreshCalendar(this.calendar, this.fetchText, this.now())) {
        setNews(this.calendar.book());
        const st = this.calendar.status(this.now());
        this.say(`economic calendar: ${st.events} events (${st.fomc} FOMC decisions)${st.next ? ` — next high-impact US: ${st.next.title}` : ''}`);
      }
      if (this.calendar.error && this.calendar.error !== had) this.say(`economic calendar: ${this.calendar.error} — trying again in 30 minutes`, 'warn');
    } catch (err) {
      this.log('warn', 'Forge calendar failed', err);
    } finally {
      this.newsBusy = false;
    }
  }

  // ----- the breeder thread

  /** what paper taught, for the breeder: the patterns that failed, and how each model's bots did there */
  paperNews() {
    const models = {};
    for (const [id, m] of Object.entries(this.modelLife)) if (m.n) models[id] = { n: m.n, r: +m.r.toFixed(2) };
    return { bench: Object.keys(this.bench), models };
  }

  tellBreeder() {
    clearTimeout(this.tellTimer);
    this.tellTimer = setTimeout(() => this.worker?.postMessage({ type: 'config', cfg: { paper: this.paperNews() } }), 2000);
    this.tellTimer.unref?.();
  }

  workerCfg() {
    return {
      paper: this.paperNews(),
      dir: this.barsDir,
      past: this.pastDir,
      calendar: this.calFile,
      basket: Object.fromEntries((this.cfg.styles ?? []).map((s) => [s, this.cfg.basket[s] ?? []])),
      styles: this.cfg.styles,
      days: this.cfg.days,
      pace: this.workerPace ?? this.cfg.pace,
      paused: !!this.pausedBy,
      pausedWhy: this.pausedBy ?? '',
      // the Forge breeds until the governor pauses it (memGov.mjs)
      minFreeBytes: 120e6,
      costs: this.cfg.costs,
    };
  }

  startBreeder() {
    if (this.worker || !this.makeWorker || !this.cfg.breed || this.cfg.on === false) return;
    try {
      const w = this.makeWorker();
      this.worker = w;
      // a new thread has none of the old one's final checks: they are asked again
      this.finalsOut.clear();
      this.examOut = null;
      w.on('message', (m) => this.onWorker(m));
      w.on('error', (err) => {
        this.say(`the breeder stopped (${err?.message ?? err}) — it restarts by itself`, 'warn');
        if (this.worker === w) this.worker = null;
        setTimeout(() => this.startBreeder(), 60_000).unref?.();
      });
      w.on('exit', () => {
        if (this.worker === w) this.worker = null;
      });
      w.postMessage({ type: 'start', cfg: this.workerCfg(), states: this.states });
    } catch (err) {
      this.say(`the breeder could not start (${err?.message ?? err})`, 'warn');
    }
  }

  stopBreeder() {
    const w = this.worker;
    this.worker = null;
    if (!w) return;
    w.postMessage({ type: 'stop' });
    setTimeout(() => void w.terminate().catch(() => undefined), 3000).unref?.();
  }

  /** the memory governor: the breeder's pace, or a pause (why) */
  govern({ pace = null, pause = null } = {}) {
    const changed = pace !== this.workerPace || (pause ?? null) !== (this.pausedBy ?? null);
    this.workerPace = pace;
    this.pausedBy = pause ?? null;
    if (changed) this.worker?.postMessage({ type: 'config', cfg: this.workerCfg() });
  }

  onWorker(m) {
    if (m.heap) this.workerHeap = { ...m.heap, at: this.now() };
    if (m.type === 'note') {
      this.workerNote = m.note;
      this.emit('changed', { what: 'breeder' });
    } else if (m.type === 'gen') {
      this.workerNote = '';
      this.states[m.style] = m.state;
      this.summary[m.style] = m.summary;
      this.stats.gens++;
      this.stats.tested += m.tested;
      this.stats.lastGen = { style: m.style, gen: m.gen, ms: m.ms, at: this.now(), coins: m.coins };
      for (const f of m.found) this.addCand(f, m.coins);
      this.roster();
      this.save();
      this.emit('changed', { what: 'gen' });
    } else if (m.type === 'progress') {
      if (this.job?.reqId === m.reqId) {
        this.job.step = m.step;
        this.job.steps = [...(this.job.steps ?? []), [m.step, this.now()]];
        this.emit('changed', { what: 'opt' });
      }
    } else if (m.type === 'examined') {
      this.onExams(m);
    } else if (m.type === 'finalProgress') {
      const d = this.deployed.find((x) => x.id === m.id);
      if (d && m.gKey === JSON.stringify(d.g)) {
        const was = d.finalCheck;
        d.finalCheck = { gKey: m.gKey, state: 'running', at: was?.at ?? this.now(), done: m.done, of: m.of, phase: m.phase };
        // the desk redraws at most every two seconds for this (and at each new test)
        if (!this.finalEmitAt || this.now() - this.finalEmitAt > 2000 || was?.phase !== m.phase) {
          this.finalEmitAt = this.now();
          this.emit('changed', { what: 'opt' });
        }
      }
    } else if (m.type === 'finalDone') {
      this.finalsOut.delete(m.id);
      const d = this.deployed.find((x) => x.id === m.id);
      if (d) this.applyFinal(d, m.result, m.why);
      this.save();
      this.emit('changed', { what: 'opt' });
    } else if (m.type === 'retuned' || m.type === 'retested' || m.type === 'learned' || m.type === 'reqFailed') {
      const w = this.waiting.get(m.reqId);
      this.waiting.delete(m.reqId);
      const job = this.job?.reqId === m.reqId ? this.job : null;
      this.job = null;
      this.jobDone = job;
      if (m.type === 'retuned') this.applyRetune(m.id, m.result);
      else if (m.type === 'learned') this.applyLesson(m.id, m.lesson, m.result);
      else if (m.type === 'retested') this.applyRetest(m.id, m);
      else {
        const d = this.deployed.find((x) => x.id === m.id);
        this.say(`a re-check of ${d?.name ?? m.id} failed (${m.why})`, 'warn');
        if (d && job?.type !== 'retest') this.logOpt(d, { kind: job?.type ?? 'retune', why: job?.why ?? '', outcome: 'error', note: m.why });
      }
      w?.();
      this.save();
      this.emit('changed', { what: 'retune' });
    }
  }

  ask(type, d, extra = {}) {
    if (!this.worker) return false;
    const reqId = this.reqSeq++;
    this.waiting.set(reqId, null);
    const why = type === 'learn' ? `losing: ${extra.lesson?.words ?? 'learning from its losses'}` : type === 'retest' ? 're-test on the newest data' : (d.reoptWhy ?? 'scheduled re-fit (every 6 h)');
    this.job = { reqId, id: d.id, name: d.name, type, why, at: this.now(), step: null, steps: [] };
    this.emit('changed', { what: 'opt' });
    // what the optimisation pipeline needs for its cooldown and its count of tries: when the settings last
    // changed, the trades since, and how many re-tunes this bot had in the last week (they share the data)
    const week = this.now() - 7 * 86_400_000;
    d.optRuns = (d.optRuns ?? []).filter((t) => t > week);
    const changedAt = d.params?.length > 1 ? d.settledAt ?? null : null;
    const bot = { id: d.id, model: d.model, style: d.style, g: d.g, coins: d.coins, changedAt, newTrades: changedAt ? this.tradesSince(d, changedAt).length : 0, retunes: d.optRuns.length };
    if (type === 'retune') d.optRuns.push(this.now());
    this.worker.postMessage({ type, reqId, bot, trials: this.stats.tested, ...extra });
    return true;
  }

  /**
   * The final check before live (final.mjs: entry a bar late, jittered settings, price noise, the permutation
   * test), on the breeder thread for the bot's current settings. `first`: you asked for live — it goes next.
   */
  askFinal(d, first = false) {
    if (!this.worker) return false;
    const reqId = this.reqSeq++;
    this.finalsOut.set(d.id, reqId);
    d.finalCheck = { gKey: JSON.stringify(d.g), state: 'queued', at: this.now(), done: 0, of: 0, phase: 'queued' };
    this.worker.postMessage({ type: 'final', reqId, first, bot: { id: d.id, model: d.model, style: d.style, g: d.g, coins: d.coins } });
    this.emit('changed', { what: 'opt' });
    return true;
  }

  applyFinal(d, res, why = '') {
    if (!res) {
      d.finalCheck = { gKey: JSON.stringify(d.g), state: 'error', at: this.now(), why: why || 'stopped' };
      this.say(`the final check of ${d.name} stopped (${why || 'unknown'}) — it is asked again`, 'warn');
      return;
    }
    // settings changed while it ran: the result is for settings it no longer has
    if (res.gKey !== JSON.stringify(d.g)) return;
    d.finalCheck = { gKey: res.gKey, state: res.pass ? 'passed' : 'failed', at: this.now(), result: res };
    this.logOpt(d, { kind: 'final', why: 'final check before live', ms: res.ms, outcome: res.pass ? 'final · passed' : 'final · failed', passes: res.pass, changed: false, note: res.why, final: res });
    this.say(`${d.name}: final check before live ${res.pass ? 'passed' : `failed — ${res.why.replace(/^failed: /, '')}`}${res.p != null ? ` (permutation p ${res.p})` : ''}`, res.pass ? 'info' : 'warn');
    if (!res.pass && d.mode === 'live') this.say(`${d.name} is live but its current settings failed the final check — your decision: put it back on paper?`, 'warn');
  }

  /** the final check of the bot's current settings: { state: none | queued | running | passed | failed | error, ... } */
  finalOf(d) {
    const f = d.finalCheck;
    if (!f || f.gKey !== JSON.stringify(d.g)) return { state: 'none' };
    const out = { ...f };
    delete out.gKey;
    // queued or running before a restart: it is asked again
    if ((f.state === 'queued' || f.state === 'running') && !this.finalsOut.has(d.id)) out.state = 'queued';
    return out;
  }

  /** what stops a bot going live on its final check (null: nothing) */
  finalGap(d) {
    const f = this.finalOf(d);
    if (f.state === 'passed') return null;
    if (f.state === 'failed') return `failed the final check before live — ${String(f.result?.why ?? '').replace(/^failed: /, '')}`;
    if (f.state === 'running') return `its final check before live is running (${f.done}/${f.of}) — set it live when it passes`;
    return 'its final check before live is queued — set it live when it passes';
  }

  /** one optimisation on the Optimisation desk's log (and the bot's latest result, with its equity) */
  logOpt(d, e) {
    const job = this.jobDone;
    const entry = { at: this.now(), id: d.id, name: d.name, ms: job ? this.now() - job.at : null, ...e };
    this.optLog.unshift(entry);
    if (this.optLog.length > OPT_LOG) this.optLog.length = OPT_LOG;
    // a re-test, the exam and the final check before live leave the latest optimisation as it was
    if (e.kind !== 'retest' && e.kind !== 'final' && (e.kind !== 'exam' || !d.lastOpt)) d.lastOpt = entry;
    return entry;
  }

  /**
   * v5: bots fitted before the wider stops. On paper: their smallest stop goes up to today's and they are
   * re-fitted next; found but not on paper: dropped (their test was of the tight stop — the breeder re-fits
   * their patterns). A live bot keeps its rules until its own re-fit.
   */
  widenStops() {
    const tight = (g) => (g?.minStop ?? MIN_STOP) < MIN_STOP;
    this.cands = this.cands.filter((c) => !tight(c.g));
    for (const d of this.deployed) {
      if (d.mode === 'live' || !tight(d.g)) continue;
      const old = d.g;
      d.g = { ...old, minStop: MIN_STOP };
      d.key = this.keyOf(d.model, d.g);
      (d.params ??= []).push({ at: this.now(), g: d.g, why: 'wider stops: fees were too large a share of the risk', from: changes(old, d.g) });
      d.retunedAt = 0;
      d.reoptWhy = 'wider stops';
    }
  }

  /**
   * v6, v9: the rules every bot trades by now (sim.mjs HOUSE): entries that rest, only with the larger trend, and
   * (v9) only with the momentum signs behind it, with a wide stop and a day to work. On paper: they apply at once
   * and the bot is re-fitted next; its record stays, and it is judged on the trades it makes from here if they are
   * better. Found but not on paper: dropped (they were tested without them; the breeder re-fits their patterns).
   * A live bot keeps its rules until its own re-fit.
   */
  houseRules() {
    const old = (g) => !!g && ((HOUSE.wait && !g.wait) || (HOUSE.wt && !g.wt) || (HOUSE.mom && !g.mom) || (g.minStop ?? MIN_STOP) < MIN_STOP);
    this.cands = this.cands.filter((c) => !old(c.g));
    for (const d of this.deployed) {
      if (d.mode === 'live' || !old(d.g)) continue;
      const was = d.g;
      d.g = { ...was, wait: HOUSE.wait, wt: HOUSE.wt, minStop: Math.max(was.minStop ?? MIN_STOP, MIN_STOP) };
      // the filters fitted on too few trades go; the target, the hold and the stop are those of the momentum rule
      if (HOUSE.mom) Object.assign(d.g, { mom: HOUSE.mom, minStop: 300, hold: 1440, tfix: true, tgt: 'rr', rr: 3, minRR: 1.5, kz: 'any', bias: 'none', news: 'off', cut: null });
      d.key = this.keyOf(d.model, d.g);
      (d.params ??= []).push({ at: this.now(), g: d.g, why: 'only with momentum behind it, a wider stop and a day to work', from: changes(was, d.g) });
      d.lessonAt = this.now();
      d.retunedAt = 0;
      d.reoptWhy = 'new trading rules';
    }
  }

  /** v7: a longer paper record before live (CONFIRM): bots on paper are judged afresh, and offered once they pass it */
  raiseBar() {
    for (const d of this.deployed) {
      if (d.mode === 'live') continue;
      d.confirmed = false;
      d.offeredAt = null;
    }
  }

  /**
   * v8, v10: one position manager for every bot (sim.mjs PM), taken up at once, by the trades already open too.
   * Settings and records stay; the exam and the final check before live are run again, as the exits are new.
   */
  oneManager() {
    for (const x of [...this.cands, ...this.deployed]) {
      if (!x.g) continue;
      x.g = { ...x.g, be: PM.be, lk: PM.lk, lkAt: PM.lkAt };
      // (Power of 3 has a rule of its own under this name)
      if (typeof x.g.mo === 'number') x.g.mo = 0;
      x.key = this.keyOf(x.model, x.g);
      x.finalCheck = null;
    }
  }

  /** the queue the Optimisation desk shows: the bots due a re-fit, in the order they will be served */
  optQueue() {
    const now = this.now();
    return this.deployed
      .filter((d) => d.id !== this.job?.id && !this.held(d))
      .map((d) => ({ id: d.id, name: d.name, why: d.reoptWhy ?? (d.cycle?.state === 'learning' ? 'learning from its losses' : 'scheduled re-fit (every 6 h)'), dueAt: (d.retunedAt ?? 0) + RETUNE_MS, urgent: !!d.reoptWhy || (d.retunedAt ?? 0) === 0 }))
      .sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.dueAt - b.dueAt)
      .map((x) => ({ ...x, dueIn: Math.max(0, x.dueAt - now) }));
  }

  /** the Optimisation desk: re-fit this bot next */
  reoptNow(id) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not on paper');
    d.retunedAt = 0;
    d.reoptWhy = 'asked by you';
    this.save();
    this.emit('changed', { what: 'opt' });
  }

  /** the Optimisation desk: rejected — off the desk, and not loaded again unless the breeder finds it again */
  reject(id) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not on paper');
    if (d.mode === 'live') throw new Error('it is live — put it back on paper first');
    this.dropped[d.key] = this.now();
    this.bench[patternKey(d.model, d.g)] = { until: this.now() + BENCH_MS, why: 'rejected by you' };
    this.undeploy(id, 'rejected by you on the Optimisation desk');
    this.tellBreeder();
  }

  // ----- candidates and the roster on paper

  keyOf(model, g) {
    return `${model}|${JSON.stringify(g)}`;
  }

  addCand(f, coins) {
    if (this.examFails.has(examKey(f.g))) return;
    const key = this.keyOf(f.model, f.g);
    const had = this.cands.find((c) => c.key === key);
    const c = {
      id: had?.id ?? `fg${randomBytes(4).toString('hex')}`,
      key,
      model: f.model,
      style: f.style,
      g: f.g,
      coins: coins ?? had?.coins ?? [],
      name: botName(f.model, f.g),
      stage: f.stage,
      report: slimReport(f.report),
      exam: had?.exam ?? null,
      found: had?.found ?? this.now(),
      at: this.now(),
    };
    c.score = rankScore(c);
    // one bot a pattern: a weaker variant of a pattern already found is not listed twice
    const pk = patternKey(c.model, c.g);
    const twin = this.cands.find((x) => x.key !== key && patternKey(x.model, x.g) === pk);
    if (twin && !had) {
      if (twin.score >= c.score) return;
      this.cands = this.cands.filter((x) => x !== twin);
    }
    if (had) Object.assign(had, c);
    else {
      this.cands.push(c);
      this.stats.found++;
    }
    this.sortCands();
  }

  /** the found bots, those that passed their exam first; the list is kept to 300 */
  sortCands() {
    const ok = new Map(this.cands.map((c) => [c, Number(this.examOk(c))]));
    this.cands.sort((a, b) => ok.get(b) - ok.get(a) || b.score - a.score);
    if (this.cands.length > 300) this.cands.length = 300;
  }

  /** two bots that made the same trades in their exam are one bot, whatever their settings say */
  sameExam(a, b) {
    const x = a.model === b.model && this.examOf(a);
    const y = x && this.examOf(b);
    return !!y && Math.abs(x.trades - y.trades) <= 0.03 * y.trades && Math.abs(x.avgR - y.avgR) < 0.02;
  }

  /** the bots waiting that may go on paper now, strongest first */
  waitingBots() {
    const now = this.now();
    for (const [k, at] of Object.entries(this.dropped)) if (now - at > DROP_MS) delete this.dropped[k];
    for (const [k, x] of Object.entries(this.bench)) if (now > x.until) delete this.bench[k];
    this.cands = this.cands.filter((c) => !(now - c.at >= CAND_TTL));
    const on = new Set(this.deployed.map((d) => d.key));
    const pats = new Set(this.deployed.map((d) => patternKey(d.model, d.g)));
    const ok = [];
    for (const c of this.cands) {
      const pk = patternKey(c.model, c.g);
      if (stageAt(c.stage) < stageAt(PAPER_FROM) || on.has(c.key) || pats.has(pk) || this.bench[pk]) continue;
      // dropped for failing re-optimisation: back only if the breeder found it again since
      if (this.dropped[c.key] && !(c.at > this.dropped[c.key])) continue;
      // lost on the months it never saw; or not examined yet, and there is a full enough desk to wait for that
      const e = this.examOf(c);
      if (e?.state === 'failed' || (!e && this.examReady() && this.deployed.length >= this.cfg.chartsN)) continue;
      ok.push(c);
    }
    const first = (c) => Number(this.examOk(c));
    return ok.sort((a, b) => first(b) - first(a) || b.score - a.score);
  }

  // ----- the exam: six months neither the fit nor the gauntlet saw (exam.mjs)

  /** the exam of a bot's (or a found one's) present settings, or null */
  examOf(x) {
    return x.exam?.key && x.exam.key === examKey(x.g) ? x.exam : null;
  }

  examOk(x) {
    return this.examOf(x)?.state === 'passed';
  }

  /** a bot that can no longer be proved with the settings it has: it failed its exam, or the final check after it */
  dud(d) {
    return this.examOf(d)?.state === 'failed' || (this.examOk(d) && this.finalOf(d).state === 'failed');
  }

  /** what a bot is held against on paper: its exam when it has passed one, else its test */
  sheet(d) {
    const e = this.examOk(d) ? this.examOf(d) : null;
    // how often it should trade is with one position at a time (one.mjs); a test counts its pattern on every coin
    const perDay = e?.one ? e.one.n / EXAM.days : (e ?? d.report?.all)?.perDay / Math.max(1, d.coins?.length ?? 1);
    if (!e) return d.report?.all ? { ...d.report, all: { ...d.report.all, perDay } } : d.report;
    return { ...d.report, mcDD: Math.max(d.report?.mcDD ?? 0, e.maxDD ?? 0), all: { ...d.report?.all, trades: e.trades, winRate: e.winRate, avgR: e.avgR, pf: e.pf, t: e.t, perDay } };
  }

  /** the share of the exam's months on disk (0 to 1) */
  examShare() {
    const xs = Object.values(this.history.past).filter((p) => p.share > 0 || !p.done);
    return xs.length ? xs.reduce((a, p) => a + p.share, 0) / xs.length : 0;
  }

  /** enough coins of the basket have the months an exam reads */
  examReady() {
    if (!this.worker) return false;
    const coins = [...new Set((this.cfg.styles ?? []).flatMap((s) => this.cfg.basket[s] ?? []))];
    return coins.length > 0 && coins.filter((c) => (this.history.past[c]?.share ?? 0) >= PAST_ENOUGH).length >= coins.length * EXAM.coins;
  }

  /** the next bots to examine: those on paper first, then the ones found; and, once a day, what a bot can learn anew */
  examChores(now = this.now()) {
    if (this.examOut && now - this.examOut.at < HOUR) return;
    if (!this.examReady() || now < (this.examAgain ?? 0)) return;
    const due = (x) => !x.reoptWhy && !(now < (x.examTry ?? 0));
    const stale = (x) => {
      const e = this.examOf(x);
      return !e || now - e.at > RELEARN_MS;
    };
    const list = [
      ...this.deployed.filter((d) => due(d) && !this.examOf(d)),
      ...this.cands.filter((c) => due(c) && !this.examOf(c) && stageAt(c.stage) >= stageAt(PAPER_FROM) && !this.deployed.some((d) => d.key === c.key)),
      ...this.deployed.filter((d) => due(d) && this.examOf(d) && stale(d)),
    ];
    if (!list.length) return;
    // the first in line, and those that read the same engine: they cost next to nothing more
    const eng = engineKey(list[0].g);
    list.splice(0, list.length, ...list.filter((x) => engineKey(x.g) === eng).slice(0, EXAM_BATCH));
    const reqId = this.reqSeq++;
    for (const x of list) x.examTry = now + HOUR;
    this.examOut = { reqId, at: now, ids: list.map((x) => x.id) };
    this.worker.postMessage({ type: 'exam', reqId, now, bots: list.map((x) => ({ id: x.id, model: x.model, style: x.style, g: x.g, coins: x.coins?.length ? x.coins : (this.cfg.basket[x.style] ?? []) })) });
  }

  onExams(m) {
    if (this.examOut?.reqId === m.reqId) this.examOut = null;
    if (m.why) {
      // no memory or no history just now: asked again in ten minutes
      this.examAgain = this.now() + 10 * MIN;
      for (const x of [...this.deployed, ...this.cands]) if (m.ids?.includes(x.id)) x.examTry = 0;
    }
    for (const r of m.results ?? []) for (const x of [...this.deployed, ...this.cands]) if (x.id === r.id) this.applyExam(x, r);
    // found, examined and failed: gone, and not examined again when the breeder comes back with it
    const day = this.now();
    for (const [k, at] of this.examFails) if (day - at > 3 * DAY) this.examFails.delete(k);
    this.cands = this.cands.filter((c) => {
      if (this.examOf(c)?.state !== 'failed') return true;
      this.examFails.set(examKey(c.g), day);
      return false;
    });
    this.sortCands();
    this.examChores();
    this.finalChores();
    this.roster();
    this.persistSoon();
    this.emit('changed', { what: 'opt' });
  }

  applyExam(x, r) {
    if (r.key !== examKey(x.g)) return;
    const had = this.examOf(x);
    const on = this.deployed.includes(x);
    // a pass holds for a month: until then a new look only teaches
    const keep = had?.state === 'passed' && this.now() - (had.first ?? had.at) < EXAM_TTL;
    const e = keep ? { ...had, at: r.at, n: r.n, when: r.when, mistakes: r.mistakes, cut: r.cut } : { ...r, first: r.at };
    delete e.id;
    if (e.state !== 'passed') e.curve = [];
    x.exam = e;
    if (on && !keep) {
      const words = `${e.trades} trades, ${fmtR(e.avgR)} R a trade, profit factor ${fmt(e.pf)}`;
      this.logOpt(x, { kind: 'exam', why: 'six months it had never seen', outcome: `exam ${e.state === 'thin' ? 'too few trades' : e.state}`, passes: e.state === 'passed', changed: false, changes: '', before: null, after: null, stats: { trades: e.trades, winRate: e.winRate, avgR: e.avgR, pf: e.pf, t: e.t, maxDD: e.maxDD, perDay: e.perDay, sumR: e.sumR }, held: { trades: e.trades, avgR: e.avgR }, curve: e.curve, window: { from: e.from, split: e.from, to: e.to } });
      this.say(`${x.name}: exam on six unseen months ${e.state === 'passed' ? 'passed' : e.state === 'failed' ? 'failed' : 'had too few trades to tell'} (${words})`);
      if (e.state === 'passed') x.failedOpt = null;
    }
    this.takeCut(x, e.cut ?? null, on);
  }

  /** what a bot learned to leave out, from its own trades of the last 240 days */
  takeCut(x, cut, on) {
    if (JSON.stringify(cut) === JSON.stringify(x.g.cut ?? null)) return;
    if (on && [...this.live.pos.values()].some((p) => p.id === x.id && p.state !== 'done')) return;
    const words = lessonWords(cut);
    const was = lessonWords(x.g.cut);
    if (on) {
      this.holdSims(x);
      this.detach(x);
    }
    x.g = { ...x.g, cut };
    x.key = this.keyOf(x.model, x.g);
    if (!on) return;
    x.params.push({ at: this.now(), g: x.g, why: words ? `learned where it loses: ${words}` : 'trades every session and day again: it no longer loses there', from: was });
    if (x.params.length > 20) x.params.splice(1, x.params.length - 20);
    this.attachLater(x);
    this.syncFeeds();
    this.say(`${x.name} learned from its own trades: ${words || 'no session or day to leave out'}`);
  }

  /**
   * The paper desk: the strongest bots waiting, until it is full. Those that held up on data they never saw
   * come first; one that did not only takes a place while the desk has fewer bots than charts.
   */
  roster() {
    this.dedupe();
    if (!this.cfg.autoPaper) return;
    const per = (m) => this.deployed.filter((d) => d.model === m && !this.dud(d)).length;
    const wait = this.waitingBots();
    // the ones that passed their exam first; then those that held up in their test; then any, up to the charts
    for (const want of ['exam', PAPER_WANT, PAPER_FROM]) {
      const N = want === PAPER_FROM ? Math.min(this.cfg.paperN, this.cfg.chartsN) : this.cfg.paperN;
      const pats = new Set(this.deployed.map((d) => patternKey(d.model, d.g)));
      for (const c of wait) {
        if (this.deployed.length >= N) break;
        const pk = patternKey(c.model, c.g);
        if (this.deployed.some((d) => this.sameExam(c, d))) continue;
        if ((want === 'exam' ? !this.examOk(c) : stageAt(c.stage) < stageAt(want)) || pats.has(pk) || per(c.model) >= this.cfg.perModel) continue;
        this.deploy(c, 'auto');
        pats.add(pk);
      }
    }
  }

  /** the desk's own choice to let a bot go: never a pinned or a live one, nor one with a real position */
  mayDrop(d) {
    return !d.pinned && d.mode !== 'live' && d.on !== false && ![...this.live.pos.values()].some((p) => p.id === d.id && p.state !== 'done');
  }

  /**
   * The rotation, every minute: a bot whose paper record already says no (rank.mjs) goes at once, and on a full
   * desk a bot that is losing gives way to a waiting one that held up on unseen data. What goes is benched as a
   * pattern, so it does not come straight back in another variant.
   */
  rotate(now = this.now()) {
    if (!this.cfg.autoPaper) return;
    let out = 0;
    for (const d of [...this.deployed]) {
      if (out >= 12) break;
      if (!this.mayDrop(d)) continue;
      const from = Math.max(d.at ?? 0, d.lessonAt ?? 0);
      const tr = this.tradesSince(d, from);
      const why = failing(tr, this.sheet(d), (d.mins ?? 0) / 1440);
      if (!why || d.cycle?.state === 'learning') continue;
      // one chance to learn, when its losses clearly come from one direction, session or coin (cycle() asks)
      if (!d.lessonTried && this.worker && isLosing(rStats(tr)) && lessonFrom(tr, d)) continue;
      this.benchBot(d, why);
      out++;
    }
    // a bot that cannot be proved makes room, unless paper is proving it anyway or the desk would be bare
    for (const d of [...this.deployed].reverse()) {
      if (out >= 4 || this.deployed.length <= DESK_MIN) break;
      if (!this.dud(d) || !this.mayDrop(d) || d.confirmed) continue;
      const life = this.lifeOf(d);
      if (life.trades >= PROVING && life.sumR > 0) continue;
      const e = this.examOf(d);
      this.benchBot(d, e.state === 'failed' ? `failed its exam on six unseen months: ${fmtR(e.avgR)} R a trade over ${e.trades}` : 'failed the final check before live');
      out++;
    }
    if (out) return this.roster();
    if (this.deployed.length < this.cfg.paperN) return;
    this.swaps = this.swaps.filter((t) => now - t < HOUR);
    if (this.swaps.length >= SWAP.perHour) return;
    const wait = this.waitingBots().filter((c) => this.examOk(c) || stageAt(c.stage) >= stageAt(PAPER_WANT));
    if (!wait.length) return;
    const ace = this.examOk(wait[0]);
    const weak = this.deployed
      .filter((d) => this.mayDrop(d) && !d.confirmed && !['probation', 'learning', 'reopt'].includes(d.cycle?.state))
      .filter((d) => {
        const life = this.lifeOf(d);
        // a bot that passed its exam takes the place of one that has not, unless that one is in profit
        return !(life.sumR > 0) && (life.trades >= SWAP.trades || (ace && !this.examOk(d)));
      })
      .sort((a, b) => Number(this.examOk(a)) - Number(this.examOk(b)) || this.strength(a) - this.strength(b))[0];
    if (!weak) return;
    const per = (m) => this.deployed.filter((d) => d !== weak && d.model === m).length;
    const next = wait.find((c) => per(c.model) < this.cfg.perModel);
    if (!next) return;
    this.swaps.push(now);
    const life = this.lifeOf(weak);
    this.benchBot(weak, `${fmtR(life.sumR)} R after ${life.trades} trades`, next.name);
    this.roster();
  }

  /** off the desk for its paper record, its pattern benched; the breeder is told */
  benchBot(d, why, next = null) {
    this.dropped[d.key] = this.now();
    this.bench[patternKey(d.model, d.g)] = { until: this.now() + BENCH_MS, why };
    this.undeploy(d.id, `dropped — ${why}${next ? `; ${next} takes its place` : ''}`);
    this.tellBreeder();
  }

  /**
   * One bot a pattern on the desk: a second bot of the same pattern, or one whose paper trades are the same as
   * another's, takes a chart and a place in the line for nothing — the weaker is retired (live and pinned ones stay).
   */
  dedupe() {
    const rank = (d) => (d.mode === 'live' ? 1e6 : 0) + (d.pinned ? 1e5 : 0) + this.strength(d);
    const pats = new Map();
    const prints = new Map();
    for (const d of [...this.deployed].sort((a, b) => rank(b) - rank(a))) {
      const pk = patternKey(d.model, d.g);
      const tr = this.records[d.id]?.trades ?? [];
      const fp = tr.length >= DUP_TRADES ? tr.slice(-DUP_TRADES).map((t) => `${t.coin}|${t.t0}|${t.dir}`).join(';') : null;
      const twin = pats.get(pk) ?? (fp ? prints.get(fp) : undefined);
      if (twin && d.mode !== 'live' && !d.pinned) {
        this.dropped[d.key] = this.now();
        this.undeploy(d.id, `retired: ${pats.get(pk) ? 'the same pattern as' : 'the same trades as'} ${twin.name} — one bot a pattern`);
        continue;
      }
      if (!pats.has(pk)) pats.set(pk, d);
      if (fp && !prints.has(fp)) prints.set(fp, d);
    }
  }

  /** a deployed bot's place on the desk: its paper record first (rank.mjs) */
  strength(d) {
    return paperScore(d, this.lifeOf(d));
  }

  deploy(c, by = 'you') {
    if (this.deployed.some((d) => d.key === c.key)) throw new Error('already on paper');
    const d = {
      id: c.id,
      key: c.key,
      model: c.model,
      style: c.style,
      g: c.g,
      coins: (c.coins?.length ? c.coins : this.cfg.basket[c.style]) ?? [],
      name: c.name,
      stage: c.stage,
      report: c.report,
      exam: c.exam ?? null,
      at: this.now(),
      by,
      mode: 'paper',
      on: true,
      params: [{ at: this.now(), g: c.g, why: 'bred' }],
      retunedAt: this.now(),
      retestedAt: 0,
    };
    this.deployed.push(d);
    this.carryOver(d);
    this.records[d.id] ??= { trades: [], tot: null, curve: [], from: this.now() };
    this.attachLater(d);
    this.syncFeeds();
    this.say(`${d.name} is on paper on Hyperliquid (${d.coins.join(', ')}) — ${STAGE_WORD[d.stage]}`);
    this.saveSoon();
    this.emit('changed', { what: 'deployed' });
    return d;
  }

  /** a pattern that was on paper before carries on with its record, losses and all (its time off the desk not counted) */
  carryOver(d) {
    const now = this.now();
    for (const [k, x] of Object.entries(this.past)) if (now - x.at > PAST_MS || !this.records[x.id]) delete this.past[k];
    const pk = patternKey(d.model, d.g);
    const x = this.past[pk];
    if (!x || x.style !== d.style) return;
    delete this.past[pk];
    const rec = this.records[x.id];
    if (x.id !== d.id) delete this.records[x.id];
    this.records[d.id] = { ...rec, from: (rec.from ?? x.at) + (now - x.at) };
    d.mins = x.mins;
    // what it is judged for dropping on starts afresh: it was found again since
    d.cycle = { state: 'ok', from: now };
    d.params[0].why = `found again: its ${rec.tot.n} paper trades carry on`;
  }

  undeploy(id, why = 'retired') {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not on paper');
    if (d.mode === 'live' && [...this.live.pos.values()].some((p) => p.id === id && p.state !== 'done')) throw new Error('it has a live position open — wait for it to close, or use the kill switch');
    this.detach(d);
    this.deployed = this.deployed.filter((x) => x.id !== id);
    this.heldSims.delete(id);
    const pk = patternKey(d.model, d.g);
    if (this.records[id]?.tot?.n && !this.deployed.some((x) => patternKey(x.model, x.g) === pk)) this.past[pk] = { id, style: d.style, mins: d.mins ?? 0, at: this.now() };
    if (this.finalsOut.delete(id)) this.worker?.postMessage({ type: 'finalCancel', id });
    this.say(`${d.name}: ${why}`);
    this.syncFeeds();
    this.save();
    this.emit('changed', { what: 'deployed' });
  }

  // ----- paper trading on the live minutes

  /** a deployed bot's engines (shared with bots of the same structure on the same coin), sims and bots */
  attach(d, coins = d.coins) {
    let r = this.run.get(d.id);
    if (!r || coins === d.coins) {
      r = { sims: new Map(), bots: new Map(), keys: new Map() };
      this.run.set(d.id, r);
    }
    for (const coin of coins) {
      const key = `${coin}|${engineKey(d.g)}`;
      const E = this.engineFor(coin, d.g, key);
      E.users.add(d.id);
      r.keys.set(coin, key);
      r.bots.set(coin, new Bot(d.model, d.g));
      r.sims.set(coin, this.heldSim(d, coin) ?? this.savedSim(d, coin, new BotSim({ costs: this.cfg.costs, keep: 50 })));
    }
  }

  /** a bot's paper trade that was open when the app went, taken up where it was left */
  savedSim(d, coin, sim) {
    const k = `${d.id}|${coin}`;
    const x = this.openSaved.get(k);
    if (!x) return sim;
    this.openSaved.delete(k);
    return Object.assign(sim, { state: x.state, order: x.order ?? null, pos: x.pos ?? null });
  }

  /** the open paper trades of a bot whose settings are about to change: they run to their own end */
  holdSims(d) {
    const sims = [...(this.run.get(d.id)?.sims ?? [])].filter(([, s]) => s.state === 'in');
    if (sims.length) this.heldSims.set(d.id, new Map(sims.map(([c, sim]) => [c, { sim, at: this.feeds.get(c)?.lastT ?? 0 }])));
  }

  /** …taken up again, through the minutes that closed while the new settings loaded */
  heldSim(d, coin) {
    const m = this.heldSims.get(d.id);
    const x = m?.get(coin);
    if (!x) return null;
    m.delete(coin);
    if (!m.size) this.heldSims.delete(d.id);
    const f = this.feeds.get(coin);
    const waiting = f?.wait[0]?.b.t ?? Infinity;
    for (const b of f?.done ?? []) {
      if (b.t <= x.at || b.t >= waiting || x.sim.state !== 'in') continue;
      const tr = x.sim.bar(b.t, b.o, b.h, b.l, b.c);
      if (tr) this.paperTrade(d, coin, tr);
    }
    return x.sim;
  }

  /** a coin's minutes up to `t`, enough for the gauge: the live ones, the stored ones before them */
  minutesTo(coin, t) {
    const from = t - (GAUGE_WARM + 30) * MIN;
    const done = this.feeds.get(coin)?.done ?? [];
    let hi = done.length;
    while (hi > 0 && done[hi - 1].t > t) hi--;
    let lo = hi;
    while (lo > 0 && done[lo - 1].t > from) lo--;
    const live = done.slice(lo, hi);
    const first = live[0]?.t ?? t + MIN;
    return first > from + MIN ? [...this.chartRows(coin, from, first), ...live] : live;
  }

  /** the trend signs of a coin at the minute that opened at `t` (gauge.mjs), or null with too little history */
  gaugeAt(coin, t) {
    const had = this.gauges.get(coin);
    if (had?.t === t) return had.g;
    const g = gaugeNow(this.minutesTo(coin, t));
    this.gauges.set(coin, { t, g });
    return g;
  }

  /** a bot put on paper (or re-tuned) while the desk runs loads in the background slices too: a generation can send a dozen at once */
  attachLater(d) {
    if (this.started && !this.stopped) this.attachSoon([d]);
    else this.attach(d);
  }

  /**
   * Bots attached a coin at a time, about 12 ms of work per slice with as long a pause between, so the windows' messages,
   * the feeds and the timers keep flowing while a full desk loads. Each coin's stored minutes are read once for the
   * whole load (not once per engine) and let go when it is done.
   */
  attachSoon(list) {
    const q = (this.attachQ ??= []);
    for (const d of list) for (const coin of d.coins) q.push([d, coin]);
    if (this.attachTimer || !q.length) return;
    this.rowCache ??= new Map();
    const step = () => {
      this.attachTimer = null;
      const until = performance.now() + 12;
      const W = (this.warmQ ??= []);
      this.slicing = true;
      while ((q.length || W.length) && performance.now() < until) {
        if (W.length) {
          // an engine part-way through its warm-up first (one no bot uses any more is dropped)
          if (!W[0].users.size || this.warmStep(W[0], until)) W.shift();
          continue;
        }
        const [d, coin] = q.shift();
        // retired, or attached in full meanwhile (re-tuned, deployed again)
        if (!this.deployed.includes(d) || this.run.get(d.id)?.keys.has(coin)) continue;
        this.attach(d, [coin]);
      }
      this.slicing = false;
      if ((q.length || W.length) && this.started && !this.stopped) {
        this.attachTimer = setTimeout(step, 12);
        this.attachTimer.unref?.();
      } else {
        q.length = 0;
        // stopped part-way: nothing more to warm
        W.length = 0;
        this.rowCache = null;
        this.booted();
      }
    };
    this.attachTimer = setTimeout(step, 0);
    this.attachTimer.unref?.();
  }

  /** every bot is loaded: the minutes missed since the app last ran are played to them now, in order */
  booted() {
    if (!this.booting) return;
    this.booting = false;
    // a trade of a bot that is no longer here
    this.openSaved.clear();
    this.drain();
  }

  /** a coin's stored minutes (from the load's cache while bots are loading) */
  storedRows(coin) {
    const c = this.rowCache;
    if (!c) return readRows(barsFile(this.barsDir, coin));
    if (!c.has(coin)) c.set(coin, readRows(barsFile(this.barsDir, coin)));
    return c.get(coin);
  }

  /** the correlated coin's minutes by time over the warm-up (cached with the rows) */
  pairMap(coin, since) {
    const key = `pm|${pairOf(coin)}|${since}`;
    const c = this.rowCache;
    if (c?.has(key)) return c.get(key);
    const prow = this.storedRows(pairOf(coin));
    const pm = new Map();
    for (let i = 0; i < prow.length; i += 6) if (prow[i] >= since) pm.set(prow[i], { h: prow[i + 2], l: prow[i + 3], c: prow[i + 4] });
    c?.set(key, pm);
    return pm;
  }

  detach(d) {
    const r = this.run.get(d.id);
    if (!r) return;
    for (const key of r.keys.values()) {
      const E = this.engines.get(key);
      if (!E) continue;
      E.users.delete(d.id);
      if (!E.users.size) this.engines.delete(key);
    }
    this.run.delete(d.id);
  }

  /** an engine warmed on the stored minutes (so a bot starts knowing the day's levels, not from nothing) */
  engineFor(coin, g, key) {
    let E = this.engines.get(key);
    if (E) return E;
    const e = new Engine({ tf: g.tf, htf: g.htf, anchor: g.anchor, k: g.k, dispK: g.dispK });
    E = { e, users: new Set(), coin, lastT: 0, warm: null };
    const warmDays = g.htf >= 1440 ? 12 : 5;
    const rows = this.storedRows(coin);
    // the warm-up's start on the minute (so bots loading together share the pair's map)
    const since = Math.floor((this.now() - warmDays * DAY) / MIN) * MIN;
    // the first stored minute of the warm-up (the rows are in time order)
    const firstAt = (t) => {
      let a = 0;
      for (let hi = rows.length / 6; a < hi; ) {
        const mid = (a + hi) >> 1;
        if (rows[mid * 6] < t) a = mid + 1;
        else hi = mid;
      }
      return a;
    };
    const lo = firstAt(since);
    // the larger trend looks back a week: the minutes before the warm-up go to it alone
    for (let i = firstAt(since - (8 - warmDays) * DAY); i < lo; i++) e.trendPush(rows[i * 6 + 4], rows[i * 6 + 5], rows[i * 6 + 2], rows[i * 6 + 3], rows[i * 6]);
    E.warm = { rows, pm: this.pairMap(coin, since), i: lo * 6 };
    this.engines.set(key, E);
    // while the desk loads, the warm-up runs in slices (attachSoon); otherwise at once
    if (this.slicing || this.attachQ?.length || this.warmQ?.length) (this.warmQ ??= []).push(E);
    else this.warmStep(E);
    return E;
  }

  /**
   * An engine fed its stored minutes, then the ones the feed built since the file was written; with `until`
   * (a performance.now() time) it stops there and carries on at the next call. Returns true once warm.
   */
  warmStep(E, until = Infinity) {
    const w = E.warm;
    if (!w) return true;
    const { rows, pm } = w;
    let n = 0;
    // at start-up only as far as the bots had seen: from there the minutes are played to them (onMinute)
    const stop = this.booting && this.feeds.get(E.coin)?.resumed ? this.feeds.get(E.coin).resumed : Infinity;
    for (let i = w.i; i < rows.length; i += 6) {
      const t = rows[i];
      if (t > stop) break;
      E.e.push(t, rows[i + 1], rows[i + 2], rows[i + 3], rows[i + 4], rows[i + 5], pm.get(t) ?? null);
      E.lastT = t;
      if ((++n & 127) === 0 && performance.now() >= until) {
        w.i = i + 6;
        return false;
      }
    }
    for (const b of this.feeds.get(E.coin)?.done ?? [])
      if (b.t > E.lastT && b.t <= stop) {
        E.e.push(b.t, b.o, b.h, b.l, b.c, b.v, this.pairBar(E.coin, b.t));
        E.lastT = b.t;
      }
    E.warm = null;
    return true;
  }

  pairBar(coin, t) {
    const f = this.feeds.get(pairOf(coin));
    const b = f?.byT.get(t);
    return b ? { h: b.h, l: b.l, c: b.c } : null;
  }

  /** a closed minute of a coin: every bot's paper fills, then the engines, then the bots' decisions */
  onMinute(coin, b) {
    // minutes the bots had seen before the app went (their file ends earlier): the engines read them again, no more
    const old = b.t <= (this.resumeTo[coin] ?? 0);
    if (!old) this.seen[coin] = b.t;
    // a setup still waiting from an earlier minute is placed before this one is played
    for (const [id, r] of this.run) if (r.pick && r.pick.t < b.t) this.settle(id);
    // the gauge is read only for a coin with a trade on
    const held = this.live.pos?.get(coin)?.state === 'open';
    const real = held && this.exNow() - (b.t + MIN) < FRESH_MS;
    const on = !old && (real || this.deployed.some((d) => d.on !== false && this.run.get(d.id)?.sims.get(coin)?.state === 'in'));
    const g = on ? this.gaugeAt(coin, b.t) : null;
    // the real position first: a decision to close goes to the exchange at once, not on the next pass
    if (held && this.live.minute?.(coin, b, g, real)) void this.live.tick().then(() => this.persistSoon());
    for (const d of this.deployed) {
      if (d.on === false || old) continue;
      const r = this.run.get(d.id);
      const sim = r?.sims.get(coin);
      if (!sim || sim.state === 'flat') continue;
      const tr = sim.bar(b.t, b.o, b.h, b.l, b.c, g);
      if (tr) this.paperTrade(d, coin, tr);
    }
    const pair = this.pairBar(coin, b.t);
    for (const [key, E] of this.engines) {
      // still warming (the desk is loading): it takes this minute from the feed when its warm-up ends
      if (E.coin !== coin || E.warm || b.t <= E.lastT) continue;
      // a missed minute: the engine's clock must not skip
      const closed = E.e.push(b.t, b.o, b.h, b.l, b.c, b.v, pair);
      E.lastT = b.t;
      if (!closed) continue;
      for (const id of E.users) {
        const d = this.deployed.find((x) => x.id === id);
        const r = this.run.get(id);
        if (!d || !r || d.on === false || r.keys.get(coin) !== key) continue;
        const sim = r.sims.get(coin);
        // read on every bar, in a trade or not: what a model remembers must not depend on its open trade
        const ord = r.bots.get(coin).decide(E.e);
        if (!ord || old || sim.state !== 'flat' || this.inTrade(id)) continue;
        if (d.g.wt && this.crowd.against(coin, ord.dir)) continue;
        if (r.pick?.t !== b.t) r.pick = { t: b.t, list: [] };
        r.pick.list.push({ coin, ord, q: E.e.strength(ord.dir) });
      }
    }
    for (const [id, r] of this.run) {
      if (r.pick?.t !== b.t) continue;
      if (this.allRead(r, b.t)) this.settle(id);
      else if (!r.pick.timer) {
        const P = r.pick;
        P.timer = setTimeout(() => this.run.get(id)?.pick === P && this.settle(id), PICK_MS);
        P.timer.unref?.();
      }
    }
  }

  // ----- one position a bot (one.mjs): its coins move together, so it takes one setup, the strongest

  /** the bot has an order or a position, on paper or on the exchange */
  inTrade(id) {
    for (const s of this.run.get(id)?.sims.values() ?? []) if (s.state !== 'flat') return true;
    return this.live.open.some((p) => p.id === id);
  }

  /** every coin the bot trades has finished the minute at t (one whose feed is down is not waited for) */
  allRead(r, t) {
    for (const c of r.sims.keys()) {
      const E = this.engines.get(r.keys.get(c));
      if (E && !E.warm && E.lastT < t && this.feeds.get(c)?.state === 'open') return false;
    }
    return true;
  }

  /** the strongest of the setups that showed on one minute becomes the bot's order; the others are let go */
  settle(id) {
    const r = this.run.get(id);
    const P = r?.pick;
    if (!P) return;
    r.pick = null;
    clearTimeout(P.timer);
    const d = this.deployed.find((x) => x.id === id);
    if (!d || d.on === false || this.inTrade(id)) return;
    const x = pickOne(P.list);
    if (!x || !r.sims.get(x.coin)?.place(x.ord, P.t)) return;
    if (d.mode === 'live' && this.exNow() - (P.t + MIN) < FRESH_MS) void this.liveEntry(d, x.coin, x.ord);
  }

  paperTrade(d, coin, tr) {
    const rec = (this.records[d.id] ??= { trades: [], tot: null, curve: [], from: d.at });
    const t = { ...tr, coin };
    rec.trades.push(t);
    if (rec.trades.length > TRADES_KEEP) rec.trades.splice(0, rec.trades.length - TRADES_KEEP);
    const T = (rec.tot ??= { n: 0, wins: 0, net: 0, r: 0, rss: 0, up: 0, dn: 0 });
    // a model's record fades with every new trade (about the last 200 count)
    const M = (this.modelLife[d.model] ??= { n: 0, r: 0 });
    M.n = M.n * 0.995 + 1;
    M.r = M.r * 0.995 + tr.r;
    T.n++;
    if (tr.net > 0) T.wins++;
    T.net += tr.net;
    T.r += tr.r;
    T.rss += tr.r * tr.r;
    if (tr.r > 0) T.up += tr.r;
    else T.dn -= tr.r;
    rec.curve.push([tr.t1, +T.r.toFixed(3)]);
    if (rec.curve.length > CURVE_KEEP) rec.curve.splice(0, rec.curve.length - CURVE_KEEP);
    if (d.trial) {
      d.trial.paper.push(tr.r);
      if (d.trial.paper.length > 200) d.trial.paper.shift();
    }
    this.onTrade({ ...t, id: d.id, name: d.name, live: false });
    this.emit('trade', { id: d.id, coin, r: tr.r, why: tr.why });
    this.persistSoon();
  }

  lifeOf(d) {
    const rec = this.records[d.id];
    return { ...lifeOf(rec?.tot, rec?.from ?? d.at, this.now()), sumR: rec?.tot?.r ?? 0 };
  }

  // ----- the live minutes: Hyperliquid's trades build each minute

  /** the coins fed: every deployed bot's, with their SMT pairs */
  syncFeeds() {
    if (this.cfg.on === false) return;
    const want = new Set();
    for (const d of this.deployed) for (const c of d.coins) {
      want.add(c);
      want.add(pairOf(c));
    }
    for (const coin of want) if (!this.feeds.has(coin)) this.openFeed(coin);
    for (const coin of [...this.feeds.keys()])
      if (!want.has(coin)) {
        this.ccxt.unsubscribe?.(`forge:${coin}`);
        this.flush(coin);
        this.feeds.delete(coin);
      }
  }

  openFeed(coin) {
    const f = { coin, cur: null, last: NaN, lastT: lastRowTime(barsFile(this.barsDir, coin)), done: [], byT: new Map(), wait: [], hold: null, state: 'connecting', error: null, unsaved: [], downAt: this.now() };
    this.feeds.set(coin, f);
    // the stored minutes the bots had not seen when the app went are played to them, then the feed fills in the rest
    const seen = this.booting ? (this.resumeTo[coin] ?? 0) : 0;
    if (seen > 0) f.resumed = Math.min(seen, f.lastT);
    if (seen > 0 && f.lastT > seen && f.lastT - seen < 6 * DAY) {
      const R = tailRows(barsFile(this.barsDir, coin), Math.ceil((f.lastT - seen) / MIN) + 5);
      f.lastT = seen;
      for (let i = 0; i < R.length; i += 6) if (R[i] > seen) this.pushDone(f, { t: R[i], o: R[i + 1], h: R[i + 2], l: R[i + 3], c: R[i + 4], v: R[i + 5] });
      f.unsaved.length = 0;
    } else if (f.lastT > seen) {
      // away too long to play it through: what was open then is let go, not closed at today's price
      f.resumed = 0;
      for (const [k, x] of this.openSaved) if (x.coin === coin) this.openSaved.delete(k);
    }
    try {
      this.ccxt.subscribe(
        `forge:${coin}`,
        'hyperliquid',
        hlSymbol(coin),
        (ev) => {
          if (ev.kind === 'status') {
            f.state = ev.state;
            f.error = ev.error ?? null;
            // the minutes a break touched are not built from the trades seen: their high or low may be missing
            if (ev.state !== 'open' && f.downAt == null) Object.assign(f, { roughFrom: Math.floor((this.exNow() - MIN / 2) / MIN) * MIN, roughTo: Infinity });
            if (ev.state === 'open' && f.downAt != null) Object.assign(f, { roughFrom: f.roughFrom ?? 0, roughTo: Math.floor(this.exNow() / MIN) * MIN });
            f.downAt = ev.state === 'open' ? null : (f.downAt ?? this.now());
          } else if (ev.kind === 'trades') for (const x of ev.trades) this.onTick(f, x.t, x.p, x.q);
          else if (ev.kind === 'mid') this.onMid(f, ev.p);
        },
        { share: 'hft', tradesOnly: true, mid: true },
      );
    } catch (err) {
      f.state = 'error';
      f.error = String(err?.message ?? err);
    }
  }

  onTick(f, t, p, q) {
    if (!(p > 0) || !(t > 0)) return;
    this.seeClock(t);
    f.last = p;
    f.tickAt = this.now();
    const m = Math.floor(t / MIN) * MIN;
    if (f.cur && m > f.cur.t) this.closeMinute(f);
    if (m <= f.lastT) return;
    if (!f.cur) {
      f.cur = { t: m, o: p, h: p, l: p, c: p, v: 0 };
      // the minutes missed while the app was closed or the line was down: asked for now, not when this minute ends
      if (!f.hold && f.lastT > 0 && m - f.lastT > 3 * MIN && typeof this.ccxt.ohlcv === 'function') {
        f.hold = [];
        void this.fillGap(f, f.lastT, m);
      }
    }
    if (p > f.cur.h) f.cur.h = p;
    if (p < f.cur.l) f.cur.l = p;
    f.cur.c = p;
    f.cur.v += q ?? 0;
  }

  /** the price between trades — for the charts only: the bots' minutes are built from trades alone, as in their tests */
  onMid(f, p) {
    if (!(p > 0)) return;
    f.mid = p;
    f.midAt = this.now();
  }

  /** what a chart shows as the price now */
  priceNow(f) {
    if (!f) return NaN;
    return f.mid > 0 && this.now() - f.midAt < MID_MS && f.midAt >= (f.tickAt ?? 0) - 1000 ? f.mid : f.last;
  }

  /** the price a live position is managed on: the last trade, or a newer price while no trades come */
  tradePrice(f) {
    if (!f) return NaN;
    const now = this.now();
    return now - (f.tickAt ?? 0) > 3000 && f.mid > 0 && now - f.midAt < MID_MS && f.midAt > (f.tickAt ?? 0) ? f.mid : f.last;
  }

  /** every fed coin's price now, for the charts (asked several times a second: it stays this small) */
  prices() {
    const out = {};
    for (const [c, f] of this.feeds) {
      const p = this.priceNow(f);
      if (p > 0) out[c] = p;
    }
    return out;
  }

  /** a feed that has gone silent (reconnecting, blocked): the charts follow the exchange's price list meanwhile */
  async followSilent() {
    const now = this.now();
    const quick = typeof this.ccxt?.mids === 'function';
    if (this.following || (!quick && typeof this.ccxt?.tickers !== 'function')) return;
    // a stream known to be down is followed from the start; one that only went quiet, after a while
    const silent = [...this.feeds.values()].filter((f) => now - (f.tickAt ?? 0) > 5000 && (f.state === 'open' ? now - Math.max(f.tickAt ?? 0, f.midAt ?? 0) > 4000 : now - (f.midAt ?? 0) > 800));
    if (!silent.length) return;
    // still no answer: asked again after a while, not every time
    if (now < (this.followAt ?? 0)) return;
    this.following = true;
    try {
      if (quick) {
        const all = await this.ccxt.mids();
        for (const f of silent) this.onMid(f, all[f.coin]);
        return;
      }
      const by = new Map((await this.ccxt.tickers('hyperliquid')).map((x) => [x.symbol, x.last]));
      for (const f of silent) this.onMid(f, by.get(hlSymbol(f.coin)));
    } catch {
      this.followAt = this.now() + 4000; // still down: the chart says so
    } finally {
      this.following = false;
    }
  }

  /**
   * Minutes are the exchange's: with this computer's clock a few seconds ahead they closed early (their last
   * prints lost, every bot's entry off its test), behind and they closed late. The prints carry the exchange's
   * time, so the furthest ahead of them over the last minute or two is its clock (less the line's delay).
   */
  seeClock(t) {
    const now = this.now();
    const k = this.skew;
    const d = t - now;
    if (now - k.at > MIN || now < k.at) {
      k.prev = now - k.at < 3 * MIN ? k.now : NaN;
      k.now = d;
      k.at = now;
    } else if (!(k.now >= d)) k.now = d;
  }

  /** the exchange's time now */
  exNow() {
    const { now, prev } = this.skew;
    const d = Number.isFinite(prev) ? Math.max(now, prev) : now;
    return this.now() + (Number.isFinite(d) && Math.abs(d) < 10 * MIN ? d : 0);
  }

  /** minutes close on the exchange's clock (a quiet minute is a flat one at the last price) */
  closeMinutes() {
    const now = this.exNow();
    for (const f of this.feeds.values()) {
      if (this.streamDown(f)) {
        // no live trades: every finished minute straight from Hyperliquid's own candles
        if (!f.hold && f.lastT > 0 && now >= f.lastT + 2 * MIN + 1500 && this.now() >= (f.askAt ?? 0)) void this.askMinutes(f, Math.floor((now - 1500) / MIN) * MIN);
        // (what was seen of a minute before the stream went, if they cannot be had)
        if (f.cur && !f.hold && now >= f.cur.t + 2 * MIN) this.closeMinute(f);
        continue;
      }
      if (f.cur && now >= f.cur.t + MIN + 1500) this.closeMinute(f);
      // quiet: no trade in a whole minute while the feed is open — a flat minute
      else if (!f.cur && !f.hold && f.state === 'open' && f.lastT > 0 && f.last > 0 && now >= f.lastT + 2 * MIN + 1500 && now - f.lastT < 10 * MIN) {
        const t = f.lastT + MIN;
        this.pushDone(f, { t, o: f.last, h: f.last, l: f.last, c: f.last, v: 0 });
      }
    }
    this.drain();
  }

  /** its trade stream has been down for a few seconds (a blink is left to the reconnect) */
  streamDown(f) {
    return f.state !== 'open' && this.now() - (f.downAt ?? this.now()) > 8000 && typeof this.ccxt?.ohlcv === 'function';
  }

  /** the finished minutes up to `to` from Hyperliquid's candles: the bots keep trading while the stream is down */
  async askMinutes(f, to, seen = null) {
    f.askAt = this.now() + 10_000;
    f.hold = seen ? [seen] : [];
    try {
      const rows = await this.ccxt.ohlcv('hyperliquid', hlSymbol(f.coin), '1m', Math.min(5000, Math.ceil((to - f.lastT) / MIN) + 3));
      if (this.feeds.get(f.coin) !== f) return;
      for (const r of rows ?? []) {
        if (r.time <= f.lastT || r.time >= to || !(r.high >= r.low) || !(r.close > 0)) continue;
        // a minute nobody traded in has no candle: a flat one
        for (let t = f.lastT + MIN; t < r.time && r.time - f.lastT < 10 * MIN; t += MIN) this.pushDone(f, { t, o: r.open, h: r.open, l: r.open, c: r.open, v: 0 });
        this.pushDone(f, { t: r.time, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume });
      }
      if (f.cur && f.cur.t <= f.lastT) f.cur = null;
      f.restAt = this.now();
    } catch {
      /* asked again in ten seconds */
    } finally {
      const held = f.hold ?? [];
      f.hold = null;
      for (const b of held) this.pushDone(f, b);
    }
  }

  closeMinute(f) {
    const b = f.cur;
    f.cur = null;
    if (!b || b.t <= f.lastT) return;
    // waiting for the minutes before it
    if (f.hold) return void f.hold.push(b);
    // a minute the stream broke in, or went silent in: the exchange's own candle decides, not the part seen here
    const heard = Math.max(f.tickAt ?? 0, f.midAt ?? 0);
    const rough = (b.t >= (f.roughFrom ?? Infinity) && b.t <= f.roughTo) || (f.midAt > 0 && this.now() - heard > 10_000);
    if (rough && f.lastT > 0 && typeof this.ccxt.ohlcv === 'function') return void this.askMinutes(f, b.t + MIN, b);
    // a gap of more than a couple of minutes (the line was down, the computer slept): filled from Hyperliquid's own
    // candles first, in order, and only then this minute — not invented, and not left as a hole in the engines
    if (f.lastT > 0 && b.t - f.lastT > 3 * MIN && typeof this.ccxt.ohlcv === 'function') {
      f.hold = [b];
      void this.fillGap(f, f.lastT, b.t);
      return;
    }
    if (f.lastT > 0) for (let t = f.lastT + MIN; t < b.t; t += MIN) this.pushDone(f, { t, o: b.o, h: b.o, l: b.o, c: b.o, v: 0 });
    this.pushDone(f, b);
  }

  pushDone(f, b) {
    if (b.t <= f.lastT) return;
    f.lastT = b.t;
    if (!f.cur) f.last = b.c;
    f.done.push(b);
    f.byT.set(b.t, b);
    f.unsaved.push(b);
    if (f.done.length > 6000) {
      const x = f.done.shift();
      f.byT.delete(x.t);
    }
    f.wait.push({ b, at: this.now() });
    this.drain();
  }

  /**
   * The closed minutes handed to the bots, in order. A coin's minute waits a moment for the same minute of its
   * correlated coin: the SMT bots compare the two, and read without it they missed a third of the trades their
   * test took. A long catch-up runs in short slices, so the app stays responsive.
   */
  drain() {
    if (this.draining || this.drainTimer || this.booting) return;
    this.draining = true;
    const until = performance.now() + 12;
    let left = 0;
    for (const f of this.feeds.values()) left += f.wait.length;
    const sliced = left > 240;
    try {
      for (let moved = true; moved; ) {
        moved = false;
        for (const f of this.feeds.values()) {
          if (!f.wait.length || !this.pairReady(f, f.wait[0])) continue;
          const { b } = f.wait.shift();
          moved = true;
          try {
            this.onMinute(f.coin, b);
          } catch (err) {
            this.log('warn', `Forge minute on ${f.coin} failed`, err);
          }
        }
        if (moved && sliced && performance.now() >= until) {
          this.drainTimer = setTimeout(() => {
            this.drainTimer = null;
            this.drain();
          }, 8);
          this.drainTimer.unref?.();
          return;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /** the correlated coin's minute has arrived, or is not coming */
  pairReady(f, { b, at }) {
    const p = this.feeds.get(pairOf(f.coin));
    if (!p || p === f || p.lastT >= b.t || (p.state !== 'open' && !(this.now() - (p.restAt ?? 0) < 2 * MIN))) return true;
    const old = this.exNow() - b.t > 4 * MIN;
    return this.now() - at >= (old ? MIN : PAIR_WAIT);
  }

  /**
   * The live minutes are built from the trade prints the feed delivers; a print missed (a reconnect, a
   * polled feed) leaves a minute with the wrong high or low, and a quiet stretch is filled flat. Every two
   * minutes the closed minutes are set to Hyperliquid's own candles, a coin at a time.
   */
  async reconcile() {
    if (this.reconciling || typeof this.ccxt?.ohlcv !== 'function') return;
    this.reconciling = true;
    try {
      for (const f of [...this.feeds.values()]) {
        if (!f.done.length) continue;
        let rows;
        try {
          rows = await this.ccxt.ohlcv('hyperliquid', hlSymbol(f.coin), '1m', 30);
        } catch {
          continue;
        }
        for (const r of rows ?? []) {
          const b = f.byT.get(r.time);
          if (!b || !(r.high > 0) || !(r.low > 0)) continue;
          b.o = r.open;
          b.h = r.high;
          b.l = r.low;
          b.c = r.close;
          b.v = r.volume ?? b.v;
        }
      }
    } finally {
      this.reconciling = false;
    }
  }

  /** a coin's stored minutes over [from, to) for a chart (the end of its file, kept a minute) */
  chartRows(coin, from, to) {
    const now = this.now();
    const need = Math.min(6200, Math.ceil((now - from) / MIN) + 30);
    const c = (this.chartCache ??= new Map());
    let e = c.get(coin);
    if (!e || now - e.at > MIN || e.need < need) {
      e = { at: now, need, rows: tailRows(barsFile(this.barsDir, coin), need) };
      c.set(coin, e);
    }
    const out = [];
    const R = e.rows;
    for (let i = 0; i < R.length; i += 6) {
      const t = R[i];
      if (t >= from && t < to) out.push({ t, o: R[i + 1], h: R[i + 2], l: R[i + 3], c: R[i + 4], v: R[i + 5] });
    }
    return out;
  }

  /** the minutes between `from` and `to` from Hyperliquid, then the ones held back behind them */
  async fillGap(f, from, to) {
    try {
      const rows = await this.ccxt.ohlcv('hyperliquid', hlSymbol(f.coin), '1m', Math.min(5000, Math.ceil((to - from) / MIN) + 5));
      if (this.feeds.get(f.coin) !== f) return;
      for (const r of rows ?? []) if (r.time > f.lastT && r.time < to && r.high >= r.low && r.close > 0) this.pushDone(f, { t: r.time, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume });
    } catch (err) {
      this.say(`${f.coin}: a gap in the live minutes could not be filled (${err?.message ?? err})`, 'warn');
    } finally {
      const held = f.hold ?? [];
      f.hold = null;
      for (const b of held) this.pushDone(f, b);
    }
  }

  flush(coin) {
    const f = this.feeds.get(coin);
    if (!f || !f.unsaved.length) return;
    const bars = f.unsaved.splice(0).map((b) => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }));
    try {
      const file = barsFile(this.barsDir, coin);
      const last = lastRowTime(file);
      if (bars[0].time > last) {
        const buf = Buffer.alloc(bars.length * 48);
        bars.forEach((b, k) => [b.time, b.open, b.high, b.low, b.close, b.volume].forEach((v, j) => buf.writeDoubleLE(v, k * 48 + j * 8)));
        appendFileSync(file, buf);
      } else mergeBars(this.barsDir, coin, bars);
    } catch (err) {
      this.log('warn', `Forge: ${coin} minutes could not be saved`, err);
    }
  }

  flushAll() {
    for (const coin of this.feeds.keys()) this.flush(coin);
  }

  // ----- history: the long download once, then topped up

  basketCoins() {
    const s = new Set();
    for (const st of this.cfg.styles ?? []) for (const c of this.cfg.basket[st] ?? []) {
      s.add(c);
      s.add(pairOf(c));
    }
    return [...s];
  }

  /** one block of history from the first source that has the coin (the one that answered last time first) */
  /**
   * A coin's minutes from the first exchange that has them (Binance spot first, as the edge finder did), Hyperliquid
   * only when none does: its big candle requests queue behind every live feed in the app's Hyperliquid budget.
   * An exchange that cannot be reached from this computer is skipped for a while, for every coin.
   */
  async fromHistory(coin, H, since, max, stopAt) {
    const key = ([id, sym]) => `${id} ${sym(coin)}`;
    const bad = (this.history.bad ??= new Map());
    const good = this.history.good;
    const rank = (src) => (key(src) === H.src ? 0 : src[0] === good ? 1 : 2);
    const order = HISTORY.map((src, i) => [src, i])
      .filter(([[id]]) => !(bad.get(id) > this.now()))
      .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1])
      .map(([src]) => src);
    let err = null;
    for (const src of [...order, ['hyperliquid', hlSymbol]]) {
      const [id, sym] = src;
      if (this.now() >= stopAt) break;
      try {
        const got = await this.ccxt.history(id, sym(coin), '1m', since, max, { stopAt });
        if (got.length) {
          H.src = key(src);
          if (id !== 'hyperliquid') this.history.good = id;
          return { got, err: null };
        }
      } catch (e) {
        const m = String(e?.message ?? e);
        err = `${id}: ${m}`;
        // the exchange itself is out of reach (blocked here, down, too slow): not asked again for 15 minutes
        if (!/not listed|does not have market|bad symbol/i.test(m)) bad.set(id, this.now() + 15 * MIN);
      }
    }
    return { got: [], err };
  }

  /** the newest minutes onto a coin's file; the feed catches up from them */
  saveBars(coin, H, bars) {
    const closed = bars.filter((b) => b.time + MIN <= this.now());
    if (!closed.length) return;
    const info = mergeBars(this.barsDir, coin, closed, this.cfg.days + 15);
    H.rows = info.rows;
    H.first = info.first;
    H.last = info.last;
    const f = this.feeds.get(coin);
    // a feed that fell behind catches up from the file's newest minutes
    if (f && info.last > f.lastT) for (const b of closed) if (b.time > f.lastT) this.pushDone(f, { t: b.time, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });
  }

  async topUp() {
    if (this.history.busy || this.cfg.on === false) return;
    this.history.busy = true;
    const pause = (ms) => new Promise((r) => setTimeout(r, this.history.pauseMs ?? ms));
    // a few coins at a time (each exchange keeps its own pace)
    const pool = async (list, fn, n = 3) => {
      const q = [...list];
      await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => {
        while (q.length && this.cfg.on !== false) await fn(q.shift());
      }));
    };
    try {
      const coins = this.basketCoins();
      // 1 · every coin's newest days (or the gap since the app last ran), several coins at once: the breeder starts on these
      await pool(coins, async (coin) => {
        const file = barsFile(this.barsDir, coin);
        const last = lastRowTime(file);
        const H = (this.history.coins[coin] ??= { state: 'waiting', rows: 0, error: null, at: 0 });
        if (!H.rows && last > 0) H.rows = Math.floor(statSync(file).size / 48);
        if (last > this.now() - 20 * MIN && H.at > this.now() - 6 * HOUR) return;
        H.state = 'loading';
        this.emit('changed', { what: 'history' });
        const since = last > 0 ? Math.max(last + MIN, this.now() - (this.cfg.days + 2) * DAY) : this.now() - FIRST_DAYS * DAY;
        const r = await this.fromHistory(coin, H, since, Math.ceil((this.now() - since) / MIN) + 10, this.now() + 5 * MIN);
        if (r.got.length) this.saveBars(coin, H, r.got);
        const ok = r.got.length > 0 || last > this.now() - 20 * MIN;
        H.state = ok ? 'ok' : 'error';
        H.error = ok ? null : r.err;
        H.at = this.now();
        this.emit('changed', { what: 'history' });
      });
      // 2 · the older history, one block per coin a round, every coin at once: the coins' spans grow together, so none
      // drops out of the basket for being shorter; each block ends where the file starts (a cut-off one leaves no hole)
      const want = this.now() - this.cfg.days * DAY;
      const stopAt = this.now() + 15 * MIN;
      const needs = (coin) => {
        const H = this.history.coins[coin];
        return H && !H.backDone && !(H.backAt > this.now() - HOUR) && firstRowTime(barsFile(this.barsDir, coin)) > want + 2 * HOUR;
      };
      for (let todo = coins.filter(needs); todo.length && this.now() < stopAt && this.cfg.on !== false; todo = todo.filter(needs)) {
        await pool(todo, async (coin) => {
          const file = barsFile(this.barsDir, coin);
          const H = this.history.coins[coin];
          const start = firstRowTime(file);
          const from = Math.max(want, start - BACK_BLOCK);
          H.state = 'loading';
          const r = await this.fromHistory(coin, H, from, Math.ceil((start - from) / MIN), stopAt);
          const block = r.got.filter((b) => b.time < start);
          if (!block.length || r.got.partial || block[block.length - 1].time < start - 30 * MIN) {
            // no exchange has older minutes of this coin (listed recently): stop asking; otherwise try again in an hour
            if (!block.length && !r.err) H.backDone = true;
            else H.backAt = this.now();
            H.backError = r.err;
          } else {
            this.saveBars(coin, H, block);
            if (!(firstRowTime(file) < start)) H.backAt = this.now();
            H.backError = null;
          }
          if (!(firstRowTime(file) > want + 2 * HOUR)) H.backDone = true;
          H.state = 'ok';
          this.emit('changed', { what: 'history' });
        });
        await pause(200);
      }
      // 3 · the months the exams read, behind everything else
      await pool(coins, (coin) => this.pastUp(coin, this.now() + 8 * MIN), 3);
    } finally {
      this.history.busy = false;
      this.history.at = this.now();
    }
  }

  /** a coin's exam months: what is missing up to the desk's own file, then further back, a block at a time */
  async pastUp(coin, stopAt) {
    const main = spanOf(barsFile(this.barsDir, coin));
    const H = this.history.coins[coin];
    if (!main.rows || !(H?.backDone || main.first <= this.now() - this.cfg.days * DAY + 2 * HOUR)) return;
    const file = barsFile(this.pastDir, coin);
    const want = this.now() - PAST_SPAN;
    const P = (this.history.past[coin] ??= { share: 0, done: false, again: 0 });
    const look = () => {
      const s = spanOf(file);
      const first = s.rows && s.last >= main.first - 30 * MIN ? s.first : main.first;
      // the whole span is wanted; the exam is happy with a little less
      P.share = Math.max(0, Math.min(1, (main.first - first) / Math.max(1, main.first - want)));
      return s;
    };
    let s = look();
    const get = async (from, to) => {
      const r = await this.fromHistory(coin, H, from, Math.ceil((to - from) / MIN), stopAt);
      const block = r.got.filter((b) => b.time >= from && b.time < to);
      if (!block.length || r.got.partial || block[block.length - 1].time < to - 30 * MIN) return { ok: false, none: !block.length && !r.err };
      addPast(this.pastDir, coin, block);
      return { ok: true };
    };
    // the days that left the desk's own file since
    if (s.rows && s.last < main.first - MIN) {
      if (!(await get(s.last + MIN, main.first)).ok) return void look();
      s = look();
    }
    while (this.cfg.on !== false && this.now() < stopAt && !P.done) {
      const to = s.rows ? s.first : main.first;
      if (to <= want + 2 * HOUR) break;
      const r = await get(Math.max(want, to - PAST_BLOCK), to);
      // no exchange has older minutes (listed since): not asked again until the app restarts
      if (r.none) P.done = true;
      if (!r.ok) break;
      s = look();
      this.emit('changed', { what: 'history' });
    }
  }

  // ----- every minute: re-tune, re-test, retire, confirm, the trial, the day

  minuteChores() {
    const now = this.now();
    // re-tune and re-test on the newest data, one bot at a time
    if (this.worker && this.waiting.size === 0) {
      const due = this.deployed.filter((d) => now - (d.retunedAt ?? 0) > RETUNE_MS && !this.held(d)).sort((a, b) => (a.retunedAt ?? 0) - (b.retunedAt ?? 0))[0];
      if (due) {
        due.retunedAt = now;
        this.ask('retune', due);
      } else {
        const rt = this.deployed.filter((d) => now - (d.retestedAt ?? 0) > RETUNE_MS).sort((a, b) => (a.retestedAt ?? 0) - (b.retestedAt ?? 0))[0];
        if (rt) {
          rt.retestedAt = now;
          this.ask('retest', rt);
        }
      }
    }
    this.examChores(now);
    this.finalChores(now);
    // the minutes each bot was really running here: the app's time off is not held against it
    for (const d of this.deployed) if (d.on !== false && d.coins.some((c) => this.feeds.get(c)?.state === 'open')) d.mins = (d.mins ?? 0) + 1;
    this.rotate(now);
    for (const d of [...this.deployed]) {
      const life = this.lifeOf(d);
      this.cycle(d, now);
      if (!this.deployed.includes(d)) continue;
      if (d.mode === 'paper') this.checkConfirmed(d, this.confirmLife(d, life));
      if (d.mode === 'live' && d.trial) this.checkTrial(d);
    }
    this.roster();
    this.maybeDaily();
    this.persistSoon();
  }

  /**
   * One final check at a time, for the bots whose optimisation passed and whose current settings were not
   * checked yet (confirmed and live bots first) — never in the first ten minutes after start-up, and never
   * while a re-tune is waiting.
   */
  finalChores(now = this.now()) {
    if (!this.worker || this.finalsOut.size || now - this.bootAt < 10 * 60_000) return;
    // a bot past its exam does not wait for the re-tests: its days on paper are running (the worker does those first)
    const busy = this.waiting.size > 0;
    const due = this.deployed
      .filter((d) => !busy || this.examOk(d))
      .filter((d) => this.examOk(d) || (!d.failedOpt && d.lastOpt && d.lastOpt.passes !== false && d.lastRetune?.passes !== false))
      .filter((d) => {
        const f = this.finalOf(d);
        // a check that stopped is asked again after an hour
        return f.state === 'none' || f.state === 'queued' || (f.state === 'error' && now - (f.at ?? 0) > HOUR);
      })
      .sort((a, b) => Number(b.mode === 'live') - Number(a.mode === 'live') || Number(!!b.confirmed) - Number(!!a.confirmed) || Number(this.examOk(b)) - Number(this.examOk(a)) || this.strength(b) - this.strength(a))[0];
    if (due) this.askFinal(due);
  }

  /** its settings are held: it passed its exam with them, and nothing asks for a change */
  held(d) {
    return this.examOk(d) && !d.reoptWhy && (d.retunedAt ?? 0) > 0;
  }

  applyRetune(id, res) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d || !res) return;
    d.lastRetune = { at: this.now(), changed: res.changed, before: res.before, after: res.after, passes: res.passes !== false };
    if (res.card) d.patternNow = res.card;
    const why = d.reoptWhy;
    d.reoptWhy = null;
    const own = d.pinned || d.mode === 'live';
    // making money on trades nobody chose: the desk neither drops it for what an old history says nor, on a
    // scheduled re-fit, swaps the settings that are proving themselves
    const life = this.lifeOf(d);
    const proving = (life.trades >= PROVING && life.sumR > 0) || this.examOk(d);
    const kept = own || proving;
    const frozen = !!res.changed && res.passes !== false && proving && !why;
    if (frozen) {
      res = { ...res, changed: false };
      d.lastRetune.changed = false;
    }
    this.logOpt(d, {
      kind: 'retune',
      why: why ?? 'scheduled re-fit (every 6 h)',
      outcome: res.passes === false ? (kept ? 'failed · kept' : 'failed · dropped') : res.changed ? 'passed · re-fitted' : 'passed · kept',
      passes: res.passes !== false,
      changed: !!res.changed,
      changes: res.changed ? changes(d.g, res.g) : '',
      before: res.before ?? null,
      after: res.after ?? null,
      stats: res.stats ?? res.best ?? null,
      held: res.held ?? null,
      curve: res.curve ?? [],
      window: res.window ?? null,
      report: res.report ?? null,
      ...(frozen ? { note: 'its settings stay while it proves itself on paper' } : {}),
    });
    if (res.passes === false) {
      const best = res.best ? ` (best after re-fitting the execution to its pattern's newest statistics: ${res.best.trades} trades, ${fmtR(res.best.avgR)} R a trade, profit factor ${fmt(res.best.pf)}, t ${fmt(res.best.t)})` : '';
      // pinned or live: never dropped by the desk — you decide; in profit on paper: it stays, and is re-fitted again
      if (kept) {
        d.failedOpt = { at: this.now(), why: `failed re-optimisation on the newest data${best}` };
        this.say(`${d.name} no longer passes re-fit${best} — kept (${d.mode === 'live' ? 'live' : d.pinned ? 'pinned' : 'in profit on paper'})`, 'warn');
        return;
      }
      if ([...this.live.pos.values()].some((p) => p.id === d.id && p.state !== 'done')) return;
      this.dropped[d.key] = this.now();
      this.undeploy(d.id, `dropped: it no longer passes parameter optimisation on the newest data${why ? ` (checked early: ${why})` : ''}${best}`);
      return;
    }
    d.failedOpt = null;
    // re-optimised because it was losing: now it must prove itself on paper
    if (d.cycle?.state === 'reopt') this.probation(d, why ?? d.cycle.why, res.changed ? 're-optimised' : 're-optimisation kept its settings');
    if (!res.changed) return;
    const old = d.g;
    const was = engineKey(old);
    // a live bot with a position open keeps its genes until it is flat
    if (d.mode === 'live' && [...this.live.pos.values()].some((p) => p.id === d.id)) return;
    this.holdSims(d);
    this.detach(d);
    d.g = res.g;
    d.key = this.keyOf(d.model, d.g);
    d.name = botName(d.model, d.g);
    d.params.push({ at: this.now(), g: res.g, why: `${why ? `${why}: ` : ''}execution re-fitted from the pattern's newest statistics: ${fmtR(res.before?.rec)} → ${fmtR(res.after?.rec)} R a trade on the last 3 weeks`, from: changes(old, res.g) });
    if (d.params.length > 20) d.params.splice(1, d.params.length - 20);
    d.settledAt = this.now();
    this.attachLater(d);
    this.syncFeeds();
    this.say(`${d.name} re-tuned on the newest data (${changes(old, res.g)})${was !== engineKey(res.g) ? ' — new structure' : ''}`);
  }

  /** the record confirmation judges: all of it — or, once long enough, the part since its latest lesson if that is the stronger */
  confirmLife(d, life = this.lifeOf(d)) {
    if (!d.lessonAt) return life;
    const tr = this.tradesSince(d, d.lessonAt);
    const s = rStats(tr);
    if (tr.length < (CONFIRM[d.style] ?? CONFIRM.scalp).trades || !(s.t > life.t)) return life;
    const up = tr.reduce((a, x) => a + Math.max(0, x.r), 0);
    const dn = tr.reduce((a, x) => a - Math.min(0, x.r), 0);
    return { ...life, trades: tr.length, wins: tr.filter((x) => x.r > 0).length, avgR: s.avgR, t: s.t, pf: dn > 0 ? up / dn : up > 0 ? Infinity : NaN, sumR: up - dn };
  }

  /** a bot's paper trades since `t` */
  tradesSince(d, t = 0) {
    return (this.records[d.id]?.trades ?? []).filter((x) => (x.t1 ?? x.t0) >= t && Number.isFinite(x.r));
  }

  /**
   * The cycle (CYCLE above): a losing bot reviews its losses and learns, or is re-optimised; then it is on
   * probation; still losing after that, it is dropped and the strongest bot waiting takes its slot.
   * Pinned bots and live bots are left to you (a live bot's own trial pauses it).
   */
  cycle(d, now = this.now()) {
    if (d.pinned || d.mode === 'live' || d.on === false) return;
    const c = d.cycle;
    if (c?.state === 'learning' || c?.state === 'reopt') {
      // the answer never came (the worker restarted): ask again after an hour
      if (now - c.at > HOUR) d.cycle = null;
      return;
    }
    if (c?.state === 'probation') {
      const tr = this.tradesSince(d, c.from);
      const s = rStats(tr);
      const days = Number.isFinite(c.mins) ? ((d.mins ?? 0) - c.mins) / 1440 : (now - c.from) / DAY;
      if (tr.length >= CYCLE.trades || (days >= CYCLE.days && tr.length >= 5)) {
        if (s.avgR < 0) return this.cull(d, `still losing after it ${c.how} (${tr.length} trades at ${fmtR(s.avgR)} R a trade since)`);
        d.cycle = { state: 'ok', from: now, passed: c.how };
        this.say(`${d.name} passed its probation after it ${c.how}: ${fmtR(s.avgR)} R a trade over ${tr.length} trades`);
      } else if (days >= CYCLE.days * 2) {
        // heading nowhere: hardly trading and not making anything
        if (!(s.avgR > 0)) return this.cull(d, `${tr.length} trades in ${Math.round(days)} days since it ${c.how}`);
      }
      return;
    }
    // losing since its last cycle (or since it went on paper)
    const tr = this.tradesSince(d, c?.from ?? 0);
    const s = rStats(tr);
    if (!isLosing(s)) return;
    const why = `its paper record is losing (${tr.length} trades at ${fmtR(s.avgR)} R a trade)`;
    const lesson = lessonFrom(tr, d);
    if (lesson && this.ask('learn', d, { lesson })) {
      d.cycle = { state: 'learning', at: now, why, lesson };
      d.lessonTried = now;
      this.say(`${d.name} is losing — reviewing its losses: ${lesson.words}`);
      return;
    }
    d.cycle = { state: 'reopt', at: now, why };
    d.retunedAt = 0;
    d.reoptWhy = why;
  }

  /** on paper with a fresh record to prove itself */
  probation(d, why, how) {
    d.cycle = { state: 'probation', from: this.now(), mins: d.mins ?? 0, why, how };
    this.save();
  }

  /** dropped for good from this cycle: its slot goes to the strongest bot waiting */
  cull(d, why) {
    if (!this.mayDrop(d)) return;
    this.benchBot(d, why, 'the strongest bot waiting');
    this.roster();
  }

  /** the worker's verdict on a lesson: taken if it held on history and the held-out data */
  applyLesson(id, lesson, res) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) return;
    const why = d.cycle?.why ?? '';
    const pick = (x) => (x ? { trades: x.trades, avgR: x.avgR, pf: x.pf, t: x.t } : null);
    this.logOpt(d, { kind: 'lesson', why: `${why}${lesson?.words ? ` → ${lesson.words}` : ''}`, outcome: res?.ok ? 'lesson taken · probation' : 'lesson refused · re-fit next', passes: !!res?.ok, changed: !!res?.ok, changes: res?.ok ? lesson.words : '', before: res ? { rec: res.before.ho.avgR, all: res.before.all.avgR } : null, after: res ? { rec: res.after.ho.avgR, all: res.after.all.avgR } : null, stats: pick(res?.after?.all), curve: [] });
    if (!res?.ok) {
      const ho = res ? ` (held-out ${fmtR(res.before.ho.avgR)} → ${fmtR(res.after.ho.avgR)} R a trade)` : '';
      this.say(`${d.name}: the lesson "${lesson?.words}" did not hold on history${ho} — re-optimising instead`);
      d.cycle = { state: 'reopt', at: this.now(), why };
      d.retunedAt = 0;
      d.reoptWhy = why;
      return;
    }
    this.holdSims(d);
    this.detach(d);
    d.g = res.g;
    d.lessonAt = this.now();
    if (res.dropCoin && d.coins.length > 1) d.coins = d.coins.filter((c) => c !== res.dropCoin);
    d.key = this.keyOf(d.model, d.g);
    d.lessons = [...(d.lessons ?? []), { at: this.now(), words: lesson.words, before: res.before, after: res.after }].slice(-10);
    d.params.push({ at: this.now(), g: d.g, why: `learned from its losses: ${lesson.words} — held-out ${fmtR(res.before.ho.avgR)} → ${fmtR(res.after.ho.avgR)} R a trade`, from: lessonWords(d.g.no) || lesson.words });
    if (d.params.length > 20) d.params.splice(1, d.params.length - 20);
    d.settledAt = this.now();
    this.attachLater(d);
    this.syncFeeds();
    this.probation(d, why, `learned (${lesson.words})`);
    this.say(`${d.name} learned from its losses: ${lesson.words} (held-out ${fmtR(res.before.ho.avgR)} → ${fmtR(res.after.ho.avgR)} R a trade)`);
  }

  applyRetest(id, m) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) return;
    d.stageNow = m.stage;
    d.reportNow = slimReport(m.report);
    d.retestedAt = this.now();
  }

  /** the gaps between a bot's paper record and confirmation (empty: confirmed) */
  gaps(d, life = this.confirmLife(d)) {
    const e = this.examOf(d);
    // the short way: its exam and final check on history, then four to seven days on paper that agree with them
    if (e?.state === 'passed') {
      const from = Math.max(this.records[d.id]?.from ?? d.at, d.settledAt ?? 0);
      const out = weekGaps(e, this.tradesSince(d, from), (this.now() - from) / DAY);
      const f = this.finalOf(d);
      if (f.state === 'failed') out.unshift(this.finalGap(d));
      else if (f.state !== 'passed') out.push(f.state === 'running' ? `final check ${f.done}/${f.of}` : 'final check queued');
      return out;
    }
    // the long way, for a bot whose exam could not say: a paper record that proves it alone
    const long = this.longGaps(d, life);
    if (!long.length || !this.worker) return long;
    if (e) return [e.state === 'failed' ? `failed its exam (${fmtR(e.avgR)} R a trade over ${e.trades}): a bot that passes takes its place` : `only ${e.trades} trades in its six months, too few to pass on`, ...long];
    const share = this.examShare();
    return [this.examReady() ? 'exam on six unseen months: queued' : `loading six months of history for its exam: ${Math.round(share * 100)}%`, `then ${WEEK.days} to ${WEEK.most} days on paper`];
  }

  /** a paper record that needs no exam (CONFIRM) */
  longGaps(d, life) {
    const out = [];
    const need = CONFIRM[d.style] ?? CONFIRM.scalp;
    const stage = Math.max(stageAt(d.stage), stageAt(d.stageNow ?? d.stage));
    if (stage < stageAt(CONFIRM.stage)) out.push(`its test reaches “${STAGE_WORD[STAGES[stage]]}” — confirmation needs “${STAGE_WORD[CONFIRM.stage]}”`);
    if (life.trades < need.trades) out.push(`${life.trades} of ${need.trades} paper trades`);
    const hours = (this.now() - (this.records[d.id]?.from ?? d.at)) / HOUR;
    if (hours < need.hours) out.push(`${Math.floor(hours / 24)} of ${need.hours / 24} days on paper`);
    if (life.trades >= 5) {
      if (!(life.pf >= CONFIRM.pf)) out.push(`profit factor ${fmt(life.pf)} (needs ${CONFIRM.pf})`);
      if (!(life.t >= needT(life.trades))) out.push(`t ${fmt(life.t)} (needs ${needT(life.trades)})`);
      const tested = d.report?.all?.avgR ?? NaN;
      if (Number.isFinite(tested) && !(life.avgR >= tested * CONFIRM.keep)) out.push(`paper ${fmtR(life.avgR)} R a trade, under half the tested ${fmtR(tested)}`);
    }
    if (d.failedOpt) out.push('failed its latest re-fit on history — tried again every 6 h');
    const settled = this.now() - (d.settledAt ?? d.at);
    if (settled < CONFIRM.settledMs) out.push(`parameters changed ${Math.round(settled / HOUR)} h ago — settling`);
    return out;
  }

  checkConfirmed(d, life) {
    const gaps = this.gaps(d, life);
    const was = !!d.confirmed;
    d.confirmed = gaps.length === 0;
    if (!d.confirmed || was || d.offeredAt) return;
    d.offeredAt = this.now();
    const token = randomBytes(6).toString('hex');
    this.offers[token] = { id: d.id, name: d.name, kind: 'ready', at: this.now() };
    this.say(`${d.name} is confirmed: its paper record on Hyperliquid matches its test — offered to you`);
    void Promise.resolve(this.onReady({ d, life, gate: this.cfg.gate, model: MODELS[d.model], source: SOURCES[d.model], words: describe(d.model, d.g).words, keyboard: this.keyboard(token, 'ready'), trialRisk: this.trialRisk() })).catch(() => undefined);
  }

  keyboard(token, kind) {
    const r = this.trialRisk();
    return [[{ text: kind === 'paused' ? `▶ Try live again ($${r} risk a trade)` : `⚡ Set live ($${r} risk a trade)`, callback_data: `fg:${token}:l` }], [{ text: '📄 Keep on paper', callback_data: `fg:${token}:k` }], [{ text: '🗑 Retire it', callback_data: `fg:${token}:x` }]];
  }

  trialRisk() {
    return Math.max(1, Math.round(this.cfg.gate.riskUsd * TRIAL.riskShare * 100) / 100);
  }

  /** the buttons on the phone */
  tap(data) {
    const m = /^fg:([0-9a-f]{12}):([lkx])$/.exec(String(data));
    if (!m) return null;
    const o = this.offers[m[1]];
    if (!o || this.now() - o.at > OFFER_TTL) return tapText('lapsed');
    if (o.done) return tapText('answered', { why: o.done });
    const d = this.deployed.find((x) => x.id === o.id);
    if (!d) {
      o.done = 'no longer on paper';
      return tapText('gone', { name: o.name });
    }
    let out;
    if (m[2] === 'l') {
      const gaps = o.kind === 'ready' ? this.gaps(d) : [];
      const fin = this.finalGap(d);
      if (fin && this.finalOf(d).state !== 'running' && this.finalOf(d).state !== 'failed') this.askFinal(d, true);
      if (gaps.length || fin) return tapText('notReady', { name: d.name, gaps: fin ? [...gaps, fin] : gaps });
      this.setMode(d.id, 'live');
      o.done = 'set live';
      out = tapText('live', { name: d.name, armed: this.armed, risk: this.trialRisk() });
    } else if (m[2] === 'x') {
      try {
        this.undeploy(d.id, 'retired from the phone');
      } catch (err) {
        return tapText('cannot', { name: d.name, why: String(err?.message ?? err) });
      }
      o.done = 'retired';
      out = tapText('retired', { name: d.name });
    } else {
      if (d.mode === 'live') this.setMode(d.id, 'paper');
      o.done = 'kept on paper';
      out = tapText('paper', { name: d.name });
    }
    this.say(`from the phone: ${o.name} — ${o.done}`);
    this.save();
    return out;
  }

  // ----- live

  setMode(id, mode) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not on paper');
    if (mode === 'live') {
      // the last check before live: a bot whose latest optimisation failed does not go live
      if (!this.examOk(d) && (d.failedOpt || d.lastRetune?.passes === false)) throw new Error(`${d.name} failed its latest optimisation — re-optimise it first`);
      // and its final check (permutation, noise, entry delay, jitter) must have passed for these settings
      const gap = this.finalGap(d);
      if (gap) {
        const f = this.finalOf(d);
        if (f.state !== 'running' && f.state !== 'failed') this.askFinal(d, true);
        throw new Error(`${d.name}: ${gap}`);
      }
      d.mode = 'live';
      d.armed = false;
      d.pinned = true;
      d.trial = { at: this.now(), live: [], paper: [], state: 'trial' };
      this.say(`${d.name} set live — trial at $${this.trialRisk()} risk a trade (arm it on the Live desk for real orders)`);
    } else {
      d.mode = 'paper';
      d.armed = false;
      d.trial = null;
      this.say(`${d.name} back on paper`);
    }
    this.save();
    this.emit('changed', { what: 'mode' });
  }

  /**
   * Arm or disarm the Forge. Arming arms every bot on the Live desk; disarming disarms them all (open
   * positions keep their stops and targets). A live bot sends real orders only while it is armed itself.
   */
  arm(on) {
    if (on && !this.secretOf()) throw new Error('connect a Hyperliquid API wallet first (Connect → Hyperliquid)');
    const live = this.deployed.filter((d) => d.mode === 'live');
    if (on && !live.length) throw new Error('nothing is live yet — set a bot live on the Optimisation desk first');
    this.armed = !!on;
    for (const d of live) d.armed = !!on;
    this.say(on ? `ARMED: ${live.length} live bot${live.length === 1 ? '' : 's'} now send real orders (within the gate)` : 'disarmed: no new live entries (open positions keep their stops and targets)');
    this.save();
    this.emit('changed', { what: 'arm' });
  }

  /** arm or disarm one live bot: only armed bots send real orders */
  armBot(id, on) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not on the desk');
    if (on) {
      if (d.mode !== 'live') throw new Error(`${d.name} is not live — set it live on the Optimisation desk first`);
      if (!this.secretOf()) throw new Error('connect a Hyperliquid API wallet first (Connect → Hyperliquid)');
      this.armed = true;
    }
    d.armed = !!on;
    if (!this.deployed.some((x) => x.mode === 'live' && x.armed)) this.armed = false;
    this.say(on ? `${d.name} ARMED: sends real orders (within the gate)` : `${d.name} disarmed: no new live entries (an open position keeps its stop and target)`);
    this.save();
    this.emit('changed', { what: 'arm' });
  }

  /** a few numbers for the daily health message */
  brief() {
    const live = this.deployed.filter((d) => d.mode === 'live');
    return { paper: this.deployed.length - live.length, live: live.length, armed: this.armed, armedBots: live.filter((d) => d.armed).length, open: this.live.open.length };
  }

  async kill() {
    this.armed = false;
    for (const d of this.deployed) d.armed = false;
    const n = await this.live.flattenAll();
    for (const d of this.deployed) if (d.mode === 'live') {
      d.mode = 'paper';
      d.trial = null;
    }
    this.say(`KILL SWITCH: disarmed, every live bot back on paper, ${n} live position${n === 1 ? '' : 's'} closed`, 'warn');
    this.save();
    this.emit('changed', { what: 'kill' });
    return n;
  }

  /** the coins the crowd is read for */
  crowdCoins() {
    return [...new Set(this.deployed.flatMap((d) => d.coins))];
  }

  /** what a bot may risk on a trade: your 1 R times the share its record has earned (a trial never above half) */
  riskFor(d) {
    const full = this.cfg.gate.riskUsd;
    const L = this.records[`${d.id}:live`]?.tot;
    const share = proofShare(this.lifeOf(d), L ? lifeOf(L) : null);
    return Math.max(1, Math.round(full * (d.trial?.state === 'trial' ? Math.min(TRIAL.riskShare, share) : share) * 100) / 100);
  }

  /** the dollars already at risk one way: longs on BTC, ETH and SOL are one bet three times */
  sideRisk(dir) {
    return this.live.open.filter((p) => p.dir === dir).reduce((a, p) => a + (p.riskUsd ?? 0), 0);
  }

  /** every check before a live entry */
  async liveEntry(d, coin, ord) {
    if (!this.armed || !d.armed || d.mode !== 'live') return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.liveDay.day !== day) this.liveDay = { day, lossUsd: 0, trades: 0, usd: 0 };
    const g = this.cfg.gate;
    const risk = this.riskFor(d);
    const why = this.othersHold(coin)
      ? `the swarm holds ${coin} live — the Forge keeps off it`
      : this.live.open.some((p) => p.id === d.id)
        ? 'it already has a live position: one at a time'
      : this.live.holds(coin)
        ? `a Forge position on ${coin} is already open`
        : this.live.open.length >= g.maxOpen
          ? `${g.maxOpen} live positions already open (the gate's limit)`
          : g.dayLossUsd > 0 && this.liveDay.lossUsd >= g.dayLossUsd
            ? `the day's live loss reached $${g.dayLossUsd} — no new entries until tomorrow`
            : g.sideR > 0 && this.sideRisk(ord.dir) + risk > g.sideR * g.riskUsd * 1.001
              ? `$${this.sideRisk(ord.dir).toFixed(2)} already at risk on ${ord.dir > 0 ? 'longs' : 'shorts'} (the gate allows ${g.sideR} R one way)`
              : null;
    if (why) {
      this.say(`${d.name} on ${coin}: not sent — ${why}`);
      return;
    }
    try {
      await this.live.enter(d, coin, ord, { riskUsd: risk, maxUsd: g.maxUsd, postOnly: g.postOnly !== false });
      this.liveFill(d.id, 'sent');
      this.say(`${d.name}: live ${ord.dir > 0 ? 'long' : 'short'} ${coin} sent (${ord.type === 'limit' ? 'resting at ' + ord.entry : 'at market'}, stop ${ord.stop}, target ${ord.target})`);
      this.save();
    } catch (err) {
      this.say(`${d.name} on ${coin}: live order refused (${err?.message ?? err})`, 'warn');
    }
  }

  costOf(id) {
    return ((this.records[`${id}:live`] ??= { trades: [], tot: null, curve: [], from: this.now() }).cost ??= { sent: 0, missed: 0, last: [] });
  }
  liveFill(id, what) {
    this.costOf(id)[what]++;
    this.persistSoon();
  }

  /** a finished live trade's real cost: a bot that pays clearly more than its test assumed goes back on paper */
  liveCost(x) {
    const C = this.costOf(x.id);
    C.last.push({ real: +x.real.toFixed(2), assumed: +x.assumed.toFixed(2), riskBps: +x.riskBps.toFixed(1), coin: x.coin });
    if (C.last.length > COSTGAP.keep) C.last.shift();
    const d = this.deployed.find((y) => y.id === x.id);
    const gap = costGap(C);
    if (d?.mode === 'live' && gap?.over) {
      this.pauseLive(d, `its live trades cost ${gap.real.toFixed(1)} bps against the ${gap.assumed.toFixed(1)} its test assumed`, { n: gap.n });
      // measured afresh if you set it live again
      C.last = [];
      this.emit('changed', { what: 'mode' });
    }
    this.persistSoon();
  }

  /** a live bot back on paper by its own record, with the buttons to put it back */
  pauseLive(d, why, { live = NaN, paper = NaN, n = 0 } = {}) {
    d.mode = 'paper';
    d.armed = false;
    if (!this.deployed.some((x) => x.mode === 'live' && x.armed)) this.armed = false;
    if (d.trial) d.trial.state = 'paused';
    const token = randomBytes(6).toString('hex');
    this.offers[token] = { id: d.id, name: d.name, kind: 'paused', at: this.now() };
    this.say(`${d.name}: live paused — ${why}`, 'warn');
    void Promise.resolve(this.onTrial({ kind: 'paused', d, why, live, paper, n, riskUsd: this.trialRisk(), keyboard: this.keyboard(token, 'paused') })).catch(() => undefined);
  }

  liveClosed(tr) {
    const d = this.deployed.find((x) => x.id === tr.id);
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.liveDay.day !== day) this.liveDay = { day, lossUsd: 0, trades: 0, usd: 0 };
    this.liveDay.trades++;
    this.liveDay.usd += tr.usd;
    if (tr.usd < 0) this.liveDay.lossUsd -= tr.usd;
    const rec = (this.records[`${tr.id}:live`] ??= { trades: [], tot: null, curve: [], from: this.now() });
    rec.trades.push(tr);
    if (rec.trades.length > TRADES_KEEP) rec.trades.shift();
    const T = (rec.tot ??= { n: 0, wins: 0, net: 0, r: 0, rss: 0, up: 0, dn: 0, usd: 0 });
    T.n++;
    if (tr.usd > 0) T.wins++;
    T.net += tr.net;
    T.r += tr.r;
    T.rss += tr.r * tr.r;
    T.usd += tr.usd;
    if (tr.r > 0) T.up += tr.r;
    else T.dn -= tr.r;
    if (d?.trial) d.trial.live.push(tr.r);
    this.onTrade(tr);
    this.say(`${tr.name}: live ${tr.coin} closed (${tr.why}) ${tr.usd >= 0 ? '+' : '−'}$${Math.abs(tr.usd).toFixed(2)}`);
    this.save();
  }

  /** the live trial: judged against its paper twin */
  checkTrial(d) {
    const t = d.trial;
    if (!t || t.state !== 'trial') return;
    const n = t.live.length;
    if (n < TRIAL.judge) return;
    const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
    const live = avg(t.live);
    const paper = avg(t.paper.slice(-Math.max(n, 10)));
    const sum = t.live.reduce((a, b) => a + b, 0);
    let why = null;
    if (sum <= TRIAL.lossR) why = `live lost ${sum.toFixed(1)} R over ${n} trades`;
    else if (Number.isFinite(paper) && live < paper - TRIAL.worseR) why = `live ${live.toFixed(2)} R a trade against its paper twin's ${paper.toFixed(2)}`;
    if (why) {
      this.pauseLive(d, why, { live, paper, n });
    } else if (n >= TRIAL.graduate && sum > 0) {
      t.state = 'full';
      this.say(`${d.name}: live trial passed — $${this.riskFor(d)} risk a trade now, up to $${this.cfg.gate.riskUsd} as its record grows`);
      void Promise.resolve(this.onTrial({ kind: 'graduated', d, live, paper, n, riskUsd: this.cfg.gate.riskUsd })).catch(() => undefined);
    }
  }

  maybeDaily() {
    if (!this.cfg.daily) return;
    const now = new Date(this.now());
    const key = now.toISOString().slice(0, 10);
    if (now.getHours() !== this.cfg.dailyHour || this.dailySent === key) return;
    this.dailySent = key;
    const since = this.now() - DAY;
    const rows = this.deployed.map((d) => {
      const day = (this.records[d.id]?.trades ?? []).filter((x) => x.t1 >= since);
      const lrec = this.records[`${d.id}:live`];
      const lday = (lrec?.trades ?? []).filter((x) => x.t1 >= since);
      const live = lrec?.tot ? { r: lrec.tot.r, usd: lrec.tot.usd ?? 0, dayR: lday.reduce((a, x) => a + x.r, 0), dayUsd: lday.reduce((a, x) => a + (x.usd ?? 0), 0), dayN: lday.length } : null;
      return { d, life: this.lifeOf(d), day: statsOf(day), confirmed: !!d.confirmed, live };
    });
    void Promise.resolve(this.onDaily({ rows, live: this.liveDay, stats: this.stats, armed: this.armed, riskUsd: this.cfg.gate.riskUsd })).catch(() => undefined);
  }

  // ----- settings

  setCfg(patch = {}) {
    const next = { ...this.cfg };
    for (const k of ['on', 'breed', 'autoPaper', 'daily']) if (typeof patch[k] === 'boolean') next[k] = patch[k];
    if (['gentle', 'balanced', 'full'].includes(patch.pace)) next.pace = patch.pace;
    if (Number.isFinite(patch.dailyHour)) next.dailyHour = Math.max(0, Math.min(23, Math.round(patch.dailyHour)));
    if (Number.isFinite(patch.paperN)) next.paperN = Math.max(1, Math.min(96, Math.round(patch.paperN)));
    if (Number.isFinite(patch.chartsN)) next.chartsN = Math.max(1, Math.min(48, Math.round(patch.chartsN)));
    if (Number.isFinite(patch.perModel)) next.perModel = Math.max(1, Math.min(96, Math.round(patch.perModel)));
    if (Array.isArray(patch.styles)) next.styles = patch.styles.filter((s) => s === 'scalp' || s === 'intraday');
    if (patch.basket) {
      next.basket = { ...next.basket };
      for (const st of ['scalp', 'intraday']) if (Array.isArray(patch.basket[st])) next.basket[st] = [...new Set(patch.basket[st].map((c) => String(c).toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean))].slice(0, 10);
    }
    if (patch.gate) {
      const g = { ...next.gate };
      const num = (k, lo, hi) => {
        if (Number.isFinite(patch.gate[k])) g[k] = Math.max(lo, Math.min(hi, patch.gate[k]));
      };
      num('riskUsd', 1, 1000);
      num('maxUsd', 11, 100_000);
      num('maxOpen', 1, 12);
      num('dayLossUsd', 0, 100_000);
      num('sideR', 0, 20);
      if (typeof patch.gate.postOnly === 'boolean') g.postOnly = patch.gate.postOnly;
      next.gate = g;
    }
    const breedChanged = next.breed !== this.cfg.breed || next.on !== this.cfg.on;
    this.cfg = next;
    if (breedChanged) {
      if (this.cfg.breed && this.cfg.on !== false) this.startBreeder();
      else this.stopBreeder();
    } else this.worker?.postMessage({ type: 'config', cfg: this.workerCfg() });
    if (this.cfg.on !== false) {
      if (!this.started) this.start();
      void this.topUp().catch(() => undefined);
    }
    this.save();
    this.emit('changed', { what: 'cfg' });
    return this.cfg;
  }

  pin(id, on) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not on paper');
    d.pinned = !!on;
    this.save();
  }

  toggle(id, on) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not on paper');
    d.on = !!on;
    this.save();
    this.emit('changed', { what: 'toggle' });
  }

  deployCand(id) {
    const c = this.cands.find((x) => x.id === id);
    if (!c) throw new Error('not found');
    if (this.deployed.length >= this.cfg.paperN + 12) throw new Error('the paper desk is full — retire one first');
    const d = this.deploy(c, 'you');
    d.pinned = true;
    return d;
  }

  persistSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 15_000);
    this.saveTimer.unref?.();
  }

  // ----- what the windows show

  /**
   * A bot's chart on one coin: its candles, its trades, its position, its equity in R. With `tf` (minutes:
   * 1, 5, 15, 30, 60…) the last CHART_BARS candles of that timeframe on the clock's boundaries, as any
   * exchange draws them (the live minutes, and the stored ones before the app started); without it, the
   * window of `minutes` in about 90 candles.
   */
  chart(id, minutes = 240, coin = null, tf = 0) {
    const d = this.deployed.find((x) => x.id === id);
    if (!d) throw new Error('not on paper');
    const clock = this.exNow();
    const tfMin = CHART_TFS.includes(tf) ? tf : 0;
    const barMs = tfMin ? tfMin * MIN : Math.max(MIN, Math.ceil((Math.max(5, Math.min(2880, minutes)) * MIN) / 90 / MIN) * MIN);
    const cur0 = Math.floor(clock / barMs) * barMs;
    const from = tfMin ? cur0 - (CHART_BARS - 1) * barMs : clock - Math.max(5, Math.min(2880, minutes)) * MIN;
    // the right edge: the end of the forming candle (a timeframe), else now
    const now = tfMin ? cur0 + barMs : clock;
    const r = this.run.get(id);
    // the coin with a position, else the newest trade's, else the first
    const open = r ? [...r.sims.entries()].find(([, s]) => s.state !== 'flat') : null;
    const rec = this.records[id];
    const c = coin ?? open?.[0] ?? rec?.trades?.[rec.trades.length - 1]?.coin ?? d.coins[0];
    const f = this.feeds.get(c);
    const m1 = (f?.done ?? []).filter((b) => b.t >= from);
    // (minutes waiting behind a gap being filled are on the chart already)
    for (const b of f?.hold ?? []) if (b.t >= from) m1.push(b);
    if (f?.cur) m1.push(f.cur);
    // before the live minutes: the stored ones
    const firstLive = m1.length ? m1[0].t : clock;
    if (firstLive > from + MIN) m1.unshift(...this.chartRows(c, from, firstLive));
    const bars = [];
    for (const b of m1) {
      if (!(b.h > 0) || !(b.l > 0)) continue;
      const k = Math.floor(b.t / barMs) * barMs;
      const last = bars[bars.length - 1];
      if (last && last[0] === k) {
        if (b.h > last[2]) last[2] = b.h;
        if (b.l < last[3]) last[3] = b.l;
        last[4] = b.c;
      } else if (!last || k > last[0]) bars.push([k, b.o, b.h, b.l, b.c]);
    }
    // the forming candle opens on time and follows the price, trade or no trade
    const px = this.priceNow(f);
    if (tfMin && px > 0 && bars.length) {
      let last = bars[bars.length - 1];
      if (last[0] < cur0) bars.push((last = [cur0, last[4], last[4], last[4], last[4]]));
      last[4] = px;
      if (px > last[2]) last[2] = px;
      if (px < last[3]) last[3] = px;
    }
    const sim = r?.sims.get(c);
    const P = sim?.pos;
    // a real position on the exchange is shown as it is there: its own entry, stop and run, not its paper twin's
    const L = this.live.pos?.get(c);
    const real = L && L.id === id && (L.state === 'open' || L.state === 'protecting') && L.entryPx > 0 ? L : null;
    const pos = real ? { dir: real.dir, entry: real.entryPx, at: real.at, maker: !!real.maker, stop: real.stop, stop0: real.stop0, target: real.target, locked: !!real.locked, peak: real.peak ?? 0, gauge: this.gaugeView(c, real.dir), live: true, riskUsd: real.riskUsd } : P ? { dir: P.dir, entry: P.entry, at: P.at, maker: !!P.maker, stop: P.stop, stop0: P.stop0, target: P.target, locked: !!P.locked, peak: P.peak ?? 0, gauge: this.gaugeView(c, P.dir) } : null;
    const rest = sim?.order ? [{ dir: sim.order.dir, px: sim.order.entry }] : [];
    const rrOf = (x) => (x.stop !== undefined && x.target !== undefined && Math.abs(x.entry - x.stop) > 0 ? Math.abs(x.target - x.entry) / Math.abs(x.entry - x.stop) : null);
    const trades = (rec?.trades ?? []).filter((x) => x.coin === c && x.t1 >= from).map((x) => ({ t0: x.t0, t1: x.t1, dir: x.dir, entry: x.entry, exit: x.exit, net: x.net, r: x.r, why: x.why, rr: rrOf(x), peak: x.peak }));
    const life = this.lifeOf(d);
    // the R:R its trades were planned at, and how much of their best run the winners kept
    const recent = (rec?.trades ?? []).slice(-200);
    const rrs = recent.map(rrOf).filter((v) => v !== null && Number.isFinite(v));
    const avgRR = rrs.length ? rrs.reduce((a, b) => a + b, 0) / rrs.length : null;
    return {
      id,
      coin: c,
      coins: d.coins,
      from,
      now,
      source: 'minute',
      bars,
      barMs,
      feed: f ? { state: f.state, error: f.error } : { state: 'off', error: null },
      ...(tfMin ? { left: now - clock } : {}),
      tickAge: f?.tickAt || f?.midAt ? this.now() - Math.max(f.tickAt ?? 0, f.midAt ?? 0) : null,
      prices: m1.map((b) => [b.t + MIN, b.c]),
      trades,
      pos,
      rest,
      curve: rec?.curve ?? [],
      life: { trades: life.trades, wins: life.wins, losses: life.losses, winRate: life.winRate, netBps: life.netBps, avgNet: life.avgNet, pf: life.pf, t: life.t, perDay: life.perDay, days: life.days, sumR: life.sumR, avgR: life.avgR, avgRR },
      tf: tfMin,
      botTf: d.g?.tf ?? null,
      orderUsd: 0,
      unit: 'R',
      riskUsd: this.cfg.gate.riskUsd,
    };
  }

  /** the trend beside a position, as its manager sees it: with it, weakening, or gone, and the signs against it */
  gaugeView(coin, dir) {
    const t = this.feeds.get(coin)?.lastT;
    const g = t > 0 ? this.gaugeAt(coin, t) : null;
    if (!g) return null;
    const m = dir > 0 ? g.L : g.S;
    return { trend: (m & GONE) === GONE ? 'gone' : m ? 'weak' : 'with', signs: signNames(m) };
  }

  /** where an open position stands: its R now and whether its profit is locked (the real one's, when there is one) */
  runOf(id, coin, P) {
    const L = this.live.pos?.get(coin);
    const real = L && L.id === id && L.state === 'open' && L.entryPx > 0;
    const px = this.feeds.get(coin)?.last;
    const [entry, stop0, dir, locked] = real ? [L.entryPx, L.stop0, L.dir, L.locked] : [P.entry, P.stop0, P.dir, P.locked];
    const risk = Math.abs(entry - stop0);
    return { r: px > 0 && risk > 0 ? +(((px - entry) * dir) / risk).toFixed(2) : null, locked: !!locked };
  }

  /** everything the Forge window shows */
  view() {
    const now = this.now();
    const deployed = this.deployed.map((d) => {
      const life = this.lifeOf(d);
      const lrec = this.records[`${d.id}:live`];
      const r = this.run.get(d.id);
      const openOn = r ? [...r.sims.entries()].filter(([, s]) => s.state === 'in').map(([c, s]) => ({ coin: c, dir: s.pos.dir, ...this.runOf(d.id, c, s.pos) })) : [];
      const resting = r ? [...r.sims.entries()].filter(([, s]) => s.state === 'pending').map(([c]) => c) : [];
      return {
        id: d.id,
        name: d.name,
        model: d.model,
        modelName: MODELS[d.model]?.title ?? d.model,
        style: d.style,
        coins: d.coins,
        tf: d.g?.tf ?? null,
        words: [describe(d.model, d.g).words, lessonWords(d.g.cut), lessonWords(d.g.no)].filter(Boolean).join(' · '),
        source: SOURCES[d.model] ?? '',
        stage: d.stage,
        stageNow: d.stageNow ?? null,
        test: d.report ?? null,
        testNow: d.reportNow ?? null,
        pattern: withWhen(d.patternNow ?? d.reportNow?.pattern ?? d.report?.pattern ?? null, this.examOf(d)),
        exam: this.examView(d),
        at: d.at,
        by: d.by,
        mode: d.mode,
        on: d.on !== false,
        pinned: !!d.pinned,
        armed: !!d.armed,
        life,
        live: lrec?.tot ? { ...lifeOf(lrec.tot, lrec.from, now), usd: lrec.tot.usd ?? 0 } : null,
        trial: d.trial ? { state: d.trial.state, n: d.trial.live.length, at: d.trial.at } : null,
        riskUsd: this.riskFor(d),
        cost: lrec?.cost ? { ...(costGap(lrec.cost) ?? { n: 0, real: null, assumed: null }), sent: lrec.cost.sent, missed: lrec.cost.missed } : null,
        confirmed: !!d.confirmed,
        gaps: this.gaps(d, this.confirmLife(d, life)),
        cycle: d.cycle && d.cycle.state !== 'ok' ? { state: d.cycle.state, why: d.cycle.why ?? '', how: d.cycle.how ?? '', since: d.cycle.state === 'probation' ? this.tradesSince(d, d.cycle.from).length : 0, need: CYCLE.trades, avgR: d.cycle.state === 'probation' ? rStats(this.tradesSince(d, d.cycle.from)).avgR : null } : null,
        lessons: (d.lessons ?? []).map((x) => ({ at: x.at, words: x.words })),
        params: d.params.map((p) => ({ at: p.at, why: p.why, from: p.from ?? '' })),
        lastRetune: d.lastRetune ?? null,
        lastOpt: d.lastOpt ? { ...d.lastOpt, curve: undefined, final: undefined, report: d.lastOpt.report ? { grade: d.lastOpt.report.grade, live: d.lastOpt.report.live } : null } : null,
        final: (({ result, ...f }) => ({ ...f, p: result?.p ?? null, why: result?.why ?? f.why ?? '' }))(this.finalOf(d)),
        failedOpt: d.failedOpt ?? null,
        openOn,
        resting,
        score: this.strength(d),
        g: d.g,
      };
    });
    const liveOpen = this.live.open.map((p) => ({ id: p.id, name: p.name, coin: p.coin, dir: p.dir, state: p.state, entry: p.entryPx, stop: p.stop, target: p.target, size: p.filled || p.size, riskUsd: p.riskUsd, at: p.at, error: p.lastError ?? null, peak: p.peak ?? 0, gauge: p.state === 'open' ? this.gaugeView(p.coin, p.dir) : null }));
    return {
      cfg: this.cfg,
      armed: this.armed,
      hasKey: !!this.secretOf(),
      deployed: deployed.sort((a, b) => b.score - a.score),
      cands: this.cands.slice(0, 120).map((c) => ({ id: c.id, name: c.name, model: c.model, modelName: MODELS[c.model]?.title ?? c.model, style: c.style, stage: c.stage, test: c.report, found: c.found, words: describe(c.model, c.g).words, score: c.score, onPaper: this.deployed.some((d) => d.key === c.key), dropped: this.bench[patternKey(c.model, c.g)] ? this.bench[patternKey(c.model, c.g)].until - BENCH_MS : this.dropped[c.key] && !(c.at > this.dropped[c.key]) ? this.dropped[c.key] : null, coins: c.coins })),
      breeder: { on: !!this.worker, note: this.workerNote, pace: this.workerPace ?? this.cfg.pace, paused: this.pausedBy ?? null, heap: this.workerHeap, stats: this.stats, islands: this.summary },
      feeds: Object.fromEntries([...this.feeds.entries()].map(([c, f]) => [c, { state: f.state, error: f.error, last: f.last, lastT: f.lastT }])),
      history: { busy: this.history.busy, coins: this.history.coins, exam: this.examShare() },
      news: this.calendar.status(this.now()),
      crowd: this.crowd.status(),
      live: { open: liveOpen, day: this.liveDay },
      notes: this.notes.slice(-30),
      stages: STAGES.map((s) => ({ id: s, word: STAGE_WORD[s] })),
      models: MODEL_IDS.map((m) => ({ id: m, name: MODELS[m].name, title: MODELS[m].title, school: MODELS[m].school, source: SOURCES[m] })),
      confirm: CONFIRM,
      minTrades: MIN_TRADES,
      opt: this.optView(now),
    };
  }

  /** the steps of a bot's proof, for its card */
  examView(d) {
    const e = this.examOf(d);
    const from = Math.max(this.records[d.id]?.from ?? d.at, d.settledAt ?? 0);
    return {
      state: e?.state ?? 'none',
      share: this.examShare(),
      ready: this.examReady(),
      ...(e ? { trades: e.trades, avgR: e.avgR, winRate: e.winRate, pf: e.pf, up: e.up, of: e.of, one: e.one, mistakes: e.mistakes, n: e.n, at: e.at } : {}),
      days: Math.min(WEEK.most, Math.max(0, (this.now() - from) / DAY)),
      paper: this.tradesSince(d, from).length,
      need: { days: WEEK.days, most: WEEK.most, trades: WEEK.trades },
    };
  }

  /** the Optimisation desk: what is being optimised, what is in line, what came out, and the bots ready for your decision */
  optView(now = this.now()) {
    const day = now - 24 * HOUR;
    const recent = this.optLog.filter((e) => e.at >= day);
    const ready = this.deployed
      .filter((d) => d.mode !== 'live' && (d.lastOpt ? d.lastOpt.passes !== false : !d.failedOpt))
      .map((d) => {
        const life = this.lifeOf(d);
        const rec = this.records[d.id];
        return {
          id: d.id,
          name: d.name,
          model: d.model,
          style: d.style,
          coins: d.coins,
          words: [describe(d.model, d.g).words, lessonWords(d.g.cut), lessonWords(d.g.no)].filter(Boolean).join(' · '),
          confirmed: !!d.confirmed,
          gaps: this.gaps(d, this.confirmLife(d, life)),
          pinned: !!d.pinned,
          test: d.reportNow ?? d.report ?? null,
          stage: d.stageNow ?? d.stage,
          opt: d.lastOpt ?? null,
          final: this.finalOf(d),
          paper: { ...life, curve: (rec?.curve ?? []).slice(-200) },
          params: d.params.slice(-6).map((p) => ({ at: p.at, why: p.why, from: p.from ?? '' })),
          cycle: d.cycle?.state ?? 'ok',
          score: this.strength(d),
        };
      })
      .sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || b.score - a.score);
    const job = this.job ? { id: this.job.id, name: this.job.name, type: this.job.type, why: this.job.why, at: this.job.at, step: this.job.step, steps: this.job.steps } : null;
    return {
      job,
      queue: this.optQueue().slice(0, 40),
      // the log carries the verdict and the walk-forward; the full test sheets stay on the bots' cards
      log: this.optLog.map((e) => ({ ...e, curve: undefined, final: undefined, report: e.report ? { ...e.report, champion: undefined, challenger: undefined } : null })),
      ready,
      riskUsd: this.cfg.gate.riskUsd,
      day: { runs: recent.length, passed: recent.filter((e) => e.passes).length, changed: recent.filter((e) => e.changed).length, failed: recent.filter((e) => e.passes === false && e.kind === 'retune').length, dropped: recent.filter((e) => e.outcome === 'failed · dropped').length },
      worker: !!this.worker,
      paused: this.pausedBy ?? null,
      live: this.deployed.filter((d) => d.mode === 'live').length,
    };
  }
}

const fmt = (x) => (x === Infinity ? '∞' : Number.isFinite(x) ? x.toFixed(2) : '—');

/** R per trade over a list of trades: { n, avgR, t } */
export function rStats(tr) {
  const n = tr.length;
  if (!n) return { n: 0, avgR: NaN, t: NaN };
  const avg = tr.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(tr.reduce((a, x) => a + (x.r - avg) ** 2, 0) / Math.max(1, n - 1));
  return { n, avgR: avg, t: sd > 0 ? (avg / sd) * Math.sqrt(n) : avg > 0 ? Infinity : avg < 0 ? -Infinity : 0 };
}

/** a record poor enough to act on */
const isLosing = (s) => s.n >= LOSING.trades && s.avgR < LOSING.avgR && s.t < LOSING.t;

const SESS_WORD = { asia: 'Asia', london: 'London', ny: 'New York', late: 'the late session' };
/**
 * Where a bot's losses cluster: the direction, session or coin whose trades lose clearly more than the
 * rest — `{ no: { dir } | { sess: [k] } } | { dropCoin }` with its words — or null when they are spread out.
 */
export function lessonFrom(tr, d) {
  const slices = [];
  if (!d.g.no?.dir) for (const dir of [1, -1]) slices.push({ test: (x) => x.dir === dir, lesson: { no: { dir } }, words: dir > 0 ? 'stop taking longs' : 'stop taking shorts', what: dir > 0 ? 'its longs' : 'its shorts' });
  if ((d.g.no?.sess?.length ?? 0) < 2) for (const k of Object.keys(SESSIONS)) if (!d.g.no?.sess?.includes(k)) slices.push({ test: (x) => sessionOf(x.t0) === k, lesson: { no: { sess: [k] } }, words: `stop trading ${SESS_WORD[k]}`, what: `its ${SESS_WORD[k]} trades` });
  if ((d.coins?.length ?? 0) > 2) for (const c of d.coins) slices.push({ test: (x) => x.coin === c, lesson: { dropCoin: c }, words: `drop ${c}`, what: `its ${c} trades` });
  let best = null;
  for (const s of slices) {
    const inS = tr.filter(s.test);
    const rest = tr.filter((x) => !s.test(x));
    if (inS.length < Math.max(CYCLE.minSlice, tr.length * 0.15) || rest.length < 5) continue;
    const a = rStats(inS);
    const b = rStats(rest);
    if (!(a.avgR <= CYCLE.sliceR) || !(b.avgR - a.avgR >= CYCLE.gapR)) continue;
    const lost = -a.avgR * a.n;
    if (!best || lost > best.lost) best = { ...s.lesson, words: `${s.words} — ${s.what} lost ${fmtR(a.avgR)} R a trade over ${a.n}, the rest made ${fmtR(b.avgR)}`, lost };
  }
  if (!best) return null;
  const { lost: _l, ...out } = best;
  return out;
}
const fmtGene = (v) => (v && typeof v === 'object' ? JSON.stringify(v) : String(v));
const fmtR = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}` : '—');

/** what changed between two gene sets, in words */
const GENE_WORD = { lk: 'profit lock', lkAt: 'lock from R', mo: 'momentum exit (min)', be: 'breakeven at R', rr: 'R:R', minRR: 'min R:R', tgt: 'target', pad: 'stop pad', minStop: 'min stop', hold: 'max hold (min)', ttl: 'entry wait (min)', kz: 'killzone', bias: 'bias', news: 'news filter', wknd: 'weekends', wait: 'resting entry', wt: 'with the larger trend', mom: 'momentum signs', cut: 'left out' };
export function changes(a, b) {
  const out = [];
  for (const k of Object.keys(b)) if (JSON.stringify(a?.[k]) !== JSON.stringify(b[k])) out.push(`${GENE_WORD[k] ?? k} ${fmtGene(a?.[k])} → ${fmtGene(b[k])}`);
  return out.join(', ') || 'no change';
}

/** a gauntlet report small enough to keep */
/** a pattern's statistics with the record of the bot's own trades by session, day, side and coin, once it has one */
function withWhen(p, e) {
  if (!p || !e?.when?.length) return p;
  return { ...p, when: [...(p.when ?? []).filter((x) => x.kind === 'momentum' || x.kind === 'week'), ...e.when] };
}

export function slimReport(r) {
  if (!r) return null;
  const s = (x) => (x ? { trades: x.trades, avgR: x.avgR, winRate: x.winRate, pf: x.pf, t: x.t, perDay: x.perDay, maxDD: x.maxDD, sumR: x.sumR, holdMin: x.holdMin } : null);
  return { is: s(r.is), oos: s(r.oos), all: s(r.all), thirds: r.thirds, mcDD: r.mcDD, costs: r.costs, random: r.random, nudge: r.nudge, nudgeOf: r.nudgeOf, plateau: r.plateau, pattern: r.pattern ?? null, wf: r.wf, pbo: r.pbo, dsr: r.dsr, neighbours: r.neighbours };
}

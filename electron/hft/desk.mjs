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
import { TapeWriter, BOOK, LEAD, TRADE, listTapes, readM1 } from './tape.mjs';
import { TickState } from './state.mjs';
import { Runner, statsOf, HFT_COSTS } from './runner.mjs';
import { FAMILIES, describe } from './families.mjs';
import { RiskGate, GATE_DEFAULTS } from './riskGate.mjs';
import { HFT_MIN_PER_DAY, HFT_STAGES, stageRank } from './gauntlet.mjs';
import { hostSeries, biasLookup } from './bias.mjs';
import { PAPERS } from '../../src/lab/papers.ts';

const MIN = 60_000;
export const DESK_DEFAULTS = {
  /** the feeds, the recorder and the deployed strategies' paper trades */
  on: true,
  coins: ['BTC', 'ETH', 'SOL'],
  /** the market that moves first: 'binance' (its perpetuals) or 'off' */
  leader: 'binance',
  breed: true,
  pace: 'gentle',
  /** the breeder reads the newest this many days of tape */
  breedDays: 2,
  minPerDay: HFT_MIN_PER_DAY,
  costs: { ...HFT_COSTS },
  maxBytes: 2.5e9,
  keepDays: 21,
  gate: { ...GATE_DEFAULTS },
};

const hlSymbol = (coin) => `${coin}/USDC:USDC`;
const leadSymbol = (coin) => `${coin}/USDT:USDT`;
/** a deployed strategy's paper record counts as proven on the live feed at this many trades, in profit */
export const LIVE_PROVEN_TRADES = 40;

export class HftDesk {
  /**
   * @param o.ccxt   the exchange service (subscribe, unsubscribe, ohlcv, placeOrder)
   * @param o.dir    where the desk keeps its tape and its state
   * @param o.emit   (channel, payload) — to the windows
   * @param o.makeWorker () => Worker running hftWorker.mjs
   * @param o.swarmHolds (coin) => true when the swarm holds a live position on the coin (the desk keeps off it)
   * @param o.secretOf () => the exchange key the swarm trades with (the desk's default)
   */
  constructor({ ccxt, dir, emit = () => {}, log = () => {}, makeWorker = null, now = Date.now, swarmHolds = () => false, secretOf = () => '', onTrade = () => {} }) {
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
    if (!existsSync(this.tapeDir)) mkdirSync(this.tapeDir, { recursive: true });
    const saved = this.load();
    this.cfg = { ...DESK_DEFAULTS, ...(saved.cfg ?? {}), costs: { ...HFT_COSTS, ...(saved.cfg?.costs ?? {}) }, gate: { ...GATE_DEFAULTS, ...(saved.cfg?.gate ?? {}) } };
    this.deployed = saved.deployed ?? [];
    this.breed = saved.breed ?? {};
    this.records = saved.records ?? {};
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
    const body = JSON.stringify({ v: 1, cfg: this.cfg, deployed: this.deployed, breed: this.breed, records: this.records });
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
    const c = { coin, st: new TickState(), feed: 'connecting', leadFeed: this.cfg.leader === 'off' ? 'off' : 'connecting', top: null, lead: null, leadAt: 0, bar: null, m1: [], hosts: new Map(), lagMs: null, errors: null };
    this.coins.set(coin, c);
    // the 1-minute candles recorded so far, for the candle strategies the HFT strategies lean on
    try {
      const p = join(this.tapeDir, coin, 'm1.bin');
      if (existsSync(p)) c.m1 = readM1(readFileSync(p)).slice(-3000);
    } catch {
      /* none yet */
    }
    void this.backfill(c);
    this.ccxt.subscribe(`hft:${coin}`, 'hyperliquid', hlSymbol(coin), (m) => this.onFeed(c, m), { bookMs: 100, depth: 20, noStats: true });
    if (this.cfg.leader !== 'off') this.ccxt.subscribe(`hftL:${coin}`, this.cfg.leader, leadSymbol(coin), (m) => this.onLeadFeed(c, m), { topOnly: true });
  }

  dropCoin(coin) {
    this.ccxt.unsubscribe(`hft:${coin}`);
    this.ccxt.unsubscribe(`hftL:${coin}`);
    this.coins.delete(coin);
  }

  /** a day of 1-minute candles from the exchange when the tape has none (the candle strategies need their history) */
  async backfill(c) {
    try {
      if (c.m1.length && this.now() - c.m1[c.m1.length - 1].time < 30 * MIN) return;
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
    for (const r of this.runners.values()) if (r.coin === c.coin) r.gap(c.st, t);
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
      if (this.liveWaiting && r.state === 'flat') this.syncLive();
    }
  }

  closed(r, tr) {
    const d = this.deployed.find((x) => x.id === r.id);
    if (!d) return;
    const usd = (tr.net / 1e4) * this.cfg.gate.orderUsd;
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
        if (r.live && (r.state === 'in' || r.state === 'pendOut')) continue; // a live position is closed first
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
      }
      this.runners.set(d.id, r);
    }
    this.syncLive();
  }

  /** real orders: only for strategies you set to live, only while the desk is armed */
  syncLive() {
    // a strategy still in a position switches when it is next flat (stepCoin checks again)
    this.liveWaiting = false;
    for (const [id, r] of this.runners) {
      const d = this.deployed.find((x) => x.id === id);
      const want = this.armed && d?.mode === 'live' && liveCapable(d);
      if (want && !r.live) {
        if (r.state !== 'flat') this.liveWaiting = true; // a paper position finishes on paper first
        else r.live = this.liveExec();
      } else if (!want && r.live) {
        if (r.state === 'flat') r.live = null;
        else this.liveWaiting = true;
      }
    }
  }

  deploy(candId) {
    const cand = Object.values(this.breed).flatMap((b) => b.cands ?? []).find((x) => x.id === candId);
    if (!cand) throw new Error('that strategy is no longer in the breeder’s list');
    if (this.deployed.some((d) => d.id === candId)) throw new Error('already deployed');
    if (!this.feedCoins().includes(cand.coin)) throw new Error(`${cand.coin} is not one of the desk's coins`);
    this.deployed.push({ id: cand.id, fam: cand.fam, coin: cand.coin, p: cand.p, name: cand.name, rule: cand.rule, stage: cand.stage, test: cand.oos, mode: 'paper', on: true, at: this.now() });
    this.syncRunners();
    this.save();
    this.say(`deployed on paper: ${cand.name}`);
    return this.state();
  }

  undeploy(id) {
    const r = this.runners.get(id);
    if (r?.live && r.state !== 'flat') throw new Error('it holds a live position — set it to paper or use the kill switch first');
    this.deployed = this.deployed.filter((d) => d.id !== id);
    this.runners.delete(id);
    delete this.records[id];
    this.save();
    return this.state();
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
    if (mode === 'live' && !liveCapable(d)) throw new Error('resting-order strategies (maker entries, market making) trade on paper only for now: live orders here are taken at the price');
    d.mode = mode === 'live' ? 'live' : 'paper';
    this.syncLive();
    this.save();
    return this.state();
  }

  arm(on, secretId = '') {
    if (on) {
      const id = secretId || this.secretOf();
      if (!id) throw new Error('choose the exchange key first (the crypto swarm’s key is used when none is given)');
      if (this.gate.killed) throw new Error(`the kill switch is on (${this.gate.killed.why}) — reset it first`);
      this.secretId = id;
      this.armed = true;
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
      // (an entry still travelling is closed as soon as it reports its fill — see liveEnter)
      if (r.state === 'in' || r.state === 'pendOut') closing.push(this.flatten(r, 'kill'));
    }
    await Promise.allSettled(closing);
    for (const r of this.runners.values()) if (r.state === 'flat') r.live = null;
    this.save();
    return this.state();
  }

  resetKill() {
    this.gate.reset();
    this.say('kill switch reset (the desk stays disarmed until you arm it)');
    return this.state();
  }

  setConfig(patch = {}) {
    const was = { coins: this.feedCoins().join(), leader: this.cfg.leader, on: this.cfg.on, breed: this.cfg.breed };
    const next = { ...this.cfg };
    if (Array.isArray(patch.coins)) next.coins = [...new Set(patch.coins.map((c) => String(c).toUpperCase().trim()).filter((c) => /^[A-Z0-9]{2,12}$/.test(c)))].slice(0, 8);
    if (['binance', 'bybit', 'off'].includes(patch.leader)) next.leader = patch.leader;
    if (['gentle', 'balanced', 'full'].includes(patch.pace)) next.pace = patch.pace;
    for (const k of ['on', 'breed']) if (typeof patch[k] === 'boolean') next[k] = patch[k];
    if (Number.isFinite(patch.breedDays)) next.breedDays = Math.min(4, Math.max(1, Math.round(patch.breedDays)));
    if (Number.isFinite(patch.minPerDay)) next.minPerDay = Math.min(200, Math.max(1, patch.minPerDay));
    if (patch.costs) for (const [k, v] of Object.entries(patch.costs)) if (k in HFT_COSTS && Number.isFinite(Number(v)) && Number(v) >= 0) next.costs = { ...next.costs, [k]: Number(v) };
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
    if (this.running) {
      if (this.cfg.breed && !this.worker) this.startBreeder();
      else if (!this.cfg.breed && this.worker) this.stopBreeder();
      else this.worker?.postMessage({ type: 'config', cfg: this.workerCfg() });
    }
    this.save();
    return this.state();
  }

  // ----- the breeder -----
  workerCfg() {
    return { dir: this.tapeDir, coins: this.cfg.coins, pace: this.cfg.pace, breedDays: this.cfg.breedDays, costs: this.cfg.costs, minPerDay: this.cfg.minPerDay };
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

  exposure(coin) {
    let gross = 0;
    for (const [k, v] of Object.entries(this.livePos)) gross += Math.abs(v.usd ?? 0);
    return { coinUsd: this.livePos[coin]?.usd ?? 0, grossUsd: gross };
  }

  async liveEnter(r, dir, px, t) {
    const m = this.market(r.coin);
    const usd = this.cfg.gate.orderUsd;
    const limit = px * (1 + (dir * this.cfg.costs.bandBps) / 1e4);
    if (this.swarmHolds(r.coin)) {
      this.gate.blocked.position++;
      this.say(`${r.coin}: the crypto swarm holds a live position here — the desk keeps off it`, 'warn');
      return r.liveMissed(this.now());
    }
    const ok = this.gate.check({ coin: r.coin, side: dir > 0 ? 'buy' : 'sell', usd, price: limit, closing: false }, m, this.exposure(r.coin));
    if (!ok.ok) {
      this.say(`blocked by the ${ok.gate} gate: ${ok.why}`);
      return r.liveMissed(this.now());
    }
    try {
      const res = await this.ccxt.placeOrder(this.secretId, { symbol: hlSymbol(r.coin), side: dir > 0 ? 'buy' : 'sell', type: 'limit', tif: 'IOC', price: limit, sizeMode: 'base', size: usd / px, refPx: m.mid });
      this.gate.orderOk();
      const filled = Number(res?.filled ?? 0);
      if (!(filled > 0)) {
        r.liveMissed(this.now());
        if (!this.armed && r.state === 'flat') r.live = null;
        return;
      }
      const avg = Number(res.average ?? res.price ?? px);
      const p = (this.livePos[r.coin] ??= { qty: 0, usd: 0 });
      p.qty += dir * filled;
      p.usd = p.qty * avg;
      r.liveQty = filled;
      r.open(dir, avg, this.now(), false, null);
      this.say(`LIVE ${dir > 0 ? 'bought' : 'sold'} ${filled} ${r.coin} at ${avg} — ${r.id}`);
      // the kill switch was pressed while this order travelled: out again at once
      if (this.gate.killed) {
        r.state = 'pendOut';
        r.order = { why: 'kill', live: true, sent: this.now() };
        await this.flatten(r, 'kill');
      }
    } catch (err) {
      this.say(`live order refused: ${err?.message ?? err}`, 'warn');
      r.liveMissed(this.now());
      const k = this.gate.orderError();
      if (k) void this.kill(k.kill);
    }
  }

  async liveExit(r, why, t) {
    await this.flatten(r, why);
  }

  /** close a live strategy's position: a limit inside a wide band, then at the market if it is not all filled */
  async flatten(r, why) {
    const q = r.pos;
    const qty = r.liveQty ?? 0;
    if (!q || !(qty > 0)) {
      if (q) r.close(this.market(r.coin).mid || q.entry, this.now(), why, false);
      return;
    }
    const side = q.dir > 0 ? 'sell' : 'buy';
    const m = this.market(r.coin);
    let left = qty;
    let paid = 0;
    try {
      if (m.mid > 0) {
        const ref = q.dir > 0 ? m.bid : m.ask;
        const limit = ref * (1 - (q.dir * 3 * this.cfg.costs.bandBps) / 1e4);
        const g = this.gate.check({ coin: r.coin, side, usd: qty * ref, price: limit, closing: true }, m, this.exposure(r.coin));
        if (g.ok) {
          const res = await this.ccxt.placeOrder(this.secretId, { symbol: hlSymbol(r.coin), side, type: 'limit', tif: 'IOC', price: limit, sizeMode: 'base', size: qty, reduceOnly: true, refPx: m.mid });
          const f = Number(res?.filled ?? 0);
          paid += f * Number(res.average ?? res.price ?? ref);
          left -= f;
        }
      }
      if (left > qty * 1e-6) {
        const res = await this.ccxt.placeOrder(this.secretId, { symbol: hlSymbol(r.coin), side, type: 'market', sizeMode: 'base', size: left, reduceOnly: true });
        const f = Number(res?.filled ?? left);
        paid += f * Number(res.average ?? res.price ?? m.mid);
        left -= f;
      }
    } catch (err) {
      this.say(`could not close the live ${r.coin} position of ${r.id} (${err?.message ?? err}) — check the exchange`, 'error');
      const k = this.gate.orderError();
      if (k && why !== 'kill') void this.kill(k.kill);
      // the runner keeps the position; the next tick tries again
      r.state = 'in';
      r.order = null;
      return;
    }
    const done = qty - Math.max(0, left);
    const avg = done > 0 ? paid / done : m.mid;
    const p = (this.livePos[r.coin] ??= { qty: 0, usd: 0 });
    p.qty -= q.dir * done;
    p.usd = p.qty * avg;
    r.liveQty = 0;
    const tr = r.close(avg, this.now(), why, false);
    const usd = (tr.net / 1e4) * qty * q.entry;
    this.say(`LIVE closed ${r.coin} (${why}): ${tr.net.toFixed(2)} bps net, $${usd.toFixed(2)} — ${r.id}`);
    this.closed(r, tr);
    const k = this.gate.result(usd);
    if (k) void this.kill(k.kill);
    if (!this.armed && r.state === 'flat') r.live = null;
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
      const proven = (tot?.n ?? 0) >= LIVE_PROVEN_TRADES && live.avgNet > 0 && live.t >= 1;
      return { ...d, rule: d.rule ?? describe(d.fam, d.p), liveCapable: liveCapable(d), state: r?.state ?? 'off', live: r ? !!r.live : false, tot, stats: live, proven, recent: trades.slice(-12).reverse(), lastSignal: r?.lastSignal ?? null };
    });
    return {
      on: this.cfg.on,
      running: this.running,
      cfg: this.cfg,
      armed: this.armed,
      coins,
      tapeBytes: Object.values(tapes).flat().reduce((a, d) => a + d.bytes, 0),
      tapeError: this.writer.failed,
      breeder: { on: !!this.worker, note: this.breedNote, perCoin: Object.fromEntries(Object.entries(this.breed).map(([k, v]) => [k, { tried: v.tried ?? 0, hours: v.hours ?? 0, at: v.at ?? 0 }])), cands },
      deployed,
      gate: this.gate.status(),
      livePos: this.livePos,
      notes: this.notes.slice(-30).reverse(),
      stages: HFT_STAGES,
      families: Object.fromEntries(Object.entries(FAMILIES).map(([k, f]) => [k, { name: f.name, short: f.short, plain: f.plain, papers: f.papers.map((p) => PAPERS[p]?.cite ?? p) }])),
      provenTrades: LIVE_PROVEN_TRADES,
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

/** live orders here are taken at the price: resting-order strategies stay on paper */
export const liveCapable = (d) => !FAMILIES[d.fam]?.mm && !d.p?.maker;

import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { fromBot, fromSwarm, splitSymbol, TradeJournal } from './journal.mjs';
import { costsForTests, legBps, measureCosts, MIN_COST_TRADES } from './costs.mjs';
import { drawdownR, healthOf, strategyHealth, worsened } from './health.mjs';
import { rateOn, ratesFromChart, taxCsv, taxYearOf, taxYearRange } from './tax.mjs';
import { backText, clearedText, dailyText, problemsOf, weeklyText } from './reports.mjs';
import { Care, localDay } from './care.mjs';
import { Probation } from './probation.mjs';
import { Retuner } from './retune.mjs';
import { Remote } from './remote.mjs';
import { markRestart, markRunning, markStopped, tidyErrors, crashText, wakeText } from './crash.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectBackup, openBackup, passwordProblem, peekBackup, restoreBackup, sealBackup } from './backup.mjs';

const DAY = 86_400_000;
const memDb = () => {
  const m = new Map();
  return { get: (k) => m.get(k), set: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))) };
};
const swarmPos = (o = {}) => ({ id: 'p1', mode: 'paper', coin: 'BTC', symbol: 'BTC/USDC:USDC', agent: 'auction', side: 'buy', setup: 'Value area low', why: 'auction rejected lower prices', entry: 100, exit: 102, qty: 1, fees: 0.1, pnl: 1.9, r: 0.95, riskUsd: 2, openedAt: 1_000, closedAt: 2_000, reason: 'target', votes: [{ bot: 'tape', stance: 'for', why: 'flow with it' }], summary: 'TRADE', odds: { pWin: 0.6, expR: 0.3 }, mgmt: [{ text: 'stop to break-even' }], ...o });

describe('trade journal', () => {
  it('keeps swarm, Lab, bot and lane trades in one table, with notes that survive updates', () => {
    const j = new TradeJournal(new DatabaseSync(':memory:'));
    j.record(fromSwarm(swarmPos()));
    j.record(fromSwarm(swarmPos({ id: 'p2', labId: 'L1', mode: 'live', closedAt: 3_000 }), { labName: 'Ride the trend', venue: 'hyperliquid' }));
    j.record(fromBot({ side: 'sell', setup: 'fade', entry: 50, exit: 49, qty: 2, pnl: 1.9, fees: 0.1, opened: 10, closed: 4_000, reason: 'target', risk: 1 }, { id: 'b1', name: 'Luno lane · BTC', symbol: 'BTC/ZAR', mode: 'live', exchangeId: 'luno', lane: true }));
    const rows = j.list();
    expect(rows.map((r) => r.source)).toEqual(['swarm', 'lab', 'lane']);
    expect(rows[1]).toMatchObject({ who: 'Ride the trend', strategy_id: 'L1', venue: 'hyperliquid', mode: 'live', quote: 'USDC' });
    expect(rows[2]).toMatchObject({ quote: 'ZAR', venue: 'luno', r: 1.9 / 2 });
    expect(JSON.parse(rows[0].detail).votes[0].bot).toBe('tape');
    j.setNote('swarm:p1', 'good read');
    j.record(fromSwarm(swarmPos({ pnl: 2.5 })));
    const again = j.list({ source: 'swarm' })[0];
    expect(again.pnl).toBe(2.5);
    expect(again.note).toBe('good read');
    expect(j.list({ strategy: 'L1' })).toHaveLength(1);
    expect(j.list({ mode: 'live' })).toHaveLength(2);
  });
  it('brings in the trades from before it existed, once', () => {
    const j = new TradeJournal(new DatabaseSync(':memory:'));
    const old = { positions: [swarmPos(), swarmPos({ id: 'open', closedAt: undefined })], amtRows: [{ bot_id: 'b', bot_name: 'Scalper', symbol: 'ETH/USDT:USDT', mode: 'paper', side: 'buy', entry: 1, exit: 2, qty: 1, pnl: 1, fees: 0, opened: 1, closed: 5 }] };
    expect(j.importOld(old)).toBe(2);
    expect(j.importOld(old)).toBe(0);
    expect(splitSymbol('SOL/USDC:USDC')).toEqual({ coin: 'SOL', quote: 'USDC' });
  });
});

describe('real costs', () => {
  it('measures slippage against the decision price, both legs, live trades with real fills only', () => {
    expect(legBps('buy', 100, 100.02, 'entry')).toBeCloseTo(2);
    expect(legBps('buy', 100, 99.99, 'exit')).toBeCloseTo(1);
    expect(legBps('sell', 100, 99.97, 'entry')).toBeCloseTo(3);
    expect(legBps('buy', 100, 110, 'entry')).toBeNull();
    const rows = [];
    for (let i = 0; i < 12; i++) rows.push({ mode: 'live', venue: 'hyperliquid', side: 'buy', ask_entry: 100, entry: 100.05, ask_exit: 101, exit: 100.97, qty: 1, fees: 0.12, fee_real: 1, fills_real: 1 });
    rows.push({ mode: 'paper', venue: 'paper', side: 'buy', ask_entry: 100, entry: 110, fills_real: 1 });
    const m = measureCosts(rows);
    expect(m.paper).toBeUndefined();
    expect(m.hyperliquid.n).toBe(12);
    expect(m.hyperliquid.slips).toBe(24);
    expect(m.hyperliquid.feeBps).toBeCloseTo((0.12 / 201.97) * 1e4, 1);
    const t = costsForTests(m, { feeBps: 4.5, slipBps: 2 });
    expect(t.measured).toBe(true);
    expect(t.slipBps).toBeGreaterThan(2);
    expect(t.feeBps).toBeGreaterThanOrEqual(4.5);
  });
  it('never makes tests cheaper than assumed, and waits for enough trades', () => {
    const cheap = measureCosts(Array.from({ length: 20 }, () => ({ mode: 'live', venue: 'x', side: 'buy', ask_entry: 100, entry: 100, ask_exit: 100, exit: 100, qty: 1, fees: 0.01, fee_real: 1, fills_real: 1 })));
    expect(costsForTests(cheap, { feeBps: 4.5, slipBps: 2 })).toMatchObject({ feeBps: 4.5, slipBps: 2, measured: true });
    const few = measureCosts(Array.from({ length: 3 }, () => ({ mode: 'live', venue: 'x', side: 'buy', ask_entry: 100, entry: 101, ask_exit: 100, exit: 99, qty: 1, fills_real: 1 })));
    expect(costsForTests(few, { feeBps: 4.5, slipBps: 2 })).toMatchObject({ feeBps: 4.5, slipBps: 2, measured: false });
    expect(MIN_COST_TRADES).toBe(10);
  });
});

describe('strategy health', () => {
  const d = { id: 's', name: 'Trend', deployedAt: 0, on: true, stats: { winRate: 0.55, avgR: 0.3, perYear: 50 } };
  const rows = (rs) => rs.map((r, i) => ({ r, pnl: r * 10, closed: (i + 1) * DAY }));
  it('says too early, on track, behind and stopped as the evidence grows', () => {
    expect(healthOf(d, rows([1, -1, 1]), null, 4 * DAY).status).toBe('early');
    expect(healthOf(d, rows([1, -1, 1.2, 0.8, -1, 1.1, -1, 1.5, 0.9, -1]), null, 11 * DAY).status).toBe('ok');
    const bad = rows(Array.from({ length: 14 }, (_, i) => (i % 5 === 0 ? 1 : -1)));
    const h = healthOf(d, bad, null, 15 * DAY);
    expect(h.status).toBe('stopped');
    expect(h.words).toMatch(/consider switching it off/);
    expect(healthOf(d, rows([-1, -1, 1, -1, -1, 0.5, -1, -1, 1, -1]), null, 11 * DAY).status).toBe('behind');
  });
  it('notices a strategy that has gone quiet, and tells each worsening once', () => {
    expect(healthOf(d, [], null, 30 * DAY).status).toBe('quiet');
    const hs = strategyHealth([d, { ...d, id: 't', name: 'B' }], { s: rows(Array.from({ length: 14 }, (_, i) => (i % 5 === 0 ? 1 : -1))) }, {}, 15 * DAY);
    expect(hs[0].status).toBe('stopped');
    expect(hs[1].status).toBe('early');
    expect(worsened({}, hs).map((h) => h.id)).toEqual(['s']);
    expect(worsened({ s: 'stopped' }, hs)).toEqual([]);
    expect(drawdownR([1, -2, -1, 3])).toBe(3);
  });
});

describe('tax export', () => {
  it('uses the South African tax year and the rand rate of each trade’s day', () => {
    expect(taxYearOf(Date.UTC(2026, 1, 28, 12))).toBe(2026);
    expect(taxYearOf(Date.UTC(2026, 2, 1, 12))).toBe(2027);
    // 23:30 UTC on 28 Feb is already 1 March in South Africa
    expect(taxYearOf(Date.UTC(2026, 1, 28, 23, 30))).toBe(2027);
    const [from, to] = taxYearRange(2026);
    expect(new Date(from).toISOString()).toBe('2025-02-28T22:00:00.000Z');
    expect(to - from).toBe(365 * DAY);
    const rates = { '2025-06-13': 18 };
    expect(rateOn(rates, Date.UTC(2025, 5, 15, 10))).toBe(18);
    const rows = [
      { mode: 'live', source: 'lab', who: 'Trend', venue: 'hyperliquid', symbol: 'BTC/USDC:USDC', quote: 'USDC', side: 'buy', qty: 1, entry: 1, exit: 2, fees: 1, pnl: 10, closed: Date.UTC(2025, 5, 13, 10), opened: Date.UTC(2025, 5, 12) },
      { mode: 'live', source: 'lane', who: 'Luno lane · BTC', venue: 'luno', symbol: 'BTC/ZAR', quote: 'ZAR', side: 'buy', qty: 1, entry: 1, exit: 2, fees: 5, pnl: -100, closed: Date.UTC(2025, 6, 1), note: 'a "quoted", note' },
      { mode: 'paper', source: 'swarm', pnl: 999, fees: 0, closed: Date.UTC(2025, 6, 1) },
      { mode: 'live', source: 'swarm', pnl: 50, fees: 0, quote: 'USDC', closed: Date.UTC(2026, 3, 1) },
    ];
    const out = taxCsv(rows, rates, 2026);
    expect(out.trades).toBe(2);
    expect(out.totals).toEqual({ gainsZar: 180, lossesZar: 100, feesZar: 23, netZar: 80 });
    expect(out.csv).toContain('"a ""quoted"", note"');
    expect(out.csv).toMatch(/Not tax advice/);
    expect(out.missingRates).toBe(0);
    expect(ratesFromChart({ chart: { result: [{ timestamp: [Date.UTC(2025, 5, 13) / 1000], indicators: { quote: [{ close: [18.2] }] } }] } })).toEqual({ '2025-06-13': 18.2 });
  });
});

describe('messages', () => {
  const now = Date.UTC(2026, 10, 15, 6);
  const swarm = { running: true, mode: 'paper', equity: 1041.2, open: [{ coin: 'BTC', side: 'buy', upnl: 4.1 }], coins: [{ coin: 'BTC', feed: 'open' }, { coin: 'ETH', feed: 'reconnecting', feedError: 'socket closed' }], book: {} };
  it('finds what needs a look, and only what does', () => {
    const p = problemsOf({ now, swarm, wanted: { swarm: true }, screen: 'frozen', errors: [{ key: 'x', text: 'EXIT FAILED' }] });
    expect(p.map((x) => x.key)).toEqual(['feed:ETH', 'screen', 'err:x']);
    expect(problemsOf({ now, swarm: { ...swarm, running: false }, wanted: { swarm: false } })).toEqual([]);
    // live: where the swarm's record and the exchange differ, the phone is told at once, in the swarm's words
    const mm = problemsOf({ now, swarm: { ...swarm, mismatch: [{ key: 'ETH:short', text: 'ETH: Hyperliquid shows an open SHORT of 2 that the swarm has no record of.' }] }, wanted: { swarm: true } });
    expect(mm.find((x) => x.key === 'pos:ETH:short')).toMatchObject({ after: 0, text: '⚖️ ETH: Hyperliquid shows an open SHORT of 2 that the swarm has no record of.' });
    expect(problemsOf({ now, swarm: { ...swarm, running: false }, wanted: { swarm: true } })[0].key).toBe('swarm-stopped');
  });
  it('writes the daily message, the all-clear and the weekly report in plain words', () => {
    const t = dailyText({ now, swarm, problems: [], day: [{ pnl: 5, quote: 'USDC' }, { pnl: -2, quote: 'USDC' }, { pnl: 100, quote: 'ZAR' }], health: [{ status: 'ok' }, { status: 'early' }], equityDayAgo: 1030, nextAt: now + DAY });
    expect(t).toMatch(/all running/);
    expect(t).toMatch(/\$1,041\.20/);
    // laid out as a card: sections, and the numbers lined up in tables
    expect(t).toMatch(/<pre>Trades +2 · 1 won\nResult +\+\$3\.00\nTrades \(R\) +1 · 1 won\nResult \(R\) +\+R100\.00<\/pre>/);
    expect(t).toMatch(/BTC ✅ +ETH ❌/);
    expect(t).toMatch(/🤖 Crypto swarm — running · paper[\s\S]*📒 Last 24 hours[\s\S]*🧭 Deployed strategies — 2/);
    expect(t).not.toMatch(/Edge finder/);
    expect(clearedText(['feed:ETH', 'swarm-stopped'], { now })).toMatch(/Prices for ETH are back[\s\S]*crypto swarm is running again/);
    expect(backText(now - 3 * 3_600_000, now)).toMatch(/3 h/);
    const w = weeklyText({ now, from: now - 7 * DAY, mode: 'paper', equityStart: 1000, equityNow: 1041.2, rows: [{ source: 'swarm', who: 'auction', mode: 'paper', pnl: 5, r: 0.5, fees: 0.2, quote: 'USDC', coin: 'BTC', side: 'buy', detail: JSON.stringify({ odds: { expR: 0.3 } }) }, { source: 'lab', strategy_id: 's', who: 'Trend', mode: 'paper', pnl: -2, r: -1, fees: 0.1, quote: 'USDC', coin: 'ETH', side: 'sell' }], health: [{ id: 's', name: 'Trend', on: true, status: 'early', words: '1 of 8 trades — too early to tell' }], costs: { why: 'no live trades yet — the assumed costs' } });
    expect(w).toMatch(/Your week/);
    expect(w).toMatch(/Paper +2 · 1 won · \+\$3\.00/);
    // each agent: trades, what it got a trade against what it expected (✓ as expected or better)
    expect(w).toMatch(/Agent +Trades +Got +Expected\nAuctioneer ✓ +1 +\+0\.50R +\+0\.30R/);
    expect(w).toMatch(/\$1,000\.00 → <b>\$1,041\.20<\/b> \(\+4\.1%\)/);
    expect(w).toMatch(/⚪ <b>Trend<\/b>\n +1 trade, 0 won/);
    expect(w).not.toMatch(/Edge finder/);
  });
});

describe('care service', () => {
  const setup = (o = {}) => {
    let t = new Date(2026, 10, 15, 7, 59).getTime();
    const sent = [];
    const db = memDb();
    const journal = new TradeJournal(new DatabaseSync(':memory:'));
    const state = { swarm: { running: true, mode: 'paper', equity: 1000, open: [], coins: [{ coin: 'BTC', feed: 'open' }], book: {} } };
    const care = new Care({ db, journal, send: async (id, html) => sent.push({ id, html }), swarm: () => state.swarm, lab: () => ({ deployed: o.deployed ?? [], labBook: {} }), bots: () => [], now: () => t });
    care.setConfig({ secretId: 'tg1' });
    return { care, sent, db, journal, state, at: (ms) => (t = ms), get t() {
      return t;
    } };
  };
  it('sends the daily message once a day at its hour', async () => {
    const s = setup();
    s.care.start();
    s.care.stop();
    await s.care.tick();
    expect(s.sent).toHaveLength(0);
    s.at(new Date(2026, 10, 15, 8, 1).getTime());
    await s.care.tick();
    await s.care.tick();
    expect(s.sent.filter((m) => /all running/.test(m.html))).toHaveLength(1);
    expect(s.db.get('care:state').lastDaily).toBe(localDay(s.t));
  });
  it('warns when the swarm stops on its own (not when you stop it), and says when it is back', async () => {
    const s = setup();
    s.care.setConfig({ daily: false, weekly: false });
    s.care.setWanted('swarm', true);
    s.state.swarm = { ...s.state.swarm, running: false };
    await s.care.tick();
    expect(s.sent).toHaveLength(0);
    s.at(s.t + 4 * 60_000);
    await s.care.tick();
    expect(s.sent.at(-1).html).toMatch(/not running/);
    s.at(s.t + 60_000);
    await s.care.tick();
    expect(s.sent).toHaveLength(1);
    s.state.swarm = { ...s.state.swarm, running: true };
    await s.care.tick();
    expect(s.sent.at(-1).html).toMatch(/Back to normal[\s\S]*running again/);
    s.care.setWanted('swarm', false);
    s.state.swarm = { ...s.state.swarm, running: false };
    s.at(s.t + 10 * 60_000);
    await s.care.tick();
    expect(s.sent).toHaveLength(2);
  });
  it('says how long it was off, and tells a failed exit at once', async () => {
    const s = setup();
    s.db.set('care:lastSeen', s.t - 5 * 3_600_000);
    s.care.setConfig({ daily: false });
    s.care.start();
    s.care.stop();
    await new Promise((r) => setTimeout(r, 0));
    expect(s.sent[0].html).toMatch(/running again[\s\S]*5 h/);
    s.care.error('risk:x', 'BTC: EXIT FAILED — timeout');
    await s.care.tick();
    expect(s.sent.at(-1).html).toMatch(/EXIT FAILED/);
  });
  it('tells a strategy that falls behind its test, once', async () => {
    const s = setup({ deployed: [{ id: 'L', name: 'Trend', deployedAt: 0, on: true, stats: { winRate: 0.6 } }] });
    s.care.setConfig({ daily: false, weekly: false });
    for (let i = 0; i < 14; i++) s.journal.record(fromSwarm(swarmPos({ id: `x${i}`, labId: 'L', pnl: i % 5 ? -1 : 1, r: i % 5 ? -1 : 1, openedAt: 10 + i, closedAt: 100 + i })));
    await s.care.tick();
    expect(s.sent.filter((m) => /Trend<\/b>\nmay have stopped working/.test(m.html))).toHaveLength(1);
    s.at(s.t + 3_600_000);
    await s.care.tick();
    expect(s.sent.filter((m) => /may have stopped working/.test(m.html))).toHaveLength(1);
    expect(s.sent.at(-1).html).toMatch(/Nothing has been changed by this message/);
  });
  it('sends the weekly report on its day', async () => {
    const s = setup();
    s.care.setConfig({ daily: false, weekday: 0, weeklyHour: 18 });
    s.at(new Date(2026, 10, 15, 18, 5).getTime());
    expect(new Date(s.t).getDay()).toBe(0);
    await s.care.tick();
    expect(s.sent.at(-1).html).toMatch(/Your week/);
    await s.care.tick();
    expect(s.sent.filter((m) => /Your week/.test(m.html))).toHaveLength(1);
  });
  it('sends nothing without a Telegram bot', async () => {
    const s = setup();
    s.care.setConfig({ secretId: '' });
    s.at(new Date(2026, 10, 15, 9).getTime());
    await s.care.tick();
    expect(s.sent).toHaveLength(0);
  });
});

describe('backups', () => {
  it('round-trips everything under a password, and refuses a wrong one', () => {
    const sql = new DatabaseSync(':memory:');
    sql.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE wallets (address TEXT PRIMARY KEY, chain TEXT NOT NULL, label TEXT, verified INTEGER NOT NULL, connected_at INTEGER NOT NULL); CREATE TABLE amt_trades (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, bot_name TEXT, symbol TEXT, mode TEXT, setup TEXT, side TEXT, entry REAL, exit REAL, qty REAL, pnl REAL, fees REAL, opened INTEGER, closed INTEGER NOT NULL, reason TEXT); CREATE TABLE orders_log (id INTEGER PRIMARY KEY, t INTEGER);');
    sql.prepare('INSERT INTO kv VALUES (?, ?)').run('cswarm:cfg', JSON.stringify({ risk: 1 }));
    sql.prepare('INSERT INTO kv VALUES (?, ?)').run('care:lastSeen', '1');
    sql.prepare("INSERT INTO amt_trades (bot_id, closed, pnl) VALUES ('b', 5, 1)").run();
    const journal = new TradeJournal(sql);
    journal.record(fromSwarm(swarmPos()));
    const saved = new Map([['k1', { label: 'Hyperliquid', kind: 'exchange', exchange: 'hyperliquid', fields: { apiKey: 'AK', secret: 'SECRET' } }]]);
    const vault = { list: () => [...saved.keys()].map((id) => ({ id })), reveal: (id) => saved.get(id), save: (r) => saved.set(r.id, r) };
    const { contents, summary } = collectBackup({ sql, vault, journal, labFiles: { 'deployed.json': [{ id: 'L' }] }, storage: { 'novus-settings': '{"theme":"gold"}' } });
    expect(summary).toEqual({ keys: 1, trades: 1, strategies: 1, settings: 1 });
    expect(contents.kv['care:lastSeen']).toBeUndefined();
    const file = sealBackup(contents, 'correct horse battery', { app: '1.0.0', summary, created: 5 });
    expect(file).not.toContain('SECRET');
    expect(peekBackup(file)).toMatchObject({ created: 5, summary });
    expect(() => openBackup(file, 'wrong password!!')).toThrow(/Wrong password/);
    const tampered = JSON.parse(file);
    tampered.summary = { keys: 0 };
    expect(() => openBackup(JSON.stringify(tampered), 'correct horse battery')).toThrow(/Wrong password|changed/);
    const back = openBackup(file, 'correct horse battery').contents;
    // a fresh computer
    const sql2 = new DatabaseSync(':memory:');
    sql2.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE wallets (address TEXT PRIMARY KEY, chain TEXT NOT NULL, label TEXT, verified INTEGER NOT NULL, connected_at INTEGER NOT NULL); CREATE TABLE amt_trades (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, bot_name TEXT, symbol TEXT, mode TEXT, setup TEXT, side TEXT, entry REAL, exit REAL, qty REAL, pnl REAL, fees REAL, opened INTEGER, closed INTEGER NOT NULL, reason TEXT);');
    const j2 = new TradeJournal(sql2);
    const saved2 = new Map();
    const lab = {};
    const r = restoreBackup(back, { sql: sql2, vault: { save: (x) => saved2.set(x.id, x) }, journal: j2, writeLab: (n, v) => (lab[n] = v) });
    expect(r).toMatchObject({ keys: 1, trades: 1, files: 1, storage: { 'novus-settings': '{"theme":"gold"}' } });
    expect(saved2.get('k1').fields.secret).toBe('SECRET');
    expect(JSON.parse(sql2.prepare("SELECT v FROM kv WHERE k = 'cswarm:cfg'").get().v)).toEqual({ risk: 1 });
    expect(sql2.prepare('SELECT COUNT(*) AS n FROM amt_trades').get().n).toBe(1);
    restoreBackup(back, { sql: sql2, vault: { save: () => 0 }, journal: j2, writeLab: () => 0 });
    expect(sql2.prepare('SELECT COUNT(*) AS n FROM amt_trades').get().n).toBe(1);
    expect(lab['deployed.json']).toEqual([{ id: 'L' }]);
  });
  it('asks for a password that is hard to guess', () => {
    expect(passwordProblem('short')).toMatch(/10 characters/);
    expect(passwordProblem('aaaaaaaaaaaa')).toMatch(/too easy/);
    expect(passwordProblem('my own long phrase')).toBeNull();
    expect(() => sealBackup({}, 'short')).toThrow();
    expect(() => peekBackup('{"x":1}')).toThrow(/not a Novus Ordo backup/);
  });
});

describe('the swarm from the phone', () => {
  const mkSwarm = (o = {}) => {
    const sw = {
      running: true,
      mode: 'paper',
      holding: false,
      positions: [{ id: 'p1', coin: 'BTC', side: 'buy', entry: 100, price: 102, upnl: 2, riskUsd: 4, stop: 98, target: 108, openedAt: Date.now() - 3_600_000, agent: 'trend' }],
      open() {
        return this.positions.filter((p) => !p.closedAt);
      },
      state() {
        return { running: this.running, holding: this.holding, mode: this.mode, equity: 1040, open: this.open(), closed: this.positions.filter((p) => p.closedAt) };
      },
      hold(on) {
        this.holding = on;
      },
      async start() {
        this.running = true;
      },
      async stop({ flatten }) {
        if (flatten) for (const p of this.open()) Object.assign(p, { closedAt: Date.now(), pnl: 1.5 });
        this.running = false;
      },
      ...o,
    };
    return sw;
  };
  const setup = (sw, bots = []) => {
    const db = memDb();
    const wanted = [];
    const B = { list: () => bots, stop: async (id) => (bots.find((b) => b.id === id).running = false) };
    return { r: new Remote({ db, swarm: () => sw, bots: () => B, wanted: (on) => wanted.push(on) }), wanted };
  };
  it('/positions shows the account and every open trade', async () => {
    const { r } = setup(mkSwarm());
    const [m] = await r.command('/positions');
    expect(m.html).toMatch(/Crypto swarm<\/b>\n🟢 running · paper/);
    expect(m.html).toMatch(/Account +\$1,040\.00/);
    expect(m.html).toMatch(/🟢 BTC LONG · \+\$2\.00 \(\+0\.50R\)<\/b>\n<i>Trend · open [^<]*<\/i>\n<pre>Entry +100\nNow +102\nStop +98\nTarget +108<\/pre>/);
    expect(await r.command('/hello')).toBeNull();
  });
  it('/pause and /resume: no new trades, then trades again', async () => {
    const sw = mkSwarm();
    const { r } = setup(sw);
    expect((await r.command('/pause'))[0].html).toMatch(/Paused for new trades[\s\S]*<b>1<\/b> open trade is still managed/);
    expect(sw.holding).toBe(true);
    expect((await r.command('/resume'))[0].html).toMatch(/Resumed/);
    expect(sw.holding).toBe(false);
  });
  it('/stop asks first, then closes everything and stops the swarm and the bots — once', async () => {
    const sw = mkSwarm({ mode: 'live' });
    const bots = [{ id: 'b1', name: 'Scalper', running: true, mode: 'live' }];
    const { r, wanted } = setup(sw, bots);
    const [ask] = await r.command('/stop');
    expect(ask.html).toMatch(/Close everything and stop\?[\s\S]*LIVE[\s\S]*<b>1<\/b> running bot/);
    expect(sw.running).toBe(true);
    const yes = ask.keyboard[0][0].callback_data;
    const done = await r.tap(yes);
    expect(done).toMatch(/Stopped<\/b>[\s\S]*Trades closed +1 · \+\$1\.50\nBots stopped +1/);
    expect(sw.running).toBe(false);
    expect(bots[0].running).toBe(false);
    expect(wanted).toEqual([false]);
    expect(await r.tap(yes)).toMatch(/lapsed/);
  });
  it('/startswarm asks first; Cancel changes nothing', async () => {
    const sw = mkSwarm({ running: false, mode: 'live' });
    const { r, wanted } = setup(sw);
    const [ask] = await r.command('/startswarm');
    expect(ask.html).toMatch(/LIVE mode — real money/);
    expect(await r.tap(ask.keyboard[1][0].callback_data)).toMatch(/Cancelled/);
    expect(sw.running).toBe(false);
    const [again] = await r.command('/startswarm');
    expect(await r.tap(again.keyboard[0][0].callback_data)).toMatch(/is running<\/b>\n<b>LIVE<\/b>/);
    expect(sw.running).toBe(true);
    expect(wanted).toEqual([true]);
  });
});

describe('crash reports', () => {
  it('a marker left behind means the last session did not close properly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crash-'));
    expect(markRunning(dir, 1000)).toBeNull();
    // closed properly
    markStopped(dir);
    expect(markRunning(dir, 2000)).toBeNull();
    // not closed: found at the next start
    expect(markRunning(dir, 3000)).toMatchObject({ t: 2000 });
    // it restarted itself on purpose (safe mode after a graphics crash): the next start sees a planned restart, not a crash
    markRestart(dir, 'safe mode: GPU process crashed', 4000);
    expect(markRunning(dir, 5000)).toMatchObject({ t: 4000, restart: 'safe mode: GPU process crashed' });
  });
  it('the last errors from the log, without signatures, keys or addresses, each once', () => {
    const log = [
      '2026-11-16T05:00:00.000Z +1.00s INFO starting',
      '2026-11-16T05:01:00.000Z +60.00s ERROR window renderer gone: crashed (exit 1)',
      '2026-11-16T05:02:00.000Z +60.00s ERROR fetch https://api.binance.com/x?signature=abc123&key=1 failed',
      '2026-11-16T05:03:00.000Z +60.00s ERROR wallet 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU refused',
      '2026-11-16T05:04:00.000Z +60.00s ERROR window renderer gone: crashed (exit 1)',
    ].join('\n');
    const errs = tidyErrors(log);
    expect(errs.map((x) => x.msg)).toEqual(['fetch https://api.binance.com/x failed', 'wallet … refused', 'window renderer gone: crashed (exit 1)']);
    expect(crashText({ lastSeen: Date.UTC(2026, 10, 16, 5), errors: errs })).toMatch(/closed unexpectedly[\s\S]*<code>window renderer gone/);
    expect(crashText({ lastSeen: null, errors: [] })).toMatch(/power cut, Windows restarting/);
    expect(wakeText({ unclean: true, offSince: null })).toMatch(/waiting for your ledger key[\s\S]*did not close properly[\s\S]*Until you unlock it[\s\S]*Nothing trades/);
  });
  it('the same failure is told once an hour', async () => {
    let t = Date.UTC(2026, 10, 16, 5);
    const sent = [];
    const care = new Care({ db: memDb(), journal: new TradeJournal(new DatabaseSync(':memory:')), send: async (_i, h) => sent.push(h), swarm: () => null, lab: () => null, bots: () => [], now: () => t });
    care.setConfig({ secretId: 'x', daily: false, weekly: false });
    care.error('feed-died', 'The price feed stopped');
    care.error('feed-died', 'The price feed stopped');
    await care.tick();
    t += 10 * 60_000;
    care.error('feed-died', 'The price feed stopped');
    await care.tick();
    expect(sent.filter((h) => /price feed stopped/.test(h))).toHaveLength(1);
  });
});

describe('probation and the automatic pause', () => {
  const setup = (deployed) => {
    const db = memDb();
    const lab = {
      deployedList: deployed,
      setScale(id, scale) {
        this.deployedList = this.deployedList.map((d) => (d.id === id ? { ...d, scale } : d));
      },
      toggle(id, on, by = 'you') {
        this.deployedList = this.deployedList.map((d) => (d.id === id ? { ...d, on, pausedBy: on ? null : by } : d));
      },
      undeploy(id) {
        this.deployedList = this.deployedList.filter((d) => d.id !== id);
      },
    };
    return { lab, p: new Probation({ db, lab: () => lab, now: () => Date.UTC(2026, 10, 21) }) };
  };
  const dep = (id, extra = {}) => ({ id, spec: { name: `Strategy ${id}` }, on: true, scale: 0.25, ...extra });
  it('graduates after 12 trades on track, goes back to a quarter when it falls behind, and leaves early ones alone', () => {
    const { lab, p } = setup([dep('a'), dep('b', { scale: 1 }), dep('c')]);
    const r = p.review([
      { id: 'a', status: 'ok', trades: 14, words: 'won 57% of 14 trades against 55% in its test' },
      { id: 'b', status: 'behind', trades: 20, words: 'worse than tested' },
      { id: 'c', status: 'ok', trades: 9, words: 'on track' },
    ]);
    expect(r.handled).toEqual(['a', 'b']);
    expect(lab.deployedList.map((d) => d.scale)).toEqual([1, 0.25, 0.25]);
    expect(r.messages.map((m) => m.html.split('\n').slice(0, 2).join(' | '))).toEqual(['🎓 <b>Off probation — full size</b> | <b>Strategy a</b>', '↘️ <b>Back on probation — ¼ size</b> | <b>Strategy b</b>']);
  });
  it('a strategy that has stopped working is paused and you choose: resume (on probation) or retire', async () => {
    const { lab, p } = setup([dep('a', { scale: 1 }), dep('b', { scale: 1 })]);
    const r = p.review([
      { id: 'a', status: 'stopped', trades: 15, words: 'won 20% of 15 trades against 55% in its test' },
      { id: 'b', status: 'stopped', trades: 15, words: 'losing' },
    ]);
    expect(lab.deployedList.map((d) => [d.on, d.pausedBy])).toEqual([[false, 'health'], [false, 'health']]);
    expect(r.messages[0].html).toMatch(/Strategy paused<\/b>\n<b>Strategy a<\/b>[\s\S]*No new trades[\s\S]*<b>Resume<\/b>/);
    expect(r.messages[0].keyboard.flat().map((b) => b.text)).toEqual(['▶ Resume (¼ size)', '🗑 Retire it', '⏸ Keep paused']);
    expect(await p.tap(r.messages[0].keyboard[0][0].callback_data)).toMatch(/Resumed[\s\S]*Back on probation at ¼ size/);
    expect(lab.deployedList.find((d) => d.id === 'a')).toMatchObject({ on: true, scale: 0.25 });
    expect(await p.tap(r.messages[0].keyboard[0][0].callback_data)).toMatch(/Already answered/);
    expect(await p.tap(r.messages[1].keyboard[1][0].callback_data)).toMatch(/Retired/);
    expect(lab.deployedList.map((d) => d.id)).toEqual(['a']);
    // a paused strategy is not paused again
    expect(p.review([{ id: 'a', status: 'ok', trades: 3, words: '' }]).messages).toHaveLength(0);
  });
});

describe('the monthly re-tuner', () => {
  it('checks a strategy a month after it was deployed, only with the Lab idle; offers a change with buttons; Apply puts it on probation', async () => {
    const DAY = 86_400_000;
    let t = Date.UTC(2026, 10, 1);
    let idle = true;
    const calls = [];
    const lab = {
      deployedList: [{ id: 'a', on: true, deployedAt: t, spec: { name: 'Ride the trend', signal: { id: 'tsmom', p: { lookback: 720 } } } }],
      idle: () => idle,
      retune: async (d) => (calls.push(d.id), { changed: true, why: 'better', current: { sharpe: 1, ret: 0.1, maxDD: 0.05, trades: 20 }, proposed: { sharpe: 1.6, ret: 0.2, maxDD: 0.05, trades: 25 }, spec: { ...d.spec, signal: { id: 'tsmom', p: { lookback: 72 } } }, changes: ['Time-series momentum: lookback 720 → 72'], tried: 5 }),
      setSpec(id, spec, note) {
        this.deployedList = this.deployedList.map((d) => (d.id === id ? { ...d, spec, note } : d));
      },
      setScale(id, scale) {
        this.deployedList = this.deployedList.map((d) => (d.id === id ? { ...d, scale } : d));
      },
    };
    const r = new Retuner({ db: memDb(), lab: () => lab, now: () => t });
    // not yet a month
    expect(await r.check()).toBeNull();
    t += 31 * DAY;
    idle = false;
    expect(await r.check()).toBeNull();
    expect(calls).toEqual([]);
    idle = true;
    const m = await r.check();
    expect(m.html).toMatch(/Better settings found<\/b>\n<b>Ride the trend<\/b>[\s\S]*lookback 720 → 72[\s\S]*<pre> +Now +New\nSharpe +1\.00 +1\.60/);
    expect(m.keyboard.flat().map((b) => b.text)).toEqual(['✅ Apply the new settings', '✖ Keep the current ones']);
    // checked: not again for a month
    expect(await r.check()).toBeNull();
    expect(await r.tap(m.keyboard[0][0].callback_data)).toMatch(/New settings applied[\s\S]*probation/);
    expect(lab.deployedList[0]).toMatchObject({ scale: 0.25, spec: { name: 'Ride the trend', signal: { p: { lookback: 72 } } } });
    expect(await r.tap(m.keyboard[1][0].callback_data)).toMatch(/Already answered/);
  });
});

describe('the crypto swarm is retired', () => {
  it('the daily message shows the Forge, not the swarm, and the phone cannot start the swarm', async () => {
    const { Remote } = await import('./remote.mjs');
    const now = Date.UTC(2026, 11, 18, 8);
    const html = dailyText({ now, swarm: null, forge: { paper: 7, live: 2, armed: true, armedBots: 1, open: 1 }, day: [], health: [], bots: [] });
    expect(html).toContain('Bot Forge');
    expect(html).toContain('1 armed');
    expect(html).not.toContain('Crypto swarm');
    expect(html).not.toContain('Prices');
    expect(backText(now - 3600e3, now)).not.toMatch(/swarm/i);
    const store = new Map();
    const db = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
    let started = false;
    const r = new Remote({ db, retired: true, swarm: () => ({ running: false, mode: 'paper', start: async () => (started = true), open: () => [] }), bots: () => null, wanted: () => {} });
    for (const cmd of ['/startswarm', '/positions', '/resume', '/pause']) expect((await r.command(cmd))[0].html).toContain('retired');
    expect(started).toBe(false);
  });
});

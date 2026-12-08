import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { fromBot, fromSwarm, splitSymbol, TradeJournal } from './journal.mjs';
import { costsForTests, legBps, measureCosts, MIN_COST_TRADES } from './costs.mjs';
import { drawdownR, healthOf, strategyHealth, worsened } from './health.mjs';
import { rateOn, ratesFromChart, taxCsv, taxYearOf, taxYearRange } from './tax.mjs';
import { backText, clearedText, dailyText, problemsOf, weeklyText } from './reports.mjs';
import { Care, localDay } from './care.mjs';
import { Approvals, armyText, starText, teamText } from './approve.mjs';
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
    const p = problemsOf({ now, swarm, wanted: { swarm: true }, farm: { wanted: true, running: false }, screen: 'frozen', errors: [{ key: 'x', text: 'EXIT FAILED' }] });
    expect(p.map((x) => x.key)).toEqual(['feed:ETH', 'farm-down', 'screen', 'err:x']);
    expect(problemsOf({ now, swarm: { ...swarm, running: false }, wanted: { swarm: false } })).toEqual([]);
    // live: where the swarm's record and the exchange differ, the phone is told at once, in the swarm's words
    const mm = problemsOf({ now, swarm: { ...swarm, mismatch: [{ key: 'ETH:short', text: 'ETH: Hyperliquid shows an open SHORT of 2 that the swarm has no record of.' }] }, wanted: { swarm: true } });
    expect(mm.find((x) => x.key === 'pos:ETH:short')).toMatchObject({ after: 0, text: '⚖️ ETH: Hyperliquid shows an open SHORT of 2 that the swarm has no record of.' });
    expect(problemsOf({ now, swarm: { ...swarm, running: false }, wanted: { swarm: true } })[0].key).toBe('swarm-stopped');
  });
  it('writes the daily message, the all-clear and the weekly report in plain words', () => {
    const t = dailyText({ now, swarm, problems: [], day: [{ pnl: 5, quote: 'USDC' }, { pnl: -2, quote: 'USDC' }, { pnl: 100, quote: 'ZAR' }], health: [{ status: 'ok' }, { status: 'early' }], farm: { running: true, tried: 41230, survivors: 7, data: { ok: true, lastOkAt: now - 600_000 } }, equityDayAgo: 1030, nextAt: now + DAY });
    expect(t).toMatch(/all running/);
    expect(t).toMatch(/\$1,041\.20/);
    // laid out as a card: sections, and the numbers lined up in tables
    expect(t).toMatch(/<pre>Trades +2 · 1 won\nResult +\+\$3\.00\nTrades \(R\) +1 · 1 won\nResult \(R\) +\+R100\.00<\/pre>/);
    expect(t).toMatch(/Bots tried +41,230/);
    expect(t).toMatch(/BTC ✅ +ETH ❌/);
    expect(t).toMatch(/🤖 Crypto swarm — running · paper[\s\S]*📒 Last 24 hours[\s\S]*🧭 Deployed strategies — 2[\s\S]*🔬 Edge finder — running/);
    expect(clearedText(['feed:ETH', 'swarm-stopped'], { now })).toMatch(/Prices for ETH are back[\s\S]*crypto swarm is running again/);
    expect(backText(now - 3 * 3_600_000, now)).toMatch(/3 h/);
    const w = weeklyText({ now, from: now - 7 * DAY, mode: 'paper', equityStart: 1000, equityNow: 1041.2, rows: [{ source: 'swarm', who: 'auction', mode: 'paper', pnl: 5, r: 0.5, fees: 0.2, quote: 'USDC', coin: 'BTC', side: 'buy', detail: JSON.stringify({ odds: { expR: 0.3 } }) }, { source: 'lab', strategy_id: 's', who: 'Trend', mode: 'paper', pnl: -2, r: -1, fees: 0.1, quote: 'USDC', coin: 'ETH', side: 'sell' }], health: [{ id: 's', name: 'Trend', on: true, status: 'early', words: '1 of 8 trades — too early to tell' }], costs: { why: 'no live trades yet — the assumed costs' }, farm: { tried: 100, survivors: 2, tops: [{ id: 'swing', name: 'Swing', rows: [{ name: 'Breakout' }] }] }, farmWeek: 60 });
    expect(w).toMatch(/Your week/);
    expect(w).toMatch(/Paper +2 · 1 won · \+\$3\.00/);
    // each agent: trades, what it got a trade against what it expected (✓ as expected or better)
    expect(w).toMatch(/Agent +Trades +Got +Expected\nAuctioneer ✓ +1 +\+0\.50R +\+0\.30R/);
    expect(w).toMatch(/\$1,000\.00 → <b>\$1,041\.20<\/b> \(\+4\.1%\)/);
    expect(w).toMatch(/⚪ <b>Trend<\/b>\n +1 trade, 0 won/);
    expect(w).toMatch(/Bots tried +60 this week/);
    expect(w).toMatch(/<b>Swing:<\/b> Breakout/);
  });
});

describe('care service', () => {
  const setup = (o = {}) => {
    let t = new Date(2026, 10, 15, 7, 59).getTime();
    const sent = [];
    const db = memDb();
    const journal = new TradeJournal(new DatabaseSync(':memory:'));
    const state = { swarm: { running: true, mode: 'paper', equity: 1000, open: [], coins: [{ coin: 'BTC', feed: 'open' }], book: {} } };
    const care = new Care({ db, journal, send: async (id, html) => sent.push({ id, html }), swarm: () => state.swarm, lab: () => ({ farm: null, deployed: o.deployed ?? [], labBook: {} }), bots: () => [], now: () => t });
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

describe('deploying from the phone', () => {
  const team = (key, ready = true) => ({
    key,
    ready,
    sharpe: 2.1,
    ret: 0.34,
    maxDD: 0.06,
    days: 210,
    corr: 0.1,
    solo: { name: 'x', sharpe: 1.5, maxDD: 0.05 },
    members: ['scalp', 'intraday', 'swing'].map((pace, i) => ({ id: `${key}${i}`, name: `${pace} ${key}`, pace, fresh: { trades: 30, ret: 0.04, maxDD: 0.02 }, weight: 1 / 3, sharpe: 1.2, flow: {}, tfH: 1, coins: ['BTC'], stage: 'proven', sig: true, oos: { sharpe: 2, t: 3, trades: 40 }, dsr: 0.9 })),
  });
  const setup = (teams) => {
    let t = Date.UTC(2026, 10, 15, 9);
    const db = memDb();
    const deployed = [];
    const a = new Approvals({ db, teams: () => teams, deployed: () => deployed.map((d) => d.name), deploy: async (m, auth) => deployed.push({ name: m.name, auth }), swarm: () => ({ running: true, mode: 'paper' }), now: () => t });
    return { a, deployed, at: (ms) => (t = ms), get t() {
      return t;
    } };
  };
  it('offers a ready team once, with its numbers and buttons, and deploys it on a tap', async () => {
    const s = setup([team('A'), team('B', false)]);
    const out = s.a.check();
    expect(out).toHaveLength(1);
    expect(out[0].html).toMatch(/ready to deploy[\s\S]*📈 Together[\s\S]*Sharpe +2\.10[\s\S]*⚡ Scalping[\s\S]*🕐 Intraday[\s\S]*🌊 Swing[\s\S]*running \(paper\)/);
    expect(out[0].keyboard.flat().map((b) => b.text)).toEqual(['✅ Deploy · council decides', '✅ Deploy · trade as tested', '✖ Not now']);
    // offered once
    expect(s.a.check()).toHaveLength(0);
    const tap = out[0].keyboard[1][0].callback_data;
    const reply = await s.a.tap(tap);
    expect(reply).toMatch(/Deployed to the crypto swarm[\s\S]*the strategy, as tested/);
    expect(s.deployed.map((d) => d.auth)).toEqual(['tested', 'tested', 'tested']);
    // a second tap does not deploy twice
    expect(await s.a.tap(tap)).toMatch(/Already answered/);
    expect(s.deployed).toHaveLength(3);
  });
  it('"Not now" deploys nothing; an old offer lapses; strangers\' data is ignored', async () => {
    const s = setup([team('A')]);
    const kb = s.a.check()[0].keyboard;
    expect(await s.a.tap(kb[2][0].callback_data)).toMatch(/Not deployed/);
    expect(s.deployed).toHaveLength(0);
    const kb2 = s.a.pool()[0].keyboard;
    s.at(s.t + 4 * 86_400_000);
    expect(await s.a.tap(kb2[0][0].callback_data)).toMatch(/lapsed/);
    expect(s.deployed).toHaveLength(0);
    expect(await s.a.tap('nd:zzzz:c')).toBeNull();
    expect(await s.a.tap('nd:0123456789ab:c')).toMatch(/lapsed/);
  });
  it('/teams offers only teams of proven edges; members already deployed are not deployed again', async () => {
    const teams = [team('A'), team('B', false), team('C')];
    const s = setup(teams);
    const pool = s.a.pool();
    // the unproven team is not offered at all
    expect(pool.map((p) => p.html.split('\n')[0])).toEqual(['🧩 <b>Team 1 of 2 — every member a proven edge</b>', '🧩 <b>Team 2 of 2 — every member a proven edge</b>']);
    expect(pool.every((p) => p.keyboard)).toBe(true);
    s.deployed.push({ name: 'scalp C' });
    const r = await s.a.tap(pool[1].keyboard[0][0].callback_data);
    expect(r).toMatch(/scalp C <i>\(already deployed\)<\/i>/);
    expect(s.deployed.filter((d) => d.name === 'scalp C')).toHaveLength(1);
  });
  it('with no proven team it says what is missing, with no buttons; a team that lost a proven member is refused at the tap', async () => {
    const waiting = [{ pace: 'scalp', proven: 0, best: { name: 'Follow a big day · Scalping', trades: 21, ret: 0.02, missing: ['21 of 25 fresh-data trades'] } }, { pace: 'intraday', proven: 2, best: null }, { pace: 'swing', proven: 0, best: null }];
    const db = memDb();
    const none = new Approvals({ db, teams: () => [team('Z', false)], deployed: () => [], deploy: async () => 0, waiting: () => waiting });
    const msg = none.pool();
    expect(msg).toHaveLength(1);
    expect(msg[0].keyboard).toBeUndefined();
    expect(msg[0].html).toMatch(/No proven team yet[\s\S]*Where each pace stands[\s\S]*⏳ ⚡ <b>Scalping<\/b> — closest: Follow a big day\n +<i>needs: 21 of 25 fresh-data trades<\/i>[\s\S]*✅ 🕐 <b>Intraday<\/b> — 2 proven edges[\s\S]*⏳ 🌊 <b>Swing<\/b> — nothing standing yet/);
    expect(none.check()).toEqual([]);
    // offered while proven; a member then fades out of the pool before the tap: nothing is deployed
    const pool = [team('A')];
    const s = setup(pool);
    const kb = s.a.check()[0].keyboard;
    pool.splice(0, 1, team('Q'));
    expect(await s.a.tap(kb[0][0].callback_data)).toMatch(/Not deployed[\s\S]*no longer a proven edge/);
    expect(s.deployed).toHaveLength(0);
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
    care.error('farm-died', 'The edge finder stopped');
    care.error('farm-died', 'The edge finder stopped');
    await care.tick();
    t += 10 * 60_000;
    care.error('farm-died', 'The edge finder stopped');
    await care.tick();
    expect(sent.filter((h) => /edge finder stopped/.test(h))).toHaveLength(1);
  });
});

describe('a proven strategy over 200 % a year is offered on its own', () => {
  const star = (id, extra = {}) => ({ id, name: `Order block retest · ${id}`, style: 'intraday', coins: ['BTC', 'ETH'], flow: {}, tfH: 1, stage: 'proven', sig: false, dsr: 0.6, provenAt: Date.UTC(2026, 10, 1), oos: { cagr: 0.6, sharpe: 2.4, maxDD: 0.1, trades: 80, t: 3 }, forward: { ret: 0.09, trades: 31, sharpe: 1.8, maxDD: 0.04, bars: 900, days: 60 }, ...extra });
  it('offers it once with its numbers and buttons, deploys it on a tap, and refuses if it no longer qualifies', async () => {
    const { isStar, starRet } = await import('../../src/lab/farm.ts');
    // 60 % a year with a 10 % worst drop: 1.5× to a 15 % drop is 90 % — not a star; 30 % with a 2 % drop sized up 5× is 150 % — not either
    expect(isStar(star('a'))).toBe(false);
    // 45 % a year with a 3 % worst drop: 5× is 225 % — a star; so is 210 % at 1×; a strategy not proven never is
    expect(isStar(star('b', { oos: { cagr: 0.45, sharpe: 3, maxDD: 0.03, trades: 90 } }))).toBe(true);
    expect(isStar(star('c', { oos: { cagr: 2.1, sharpe: 2, maxDD: 0.3, trades: 60 } }))).toBe(true);
    expect(isStar(star('d', { stage: 'proving', oos: { cagr: 2.1, sharpe: 2, maxDD: 0.3, trades: 60 } }))).toBe(false);
    expect(starRet(star('b', { oos: { cagr: 0.45, sharpe: 3, maxDD: 0.03, trades: 90 } }))).toBeCloseTo(2.25);
    let stars = [star('b', { oos: { cagr: 0.45, sharpe: 3, maxDD: 0.03, trades: 90 } })];
    const t = Date.UTC(2026, 10, 18, 9);
    const db = memDb();
    const deployed = [];
    const a = new Approvals({ db, teams: () => [], stars: () => stars, deployed: () => deployed.map((d) => d.name), deploy: async (m, auth) => deployed.push({ name: m.name, auth, via: m.via }), swarm: () => ({ running: true, mode: 'paper' }), now: () => t });
    const out = a.check();
    expect(out).toHaveLength(1);
    // a card: the headline, the numbers in a table, the proof, what deploying means
    expect(out[0].html).toMatch(/Star strategy — proven, over 200 % a year[\s\S]*<b>Order block retest<\/b>\n🕐 Intraday · BTC · ETH/);
    expect(out[0].html).toMatch(/📈 On data it never saw<\/b>\n<pre>A year \(1×\) +\+45%\nSized up 5\.0× +\+225%\nSharpe +3\.00\nWorst drop +−3\.0%\nTrades +90<\/pre>/);
    expect(out[0].html).toMatch(/🔍 Proof[\s\S]*Proven on fresh data<\/b> — 31 trades[\s\S]*Not yet significant<\/b>, nor confirmed on new coins/);
    expect(out[0].keyboard.flat().map((b) => b.text)).toEqual(['✅ Deploy · council decides', '✅ Deploy · trade as tested', '✖ Not now']);
    expect(a.check()).toHaveLength(0);
    const reply = await a.tap(out[0].keyboard[0][0].callback_data);
    expect(reply).toMatch(/Deployed to the crypto swarm[\s\S]*the council/);
    expect(deployed).toEqual([{ name: 'Order block retest · b', auth: 'council', via: 'star' }]);
    // offered again from /stars, but by the time of the tap it has slipped: nothing is deployed
    const kb = a.starPool()[0].keyboard;
    stars = [];
    expect(await a.tap(kb[1][0].callback_data)).toMatch(/Not deployed[\s\S]*no longer proven and over 200 %/);
    expect(deployed).toHaveLength(1);
    expect(a.starPool()[0].html).toMatch(/No star strategy yet[\s\S]*What makes a star/);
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

describe('win rates on the phone', () => {
  it('a star shows its win rate on unseen data and on fresh data; a team shows each member’s', () => {
    const star = { id: 's', name: 'Order block retest · s', style: 'intraday', coins: ['BTC'], flow: {}, tfH: 1, stage: 'proven', sig: true, dsr: 0.9, oos: { cagr: 2.4, sharpe: 2.4, maxDD: 0.1, trades: 80, t: 3, winRate: 0.4375 }, forward: { ret: 0.09, trades: 31, sharpe: 1.8, maxDD: 0.04, bars: 900, days: 60, winRate: 0.516 } };
    const html = starText(star);
    expect(html).toMatch(/Win rate[^\n]*44% of 80/);
    expect(html).toMatch(/Proven on fresh data<\/b> — 31 trades, \+9\.0%, 52% won/);
    const team = { key: 't', days: 120, ret: 0.8, sharpe: 2, maxDD: 0.08, members: ['scalp', 'intraday', 'swing'].map((pace, i) => ({ id: `m${i}`, name: `${pace} m`, pace, fresh: { trades: 30, ret: 0.04, maxDD: 0.02 }, weight: 1 / 3, sharpe: 1.2, flow: {}, tfH: 1, coins: ['BTC'], stage: 'proven', sig: true, oos: { sharpe: 2, t: 3, trades: 40 + i, winRate: 0.5 + i / 10 }, dsr: 0.9 })) };
    const th = teamText(team);
    expect(th).toMatch(/Win rate[^\n]*50% of 40/);
    expect(th).toMatch(/Win rate[^\n]*70% of 42/);
    // a strategy without a win rate on record (saved by an older version) is shown without the row, never as 0 %
    expect(starText({ ...star, oos: { ...star.oos, winRate: undefined } })).not.toMatch(/Win rate/);
  });
});

describe('the scalping army on the phone', () => {
  const member = (id, i) => ({ id, name: `Scalper ${id} · x`, pace: 'scalp', fresh: { trades: 30, ret: 0.04, maxDD: 0.02 }, weight: 1 / 4, sharpe: 2, flow: {}, tfH: [1 / 60, 1 / 12, 0.25, 1][i], coins: [['BTC'], ['ETH'], ['SOL', 'XRP'], ['DOGE']][i], stage: 'proven', sig: true, oos: { sharpe: 2.5, t: 3, trades: 100, winRate: 0.6 }, dsr: 0.9 });
  const army = (ids = ['a', 'b', 'c', 'd']) => ({ key: ids.join('+'), ready: true, members: ids.map(member), sharpe: 2.8, maxDD: 0.04, ret: 1.6, corr: 0.12, days: 120, winRate: 0.6, perDay: 14.2, coins: ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'], solo: { name: 'a', sharpe: 2.2, maxDD: 0.05 } });

  it('its card: together, every member with its candles, coins and win rate, and what deploying does to the risk', () => {
    const html = armyText(army());
    expect(html).toMatch(/The scalping army is ready/);
    expect(html).toMatch(/4 proven scalping strategies on 5 coins/);
    expect(html).toMatch(/Win rate +60%/);
    expect(html).toMatch(/Trades a day +≈ 14/);
    expect(html).toMatch(/1-minute · BTC · 25% of the risk · wins 60% of 100/);
    expect(html).toMatch(/Up to 4 positions at once — each risks 50% of the usual, so the account's risk stays what it was/);
  });

  it('offered once with buttons; a tap deploys the whole army in one go; a changed army is refused', async () => {
    const db = new Map();
    let a = army();
    const calls = [];
    const ap = new Approvals({ db: { get: (k) => db.get(k), set: (k, v) => db.set(k, v) }, teams: () => [], deployed: () => [], deploy: async () => calls.push('one'), army: () => a, deployArmy: async (auth) => (calls.push(`army:${auth}`), { coins: ['BTC', 'ETH'], maxOpen: 4 }), swarm: () => ({ running: true, mode: 'paper' }), now: () => 1_000_000 });
    const out = ap.check();
    expect(out[0].html).toMatch(/scalping army is ready/);
    expect(ap.check().filter((x) => /scalping army/.test(x.html))).toEqual([]);
    const token = /nd:([0-9a-f]{12}):t/.exec(JSON.stringify(out[0].keyboard))[1];
    const done = await ap.tap(`nd:${token}:t`);
    expect(calls).toEqual(['army:tested']);
    expect(done).toMatch(/Deployed to the crypto swarm[\s\S]*Up to 4 positions at once/);
    // the army changed after an offer: that offer is refused, /army shows the army as it is now
    const out2 = ap.armyPool();
    const t2 = /nd:([0-9a-f]{12}):c/.exec(JSON.stringify(out2[0].keyboard))[1];
    a = army(['a', 'b', 'e']);
    expect(await ap.tap(`nd:${t2}:c`)).toMatch(/The army has changed since this offer/);
  });

  it('each member on its own coins, with the regimes it sits out', () => {
    const a = army();
    a.members[0] = { ...a.members[0], coins: ['BTC', 'ETH', 'SOL'], assigned: ['SOL'], regimes: { blocked: ['wild-range'] } };
    const html = armyText(a);
    expect(html).toMatch(/1-minute · SOL · 25% of the risk/);
    expect(html).toMatch(/sits out: volatile and ranging/);
    expect(html).toMatch(/no two members wait on each other for a coin/);
  });

  it('rotation: a member paused for drifting is benched, the next proven one is offered in its place, and a tap swaps it in', async () => {
    const db = new Map();
    db.set('army:deployed', { at: 1, members: ['a', 'b', 'c'].map((id) => ({ name: `Scalper ${id} · x`, labId: `L${id}` })), out: [] });
    const deps = ['a', 'b', 'c'].map((id) => ({ id: `L${id}`, on: true, pausedBy: null, spec: { name: `Scalper ${id} · x` } }));
    let a = army(['a', 'b', 'c']);
    const benched = [];
    const swaps = [];
    let t = 1_000_000;
    const ap = new Approvals({
      db: { get: (k) => db.get(k), set: (k, v) => db.set(k, v) },
      teams: () => [],
      deployed: () => deps.map((d) => d.spec.name),
      deploy: async () => {},
      army: () => a,
      deployArmy: async () => ({ coins: [], maxOpen: 4 }),
      deployments: () => deps,
      bench: (names) => benched.push(names),
      swap: async (m, auth, out) => (swaps.push({ name: m.name, auth, out: out.name, assigned: m.assigned, blocked: m.regimes?.blocked }), { coins: ['BTC', 'AVAX'], maxOpen: 3 }),
      swarm: () => ({ running: true, mode: 'paper' }),
      now: () => t,
    });
    // all on: nothing benched, nothing offered — and the deployed army is not offered again for e
    expect(ap.check()).toEqual([]);
    expect(benched.at(-1)).toEqual([]);
    // paused by you: your decision, left alone
    deps[1] = { ...deps[1], on: false, pausedBy: 'you' };
    expect(ap.check()).toEqual([]);
    // paused by the health check: benched — the edge finder is told, and leaves b out; e steps up
    deps[1] = { ...deps[1], on: false, pausedBy: 'health' };
    expect(ap.check()).toEqual([]);
    expect(benched.at(-1)).toEqual(['Scalper b · x']);
    a = army(['a', 'c', 'e']);
    a.members[2] = { ...a.members[2], assigned: ['AVAX'], regimes: { blocked: ['calm-range'] } };
    const out = ap.check();
    expect(out).toHaveLength(1);
    expect(out[0].html).toMatch(/An army member needs replacing[\s\S]*Scalper b<\/b> was paused/);
    expect(out[0].html).toMatch(/Its coins +AVAX/);
    expect(out[0].html).toMatch(/Sits out +calm and ranging/);
    // offered once a day at most
    expect(ap.check()).toEqual([]);
    const token = /nd:([0-9a-f]{12}):t/.exec(JSON.stringify(out[0].keyboard))[1];
    const done = await ap.tap(`nd:${token}:t`);
    expect(swaps).toEqual([{ name: 'Scalper e · x', auth: 'tested', out: 'Scalper b · x', assigned: ['AVAX'], blocked: ['calm-range'] }]);
    expect(done).toMatch(/Swapped[\s\S]*Scalper e<\/b> takes the place of <b>Scalper b/);
    expect(await ap.tap(`nd:${token}:t`)).toMatch(/Already answered/);
  });

  it('rotation: a retired member is replaced too; a swap is refused if the member came back or the newcomer left the army', async () => {
    const db = new Map();
    db.set('army:deployed', { at: 1, members: ['a', 'b'].map((id) => ({ name: `Scalper ${id} · x`, labId: `L${id}` })), out: [] });
    let deps = [{ id: 'La', on: true, spec: { name: 'Scalper a · x' } }];
    let a = army(['a', 'e', 'f']);
    const swaps = [];
    let t = 1_000_000;
    const ap = new Approvals({ db: { get: (k) => db.get(k), set: (k, v) => db.set(k, v) }, teams: () => [], deployed: () => deps.map((d) => d.spec.name), deploy: async () => {}, army: () => a, deployments: () => deps, swap: async (m) => swaps.push(m.name), now: () => t });
    const out = ap.check();
    const swap = out.filter((x) => /needs replacing/.test(x.html));
    expect(swap).toHaveLength(1);
    expect(swap[0].html).toMatch(/Scalper b<\/b> was retired/);
    const token = /nd:([0-9a-f]{12}):c/.exec(JSON.stringify(swap[0].keyboard))[1];
    // the newcomer is no longer in the army
    a = army(['a', 'f']);
    expect(await ap.tap(`nd:${token}:c`)).toMatch(/Not swapped[\s\S]*no longer in the army/);
    // a day on, offered again (f now), but b comes back before the tap
    t += 86_400_001;
    const again = ap.check().filter((x) => /needs replacing/.test(x.html));
    expect(again[0].html).toMatch(/Scalper f/);
    deps = [...deps, { id: 'Lb', on: true, spec: { name: 'Scalper b · x' } }];
    const t2 = /nd:([0-9a-f]{12}):c/.exec(JSON.stringify(again[0].keyboard))[1];
    expect(await ap.tap(`nd:${t2}:c`)).toMatch(/back in action/);
    expect(swaps).toEqual([]);
  });

  it('/army while it forms: who is in, and what the recruits still need', () => {
    const ap = new Approvals({ db: { get: () => undefined, set: () => {} }, teams: () => [], deployed: () => [], deploy: async () => {}, army: () => ({ ...army(['a', 'b']), ready: false, sharpe: 1.1 }), recruits: () => [{ id: 'r', name: 'VWAP band · r', style: 'scalp5', coins: ['BTC'], stage: 'proving', winRate: 0.66, trades: 90, missing: ['12 of 25 fresh-data trades'] }] });
    const [msg] = ap.armyPool();
    expect(msg.keyboard).toBeUndefined();
    expect(msg.html).toMatch(/The scalping army is forming/);
    expect(msg.html).toMatch(/2 proven scalping strategies so far · Sharpe together 1\.10 \(needs 1\.5\)/);
    expect(msg.html).toMatch(/VWAP band <i>\(wins 66%\)<\/i>[\s\S]*needs: 12 of 25 fresh-data trades/);
  });

  it('v2.8 /army while it forms: the starter army on paper, and how long each recruit has to go', () => {
    const a = { ...army(['a', 'b']), ready: false, sharpe: 1.1 };
    const ap = new Approvals({
      db: { get: () => undefined, set: () => {} },
      teams: () => [],
      deployed: () => [],
      deploy: async () => {},
      army: () => a,
      starter: () => ({ [a.members[0].id]: { trades: 4, ret: 0.02, winRate: 0.75, sharpe: 2, days: 2, at: 0 }, [a.members[1].id]: { trades: 2, ret: -0.004, winRate: 0.5, sharpe: 0, days: 2, at: 0 } }),
      recruits: () => [{ id: 'r', name: 'VWAP band · r', style: 'scalp5', coins: ['BTC'], stage: 'proving', winRate: 0.66, trades: 90, missing: ['12 of 25 fresh-data trades'], eta: { need: 13, days: 2.2, perDay: 6, from: 'fresh' } }],
    });
    const [msg] = ap.armyPool();
    expect(msg.keyboard).toBeUndefined();
    expect(msg.html).toMatch(/Starter army \(paper\)[\s\S]*6 paper trades · \+0\.8% at equal shares · wins 67%[\s\S]*Live deploy waits for the full army/);
    expect(msg.html).toMatch(/paper 4 tr \+2\.0%/);
    expect(msg.html).toMatch(/⏱ about 2 days to 25 trades \(13 to go\)/);
  });
});

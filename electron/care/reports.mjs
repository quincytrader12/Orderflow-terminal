// The words Novus Ordo sends while you are away: the daily "still alive"
// message, the warnings when something stops, and the weekly report card.
// Pure functions of a snapshot, so each message can be tested as written.
import { escapeHtml as e } from '../../src/shared/telegram.ts';
import { bullets, card, fine, head, note, section, table } from '../../src/shared/tgcard.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const AGENT = { auction: 'Auctioneer', trend: 'Trend', tape: 'Tape', crowd: 'Crowd', lab: 'Lab', scalper: 'Scalper' };
const SOURCE = { swarm: 'Crypto swarm', lab: 'Deployed strategies', bot: 'Order-flow bots', lane: 'Luno lane' };
const DOT = { ok: '🟢', early: '⚪', quiet: '🔵', behind: '🟠', stopped: '🔴' };

export const usd = (v) => `${v < 0 ? '−' : ''}$${Math.abs(v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const money = (v, q = 'USD') => (String(q).toUpperCase() === 'ZAR' ? `${v < 0 ? '−' : ''}R${Math.abs(v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : usd(v));
const signed = (v, q) => `${v >= 0 ? '+' : ''}${money(v, q)}`;
const signedR = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v ?? 0).toFixed(2)}R`;
const pct = (x) => `${Math.round((x ?? 0) * 100)}%`;
const clock = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const dayName = (t) => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const ago = (ms) => (ms < 90_000 ? 'just now' : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min ago` : ms < 2 * DAY ? `${Math.round(ms / HOUR)} h ago` : `${Math.round(ms / DAY)} days ago`);
const n = (x) => Math.round(x ?? 0).toLocaleString('en-US');

/** dollars and rands kept apart (the Luno lane trades in rands) */
function totalsByQuote(rows) {
  const by = {};
  for (const r of rows) {
    const q = String(r.quote ?? 'USD').toUpperCase() === 'ZAR' ? 'ZAR' : 'USD';
    const t = (by[q] ??= { n: 0, wins: 0, pnl: 0, fees: 0 });
    t.n++;
    if (r.pnl > 0) t.wins++;
    t.pnl += r.pnl ?? 0;
    t.fees += r.fees ?? 0;
  }
  return by;
}
const totalsWords = (rows) =>
  Object.entries(totalsByQuote(rows))
    .map(([q, t]) => `${t.n} trade${t.n === 1 ? '' : 's'}, ${t.wins} won, <b>${signed(t.pnl, q)}</b>`)
    .join(' · ') || 'no trades';

/**
 * What needs a look now. Each problem has a key (told once, then again only if
 * it lasts six hours) and the age it must reach before it counts, so a blip of
 * a second is never a warning.
 */
export function problemsOf(s) {
  const out = [];
  const sw = s.swarm;
  if (s.wanted?.swarm && sw && !sw.running) out.push({ key: 'swarm-stopped', after: 3 * 60_000, text: `The crypto swarm is <b>not running</b> — it was before${sw.open?.length ? `. ${sw.open.length} open trade${sw.open.length > 1 ? 's' : ''} ${sw.mode === 'live' ? 'keep their exchange stops' : 'wait for it'}` : ''}. Open Novus Ordo and start it again.` });
  if (sw?.running)
    for (const c of sw.coins ?? [])
      if (c.feed !== 'open') out.push({ key: `feed:${c.coin}`, after: 5 * 60_000, text: `No live prices for <b>${e(c.coin)}</b> (${e(c.feed ?? 'no feed')}${c.feedError ? `: ${e(String(c.feedError).slice(0, 120))}` : ''}). The swarm cannot trade it until the feed is back; it keeps reconnecting.` });
  for (const m of sw?.mismatch ?? []) out.push({ key: `pos:${m.key}`, after: 0, text: `⚖️ ${e(m.text)}` });
  if (sw?.running && sw.book?.pausedUntil > s.now) out.push({ key: 'swarm-paused', after: 0, info: true, text: `The swarm's risk rules have <b>paused new trades until ${clock(sw.book.pausedUntil)}</b> (a daily loss limit or a losing streak). Open trades are still managed.` });
  if (s.screen && s.screen !== 'ok') out.push({ key: 'screen', after: 2 * 60_000, text: s.screen === 'gone' ? 'The terminal\'s window <b>crashed</b>. Trading goes on in the background; open Novus Ordo to bring the window back.' : 'The terminal\'s window has <b>stopped responding</b>. Trading goes on in the background.' });
  for (const err of s.errors ?? []) out.push({ key: `err:${err.key}`, after: 0, text: `⛔ ${e(err.text)}` });
  return out;
}

/** the daily "still alive" message */
export function dailyText(s) {
  const probs = s.problems ?? [];
  const sw = s.swarm;
  const eq = sw?.equity;
  const d = s.equityDayAgo;
  const change = Number.isFinite(eq) && Number.isFinite(d) && d > 0 ? eq - d : null;
  const day = s.day ?? [];
  const byQ = totalsByQuote(day);
  const health = s.health ?? [];
  const hc = {};
  for (const h of health) hc[h.status] = (hc[h.status] ?? 0) + 1;
  const bots = (s.bots ?? []).filter((b) => b.running);
  return card([
    head(probs.length ? '🟠' : '🟢', probs.length ? `Novus Ordo — ${probs.length} thing${probs.length > 1 ? 's' : ''} to look at` : 'Novus Ordo — all running', `${dayName(s.now)} · ${clock(s.now)}`),
    probs.length ? section('⚠️ Needs a look', bullets(probs.map((p) => p.text))) : null,
    sw
      ? section(`🤖 Crypto swarm — ${sw.running ? (sw.holding ? 'paused for new trades' : 'running') : '<b>stopped</b>'} · ${sw.mode === 'live' ? '<b>LIVE</b>' : 'paper'}`, [
          table([
            ...(Number.isFinite(eq) ? [['Account', usd(eq)]] : []),
            ...(change !== null ? [['Last 24 h', `${change >= 0 ? '+' : '−'}${usd(Math.abs(change)).replace(/^−/, '')}`]] : []),
            ['Open trades', String(sw.open?.length ?? 0)],
          ]),
          ...(sw.open ?? []).map((p) => `• ${e(p.coin)} ${p.side === 'buy' ? 'long' : 'short'} · <b>${signed(p.upnl ?? 0)}</b>`),
        ])
      : null,
    s.forge
      ? section(`🤖 Bot Forge`, [
          table([
            ['On paper', String(s.forge.paper)],
            ['Live', `${s.forge.live}${s.forge.live ? ` · ${s.forge.armedBots} armed` : ''}`],
            ['Live trades open', String(s.forge.open)],
          ]),
          s.forge.armed ? '<b>ARMED</b> — armed live bots send real orders' : 'Disarmed — no real orders',
        ])
      : null,
    section('📒 Last 24 hours', [
      day.length
        ? table(Object.entries(byQ).flatMap(([q, t]) => [[`Trades${q === 'ZAR' ? ' (R)' : ''}`, `${t.n} · ${t.wins} won`], [`Result${q === 'ZAR' ? ' (R)' : ''}`, signed(t.pnl, q)]]))
        : 'No trades closed.',
    ]),
    health.length ? section(`🧭 Deployed strategies — ${health.length}`, Object.entries(hc).map(([k, v]) => `${DOT[k]} ${v} ${HEALTH_WORDS[k]}`)) : null,
    bots.length ? section('⚙️ Bots', bots.map((b) => `• ${e(b.name)} · ${b.mode === 'live' ? 'live' : 'paper'}${b.feed && b.feed !== 'open' ? ` · feed ${e(b.feed)}` : ''}`)) : null,
    sw?.coins?.length ? section('📡 Prices', [sw.coins.map((c) => `${e(c.coin)} ${c.feed === 'open' ? '✅' : '❌'}`).join('   ')]) : null,
    note(`Next check-in ${s.nextAt ? `${dayName(s.nextAt)} at ${clock(s.nextAt)}` : 'tomorrow'}. You will hear sooner if anything stops.`),
  ]);
}

const HEALTH_WORDS = { ok: 'on track', early: 'too early to tell', quiet: 'quiet', behind: 'behind their test', stopped: 'may have stopped working' };

/** a warning, or the all-clear after one */
export function warningText(p, s) {
  return p.info ? card([head('ℹ️', 'For your information', clock(s.now)), p.text]) : card([head('⚠️', 'Novus Ordo needs a look', clock(s.now)), p.text]);
}
export function clearedText(keys, s) {
  const what = { 'swarm-stopped': 'the crypto swarm is running again', screen: 'the window is responding again' };
  const words = keys.map((k) => what[k] ?? (k.startsWith('feed:') ? `prices for ${k.slice(5)} are back` : null)).filter(Boolean);
  return words.length ? card([head('✅', 'Back to normal', clock(s.now)), bullets(words.map((w) => `${w[0].toUpperCase()}${w.slice(1)}`)).join('\n')]) : '';
}

/** the app was closed (or the computer off) and is back */
export function backText(offFrom, now) {
  return card([
    head('▶️', 'Novus Ordo is running again'),
    table([
      ['Off from', `${dayName(offFrom)} ${clock(offFrom)}`],
      ['Back at', `${dayName(now)} ${clock(now)}`],
      ['Off for', ago(now - offFrom).replace(' ago', '')],
    ]),
    section('While it was off', bullets(['Nothing new was traded', 'Open live trades kept their exchange stops'])),
    note('The Forge’s bots carry on by themselves; live bots start disarmed — arm them on the Live desk.'),
  ]);
}

/** a strategy's health got worse */
export function healthText(h) {
  const title = h.status === 'stopped' ? 'may have stopped working' : h.status === 'behind' ? 'is behind its test' : 'has gone quiet';
  const pc = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : '—');
  const r2 = (x) => (Number.isFinite(x) ? signedR(x) : '—');
  return card([
    head(DOT[h.status], `${e(h.name)}`, title),
    h.trades
      ? table(
          [
            ['Trades', String(h.trades), '—'],
            ['Win rate', pc(h.winRate), pc(h.tested?.winRate)],
            ['Avg trade', r2(h.avgR), r2(h.tested?.avgR)],
          ],
          { header: ['', 'Live', 'Tested'] },
        )
      : null,
    e(h.words),
    note('Nothing has been changed by this message — see DEPL in Novus Ordo.'),
  ]);
}

/**
 * The weekly report card.
 * @param s {{ now, from, rows, health, equityStart, equityNow, mode, costs }}
 */
export function weeklyText(s) {
  const rows = s.rows ?? [];
  const results = [];
  for (const mode of ['live', 'paper']) {
    const m = rows.filter((r) => r.mode === mode);
    if (!m.length) continue;
    for (const [q, t] of Object.entries(totalsByQuote(m))) results.push([`${mode === 'live' ? 'Live' : 'Paper'}${q === 'ZAR' ? ' (R)' : ''}`, `${t.n} · ${t.wins} won · ${signed(t.pnl, q)}`]);
  }
  const acct = Number.isFinite(s.equityStart) && Number.isFinite(s.equityNow) && s.equityStart > 0;

  // the swarm's own agents: what they expected at entry against what they got
  const agents = {};
  for (const r of rows.filter((x) => x.source === 'swarm')) {
    let d = {};
    try {
      d = JSON.parse(r.detail ?? '{}');
    } catch {
      /* no detail */
    }
    const a = (agents[r.who ?? d.agent ?? '?'] ??= { n: 0, wins: 0, pnl: 0, r: 0, exp: 0, expN: 0 });
    a.n++;
    if (r.pnl > 0) a.wins++;
    a.pnl += r.pnl ?? 0;
    a.r += r.r ?? 0;
    if (Number.isFinite(d.odds?.expR)) {
      a.exp += d.odds.expR;
      a.expN++;
    }
  }
  const agentRows = Object.entries(agents)
    .sort((x, y) => y[1].pnl - x[1].pnl)
    .map(([name, a]) => {
      const got = a.r / a.n;
      const exp = a.expN ? a.exp / a.expN : null;
      const mark = exp === null ? '' : got >= exp - 0.15 ? ' ✓' : got >= 0 ? ' ↓' : ' ✗';
      return [`${AGENT[name] ?? name}${mark}`, `${a.n}`, signedR(got), exp === null ? '—' : signedR(exp)];
    });
  let bestWorst = null;
  if (rows.length >= 2) {
    const best = rows.reduce((a, b) => (b.pnl > a.pnl ? b : a));
    const worst = rows.reduce((a, b) => (b.pnl < a.pnl ? b : a));
    const name = (r) => `${e(r.coin)} ${r.side === 'buy' ? 'long' : 'short'} <i>(${e(AGENT[r.who] ?? r.who ?? '')}${r.mode === 'paper' ? ', paper' : ''})</i>`;
    bestWorst = section('🏅 Best and worst', [`🟢 ${name(best)} <b>${signed(best.pnl, best.quote)}</b>`, `🔴 ${name(worst)} <b>${signed(worst.pnl, worst.quote)}</b>`]);
  }
  const extras = ['bot', 'lane']
    .map((src) => {
      const m = rows.filter((r) => r.source === src);
      if (!m.length) return null;
      const by = {};
      for (const r of m) (by[r.who ?? '?'] ??= []).push(r);
      return section(`⚙️ ${SOURCE[src]}`, Object.entries(by).map(([who, xs]) => `• ${e(who)}: ${totalsWords(xs)}`));
    })
    .filter(Boolean);
  return card([
    head('📊', 'Your week', `${dayName(s.from)} – ${dayName(s.now)}`),
    section('💰 Results', [
      results.length ? table(results) : 'No trades closed this week.',
      acct ? `Swarm account (${s.mode === 'live' ? 'live' : 'paper'}): ${usd(s.equityStart)} → <b>${usd(s.equityNow)}</b> (${s.equityNow >= s.equityStart ? '+' : '−'}${Math.abs(((s.equityNow - s.equityStart) / s.equityStart) * 100).toFixed(1)}%)` : null,
      totalsByQuote(rows).USD ? note(`after ${usd(totalsByQuote(rows).USD.fees)} in fees`) : null,
    ]),
    agentRows.length ? section('🤖 Swarm agents <i>(per trade: got vs expected)</i>', [table(agentRows, { header: ['Agent', 'Trades', 'Got', 'Expected'] })]) : null,
    s.health?.length
      ? section(
          '🧭 Deployed strategies',
          s.health.map((h) => {
            const wk = rows.filter((r) => r.strategy_id === h.id);
            return `${DOT[h.status]} <b>${e(h.name)}</b>${h.on ? '' : ' <i>(switched off)</i>'}\n      ${wk.length ? `${totalsWords(wk)} this week` : 'no trades this week'} · ${e(HEALTH_WORDS[h.status] ?? h.status)}`;
          }),
        )
      : null,
    ...extras,
    bestWorst,
    s.costs ? section('💸 Real trading costs', [e(s.costs.why)]) : null,
    fine('Paper trades are practice on real prices; live trades are real money. Nothing here is a reason to change anything by itself — the decisions stay yours.'),
  ]);
}

export { AGENT };

// The Bot Forge's Telegram messages: a bot confirmed on paper (its test and its paper record side by
// side, what it trades and why, three buttons — it stays on paper until you choose), a live trial paused
// or passed, the day's summary, and the answers to the buttons.
import { card, head, section, table, note, fine, esc, num, signedUsd, signedR, date } from '../../src/shared/tgcard.ts';

const pc = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : '—');
const pf = (x) => (x === Infinity ? '∞' : num(x, 2));
const r2 = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}` : '—');

export function readyText({ d, life, gate, model, source, words, trialRisk }) {
  const t = d.report ?? {};
  const all = t.all ?? {};
  const oos = t.oos ?? {};
  const usd = (life.sumR ?? 0) * (gate?.riskUsd ?? 5);
  return card([
    head('🤖', 'Bot confirmed — ready for live', `${esc(d.name)} · ${esc(d.coins.join(', '))}`),
    section('Paper on Hyperliquid next to its test', [
      table(
        [
          ['Trades', String(life.trades), String(all.trades ?? '—')],
          ['A day', num(life.perDay, 1), num(all.perDay, 1)],
          ['Won', pc(life.winRate), pc(all.winRate)],
          ['R a trade', r2(life.avgR), r2(all.avgR)],
          ['Profit factor', pf(life.pf), pf(all.pf)],
          ['t', num(life.t, 1), num(all.t, 1)],
          ['Held-out R', '', r2(oos.avgR)],
          ['Net R', signedR(life.sumR ?? 0), ''],
          ['Net $', signedUsd(usd), ''],
        ],
        { header: ['', 'Paper', 'Test'] },
      ),
      `At $${gate?.riskUsd ?? 5} risked a trade that is ${signedUsd(usd)} since ${date(d.at)}, after fees.`,
    ]),
    section('What it trades', [`<b>${esc(model?.title ?? d.model)}</b> — ${esc(words ?? '')}`, source ? esc(source) : null]),
    section('How it was proven', [
      esc(
        [
          `gauntlet: ${d.stage}`,
          Number.isFinite(t.random) ? `beat ${t.random}/100 random bots` : null,
          Number.isFinite(t.nudge) ? `${t.nudge}/6 neighbours in profit` : null,
          Number.isFinite(t.wf?.wfe) ? `walk-forward efficiency ${num(t.wf.wfe, 2)}` : null,
          Number.isFinite(t.pbo) ? `overfitting probability ${pc(t.pbo)}` : null,
          Number.isFinite(t.dsr) ? `deflated Sharpe ${pc(t.dsr)}` : null,
          Number.isFinite(t.mcDD) ? `worst drawdown (95%) ${num(t.mcDD, 1)} R` : null,
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    ]),
    note(
      `Nothing is live yet. <b>Set live</b> starts a live trial at $${trialRisk} risk a trade beside its paper twin — paused by itself (with a message) if live does clearly worse. Real orders go out only while the Forge is armed (Bot Forge → Arm live).`,
    ),
    fine(
      esc(
        `Every live trade: the entry as tested (a resting post-only limit, or at market), then the stop and the target rest on Hyperliquid as reduce-only orders, so the position is protected even if Novus Ordo is closed. The gate: $${gate?.riskUsd} risk a trade, at most $${gate?.maxUsd} a position, ${gate?.maxOpen} open at once, and no new entries after a $${gate?.dayLossUsd} day. Paper fills are modelled; live fills can be worse. Past results do not promise future ones.`,
      ),
    ),
  ]);
}

export function trialText({ kind, d, why, live, paper, n, riskUsd }) {
  const lr = Number.isFinite(live) ? live * n : NaN;
  const tbl = table(
    [
      ['Live', String(n), r2(live), Number.isFinite(lr) ? signedR(lr) : '—', Number.isFinite(lr) && riskUsd ? signedUsd(lr * riskUsd) : '—'],
      ['Paper twin', '', r2(paper), '', ''],
    ],
    { header: ['', 'Trades', 'R/trade', 'R', '$'] },
  );
  if (kind === 'graduated')
    return card([head('🎓', 'Forge live trial passed', esc(d.name)), section('Since it went live', [tbl]), note(`It held up against its paper twin, so it now trades at full risk: $${riskUsd} a trade, within the same gate.`)]);
  return card([head('⏸', 'Forge live trial paused', esc(d.name)), section('Why', [esc(why ?? '')]), section('Since it went live', [tbl]), note('It is back on paper. The buttons: try live again at trial size, keep it on paper, or retire it.')]);
}

export function dailyText({ rows, live, stats, armed, riskUsd }) {
  const day = rows.reduce((a, r) => a + (r.day.sumR ?? 0), 0);
  const trades = rows.reduce((a, r) => a + (r.day.trades ?? 0), 0);
  // every bot: its R and what that is in dollars, the day and since it went on paper
  const byDay = [...rows].sort((a, b) => (b.day.trades ? 1 : 0) - (a.day.trades ? 1 : 0) || (b.day.sumR ?? 0) - (a.day.sumR ?? 0));
  const line = (r) => [esc(r.d.name.slice(0, 22)), String(r.day.trades ?? 0), signedR(r.day.sumR ?? 0), signedUsd((r.day.sumR ?? 0) * riskUsd), signedR(r.life.sumR ?? 0), signedUsd((r.life.sumR ?? 0) * riskUsd)];
  const liveRows = rows.filter((r) => r.live);
  const liveLine = (r) => [esc(r.d.name.slice(0, 22)), String(r.live.dayN), signedR(r.live.dayR), signedUsd(r.live.dayUsd), signedR(r.live.r), signedUsd(r.live.usd)];
  const confirmed = rows.filter((r) => r.confirmed && r.d.mode !== 'live').map((r) => esc(r.d.name));
  return card([
    head('🤖', 'Bot Forge — the day', `${rows.length} bots on paper`),
    section('Paper, the last 24 h', [`${trades} trades, ${signedR(day)} in all — ${signedUsd(day * riskUsd)} at $${riskUsd} risk a trade.`, byDay.length ? table(byDay.slice(0, 16).map(line), { header: ['', 'Tr', 'Day R', 'Day $', 'All R', 'All $'] }) : null]),
    section('Live', [live?.trades ? `${live.trades} trades today, ${signedUsd(live.usd)}.` : 'No live trades today.', liveRows.length ? table(liveRows.map(liveLine), { header: ['', 'Tr', 'Day R', 'Day $', 'All R', 'All $'] }) : null, armed ? 'The Forge is armed.' : 'The Forge is not armed: no real orders.']),
    confirmed.length ? section('Confirmed, waiting on you', [confirmed.join(', ')]) : null,
    fine(esc(`The breeder has tested ${stats?.tested ?? 0} bots in ${stats?.gens ?? 0} generations; ${stats?.found ?? 0} passed parameter optimisation (signs of life).`)),
  ]);
}

/** /forge: the bots on paper, their records, which are confirmed and what the others still need */
export function statusText(v) {
  if (!v) return card([head('🤖', 'Bot Forge', 'It starts about two minutes after Novus Ordo.')]);
  const ds = v.deployed ?? [];
  const risk = v.cfg?.gate?.riskUsd ?? 0;
  const sum = ds.reduce((a, d) => a + (d.life?.sumR ?? 0), 0);
  const trades = ds.reduce((a, d) => a + (d.life?.trades ?? 0), 0);
  const line = (d) => [esc(d.name.slice(0, 22)), d.mode === 'live' ? 'LIVE' : d.confirmed ? 'OK' : 'paper', String(d.life?.trades ?? 0), signedR(d.life?.sumR ?? 0), signedUsd((d.life?.sumR ?? 0) * risk)];
  const waiting = ds.filter((d) => !d.confirmed && d.mode !== 'live' && d.gaps?.length).slice(0, 4);
  const b = v.breeder ?? {};
  return card([
    head('🤖', 'Bot Forge', `${ds.length} bot${ds.length === 1 ? '' : 's'} on paper · ${v.armed ? 'ARMED' : 'not armed'}`),
    ds.length ? section('On paper', [table(ds.slice(0, 16).map(line), { header: ['', '', 'Tr', 'R', '$'] }), `${trades} trades, ${signedR(sum)} in all — ${signedUsd(sum * risk)} at $${risk} risk a trade.`]) : section('On paper', ['Nothing yet: a bot goes on paper as soon as it passes parameter optimisation.']),
    waiting.length ? section('Before they are confirmed', waiting.map((d) => `• ${esc(d.name)}: <i>${esc(d.gaps.slice(0, 2).join('; '))}</i>`)) : null,
    v.live?.open?.length ? section('Live now', v.live.open.map((p) => `• ${esc(p.name)} ${p.dir > 0 ? 'long' : 'short'} ${esc(p.coin)} (${esc(p.state)})`)) : null,
    fine(esc(`The breeder: ${b.on ? (b.paused ? 'waiting for memory' : 'running') : 'off'} — ${b.stats?.tested ?? 0} bots tested in ${b.stats?.gens ?? 0} generations, ${b.stats?.found ?? 0} passed parameter optimisation (signs of life). A confirmed bot is sent here with buttons; nothing goes live by itself.`)),
  ]);
}

export function tapText(kind, { name = '', armed = false, risk = 0, gaps = [], why = '' } = {}) {
  const n = name ? `<b>${esc(name)}</b>` : '';
  switch (kind) {
    case 'lapsed':
      return card([head('⌛', 'That message has lapsed'), note('Open the Bot Forge in Novus Ordo to see where the bot stands now.')]);
    case 'answered':
      return card([head('ℹ️', 'Already answered', esc(why))]);
    case 'gone':
      return card([head('ℹ️', 'No longer on paper', n)]);
    case 'notReady':
      return card([head('✋', 'Not set live', n), section('It is no longer confirmed', [esc(gaps.join(' · '))]), note('It stays on paper; you will hear when it is confirmed again.')]);
    case 'cannot':
      return card([head('✋', 'Not done', n), note(esc(why))]);
    case 'live':
      return card([head('⚡', 'Set live — on trial', n), note(armed ? `<b>The Forge is armed: real orders from its next signal</b>, at $${risk} risk a trade until its trial passes. The kill switch is on the Bot Forge.` : `Real orders start once you arm the Forge (Bot Forge → Arm live), at $${risk} risk a trade until its trial passes.`)]);
    case 'retired':
      return card([head('🗑', 'Retired', n)]);
    case 'paper':
      return card([head('📄', 'Kept on paper', n), note('It keeps trading Hyperliquid on paper. You can set it live on the Bot Forge any time.')]);
    default:
      return null;
  }
}

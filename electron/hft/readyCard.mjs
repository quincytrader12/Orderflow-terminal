// The HFT desk's Telegram messages: a strategy's paper record on the live feed proves it ready for
// live (what it is, its record next to its test, and three buttons — it stays on paper until you
// choose); a live trial paused or passed; the answers to the buttons.
import { card, head, section, table, note, fine, esc, num, signedUsd, date } from '../../src/shared/tgcard.ts';

const pc = (x, d = 0) => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : '—');
const pf = (x) => (x === Infinity ? '∞' : num(x, 2));

export function readyText({ d, life, recent, gate, family, papers = [], trialUsd = null, latMs = null }) {
  const test = d.test ?? {};
  const usd = (life.netBps / 1e4) * (gate?.orderUsd ?? 25);
  return card([
    head('⚡', 'HFT strategy ready for live', `${esc(d.name)} · ${esc(d.coin)}`),
    section('Its paper record on the live feed', [
      table(
        [
          ['Trades', String(life.trades), String(test.trades ?? '—')],
          ['A day', num(life.perDay, 0), num(test.perDay, 0)],
          ['Won', pc(life.winRate), pc(test.winRate)],
          ['Wins/losses', `${life.wins}/${life.losses}`, ''],
          ['Bps a trade', num(life.avgNet, 2), num(test.avgNet, 2)],
          ['Profit factor', pf(life.pf), pf(test.pf)],
          ['t', num(life.t, 1), num(test.t, 1)],
          ['Last 100 bps', num(recent?.avgNet, 2), ''],
        ],
        { header: ['', 'Paper', 'Test'] },
      ),
      `At $${gate?.orderUsd ?? 25} a trade that is ${signedUsd(usd)} since ${date(d.at)}, after fees.`,
    ]),
    section('What it does', [`${esc(family)}: ${esc(d.rule ?? '')}`]),
    note(
      `Nothing is live yet. <b>Set live</b> below starts a live trial at $${trialUsd ?? '—'} an order, beside a paper twin on the same feed: it is paused by itself (with a message) if live does clearly worse than paper. Real orders go out only while the desk is armed — Edge finder → ⚡ HFT desk → Arm live.`,
    ),
    fine(
      esc(
        `Every live order passes the desk's risk gate: $${gate?.orderUsd} an order${gate?.coinUsd > 0 ? `, $${gate.coinUsd} a coin` : ''}${gate?.grossUsd > 0 ? `, $${gate.grossUsd} in all` : ''}${gate?.perMin > 0 ? `, ${gate.perMin} orders a minute` : ''}${gate?.dayLossUsd > 0 ? `, and the desk stops for the day at a $${gate.dayLossUsd} loss` : ''}. Paper fills are modelled (the delay${Number.isFinite(latMs) ? ` of ${latMs} ms` : ''}, the price band, the fees): live fills can be worse.${papers.length ? ` Built on: ${papers.join('; ')}.` : ''}`,
      ),
    ),
  ]);
}

const rowOf = (x) => [String(x?.trades ?? 0), num(x?.avgNet, 2), pc(x?.winRate), num(x?.t, 1)];

/** a live trial paused (back to paper, with buttons) or passed (full size now) */
export function trialText({ kind, d, why, trial, fullUsd }) {
  const tbl = table([['Live', ...rowOf(trial?.live)], ['Paper twin', ...rowOf(trial?.paper)]], { header: ['', 'Trades', 'Bps', 'Won', 't'] });
  const slip = Number.isFinite(trial?.slipBps) ? `Entry slippage ${num(trial.slipBps, 1)} bps a fill over ${trial.slips} fills (the tests assume ${num(trial.assumedSlip, 1)}).` : null;
  if (kind === 'graduated')
    return card([
      head('🎓', 'HFT live trial passed', `${esc(d.name)} · ${esc(d.coin)}`),
      section('Since it went live', [tbl, slip]),
      note(`It held up against its paper twin, so it now trades at full size: $${fullUsd} an order, within the same risk gate.`),
    ]);
  return card([
    head('⏸', 'HFT live trial paused', `${esc(d.name)} · ${esc(d.coin)}`),
    section('Why', [esc(why ?? '')]),
    section('Since it went live', [tbl, slip]),
    note('It is back on paper (any open position was closed by its own rules). The buttons below: try live again at trial size, keep it on paper, or retire it.'),
  ]);
}

/** the answer shown on the phone after a button */
export function tapText(kind, { o, armed, usd, full, gaps, why } = {}) {
  const name = o ? `<b>${esc(o.name)}</b>` : '';
  switch (kind) {
    case 'lapsed':
      return card([head('⌛', 'That message has lapsed'), note('Look under Edge finder → ⚡ HFT desk in Novus Ordo.')]);
    case 'answered':
      return card([head('ℹ️', 'Already answered', esc(o.done))]);
    case 'gone':
      return card([head('ℹ️', 'No longer on the desk', name)]);
    case 'notReady':
      return card([head('✋', 'Not set live', name), section('It is no longer ready', [esc(gaps.join(' · '))]), note('It stays on paper; you will hear when it is ready again.')]);
    case 'cannot':
      return card([head('✋', 'Not done', name), note(esc(why ?? ''))]);
    case 'live':
      return card([
        head('⚡', 'Set to live — on trial', name),
        armed
          ? note(`<b>The desk is armed: it sends real orders from its next signal</b>, at $${usd} an order until its trial passes (then $${full}). Every order goes through the risk gate; the kill switch is on the desk.`)
          : note(`It sends real orders only once you arm the desk (Edge finder → ⚡ HFT desk → Arm live): $${usd} an order until its trial passes, then $${full}.`),
      ]);
    case 'retired':
      return card([head('🗑', 'Retired', name), note('Taken off the desk; it will not be put on paper again by itself.')]);
    case 'paper':
      return card([head('📄', 'Kept on paper', name), note('It keeps trading the live feed on paper. You can set it live on the desk any time.')]);
    default:
      return null;
  }
}

const bps = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}`;

/** the desk's day: trades, dollars, where the result came from, the best and the worst, what waits on you */
export function dailyText(x) {
  const hours = Math.max(1, Math.round((x.to - x.from) / 3_600_000));
  const top = (rs) => table(rs.map((r) => [`${esc(r.coin)} · ${esc(r.name)}`.slice(0, 34), String(r.n), bps(r.net), signedUsd(r.usd + r.liveUsd)]), { header: ['', 'Trades', 'Bps', '$'] });
  const won = x.trades ? `${Math.round((x.wins / x.trades) * 100)}% won` : 'no trades';
  return card([
    head('📊', 'HFT desk — the day', `last ${hours} h · ${x.coins.join(', ')}`),
    section('Result', [
      table(
        [
          ['Trades', String(x.trades), won],
          ['Paper', signedUsd(x.paperUsd), `${x.trades - x.liveTrades} trades`],
          ['Live', signedUsd(x.liveUsd), `${x.liveTrades} trades`],
        ],
        {},
      ),
    ]),
    x.trades
      ? section('Where it came from (bps, all trades)', [
          table(
            [
              ['Edge after the spread', bps(x.pnl.edgeBps)],
              ['Fees', bps(-x.pnl.feesBps)],
              ['Entry slippage & delay', bps(-x.pnl.slipBps)],
              ['Net', bps(x.pnl.netBps)],
            ],
            {},
          ),
        ])
      : null,
    x.best.length ? section('Best', [top(x.best)]) : null,
    x.worst.length ? section('Worst', [top(x.worst)]) : null,
    section('The desk now', [
      `${x.onDesk} strategies running, ${x.liveOn} of them live${x.liveOn ? (x.armed ? ' (armed)' : ' (not armed: no real orders)') : ''}.`,
      x.ready.length ? `<b>Ready for live, waiting on you:</b> ${x.ready.map(esc).join(', ')}.` : null,
      x.overlaps ? `${x.overlaps} pair${x.overlaps === 1 ? '' : 's'} of strategies are the same bet (the weaker makes way first).` : null,
    ]),
    fine(esc(`Paper dollars are at each strategy's own order size; live dollars are as filled. Fees priced at ${x.fees.takerBps} bps taking, ${x.fees.makerBps} bps resting. Entry slippage is the drift from the price that triggered a trade to its fill.`)),
  ]);
}

// Deploying from your phone. When the edge finder's team pool has a team that
// is READY — every member a proven edge (significant on the unseen data AND
// proven on fresh data), and the team strong together —
// it is sent to your Telegram chat with its numbers and three buttons:
//
//   ✅ Deploy · council decides     ✅ Deploy · trade as tested     ✖ Not now
//
// Nothing is deployed until you tap: the decision stays yours. /teams in the
// chat lists the whole pool, each team with the same buttons. Taps are only
// taken from your own chat, each offer works once, and an offer lapses after
// three days (the pool moves on). At the moment of the tap the team is checked
// again: if any member is no longer a proven edge, nothing is deployed. Teams
// that are not ready are never offered with buttons.
import { accountWords, needWords } from '../../src/lab/accountFit.ts';
import { randomBytes } from 'node:crypto';
import { escapeHtml as e } from '../../src/shared/telegram.ts';
import { etaWords, paceIdOf, sizedUp } from '../../src/lab/farm.ts';
import { flowWords } from '../../src/lab/flowWords.ts';
import { regimeList } from '../../src/lab/regime.ts';
import { bullets, card, date, drop, fine, head, note, num, pct, section, table } from '../../src/shared/tgcard.ts';

const DAY = 86_400_000;
export const OFFER_TTL = 3 * DAY;
const PACE = { scalp: 'Scalping', intraday: 'Intraday', swing: 'Swing', position: 'Position' };

const C = { scalp: '⚡', intraday: '🕐', swing: '🌊', position: '🏔' };

/** what a strategy is built from, as short lines (entries, conditions, exits) */
function builtFrom(flow) {
  const w = flowWords(flow);
  if (!w) return [];
  return bullets([
    `<b>Enters on:</b> ${e(w.entries.join(' + '))}${w.join ? ` <i>(${e(w.join)})</i>` : ''}`,
    w.filters.length ? `<b>Only when:</b> ${e(w.filters.join(' · '))}` : null,
    w.ai.length ? `<b>Forecast must agree:</b> ${e(w.ai.join(' · '))}` : null,
    `<b>Exits:</b> ${e(w.exits.join(' · '))}`,
    `<b>Trades:</b> ${e(w.sides)} · ${e(w.candles)}`,
  ]);
}

/** what deploying means, as a small table */
function deployRows(c) {
  if (!c) return null;
  return table([
    ...(Number.isFinite(c.perWeek) ? [['Trades a week', c.perWeek >= 1 ? `≈ ${c.perWeek.toFixed(1)}` : `1 per ${Math.max(1, Math.round(7 / Math.max(c.perWeek, 0.01)))} days`]] : []),
    ...(Number.isFinite(c.dd95) ? [['Bad run (1 in 20)', drop(c.dd95, 0)]] : []),
    ...(Number.isFinite(c.recoverDays) ? [['Longest dip', `${c.recoverDays} day${c.recoverDays === 1 ? '' : 's'}`]] : []),
    ...fitRows(c.fit),
    ['Starting size', '¼ (probation)'],
  ]);
}

/** how it fits your account (Hyperliquid's $10 smallest order), as table rows */
function fitRows(f) {
  if (!f) return [];
  return [
    [`Fits ${accountWords(f.usd, f.zar)}`, f.fits ? `✓ ${Math.round(f.share * 100)}% of trades` : `✗ ${Math.round(f.share * 100)}% of trades`],
    ...(f.fits ? [['Usual trade risks', `${(f.risk * 100).toFixed(1)}%`]] : [['Needs about', needWords(f)]]),
  ];
}

/** the swarm's state, one line */
const swarmLine = (swarm) => (swarm ? (swarm.running ? `🟢 Crypto swarm running (${swarm.mode === 'live' ? '<b>LIVE</b>' : 'paper'}) — it trades what you deploy from the next signal.` : '🔴 Crypto swarm <b>stopped</b> — start it in Novus Ordo to trade what you deploy.') : null);

const AUTHORITY_FINE = '<b>Bad run:</b> the worst drop in 95 of 100 shuffled orders of its trades, at 1 % risk a trade. <b>Longest dip:</b> the longest it spent below its previous best on data it never saw. <b>Council decides:</b> the swarm’s council can block a signal it disagrees with. <b>Trade as tested:</b> only Guardian and Risk can stop a trade. Every deployment starts on probation at ¼ size and moves to full size once 12 live trades are on track. <b>Fits your account:</b> the share of its tested trades Hyperliquid would take on your account — it takes no order under $10, so a small trade is rounded up to $10 while its loss at the stop stays within 2 % of the account, and skipped otherwise; a strategy is offered only when nine in ten of its trades fit. Sized up is the same edge scaled until its worst drop would be 15 % (at most 5×) — the swarm sizes each trade by its own risk rules, not at that multiple. Past results do not promise future ones.';

/** a win rate in words: the share of trades that made money, and of how many */
export const winWords = (w, n) => `${Math.round(w * 100)}%${Number.isFinite(n) && n > 0 ? ` of ${n}` : ''}`;

/** a team, for the phone */
export function teamText(t, { title, swarm } = {}) {
  const lev = Math.max(0, Math.min(5, 0.15 / Math.max(t.maxDD, 0.005)));
  const members = t.members.map((m) => {
    const f = m.fresh;
    const w = flowWords(m.flow);
    const c = m.card;
    return section(`${C[m.pace] ?? '•'} ${PACE[m.pace] ?? m.pace}`, [
      `<b>${e(w ? w.entries.join(' + ') : m.name.split(' · ')[0])}</b>`,
      w?.filters.length ? note(`only when: ${e(w.filters.join(' · '))}`) : null,
      table([
        ['Fresh data', f ? pct(f.ret) : 'none yet'],
        ...(f ? [['Fresh trades', String(f.trades)]] : []),
        ...(Number.isFinite(m.oos?.winRate) ? [['Win rate', winWords(m.oos.winRate, m.oos.trades)]] : []),
        ['Sharpe alone', num(m.sharpe)],
        ['Share of risk', `${Math.round(m.weight * 100)}%`],
        ...(c && Number.isFinite(c.perWeek) ? [['Trades a week', `≈ ${c.perWeek.toFixed(1)}`]] : []),
        ...(c && Number.isFinite(c.dd95) ? [['Bad run (1 in 20)', drop(c.dd95, 0)]] : []),
        ...fitRows(c?.fit),
      ]),
    ]);
  });
  return card([
    head('🧩', title ?? 'A proven team is ready to deploy', 'One scalping, one intraday and one swing strategy — each a proven edge — sized to work as one.'),
    section(`📈 Together <i>(the ${Math.round(t.days)} days they all traded)</i>`, [
      table([
        ['A year (1×)', pct(t.ret, 0)],
        [`Sized up ${lev.toFixed(1)}×`, pct(t.ret * lev, 0)],
        ['Sharpe', num(t.sharpe)],
        ['Worst drop', drop(t.maxDD)],
      ]),
    ]),
    ...members,
    swarmLine(swarm),
    fine(AUTHORITY_FINE),
  ]);
}

/** a strategy proven on fresh data and over 200 % a year, for the phone */
export function starText(s, { title, swarm } = {}) {
  const o = s.oos ?? {};
  const z = sizedUp(o.cagr ?? 0, o.maxDD ?? 0);
  const f = s.forward;
  const pid = paceIdOf(s.style);
  const w = flowWords(s.flow);
  const c = s.confirm;
  const proof = [
    f ? `✅ <b>Proven on fresh data</b> — ${f.trades} trades, ${pct(f.ret)}${Number.isFinite(f.winRate) ? `, ${Math.round(f.winRate * 100)}% won` : ''}, Sharpe ${num(f.sharpe)}${s.provenAt ? ` <i>(since ${date(s.provenAt)})</i>` : ''}` : null,
    s.sig ? '✅ <b>Significant</b> on the unseen data, allowing for every bot tried' : null,
    s.confirmed && c ? `✅ <b>Confirmed on new coins</b> — in profit on ${c.up} of ${c.coins.length} (${e(c.coins.join(', '))}), ${c.trades} trades` : null,
    !s.sig && !s.confirmed ? `⚠️ <b>Not yet significant</b>, nor confirmed on new coins${c ? ` (in profit on ${c.up} of ${c.coins.length})` : ''} — weigh that before deploying` : null,
  ];
  return card([
    head('⭐', title ?? 'Star strategy — proven, over 200 % a year', `<b>${e((w?.entries ?? [s.name.split(' · ')[0]]).join(' + '))}</b>\n${C[pid] ?? ''} ${PACE[pid] ?? pid} · ${e((s.coins ?? []).join(' · '))}`),
    section('🧩 How it trades', builtFrom(s.flow)),
    section('📈 On data it never saw', [
      table([
        ['A year (1×)', pct(o.cagr, 0)],
        [`Sized up ${z.lev.toFixed(1)}×`, pct(z.ret, 0)],
        ...(Number.isFinite(o.winRate) ? [['Win rate', winWords(o.winRate, o.trades)]] : []),
        ['Sharpe', num(o.sharpe)],
        ['Worst drop', drop(o.maxDD)],
        ['Trades', String(o.trades ?? 0)],
      ]),
    ]),
    section('🔍 Proof', proof),
    section('🧭 If you deploy it', deployRows(s.card)),
    swarmLine(swarm),
    fine(AUTHORITY_FINE),
  ]);
}

/** stars held back because their stops are too wide for the account: what they are and what they need */
export function heldText(held, { all = false } = {}) {
  const f = held.find((h) => h.fit)?.fit;
  const acct = f ? accountWords(f.usd, f.zar) : 'your';
  const n = held.length;
  return card([
    head('⭐', all ? 'No star fits your account yet' : `${n} new star${n === 1 ? '' : 's'} held back`, `${all ? `${n} proven strateg${n === 1 ? 'y is' : 'ies are'}` : n === 1 ? 'It is' : 'They are'} over 200 % a year, but ${n === 1 ? 'its' : 'their'} stops are too wide for your <b>${e(acct)}</b> account on Hyperliquid — most of ${n === 1 ? 'its' : 'their'} trades would be under the $10 smallest order.`),
    table(
      held.slice(0, 8).map((h) => [`${(h.name ?? '').split(' · ')[0].slice(0, 20)}`, h.fit ? `needs ${needWords(h.fit)}` : '—']),
      { header: ['Strategy', 'Account'] },
    ),
    note(`Not offered with Deploy buttons, so nothing is deployed that could not trade. If you deposit more, set the account in the Edge Finder (💰) and ${n === 1 ? 'it is' : 'they are'} offered then.`),
  ]);
}

/** the pace of a scalping member, by its candles */
const tfWords = (tfH) => (tfH <= 1 / 60 + 1e-9 ? '1-minute' : tfH <= 1 / 12 + 1e-9 ? '5-minute' : tfH <= 0.25 + 1e-9 ? '15-minute' : tfH <= 1 ? 'hourly' : `${tfH}-hour`);

/** the scalping army, for the phone */
export function armyText(a, { title, swarm } = {}) {
  const n = a.members.length;
  const slots = Math.min(8, n);
  const members = a.members.map((m) => {
    const w = flowWords(m.flow);
    const win = Number.isFinite(m.oos?.winRate) ? ` · wins ${winWords(m.oos.winRate, m.oos.trades)}` : '';
    const sits = regimeList(m.regimes?.blocked);
    return `⚡ <b>${e(w ? w.entries.join(' + ') : m.name.split(' · ')[0])}</b>\n      <i>${tfWords(m.tfH)} · ${e((m.assigned ?? m.coins ?? []).join(' '))} · ${Math.round(m.weight * 100)}% of the risk${win}</i>${sits ? `\n      <i>sits out: ${e(sits)}</i>` : ''}`;
  });
  return card([
    head('⚔️', title ?? 'The scalping army is ready', `${n} proven scalping strategies on ${a.coins.length} coins, picked to fit into each other — they trade at the same time, as one unit.`),
    section(`📈 Together <i>(${Math.round(a.days)} days, on data they never saw and fresh data)</i>`, [
      table([
        ['A year (1×)', pct(a.ret, 0)],
        ['Sharpe', num(a.sharpe)],
        ['Worst drop', drop(a.maxDD)],
        ...(a.winRate !== null && Number.isFinite(a.winRate) ? [['Win rate', `${Math.round(a.winRate * 100)}%`]] : []),
        ...(Number.isFinite(a.perDay) ? [['Trades a day', `≈ ${a.perDay.toFixed(a.perDay < 10 ? 1 : 0)}`]] : []),
        ['Move together', num(a.corr)],
      ]),
      a.replay ? note(`Tested trade by trade: every member's trades replayed under the swarm's rules — ${a.replay.taken} taken; lost: ${a.replay.lost.coin} to a coin already held, ${a.replay.lost.slots} to full slots, ${a.replay.lost.lean} to leaning too far one way. At most ${a.replay.peak} open at once.`) : null,
    ]),
    section('⚡ The members', members),
    section('🧭 If you deploy it', bullets([
      `The swarm trades ${e(a.coins.slice(0, 8).join(', '))}${a.coins.length > 8 ? ' (the eight with the most members)' : ''}`,
      `Up to ${slots} positions at once — each risks ${Math.round((2 / Math.max(2, slots)) * 100)}% of the usual, so the account's risk stays what it was`,
      'Each member trades its own coins, so no two members wait on each other for a coin',
      'Each sits out the market regimes it lost in on data it never saw',
      'Every entry timed by the Microstructure agent (maker-first, in the book)',
      'Each member starts on probation at ¼ size; full size after 12 live trades on track',
      'A member that is paused or fades is replaced by the next proven one — you approve each swap here',
    ])),
    swarmLine(swarm),
    fine(AUTHORITY_FINE),
  ]);
}

/** why a deployed army member is benched, in words */
const BENCH_WHY = { retired: 'was retired', paused: 'was paused — its live trades drifted from its test' };

/** a benched army member and the proven one ready to take its place */
export function swapText(out, m, { swarm } = {}) {
  const w = flowWords(m.flow);
  const sits = regimeList(m.regimes?.blocked);
  return card([
    head('🔁', 'An army member needs replacing', `<b>${e(out.name.split(' · ')[0])}</b> ${BENCH_WHY[out.why] ?? 'is off'}. The next proven scalping strategy is ready to take its place.`),
    section('⚡ Steps in', [
      `<b>${e(w ? w.entries.join(' + ') : m.name.split(' · ')[0])}</b>`,
      table([
        ['Pace', tfWords(m.tfH)],
        ['Its coins', (m.assigned ?? m.coins ?? []).join(' ') || '—'],
        ...(Number.isFinite(m.oos?.sharpe) ? [['Sharpe (unseen data)', num(m.oos.sharpe)]] : []),
        ...(Number.isFinite(m.oos?.winRate) ? [['Win rate', winWords(m.oos.winRate, m.oos.trades)]] : []),
        ...(m.fresh && Number.isFinite(m.fresh.ret) ? [['Fresh data', `${pct(m.fresh.ret, 1)} on ${m.fresh.trades} trades`]] : []),
        ...(sits ? [['Sits out', sits]] : []),
      ]),
    ]),
    section('If you swap', bullets(['It joins the army on probation at ¼ size; full size after 12 live trades on track', `${e(out.name.split(' · ')[0])} stays as it is under DEPL — resume or retire it there`, 'Nothing changes until you tap'])),
    swarmLine(swarm),
  ]);
}

/** the deployed army, as main.mjs records it: which deployment each member is */
export const ARMY_KEY = 'army:deployed';

const memberOf = (m) => ({ id: m.id, name: m.name, pace: m.pace ?? paceIdOf(m.style), flow: m.flow, tfH: m.tfH, coins: m.coins, assigned: m.assigned, regimes: m.regimes, fresh: m.fresh, oos: m.oos, dsr: m.dsr, stage: m.stage });

export class Approvals {
  /**
   * @param o {{ db: { get(k), set(k, v) }, teams: () => any[], deployed: () => string[],
   *   deploy: (member: any, authority: 'council'|'tested') => Promise<unknown>,
   *   swarm?: () => ({ running: boolean, mode: string } | null), now?: () => number }}
   */
  constructor(o) {
    this.db = o.db;
    this.teamsFn = o.teams;
    this.deployedFn = o.deployed;
    this.deployFn = o.deploy;
    this.swarmFn = o.swarm ?? (() => null);
    /** while no team is ready: each pace's proven edges and its closest candidate */
    this.waitFn = o.waiting ?? (() => []);
    /** proven strategies over 200 % a year: each offered on its own */
    this.starsFn = o.stars ?? (() => []);
    /** stars too wide for the account: told about, never offered */
    this.heldFn = o.held ?? (() => []);
    /** the scalping army (farm.ts), its recruits, and deploying all of it at once */
    this.armyFn = o.army ?? (() => null);
    this.recruitsFn = o.recruits ?? (() => []);
    /** the starter army's live paper record, by member id */
    this.starterFn = o.starter ?? (() => ({}));
    this.armyDeployFn = o.deployArmy ?? null;
    /** rotation: every deployment ({ id, on, pausedBy, spec: { name } }), swapping one member in, telling the edge finder who is benched */
    this.deploymentsFn = o.deployments ?? (() => []);
    this.swapFn = o.swap ?? null;
    this.benchFn = o.bench ?? (() => {});
    this.now = o.now ?? Date.now;
  }

  offers() {
    const all = this.db.get('approve:offers') ?? {};
    // lapsed offers are cleared away after a week
    for (const [k, v] of Object.entries(all)) if (this.now() - v.at > 7 * DAY) delete all[k];
    return all;
  }

  save(all) {
    this.db.set('approve:offers', all);
  }

  /** an offer for a team: its buttons */
  make(team) {
    const all = this.offers();
    const token = randomBytes(6).toString('hex');
    all[token] = { kind: 'team', key: team.key, at: this.now(), members: team.members.map(memberOf), stats: { sharpe: team.sharpe, ret: team.ret, maxDD: team.maxDD } };
    this.save(all);
    return this.buttons(token);
  }

  /** an offer for the whole army: the same three buttons */
  makeArmy(a) {
    const all = this.offers();
    const token = randomBytes(6).toString('hex');
    all[token] = { kind: 'army', key: a.key, at: this.now(), members: a.members.map((m) => ({ ...memberOf(m), via: 'army' })) };
    this.save(all);
    return this.buttons(token);
  }

  /** the army, when it is ready and has changed (or a week has passed), and not all of it deployed */
  armyDue() {
    const a = this.armyFn();
    if (!a?.ready) return null;
    const sent = this.db.get('approve:armySent') ?? {};
    if (sent.key === a.key && this.now() - sent.at < 7 * DAY) return null;
    if (sent.at && this.now() - sent.at < DAY) return null;
    const deployed = new Set(this.deployedFn());
    const missing = a.members.filter((m) => !deployed.has(m.name)).length;
    // an army already deployed: a member stepping in for a benched one is offered as a swap, not the army again
    if (this.db.get(ARMY_KEY) && missing <= this.benched().length) return null;
    return missing ? a : null;
  }

  /**
   * The deployed army's members that are off: retired, or paused by the swarm's health check
   * (a member you paused yourself is left alone — that was your decision).
   */
  benched() {
    const rec = this.db.get(ARMY_KEY);
    if (!rec?.members?.length) return [];
    const byId = new Map((this.deploymentsFn() ?? []).map((d) => [d.id, d]));
    const out = [];
    for (const m of rec.members) {
      const d = byId.get(m.labId);
      if (!d) out.push({ name: m.name, labId: m.labId, why: 'retired' });
      else if (!d.on && d.pausedBy && d.pausedBy !== 'you') out.push({ name: m.name, labId: m.labId, why: 'paused' });
    }
    return out;
  }

  /** the names the edge finder leaves out of the army: benched now, or swapped out before */
  benchNames() {
    const rec = this.db.get(ARMY_KEY);
    return [...new Set([...this.benched().map((b) => b.name), ...(rec?.out ?? [])])];
  }

  /** each benched member with the proven one to take its place (each offered once a day at most) */
  swapsDue() {
    const a = this.armyFn();
    if (!a?.members?.length) return [];
    const sent = this.db.get('approve:swapSent') ?? {};
    const deployed = new Set((this.deploymentsFn() ?? []).map((d) => d.spec?.name));
    const benched = new Set(this.benchNames());
    const ready = a.members.filter((m) => !deployed.has(m.name) && !benched.has(m.name));
    const out = [];
    for (const b of this.benched()) {
      if (sent[b.labId] && this.now() - sent[b.labId] < DAY) continue;
      const m = ready.shift();
      if (!m) break;
      out.push({ out: b, in: m });
    }
    return out;
  }

  /** a swap offer: its buttons */
  makeSwap(out, m) {
    const all = this.offers();
    const token = randomBytes(6).toString('hex');
    all[token] = { kind: 'swap', key: m.id, at: this.now(), out, members: [{ ...memberOf(m), via: 'army' }] };
    this.save(all);
    return [
      [{ text: '🔁 Swap in · council decides', callback_data: `nd:${token}:c` }],
      [{ text: '🔁 Swap in · trade as tested', callback_data: `nd:${token}:t` }],
      [{ text: '✖ Not now', callback_data: `nd:${token}:x` }],
    ];
  }

  /** /army: the army with its buttons — or who is in so far, and what the recruits still need */
  armyPool() {
    const a = this.armyFn();
    if (a?.ready) return [{ html: armyText(a, { swarm: this.swarmFn() }), keyboard: this.makeArmy(a) }];
    const have = a?.members ?? [];
    const recruits = this.recruitsFn() ?? [];
    const paper = this.starterFn() ?? {};
    const recs = have.map((m) => paper[m.id]).filter((r) => r?.trades > 0);
    const trades = recs.reduce((n, r) => n + r.trades, 0);
    const starter = trades
      ? `${trades} paper trade${trades === 1 ? '' : 's'} · ${pct(recs.reduce((n, r) => n + r.ret, 0) / have.length, 1)} at equal shares · wins ${Math.round((recs.reduce((n, r) => n + r.winRate * r.trades, 0) / trades) * 100)}%`
      : 'waiting for the first signal';
    return [
      {
        html: card([
          head('⚔️', 'The scalping army is forming', have.length ? `${have.length} proven scalping ${have.length === 1 ? 'strategy' : 'strategies'} so far${a && a.sharpe < 1.5 ? ` · Sharpe together ${num(a.sharpe)} (needs 1.5)` : ''}.` : 'No proven scalping strategy yet.'),
          have.length ? section('🪖 Starter army (paper)', [`<i>Paper-traded live together on their own coins, swarm running or not — never an order: ${starter}. Live deploy waits for the full army.</i>`]) : null,
          have.length ? section('✅ In the army', have.map((m) => `⚡ ${e(m.name.split(' · ')[0])} <i>(${tfWords(m.tfH)}${Number.isFinite(m.oos?.winRate) ? ` · wins ${Math.round(m.oos.winRate * 100)}%` : ''}${paper[m.id]?.trades ? ` · paper ${paper[m.id].trades} tr ${pct(paper[m.id].ret, 1)}` : ''})</i>`)) : null,
          recruits.length ? section('⏳ On their way', recruits.slice(0, 5).map((r) => `• ${e(r.name.split(' · ')[0])}${Number.isFinite(r.winRate) ? ` <i>(wins ${Math.round(r.winRate * 100)}%)</i>` : ''}\n      <i>needs: ${e(r.missing.join('; ') || 'time on fresh data')}</i>${r.eta !== undefined ? `\n      <i>⏱ ${e(etaWords(r.eta))}</i>` : ''}${r.shadow?.trades ? `\n      <i>live paper: ${r.shadow.trades} trade${r.shadow.trades === 1 ? '' : 's'} · ${pct(r.shadow.ret, 1)} · wins ${Math.round(r.shadow.winRate * 100)}%</i>` : ''}`)) : null,
          section('What the army needs', bullets(['Three or more proven scalping strategies (1-, 5-, 15-minute or hourly)', 'Each significant on the unseen data (or confirmed on new coins) and proven on fresh data', 'No two moving together, and a Sharpe of 1.5+ together'])),
          note('Leave the edge finder running on the scalping paces — the army is sent here the moment it is ready.'),
        ]),
      },
    ];
  }

  /** an offer for one strategy (a star): the same three buttons */
  makeStar(s) {
    const all = this.offers();
    const token = randomBytes(6).toString('hex');
    all[token] = { kind: 'star', key: s.id, at: this.now(), members: [{ ...memberOf(s), via: 'star' }] };
    this.save(all);
    return this.buttons(token);
  }

  buttons(token) {
    return [
      [{ text: '✅ Deploy · council decides', callback_data: `nd:${token}:c` }],
      [{ text: '✅ Deploy · trade as tested', callback_data: `nd:${token}:t` }],
      [{ text: '✖ Not now', callback_data: `nd:${token}:x` }],
    ];
  }

  /** the ready teams not offered yet (one team is offered once a week at most; three offers a day at most) */
  due() {
    const sent = this.db.get('approve:sent') ?? {};
    const now = this.now();
    const today = Object.values(sent).filter((t) => now - t < DAY).length;
    if (today >= 3) return [];
    const deployed = new Set(this.deployedFn());
    return (this.teamsFn() ?? []).filter((t) => t.ready && !(sent[t.key] && now - sent[t.key] < 7 * DAY) && t.members.some((m) => !deployed.has(m.name))).slice(0, 3 - today);
  }

  /** the stars not offered yet (each once a week at most, three a day at most, never one already deployed) */
  starsDue() {
    const sent = this.db.get('approve:starSent') ?? {};
    const now = this.now();
    const today = Object.values(sent).filter((t) => now - t < DAY).length;
    if (today >= 3) return [];
    const deployed = new Set(this.deployedFn());
    return (this.starsFn() ?? []).filter((s) => !(sent[s.id] && now - sent[s.id] < 7 * DAY) && !deployed.has(s.name)).slice(0, 3 - today);
  }

  /** stars held back since the last message about them: told at most once a day, each star once */
  heldDue() {
    const told = this.db.get('approve:heldTold') ?? {};
    const now = this.now();
    if (Object.values(told).some((t) => now - t < DAY)) return [];
    return (this.heldFn() ?? []).filter((h) => !told[h.id]);
  }

  /** /stars: every star, each with its buttons — or what is missing */
  starPool() {
    const stars = this.starsFn() ?? [];
    const held = this.heldFn() ?? [];
    if (!stars.length && held.length) return [{ html: heldText(held, { all: true }) }];
    if (!stars.length)
      return [
        {
          html: card([
            head('⭐', 'No star strategy yet', 'Nothing is both proven and over 200 % a year right now.'),
            section('What makes a star', bullets(['Proven on fresh data: 25+ trades, in profit, Sharpe 0.75+', 'Over 200 % a year on data it never saw — at 1× or sized up to a 15 % worst drop'])),
            note('One is sent here with its Deploy buttons the moment it qualifies.'),
          ]),
        },
      ];
    const swarm = this.swarmFn();
    return stars.map((s, i) => ({ html: starText(s, { title: `Star ${i + 1} of ${stars.length} — proven, over 200 % a year`, swarm: i === 0 ? swarm : null }), keyboard: this.makeStar(s) }));
  }

  /** the messages to send now: each ready team with its buttons, and each new star */
  check() {
    const out = [];
    // rotation: the edge finder is told who is benched (the army is picked again without them), then each swap is offered
    try {
      this.benchFn(this.benchNames());
    } catch {
      /* told again on the next check */
    }
    const swapSent = this.db.get('approve:swapSent') ?? {};
    for (const sw of this.swapsDue()) {
      out.push({ html: swapText(sw.out, sw.in, { swarm: this.swarmFn() }), keyboard: this.makeSwap(sw.out, sw.in) });
      swapSent[sw.out.labId] = this.now();
    }
    if (Object.keys(swapSent).length) this.db.set('approve:swapSent', swapSent);
    const army = this.armyDue();
    if (army) {
      out.push({ html: armyText(army, { swarm: this.swarmFn() }), keyboard: this.makeArmy(army) });
      this.db.set('approve:armySent', { key: army.key, at: this.now() });
    }
    const starSent = this.db.get('approve:starSent') ?? {};
    for (const s of this.starsDue()) {
      out.push({ html: starText(s, { swarm: this.swarmFn() }), keyboard: this.makeStar(s) });
      starSent[s.id] = this.now();
    }
    if (out.length) this.db.set('approve:starSent', starSent);
    const sent = this.db.get('approve:sent') ?? {};
    for (const t of this.due()) {
      out.push({ html: teamText(t, { swarm: this.swarmFn() }), keyboard: this.make(t) });
      sent[t.key] = this.now();
    }
    if (out.length) this.db.set('approve:sent', sent);
    const held = this.heldDue();
    if (held.length) {
      out.push({ html: heldText(held) });
      const told = this.db.get('approve:heldTold') ?? {};
      for (const h of held) told[h.id] = this.now();
      this.db.set('approve:heldTold', told);
    }
    return out;
  }

  /** what is still missing before a team can be offered */
  waitText() {
    const rows = (this.waitFn() ?? []).map((w) => {
      const b = w.best;
      const name = `${C[w.pace] ?? '•'} <b>${PACE[w.pace] ?? w.pace}</b>`;
      if (w.proven) return `✅ ${name} — ${w.proven} proven edge${w.proven === 1 ? '' : 's'}`;
      if (!b) return `⏳ ${name} — nothing standing yet`;
      return `⏳ ${name} — closest: ${e(b.name.split(' · ')[0])}\n      <i>needs: ${e(b.missing.join('; '))}</i>`;
    });
    return card([
      head('🧩', 'No proven team yet', 'Nothing to deploy as a team for now.'),
      section('Where each pace stands', rows),
      section('What a team needs', bullets(['A scalping, an intraday and a swing strategy', 'Each proven on fresh data: 25+ trades, in profit, Sharpe 0.75+', 'Each significant on the unseen data, or confirmed on coins it never saw'])),
      note('Leave the edge finder running — the team is sent here the moment it is ready.'),
    ]);
  }

  /** /teams: the ready teams, each with its buttons — or what is still missing */
  pool() {
    const teams = (this.teamsFn() ?? []).filter((t) => t.ready);
    if (!teams.length) return [{ html: this.waitText() }];
    const swarm = this.swarmFn();
    return teams.map((t, i) => ({ html: teamText(t, { title: `Team ${i + 1} of ${teams.length} — every member a proven edge`, swarm: i === 0 ? swarm : null }), keyboard: this.make(t) }));
  }

  /** a swap was approved: checked again (the newcomer still in the army, the member still benched), then swapped */
  async tapSwap(all, o, authority) {
    const m = o.members[0];
    const inArmy = (this.armyFn()?.members ?? []).find((x) => x.id === m.id);
    const still = this.benched().some((b) => b.labId === o.out.labId);
    const deployed = new Set((this.deploymentsFn() ?? []).map((d) => d.spec?.name));
    let why = null;
    if (!inArmy) why = `<b>${e(m.name.split(' · ')[0])}</b> is no longer in the army on the latest candles.`;
    else if (!still) why = `<b>${e(o.out.name.split(' · ')[0])}</b> is back in action — nothing to replace.`;
    else if (deployed.has(m.name)) why = `<b>${e(m.name.split(' · ')[0])}</b> is already deployed.`;
    else if (!this.swapFn) why = 'Swapping is not available right now.';
    if (why) {
      o.done = 'refused: things changed';
      this.save(all);
      return card([head('⛔', 'Not swapped', why), note('Send /army for the army as it stands now.')]);
    }
    const res = await this.swapFn({ ...m, assigned: inArmy.assigned ?? m.assigned, regimes: inArmy.regimes ?? m.regimes }, authority, o.out);
    o.done = `swapped in, ${authority === 'tested' ? 'trade as tested' : 'council decides'}`;
    this.save(all);
    const sw = this.swarmFn();
    return card([
      head('🔁', 'Swapped', `<b>${e(m.name.split(' · ')[0])}</b> takes the place of <b>${e(o.out.name.split(' · ')[0])}</b> · who decides: <b>${authority === 'tested' ? 'the strategy, as tested' : 'the council'}</b>`),
      res?.coins ? section('⚔️ The swarm', bullets([`Trades ${e(res.coins.join(', '))}`, `Up to ${res.maxOpen} positions at once`])) : null,
      section('What happens now', bullets([sw?.running ? `The swarm is running (${sw.mode === 'live' ? '<b>LIVE</b>' : 'paper'}) — it trades from the next signal` : 'The swarm is <b>stopped</b> — start it in Novus Ordo for it to trade', 'It starts on probation at ¼ size; full size after 12 live trades on track'])),
    ]);
  }

  /** a button was tapped: deploy (or not), and say what was done */
  async tap(data) {
    const m = /^nd:([0-9a-f]{12}):([ctx])$/.exec(String(data));
    if (!m) return null;
    const [, token, what] = m;
    const all = this.offers();
    const o = all[token];
    const again = o?.kind === 'star' ? '/stars' : o?.kind === 'army' || o?.kind === 'swap' ? '/army' : '/teams';
    if (!o) return card([head('⌛', 'That offer has lapsed'), note('Send /teams or /stars for what qualifies now.')]);
    if (o.done) return card([head('ℹ️', 'Already answered', e(o.done))]);
    if (this.now() - o.at > OFFER_TTL) return card([head('⌛', 'That offer has lapsed', 'It is more than three days old — the edge finder has moved on.'), note(`Send ${again} for what qualifies now.`)]);
    if (what === 'x') {
      o.done = 'not now';
      this.save(all);
      return card([head('✖️', 'Not deployed'), note(`Nothing changed. Send ${again} to see it again.`)]);
    }
    if (o.kind === 'swap') return this.tapSwap(all, o, what === 't' ? 'tested' : 'council');
    // checked again now: a team's members must still be proven edges in today's pool; a star must still be proven and over 200 %
    const star = o.kind === 'star';
    const isArmy = o.kind === 'army';
    const nowArmy = isArmy ? this.armyFn() : null;
    const standing = new Set(star ? (this.starsFn() ?? []).map((s) => s.id) : isArmy ? (nowArmy?.ready ? nowArmy.members.map((mm) => mm.id) : []) : (this.teamsFn() ?? []).filter((t) => t.ready).flatMap((t) => t.members.map((mm) => mm.id)));
    const lapsed = o.members.filter((mm) => !standing.has(mm.id));
    if (lapsed.length) {
      o.done = 'refused: no longer proven';
      this.save(all);
      if (isArmy) return card([head('⛔', 'Not deployed', nowArmy?.ready ? 'The army has changed since this offer.' : 'The army no longer qualifies on the latest candles.'), note('Send /army for the army as it stands now.')]);
      if (star) return card([head('⛔', 'Not deployed', `<b>${e(o.members[0].name.split(' · ')[0])}</b> is no longer proven and over 200 % a year on the latest candles.`), note('Send /stars for the ones that are.')]);
      return card([head('⛔', 'Not deployed', `${lapsed.map((mm) => `<b>${e(mm.name.split(' · ')[0])}</b>`).join(', ')} ${lapsed.length === 1 ? 'is' : 'are'} no longer a proven edge, so this team no longer qualifies.`), note('Send /teams for the teams that do.')]);
    }
    const authority = what === 't' ? 'tested' : 'council';
    const deployed = new Set(this.deployedFn());
    const left = o.members.filter((mm) => !deployed.has(mm.name));
    // the army goes in as one: every member, the swarm's coins and a slot for each
    let armyNote = null;
    if (isArmy && this.armyDeployFn) armyNote = await this.armyDeployFn(authority);
    else for (const mm of left) await this.deployFn(mm, authority);
    o.done = `deployed, ${authority === 'tested' ? 'trade as tested' : 'council decides'}`;
    this.save(all);
    const sw = this.swarmFn();
    return card([
      head('✅', 'Deployed to the crypto swarm', `Who decides: <b>${authority === 'tested' ? 'the strategy, as tested' : 'the council'}</b>`),
      section('What was deployed', o.members.map((mm) => `${C[mm.pace] ?? '•'} ${PACE[mm.pace] ?? mm.pace} — ${e(mm.name.split(' · ')[0])}${left.includes(mm) ? '' : ' <i>(already deployed)</i>'}`)),
      armyNote ? section('⚔️ The swarm', bullets([`Trades ${e(armyNote.coins.join(', '))}`, `Up to ${armyNote.maxOpen} positions at once`])) : null,
      section('What happens now', bullets([sw?.running ? `The swarm is running (${sw.mode === 'live' ? '<b>LIVE</b>' : 'paper'}) — trades start from the next signal` : 'The swarm is <b>stopped</b> — start it in Novus Ordo for these to trade', 'Each starts on probation at ¼ size; full size after 12 live trades on track', 'Switch any of them off under DEPL'])),
    ]);
  }
}

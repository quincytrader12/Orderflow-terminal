// The deeper schools: the models traders actually name, each written from its rules as the schools
// teach them (where the teachers disagree, the disagreement is a gene and the breeder tests both).
//
// CRT
//   crt159    the 1 am / 5 am / 9 am models: a 4-hour candle on the New York 17:00 grid is the range (C1),
//             the next one raids one side and closes back in (C2), the third delivers to the far side
//             (C3); inside bars may stretch it; entry on C2's close, on C2's turn (CISD / MSS) or in C3
//   crtDay    daily and weekly CRT: yesterday's (last week's) candle as the range, today's (this week's)
//             raid of one side and the turn back inside
//   monday    the Monday model: Monday's range is the week's CRT range — Tuesday or Wednesday raids
//             one side, closes back in, and the week delivers to the other side
//   crtJudas  the Judas inside the candle (AMD in one candle): a 4-hour (or daily) candle opens, its first
//             part runs the wrong way past its open — purging the previous candle's high or low — then
//             turns back through the open; the candle delivers to the previous candle's far side
// ICT
//   judas     the Judas swing: the false move at the start of Asia (20:00–24:00), London (2:00–5:00) or New
//             York (7:00–10:00) against the day's direction — past the midnight open, the Asian range,
//             yesterday's high or low, London's range, or the 8:30 / 9:30 open — then back across that
//             level; stop past the false move's extreme; Tuesday–Thursday filter; midnight-open target
//   fpfvg     the first presented fair value gap after the 9:30 open (or midnight, or London)
//   venom     opening-range raids: the 8:00–9:30 range (Venom), the 9:30–10:00 opening range, the Asian
//             range, the London opening hour — one side run after it forms, the turn, the far side
//   macro     the macros (2:33, 4:03, 8:50, 9:50, 10:50, 11:50, 13:10, 15:15): a gap, a turn or a raid
//             inside the window
//   mmxm      the market maker buy / sell model: an original consolidation, an engineered run into a
//             higher-timeframe level, the smart money reversal (a displaced shift with a gap), back to
//             the consolidation
//   cbdr      the CBDR / Asian range / flout and its standard deviations: a small range projects the
//             day's high and low at 1–4 widths beyond it
//   wprofile  the weekly profiles: the classic Tuesday (or Wednesday) low or high of the week, the
//             consolidation Thursday reversal
//   bpr       balanced price range: a gap overlapping the opposing gap just before it
//   ogap      opening gaps: the CME weekly gap (NWOG) and daily gap (NDOG) as magnets, and their
//             consequent encroachment as the turn
// SMC
//   choch     a change of character after liquidity is taken, entered at the extreme order block (the
//             leg's origin), the decisional one (the last before the break) or the gap
//   mitig     the mitigation block: a failure swing (no new high) and the break — no liquidity taken
//   qm        the quasimodo (over and under): high, low, higher high, lower low — sold at the left shoulder
//   flip      the SR / supply–demand flip: a broken swing retested from the other side
//   sd        supply and demand: a base of small candles left by an explosive move, its first retest
//   wyckoff   the spring and the upthrust after distribution: a range run on one side and reclaimed
//   rejb      the rejection block: a long-wicked swing, its body run and rejected again
// ORB
//   orb       the opening range breakout (any of the opening ranges, the Asian range for London): a close
//             beyond the range or a retest of it; NR4 / NR7 / inside-day filters (Crabel)
//   orb5      the first candle (Zarattini, Barbon & Aziz): the first 5 / 15 / 30 minutes' direction, in
//             at the next candle, stop at its far end, held to the session's end
//   volbo     volatility breakout from the day's open: Crabel's stretch or Williams' share of yesterday's
//             range, NR4 / NR7 / ID-NR4 days, only early in the day
//   acd       Fisher's ACD: the A level beyond the opening range held for half the range's time, with the
//             pivot range as the filter; the failed A as the reversal
import { nyAt } from './time.mjs';

const MIN = 60_000;
const H = 3_600_000;

// ----- helpers (the same reads as the core models)
/**
 * the Judas run since t0: the FIRST side pushed past [lo, hi] by more than m (noise inside m is ignored), and that
 * side's extreme since. A bar that clears both sides at once is no Judas; for a range (lo < hi) a later clear run
 * of the other side before any close back inside cancels it too (both sides taken), while for a single price (an open) the run
 * back across is the reversal itself.
 */
export const judasRun = (e, st, key, t0, from, lo, hi, m) => {
  let r = st[key];
  if (!r || r.t0 !== t0) r = st[key] = { t0, j: barAt(e, from), side: 0, x: NaN, ix: -1, back: false };
  const point = lo === hi;
  for (let j = r.j; j <= e.i; j++) {
    const dn = e.s.l[j] < lo - m;
    const up = e.s.h[j] > hi + m;
    if (r.side === 0) {
      if (dn && up) r.side = 9;
      else if (dn) Object.assign(r, { side: 1, x: e.s.l[j], ix: j });
      else if (up) Object.assign(r, { side: -1, x: e.s.h[j], ix: j });
    } else if (r.side !== 9) {
      if (r.side > 0 ? e.s.l[j] < r.x : e.s.h[j] > r.x) Object.assign(r, { x: r.side > 0 ? e.s.l[j] : e.s.h[j], ix: j });
      // back across the level on a close: the turn has begun, a run of the far side from here is the delivery
      if ((e.s.c[j] - (r.side > 0 ? lo : hi)) * r.side > 0) r.back = true;
      if (!point && !r.back && (r.side > 0 ? up : dn)) r.side = 9;
    }
  }
  r.j = Math.max(r.j, e.i + 1);
  return r.side === 1 || r.side === -1 ? r : null;
};
const K_IDS = ['k17', 'k21', 'k1', 'k5', 'k9', 'k13'];
const K_PREV = { k21: 'k17', k1: 'k21', k5: 'k1', k9: 'k5', k13: 'k9', k17: 'k13' };
export const trig = (ev, kind, dir) => (kind === 'cisd' ? ev.cisd === dir : kind === 'mss' ? ev.mss?.dir === dir && ev.mss.displaced : kind === 'fvg' ? ev.fvg?.dir === dir : false);
export const hiSince = (e, from) => {
  let x = -Infinity;
  for (let j = Math.max(0, from); j <= e.i; j++) x = Math.max(x, e.s.h[j]);
  return x;
};
export const loSince = (e, from) => {
  let x = Infinity;
  for (let j = Math.max(0, from); j <= e.i; j++) x = Math.min(x, e.s.l[j]);
  return x;
};
/** the first bar at or after time t */
export const barAt = (e, t) => {
  const s = e.s.t;
  let lo = 0;
  let hi = s.length - 1;
  if (hi < 0 || s[hi] < t) return s.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (s[m] < t) lo = m + 1;
    else hi = m;
  }
  return lo;
};
/** the run of one side of a range since `from`: highs and lows of the bars since then */
export const runSince = (e, t) => {
  const j = barAt(e, t);
  return j > e.i ? null : { hi: hiSince(e, j), lo: loSince(e, j), j };
};
const HTF_KINDS = new Set(['htfH', 'htfL', 'pdh', 'pdl', 'pwh', 'pwl']);
const dayFilter = (e, f) => {
  const d = e.dstat;
  if (f === 'none') return true;
  if (!d) return false;
  if (f === 'nr4') return d.nr4;
  if (f === 'nr7') return d.nr7;
  if (f === 'idnr4') return d.nr4 && d.inside;
  return true;
};
const K_OF = { '9pm': 'k21', '1am': 'k1', '5am': 'k5', '9am': 'k9' };
const K_NEXT = { k17: 'k21', k21: 'k1', k1: 'k5', k5: 'k9', k9: 'k13', k13: 'k17' };
const OR_IDS = ['ny930·5', 'ny930·15', 'ny930·30', 'ny930·60', 'ldn·15', 'ldn·30', 'ldn·60', 'mid·15', 'mid·30', 'mid·60', 'utc·15', 'utc·30', 'utc·60', 'asia'];

/** a CRT read of range r1 (C1) by the run since it ended: one side raided, price back inside */
export function crtRead(e, r1, run) {
  if (!run) return 0;
  const raidH = run.hi > r1.h;
  const raidL = run.lo < r1.l;
  if (raidH === raidL) return 0;
  const p = e.price;
  if (p >= r1.h || p <= r1.l) return 0;
  return raidH ? -1 : 1;
}
export const crtTarget = (r1, dir, kind) => (kind === 'mid' ? (r1.h + r1.l) / 2 : kind === 'far' ? (dir < 0 ? r1.l : r1.h) : NaN);

// ----- the models' genes (each a list of choices, as in models.mjs)
export const SCHOOL_MODELS = {
  crt159: {
    name: 'CRT 1·5·9',
    title: 'CRT 1 am / 5 am / 9 am',
    school: 'CRT',
    ownTime: true,
    genes: { c1: ['9pm', '1am', '5am', '9am'], inside: [false, true], ctrig: ['close', 'c2cisd', 'c2mss', 'c3cisd'], ctgt: ['mid', 'far', 'liq'], key: ['none', 'pd', 'htfFvg'] },
  },
  crtDay: { name: 'CRT D/W', title: 'Daily / weekly CRT', school: 'CRT', genes: { ref: ['day', 'week'], trig: ['cisd', 'mss'], ctgt: ['mid', 'far', 'liq'], key: ['none', 'pd'] } },
  monday: {
    name: 'Monday',
    title: 'CRT Monday model',
    school: 'CRT',
    ownTime: true,
    styles: ['intraday'],
    genes: { mref: ['ny', 'utc'], days: ['tue', 'tuewed', 'wed', 'any'], trig: ['cisd', 'mss'], ctgt: ['mid', 'far', 'liq'], sess: ['any', 'kz'] },
  },
  crtJudas: {
    name: 'CRT Judas',
    title: 'CRT Judas (manipulation inside the candle)',
    school: 'CRT',
    ownTime: true,
    genes: { ctf: ['4h', 'day'], purge: [true, false], early: [0.25, 0.5], jmin: [0.5, 1, 2], jtrig: ['open', 'cisd', 'mss'], ctgt: ['mid', 'far', 'liq'] },
  },
  judas: {
    name: 'Judas',
    title: 'ICT Judas swing',
    school: 'ICT',
    ownTime: true,
    genes: { sess: ['london', 'ny', 'both', 'asia'], ref: ['mo', 'asia', 'pd', 'o830', 'o930', 'ldn'], jdays: ['any', 'tuethu'], jbias: ['none', 'pdc', 'wopen'], jmin: [0.5, 1, 2], jtrig: ['reclaim', 'cisd', 'mss'], late: [30, 60, 120], jtgt: ['asia', 'pd', 'mo', 'liq'] },
  },
  fpfvg: {
    name: '1st FVG',
    title: 'ICT first presented FVG',
    school: 'ICT',
    ownTime: true,
    genes: { open: ['ny930', 'mid', 'ldn'], until: [30, 60, 90], at: ['edge', 'ce'], stopAt: ['gap', 'swing'], needSweep: [false, true] },
  },
  venom: {
    name: 'OR raid',
    title: 'Opening range raid (ICT Venom)',
    school: 'ICT',
    ownTime: true,
    genes: { win: ['venom', 'ny930·30', 'ny930·60', 'asia', 'ldn·60'], late: [30, 90, 180], trig: ['cisd', 'mss', 'fvg'], rtgt: ['far', 'mid', 'liq'] },
  },
  macro: { name: 'Macro', title: 'ICT macros', school: 'ICT', ownTime: true, genes: { set: ['all', 'london', 'am', 'pm'], mtrig: ['fvg', 'cisd', 'raid'], needSweep: [true, false] } },
  mmxm: {
    name: 'MMXM',
    title: 'Market maker buy / sell model',
    school: 'ICT',
    genes: { consN: [12, 24, 48], consK: [1.5, 2.5, 4], legK: [3, 5, 8], poi: ['htf', 'fvg', 'any'], at: ['fvg', 'mkt'], mtgt: ['cons', 'mid', 'liq'] },
  },
  cbdr: {
    name: 'CBDR SD',
    title: 'CBDR / Asian range deviations',
    school: 'ICT',
    ownTime: true,
    genes: { rng: ['cbdr', 'asia', 'flout'], maxW: [0.15, 0.25, 0.4], sd: [1, 1.5, 2, 2.5, 3, 4], ent: ['limit', 'cisd'], ctgt: ['edge', 'mid', 'liq'] },
  },
  wprofile: { name: 'Week profile', title: 'ICT weekly profiles', school: 'ICT', ownTime: true, styles: ['intraday'], genes: { profile: ['tue', 'wed', 'thu'], trig: ['cisd', 'mss'], wtgt: ['pw', 'liq', 'rr'] } },
  bpr: { name: 'BPR', title: 'Balanced price range', school: 'ICT', genes: { within: [6, 12, 24], at: ['edge', 'ce'], needSweep: [false, true] } },
  ogap: { name: 'Open gaps', title: 'Opening gaps (NWOG / NDOG)', school: 'ICT', genes: { gap: ['nwog', 'ndog', 'any'], mode: ['magnet', 'ce'], trig: ['cisd', 'mss'], gtgt: ['near', 'ce', 'far'] } },
  choch: { name: 'CHoCH', title: 'SMC change of character', school: 'SMC', genes: { zone: ['extreme', 'decisional', 'fvg'], needSweep: [true, false], at: ['edge', 'mt'] } },
  mitig: { name: 'Mitigation', title: 'SMC mitigation block', school: 'SMC', genes: { at: ['edge', 'mt'], needDisp: [true, false] } },
  qm: { name: 'Quasimodo', title: 'Quasimodo (over and under)', school: 'SMC', genes: { at: ['ls', 'mid'], qtgt: ['ll', 'liq', 'rr'], needDisp: [false, true] } },
  flip: { name: 'SR flip', title: 'SR / supply-demand flip', school: 'SMC', genes: { needDisp: [false, true], stopAt: ['swing', 'atr'] } },
  sd: { name: 'S/D zone', title: 'Supply and demand zones', school: 'SMC', genes: { baseN: [1, 2, 3], baseK: [0.3, 0.5], legK: [1.5, 2, 3], at: ['prox', 'mid'] } },
  wyckoff: { name: 'Spring/UTAD', title: 'Wyckoff spring / upthrust', school: 'SMC', genes: { rangeN: [24, 48, 96], widthK: [2, 4, 6], confirm: ['close', 'cisd', 'sos'], wtgt: ['range', 'mid', 'liq'] } },
  rejb: { name: 'Rejection', title: 'Rejection block', school: 'SMC', genes: { wickK: [0.5, 0.6, 0.7], trig: ['close', 'cisd'] } },
  orb: {
    name: 'ORB',
    title: 'Opening range breakout',
    school: 'ORB',
    ownTime: true,
    genes: { or: OR_IDS, entry: ['close', 'retest'], filt: ['none', 'nr4', 'nr7', 'idnr4', 'narrow'], stopAt: ['far', 'mid'], otgt: ['rr', 'w1', 'w2'], until: [60, 180, 360] },
  },
  orb5: { name: 'First candle', title: 'First-candle ORB (Zarattini–Aziz)', school: 'ORB', ownTime: true, genes: { open: ['ny930', 'utc', 'mid', 'ldn'], len: [5, 15, 30], stopAt: ['or', 'atr'], eod: [true, false] } },
  volbo: {
    name: 'Vol breakout',
    title: 'Volatility breakout (Crabel / Williams)',
    school: 'ORB',
    ownTime: true,
    genes: { ref: ['stretch', 'range'], mult: [0.3, 0.5, 0.7, 1, 1.5], filt: ['none', 'nr4', 'nr7', 'idnr4'], early: [60, 180, 480, 1440], stopAt: ['other', 'open'], dopen: ['ny', 'utc'] },
  },
  acd: { name: 'ACD', title: 'ACD (Fisher)', school: 'ORB', ownTime: true, genes: { open: ['utc', 'ny930', 'mid'], len: [15, 30, 60], a: [0.1, 0.2, 0.3, 0.5], timeRule: [false, true], pivot: ['off', 'with'], mode: ['a', 'failed'] } },
};

// ----- the decisions: the engine `e` has just closed a bar; `ev` is what that bar did; `st` the bot's memory
export const SCHOOL_DECIDE = {
  crt159(e, g, st, ev) {
    const k1 = K_OF[g.c1];
    let r1 = e.win(k1);
    if (!r1 || r1.partial) return null;
    let k2 = K_NEXT[k1];
    let c2 = e.W[k2].cur;
    // an inside candle after the range (inside-bar CRT): the range holds, the next candle is the raid
    if (g.inside && c2 && c2.t0 === r1.t1 && c2.done && c2.h <= r1.h && c2.l >= r1.l) {
      k2 = K_NEXT[k2];
      const c3 = e.W[k2].cur;
      if (!c3 || c3.t0 !== c2.t1) return null;
      c2 = c3;
    }
    if (!c2 || c2.t0 < r1.t1 || c2.t0 - r1.t1 > 4 * H) return null;
    if (st.used === r1.t0) return null;
    const dir = crtRead(e, r1, { hi: c2.h, lo: c2.l });
    if (!dir) return null;
    const t = ev.t;
    if (g.ctrig === 'close') {
      // C2 closed back inside on this bar
      if (!c2.done || t < c2.t1 || t - c2.t1 >= e.tfMs) return null;
    } else if (g.ctrig === 'c3cisd') {
      if (!c2.done || t - c2.t1 > 90 * MIN || ev.cisd !== dir) return null;
      if (c2.c >= r1.h || c2.c <= r1.l) return null;
    } else {
      if (c2.done && t - c2.t1 >= e.tfMs) return null;
      if (!trig(ev, g.ctrig === 'c2cisd' ? 'cisd' : 'mss', dir)) return null;
    }
    if (g.key === 'pd' && (dir < 0 ? e.pd(r1.h) < 0.5 : e.pd(r1.l) > 0.5)) return null;
    const ext = dir < 0 ? Math.max(c2.h, hiSince(e, barAt(e, c2.t0))) : Math.min(c2.l, loSince(e, barAt(e, c2.t0)));
    if (g.key === 'htfFvg' && !e.hfvgs.some((z) => z.state !== 'inv' && z.dir === -dir && ext <= z.top + (z.top - z.bot) && ext >= z.bot - (z.top - z.bot))) return null;
    st.used = r1.t0;
    return { dir, stop: ext, target: crtTarget(r1, dir, g.ctgt), why: `${g.c1} candle ${dir < 0 ? 'high' : 'low'} raided` };
  },

  crtDay(e, g, st, ev) {
    const r1 = g.ref === 'day' ? e.prevDay : e.prevWeek;
    const c2 = g.ref === 'day' ? e.day : e.week;
    if (!r1 || !c2 || st.used === c2.t) return null;
    const dir = crtRead(e, r1, { hi: c2.h, lo: c2.l });
    if (!dir || !trig(ev, g.trig, dir)) return null;
    if (g.key === 'pd' && (dir < 0 ? e.pd(r1.h) < 0.5 : e.pd(r1.l) > 0.5)) return null;
    st.used = c2.t;
    return { dir, stop: dir < 0 ? c2.h : c2.l, target: crtTarget(r1, dir, g.ctgt), why: `${g.ref === 'day' ? "yesterday's" : "last week's"} ${dir < 0 ? 'high' : 'low'} raided` };
  },

  monday(e, g, st, ev) {
    const utc = g.mref === 'utc';
    const M = utc ? e.utcMon : e.weekDays.find((d) => d.wq === 0);
    if (!M) return null;
    const mt0 = utc ? M.t0 : M.t;
    const mt1 = utc ? M.t1 : M.t + 24 * H;
    if (ev.t - mt0 > 6 * 24 * H || ev.t < mt1) return null;
    // the weekday now (0 Monday … 4 Friday)
    const wd = utc ? (new Date(ev.t - 1).getUTCDay() + 6) % 7 : e.q?.wq;
    const ok = g.days === 'tue' ? wd === 1 : g.days === 'wed' ? wd === 2 : g.days === 'tuewed' ? wd === 1 || wd === 2 : wd >= 1 && wd <= 4;
    if (!ok || st.used === mt0) return null;
    if (g.sess === 'kz' && !(e.inKz('london') || e.inKz('ny'))) return null;
    const run = runSince(e, mt1);
    const dir = crtRead(e, M, run);
    if (!dir || !trig(ev, g.trig, dir)) return null;
    st.used = mt0;
    return { dir, stop: dir < 0 ? run.hi : run.lo, target: crtTarget(M, dir, g.ctgt), why: `Monday ${dir < 0 ? 'high' : 'low'} raided` };
  },

  judas(e, g, st, ev) {
    const q = e.q;
    if (!q) return null;
    // ICT: the Judas is most reliable Tuesday to Thursday
    if (g.jdays === 'tuethu' && !(q.wq >= 1 && q.wq <= 3)) return null;
    const off = ev.t - q.dayTrue;
    const sess = [];
    if (g.sess === 'asia') sess.push(['Asia', -4 * H, 0]);
    if (g.sess === 'london' || g.sess === 'both') sess.push(['London', 2 * H, 5 * H]);
    if (g.sess === 'ny' || g.sess === 'both') sess.push(['New York', 7 * H, 10 * H]);
    const S = sess.find(([, a, b]) => off >= a && off < b);
    if (!S) return null;
    const [name, a] = S;
    const s0 = q.dayTrue + a;
    if (st.used === s0) return null;
    const A = e.win('asia');
    const asia = A && !A.partial && A.t1 <= s0 && s0 - A.t1 < 12 * H ? A : null;
    const C = e.win('cbdr');
    const cbdr = C && !C.partial && C.t1 <= s0 && s0 - C.t1 < 12 * H ? C : null;
    const ny = name === 'New York';
    // the level the false move runs past (and the time its run is counted from)
    let lo;
    let hi;
    let word;
    let from = s0;
    if (g.ref === 'mo') {
      // in Asia the midnight open is still to come: the 18:00 open stands in for it
      lo = hi = name === 'Asia' ? e.day?.o : e.midnightOpen;
      word = name === 'Asia' ? 'the 18:00 open' : 'the midnight open';
    } else if (g.ref === 'asia') {
      // in Asia itself, the range before it: the central bank dealers range
      const R = name === 'Asia' ? cbdr : asia;
      if (!R) return null;
      lo = R.l;
      hi = R.h;
      word = name === 'Asia' ? 'the CBDR' : 'the Asian range';
    } else if (g.ref === 'pd') {
      if (!e.prevDay) return null;
      lo = e.prevDay.l;
      hi = e.prevDay.h;
      word = "yesterday's range";
    } else if (g.ref === 'ldn') {
      // New York runs London's high or low
      if (!ny) return null;
      const j2 = barAt(e, q.dayTrue + 2 * H);
      const j5 = barAt(e, q.dayTrue + 5 * H);
      if (j5 > e.i || j5 <= j2) return null;
      hi = -Infinity;
      lo = Infinity;
      for (let j = j2; j < j5; j++) {
        hi = Math.max(hi, e.s.h[j]);
        lo = Math.min(lo, e.s.l[j]);
      }
      word = "London's range";
    } else {
      // the 8:30 or 9:30 open: New York only, the run counted from that minute
      if (!ny) return null;
      const at = q.dayTrue + (g.ref === 'o930' ? 9.5 : 8.5) * H;
      const j = barAt(e, at);
      if (j > e.i) return null;
      lo = hi = e.s.o[j];
      word = g.ref === 'o930' ? 'the 9:30 open' : 'the 8:30 open';
      from = at;
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(e.atr > 0)) return null;
    const r = judasRun(e, st, 'jr', s0, from, lo, hi, g.jmin * e.atr);
    if (!r) return null;
    const dir = r.side;
    const ext = r.x;
    if (ev.t - e.s.t[r.ix] > g.late * MIN) return null;
    // against the day's direction
    if (g.jbias === 'pdc') {
      const P = e.prevDay;
      if (!P || (P.c > (P.h + P.l) / 2 ? 1 : -1) !== dir) return null;
    } else if (g.jbias === 'wopen') {
      const wo = e.week?.o;
      const so = e.s.o[Math.min(e.i, barAt(e, s0))];
      if (!Number.isFinite(wo) || (so > wo ? 1 : -1) !== dir) return null;
    }
    // back across the level
    const lvl = dir > 0 ? lo : hi;
    if ((e.price - lvl) * dir <= 0) return null;
    if (g.jtrig === 'reclaim') {
      if (e.i < 1 || (e.s.c[e.i - 1] - lvl) * dir > 0) return null;
    } else if (!trig(ev, g.jtrig, dir)) return null;
    const mo = name === 'Asia' ? e.day?.o : e.midnightOpen;
    const target = g.jtgt === 'asia' ? (asia ? (dir > 0 ? asia.h : asia.l) : NaN) : g.jtgt === 'pd' ? ((dir > 0 ? e.prevDay?.h : e.prevDay?.l) ?? NaN) : g.jtgt === 'mo' ? (Number.isFinite(mo) && g.ref !== 'mo' ? mo : NaN) : NaN;
    if (Number.isFinite(target) && (target - e.price) * dir <= 0) return null;
    st.used = s0;
    return { dir, stop: ext, target, why: `${name} Judas ${dir > 0 ? 'below' : 'above'} ${word}` };
  },

  crtJudas(e, g, st, ev) {
    let cur;
    let prev;
    let len;
    if (g.ctf === 'day') {
      if (!e.day || !e.prevDay) return null;
      cur = { t0: e.day.t, o: e.day.o };
      prev = e.prevDay;
      len = 24 * H;
    } else {
      const k = K_IDS.find((id) => {
        const c = e.W[id]?.cur;
        return c && !c.done && ev.t >= c.t0 && ev.t < c.t1;
      });
      if (!k) return null;
      cur = e.W[k].cur;
      const pw = e.W[K_PREV[k]];
      prev = pw?.cur?.done && pw.cur.t1 === cur.t0 ? pw.cur : pw?.prev?.t1 === cur.t0 ? pw.prev : null;
      if (cur.partial || !prev) return null;
      len = 4 * H;
    }
    if (st.used === cur.t0) return null;
    const into = ev.t - cur.t0;
    // the turn comes before the candle's last quarter (the distribution needs time)
    if (into > 0.75 * len) return null;
    if (!(e.atr > 0)) return null;
    const o = cur.o;
    // the Judas: the candle's first clear run past its open, its extreme printed early (and past the previous candle's)
    const r = judasRun(e, st, 'cr', cur.t0, cur.t0, o, o, g.jmin * e.atr);
    if (!r || e.s.t[r.ix] >= cur.t0 + g.early * len) return null;
    const dir = r.side;
    if (g.purge && (dir > 0 ? r.x >= prev.l : r.x <= prev.h)) return null;
    // back through the open, and back inside the previous candle's range when it was purged
    if ((e.price - o) * dir <= 0) return null;
    if (g.purge && (e.price <= prev.l || e.price >= prev.h)) return null;
    if (g.jtrig === 'open') {
      if (e.i < 1 || (e.s.c[e.i - 1] - o) * dir > 0) return null;
    } else if (!trig(ev, g.jtrig, dir)) return null;
    const target = crtTarget(prev, dir, g.ctgt);
    if (Number.isFinite(target) && (target - e.price) * dir <= 0) return null;
    st.used = cur.t0;
    return { dir, stop: r.x, target, why: `${g.ctf === 'day' ? 'daily' : '4H'} candle Judas ${dir > 0 ? 'below' : 'above'} its open${g.purge ? ', previous candle purged' : ''}` };
  },

  fpfvg(e, g, st, ev) {
    const z = ev.fvg;
    if (!z) return null;
    const w = e.W[`${g.open}·5`]?.cur;
    if (!w || w.partial) return null;
    const ta = w.t0;
    if (st.used === ta || ev.t > ta + g.until * MIN) return null;
    // all three candles of the gap printed after the open
    const j = Math.max(0, z.i - 1);
    if (e.s.t[j] < ta) return null;
    st.used = ta;
    const dir = z.dir;
    if (g.needSweep && !e.recentSweep(-dir, e.i, 12)) return null;
    const stop = g.stopAt === 'gap' ? (dir > 0 ? z.bot : z.top) : dir > 0 ? Math.min(e.s.l[j], e.s.l[z.i], e.s.l[e.i]) : Math.max(e.s.h[j], e.s.h[z.i], e.s.h[e.i]);
    return { dir, type: 'limit', entry: g.at === 'ce' ? z.ce : dir > 0 ? z.top : z.bot, stop, why: `first gap after the ${g.open === 'ny930' ? '9:30' : g.open === 'mid' ? 'midnight' : 'London'} open` };
  },

  venom(e, g, st, ev) {
    const W = e.win(g.win);
    if (!W || W.partial || ev.t <= W.t1 || ev.t - W.t1 > g.late * MIN || st.used === W.t0) return null;
    const run = runSince(e, W.t1);
    const dir = crtRead(e, W, run);
    if (!dir || !trig(ev, g.trig, dir)) return null;
    st.used = W.t0;
    const stop = dir < 0 ? run.hi : run.lo;
    const target = g.rtgt === 'far' ? (dir < 0 ? W.l : W.h) : g.rtgt === 'mid' ? (W.h + W.l) / 2 : NaN;
    if (g.trig === 'fvg') {
      const z = ev.fvg;
      return { dir, type: 'limit', entry: dir > 0 ? z.top : z.bot, stop, target, why: `${g.win} range ${dir < 0 ? 'high' : 'low'} run, gap` };
    }
    return { dir, stop, target, why: `${g.win} range ${dir < 0 ? 'high' : 'low'} run` };
  },

  macro(e, g, st, ev) {
    if (!e.inMacro(g.set)) return null;
    let o = null;
    if (g.mtrig === 'fvg' && ev.fvg) {
      const z = ev.fvg;
      const j = Math.max(0, z.i - 1);
      o = { dir: z.dir, type: 'limit', entry: z.dir > 0 ? z.top : z.bot, stop: z.dir > 0 ? Math.min(e.s.l[j], e.s.l[z.i]) : Math.max(e.s.h[j], e.s.h[z.i]) };
    } else if (g.mtrig === 'cisd' && ev.cisd) o = { dir: ev.cisd, stop: ev.cisdExt };
    else if (g.mtrig === 'raid') {
      const sw = ev.sweeps.filter((x) => x.raid).pop();
      if (sw) o = { dir: -sw.side, stop: sw.ext };
    }
    if (!o || !Number.isFinite(o.stop)) return null;
    if (g.needSweep && g.mtrig !== 'raid' && !e.recentSweep(-o.dir, e.i, 6)) return null;
    return { ...o, why: 'in the macro' };
  },

  mmxm(e, g, st, ev) {
    const m = ev.mss;
    if (!m || !m.displaced || !m.sweep) return null;
    const dir = m.dir;
    if (g.poi === 'htf' && !HTF_KINDS.has(m.sweep.kind)) return null;
    if (g.poi === 'fvg' && !e.hfvgs.some((z) => z.state !== 'inv' && z.dir === dir && m.origin >= z.bot - (z.top - z.bot) && m.origin <= z.top + (z.top - z.bot))) return null;
    // the original consolidation: a tight run of consN bars before the leg, the leg away from it at least legK ATRs
    const s = e.s;
    const atr = e.atr;
    let cons = null;
    for (let end = m.originI - 1; end >= Math.max(g.consN, m.originI - 8 * g.consN); end -= Math.max(2, g.consN >> 2)) {
      let hi = -Infinity;
      let lo = Infinity;
      for (let x = end - g.consN + 1; x <= end; x++) {
        hi = Math.max(hi, s.h[x]);
        lo = Math.min(lo, s.l[x]);
      }
      if (hi - lo > g.consK * atr) continue;
      const leg = dir > 0 ? lo - m.origin : m.origin - hi;
      if (leg < g.legK * atr) continue;
      cons = { hi, lo };
      break;
    }
    if (!cons) return null;
    const target = g.mtgt === 'cons' ? (dir > 0 ? cons.lo : cons.hi) : g.mtgt === 'mid' ? (cons.hi + cons.lo) / 2 : NaN;
    const o = { dir, stop: m.origin, target, why: `${dir > 0 ? 'buy' : 'sell'} model: back to the consolidation` };
    if (g.at === 'fvg' && m.fvg) return { ...o, type: 'limit', entry: dir > 0 ? m.fvg.top : m.fvg.bot };
    return o;
  },

  cbdr(e, g, st, ev) {
    const W = e.win(g.rng);
    const datr = e.dayAtr;
    if (!W || W.partial || !(datr > 0) || ev.t <= W.t1 || ev.t - W.t1 > 16 * H) return null;
    const top = g.rng === 'cbdr' ? W.bh : W.h;
    const bot = g.rng === 'cbdr' ? W.bl : W.l;
    const w = top - bot;
    if (!(w > 0) || w > g.maxW * datr) return null;
    const p = e.price;
    for (const dir of [1, -1]) {
      const key = `${W.t0}${dir}`;
      if (st[key]) continue;
      const lvl = dir > 0 ? bot - g.sd * w : top + g.sd * w;
      const target = g.ctgt === 'edge' ? (dir > 0 ? bot : top) : g.ctgt === 'mid' ? (top + bot) / 2 : NaN;
      if (g.ent === 'limit') {
        if (Math.abs(p - lvl) > e.atr * 1.5 || (p - lvl) * dir < 0) continue;
        st[key] = 1;
        return { dir, type: 'limit', entry: lvl, stop: lvl - dir * Math.max(0.5 * w, 0.5 * e.atr), target, why: `${g.sd} SD of the ${g.rng}` };
      }
      const run = runSince(e, W.t1);
      if (!run || (dir > 0 ? run.lo > lvl : run.hi < lvl) || ev.cisd !== dir) continue;
      st[key] = 1;
      return { dir, stop: dir > 0 ? run.lo : run.hi, target, why: `${g.sd} SD of the ${g.rng}, turned` };
    }
    return null;
  },

  wprofile(e, g, st, ev) {
    const q = e.q;
    const day = e.day;
    if (!q || !day || st.used === day.t) return null;
    const want = { tue: 1, wed: 2, thu: 3 }[g.profile];
    if (q.wq !== want || !(q.q === 1 || q.q === 2)) return null;
    const before = e.weekDays.filter((d) => d.wq < want);
    if (before.length < want) return null;
    const bh = Math.max(...before.map((d) => d.h));
    const bl = Math.min(...before.map((d) => d.l));
    // the consolidation Thursday: Monday to Wednesday held inside three days' range
    if (g.profile === 'thu' && !(bh - bl <= 3 * (e.dayAtr || Infinity))) return null;
    for (const dir of [1, -1]) {
      const took = dir > 0 ? day.l < bl : day.h > bh;
      if (!took || !trig(ev, g.trig, dir)) continue;
      st.used = day.t;
      const pw = e.prevWeek;
      const target = g.wtgt === 'pw' && pw ? (dir > 0 ? Math.max(pw.h, bh) : Math.min(pw.l, bl)) : NaN;
      return { dir, stop: dir > 0 ? day.l : day.h, target, why: `${g.profile === 'thu' ? 'consolidation Thursday' : g.profile === 'tue' ? 'Tuesday' : 'Wednesday'} ${dir > 0 ? 'low' : 'high'} of the week` };
    }
    return null;
  },

  bpr(e, g, st, ev) {
    const z = ev.bpr;
    if (!z || z.gapI > g.within) return null;
    const dir = z.dir;
    if (g.needSweep && !e.recentSweep(-dir, e.i, g.within + 4)) return null;
    const ext = dir > 0 ? loSince(e, z.oldI - 1) : hiSince(e, z.oldI - 1);
    return { dir, type: 'limit', entry: g.at === 'ce' ? z.ce : dir > 0 ? z.top : z.bot, stop: ext, why: 'balanced price range' };
  },

  ogap(e, g, st, ev) {
    const p = e.price;
    const datr = e.dayAtr || 3 * e.atr;
    const gaps = e.gaps.filter((x) => !x.filled && (g.gap === 'any' || x.kind === g.gap) && ev.t - x.t < 10 * 24 * H);
    if (!gaps.length) return null;
    for (const dir of [1, -1]) {
      if (!trig(ev, g.trig, dir)) continue;
      const ext = ev.mss?.dir === dir ? ev.mss.origin : ev.cisdExt;
      if (!Number.isFinite(ext)) continue;
      if (g.mode === 'magnet') {
        // the nearest unfilled gap ahead, within a day and a half's range
        const ahead = gaps.filter((x) => (dir > 0 ? x.bot > p : x.top < p) && Math.abs((dir > 0 ? x.bot : x.top) - p) <= 1.5 * datr).sort((a, b) => Math.abs(a.ce - p) - Math.abs(b.ce - p))[0];
        if (!ahead) continue;
        const target = g.gtgt === 'near' ? (dir > 0 ? ahead.bot : ahead.top) : g.gtgt === 'ce' ? ahead.ce : dir > 0 ? ahead.top : ahead.bot;
        return { dir, stop: ext, target, why: `toward the ${ahead.kind.toUpperCase()}` };
      }
      // the turn at the gap's consequent encroachment, away from the side price came from
      const at = gaps.find((x) => Math.abs(ext - x.ce) <= 0.5 * e.atr + 0.1 * (x.top - x.bot));
      if (!at) continue;
      return { dir, stop: ext, why: `${at.kind.toUpperCase()} CE held` };
    }
    return null;
  },

  choch(e, g, st, ev) {
    const m = ev.mss;
    if (!m || !m.displaced || !m.against) return null;
    if (g.needSweep && !m.sweep) return null;
    const dir = m.dir;
    const s = e.s;
    let z = null;
    if (g.zone === 'extreme') z = m.ob;
    else if (g.zone === 'fvg') z = m.fvg ? { top: m.fvg.top, bot: m.fvg.bot, mt: m.fvg.ce } : null;
    else {
      // the decisional block: the last opposing candle before the candle that broke
      for (let x = m.i - 1; x > m.originI; x--) {
        if (dir > 0 ? s.c[x] < s.o[x] : s.c[x] > s.o[x]) {
          z = { top: s.h[x], bot: s.l[x], mt: (s.o[x] + s.c[x]) / 2 };
          break;
        }
      }
    }
    if (!z || !(z.top > z.bot)) return null;
    const entry = g.at === 'mt' ? z.mt : dir > 0 ? z.top : z.bot;
    const stop = g.zone === 'extreme' ? m.origin : dir > 0 ? z.bot : z.top;
    return { dir, type: 'limit', entry, stop, why: `CHoCH, ${g.zone} ${g.zone === 'fvg' ? 'gap' : 'block'}` };
  },

  mitig(e, g, st, ev) {
    const m = ev.mss;
    if (!m || m.sweep || (g.needDisp && !m.displaced)) return null;
    const dir = m.dir;
    // the failure swing: the leg's origin did not take the last external swing on its side
    const sw = (dir > 0 ? e.sl : e.sh).filter((x) => x.i < m.originI).pop();
    if (!sw || (dir > 0 ? m.origin <= sw.px : m.origin >= sw.px)) return null;
    const s = e.s;
    for (let x = m.originI; x >= Math.max(0, m.originI - 5); x--) {
      if (dir > 0 ? s.c[x] < s.o[x] : s.c[x] > s.o[x]) {
        const top = s.h[x];
        const bot = s.l[x];
        const entry = g.at === 'mt' ? (s.o[x] + s.c[x]) / 2 : dir > 0 ? top : bot;
        return { dir, type: 'limit', entry, stop: m.origin, why: 'mitigation block after a failure swing' };
      }
    }
    return null;
  },

  qm(e, g, st, ev) {
    const b = e.lastBos;
    if (!b || b.i !== e.i) return null;
    const dir = b.dir;
    // bearish: H (left shoulder) → L → HH (head) → close below L; the sell is back at H
    const P = dir < 0 ? e.sh : e.sl;
    const L = (dir < 0 ? e.sl : e.sh).filter((x) => Math.abs(x.px - b.px) < 1e-12).pop();
    if (!L || P.length < 2) return null;
    const head = P[P.length - 1];
    const ls = P[P.length - 2];
    if (!(ls.i < L.i && L.i < head.i)) return null;
    if (dir < 0 ? head.px <= ls.px : head.px >= ls.px) return null;
    if (g.needDisp && Math.abs(e.s.c[e.i] - e.s.o[e.i]) < e.dispK * e.atr) return null;
    const entry = g.at === 'ls' ? ls.px : (ls.px + head.px) / 2;
    const low = dir < 0 ? loSince(e, head.i) : hiSince(e, head.i);
    const target = g.qtgt === 'll' ? low : NaN;
    if (g.qtgt === 'rr') return { dir, type: 'limit', entry, stop: head.px, why: 'quasimodo left shoulder' };
    return { dir, type: 'limit', entry, stop: head.px, target, why: 'quasimodo left shoulder' };
  },

  flip(e, g, st, ev) {
    const b = e.lastBos;
    if (!b || b.i !== e.i) return null;
    const dir = b.dir;
    if (g.needDisp && Math.abs(e.s.c[e.i] - e.s.o[e.i]) < e.dispK * e.atr) return null;
    let stop;
    if (g.stopAt === 'swing') {
      const x = (dir > 0 ? e.isl : e.ish)[(dir > 0 ? e.isl : e.ish).length - 1];
      stop = x ? x.px : NaN;
    } else stop = b.px - dir * e.atr;
    if (!Number.isFinite(stop) || (b.px - stop) * dir <= 0) return null;
    return { dir, type: 'limit', entry: b.px, stop, why: `${dir > 0 ? 'resistance' : 'support'} flipped` };
  },

  sd(e, g, st, ev) {
    const s = e.s;
    const i = e.i;
    const atr = e.atr;
    st.zones ??= [];
    // a new zone: an explosive candle after 1..baseN small ones
    const body = Math.abs(s.c[i] - s.o[i]);
    if (body >= g.legK * atr) {
      let n = 0;
      while (n < g.baseN && i - 1 - n >= 0 && Math.abs(s.c[i - 1 - n] - s.o[i - 1 - n]) <= g.baseK * atr) n++;
      if (n >= 1) {
        const dir = s.c[i] > s.o[i] ? 1 : -1;
        let hi = -Infinity;
        let lo = Infinity;
        let bh = -Infinity;
        let bl = Infinity;
        for (let x = i - n; x < i; x++) {
          hi = Math.max(hi, s.h[x]);
          lo = Math.min(lo, s.l[x]);
          bh = Math.max(bh, s.o[x], s.c[x]);
          bl = Math.min(bl, s.o[x], s.c[x]);
        }
        st.zones.push({ dir, prox: dir > 0 ? bh : bl, dist: dir > 0 ? lo : hi, i });
        if (st.zones.length > 10) st.zones.shift();
      }
    }
    const p = e.price;
    for (const z of st.zones) {
      if (z.used || i - z.i < 2) continue;
      if (z.dir > 0 ? s.c[i] < z.dist : s.c[i] > z.dist) {
        z.used = true;
        continue;
      }
      // approaching a fresh zone from the right side
      const away = (p - z.prox) * z.dir;
      if (away < 0 || away > atr) continue;
      z.used = true;
      const entry = g.at === 'prox' ? z.prox : (z.prox + z.dist) / 2;
      return { dir: z.dir, type: 'limit', entry, stop: z.dist, why: `fresh ${z.dir > 0 ? 'demand' : 'supply'}` };
    }
    return null;
  },

  wyckoff(e, g, st, ev) {
    const s = e.s;
    const i = e.i;
    if (i < g.rangeN + 8) return null;
    // the range: the rangeN bars before the last few
    let hi = -Infinity;
    let lo = Infinity;
    for (let x = i - g.rangeN - 4; x < i - 4; x++) {
      hi = Math.max(hi, s.h[x]);
      lo = Math.min(lo, s.l[x]);
    }
    if (hi - lo > g.widthK * e.atr) return null;
    for (const dir of [1, -1]) {
      // the spring (below the range low, reclaimed) or the upthrust (above the high, lost) in the last 4 bars
      let k = -1;
      for (let x = i - 3; x <= i; x++) if (dir > 0 ? s.l[x] < lo : s.h[x] > hi) k = x;
      if (k < 0) continue;
      const ext = dir > 0 ? loSince(e, k) : hiSince(e, k);
      const back = dir > 0 ? s.c[i] > lo : s.c[i] < hi;
      if (!back) continue;
      const ok = g.confirm === 'close' ? k === i : g.confirm === 'cisd' ? ev.cisd === dir : dir > 0 ? s.c[i] > (hi + lo) / 2 && s.c[i - 1] <= (hi + lo) / 2 : s.c[i] < (hi + lo) / 2 && s.c[i - 1] >= (hi + lo) / 2;
      if (!ok || st.used === k) continue;
      st.used = k;
      const target = g.wtgt === 'range' ? (dir > 0 ? hi : lo) : g.wtgt === 'mid' ? (hi + lo) / 2 : NaN;
      return { dir, stop: ext, target, why: dir > 0 ? 'spring' : 'upthrust' };
    }
    return null;
  },

  rejb(e, g, st, ev) {
    const s = e.s;
    st.blocks ??= [];
    // a new external swing with a long wick is a rejection block
    for (const [list, dir] of [
      [e.sh, -1],
      [e.sl, 1],
    ]) {
      const sw = list[list.length - 1];
      if (!sw || st[`last${dir}`] === sw.i) continue;
      st[`last${dir}`] = sw.i;
      const x = sw.i;
      const rng = s.h[x] - s.l[x];
      if (!(rng > 0)) continue;
      const wick = dir < 0 ? s.h[x] - Math.max(s.o[x], s.c[x]) : Math.min(s.o[x], s.c[x]) - s.l[x];
      if (wick < g.wickK * rng) continue;
      st.blocks.push({ dir, body: dir < 0 ? Math.max(s.o[x], s.c[x]) : Math.min(s.o[x], s.c[x]), ext: dir < 0 ? s.h[x] : s.l[x], i: x });
      if (st.blocks.length > 8) st.blocks.shift();
    }
    const i = e.i;
    for (const b of st.blocks) {
      if (b.used || i <= b.i + 1) continue;
      const pokeNow = b.dir < 0 ? s.h[i] > b.body : s.l[i] < b.body;
      if (b.dir < 0 ? s.c[i] > b.ext : s.c[i] < b.ext) {
        b.used = true;
        continue;
      }
      if (pokeNow && !b.pokeI) b.pokeI = i;
      if (!b.pokeI) continue;
      const ok = g.trig === 'close' ? b.pokeI === i && (b.dir < 0 ? s.c[i] < b.body : s.c[i] > b.body) : ev.cisd === b.dir && i - b.pokeI <= 3;
      if (!ok) {
        if (i - b.pokeI > 3) b.used = true;
        continue;
      }
      b.used = true;
      return { dir: b.dir, stop: b.ext, why: 'rejection block' };
    }
    return null;
  },

  orb(e, g, st, ev) {
    const W = e.win(g.or);
    if (!W || W.partial || ev.t <= W.t1 || ev.t - W.t1 > g.until * MIN || st.used === W.t0) return null;
    if (g.filt === 'narrow' ? !(W.h - W.l <= 0.25 * (e.dayAtr || 0)) : !dayFilter(e, g.filt)) return null;
    const i = e.i;
    const c = e.s.c[i];
    const pc = e.s.c[i - 1];
    let dir = 0;
    if (c > W.h && !(pc > W.h && e.s.t[i - 1] >= W.t1)) dir = 1;
    else if (c < W.l && !(pc < W.l && e.s.t[i - 1] >= W.t1)) dir = -1;
    if (!dir) return null;
    st.used = W.t0;
    const w = W.h - W.l;
    const stop = g.stopAt === 'far' ? (dir > 0 ? W.l : W.h) : (W.h + W.l) / 2;
    const edge = dir > 0 ? W.h : W.l;
    const target = g.otgt === 'w1' ? edge + dir * w : g.otgt === 'w2' ? edge + dir * 2 * w : NaN;
    const o = { dir, stop, target, why: `${g.or} range broken` };
    return g.entry === 'retest' ? { ...o, type: 'limit', entry: edge } : o;
  },

  orb5(e, g, st, ev) {
    const W = e.W[`${g.open}·${g.len}`]?.cur;
    if (!W || !W.done || W.partial || st.used === W.t0) return null;
    if (ev.t < W.t1 || ev.t - W.t1 >= e.tfMs) return null;
    st.used = W.t0;
    if (Math.abs(W.c - W.o) < 0.05 * e.atr) return null;
    const dir = W.c > W.o ? 1 : -1;
    const p = e.price;
    const datr = e.dayAtr;
    const stop = g.stopAt === 'or' ? (dir > 0 ? W.l : W.h) : datr > 0 ? p - dir * 0.1 * datr : NaN;
    if (!Number.isFinite(stop)) return null;
    const o = { dir, stop, why: `first ${g.len} minutes ${dir > 0 ? 'up' : 'down'}` };
    if (!g.eod) return o;
    // held to the session's end: 16:00 New York after the 9:30 open, else to the end of the day
    const end = g.open === 'ny930' ? nyAt(ev.t, 16, 0) : g.open === 'utc' ? Math.ceil(ev.t / (24 * H)) * 24 * H : e.q.dayStart + 24 * H;
    const hold = Math.round((end - ev.t) / MIN);
    if (hold < 10) return null;
    return { ...o, hold, far: true };
  },

  volbo(e, g, st, ev) {
    const utc = g.dopen === 'utc';
    const D = utc ? e.W.utcDay.cur : e.day;
    if (!D) return null;
    const t0 = utc ? D.t0 : D.t;
    if (utc && D.partial) return null;
    if (ev.t - t0 > g.early * MIN || st.used === t0) return null;
    if (!dayFilter(e, g.filt)) return null;
    const base = g.ref === 'stretch' ? e.dstat?.stretch10 : e.prevDay ? e.prevDay.h - e.prevDay.l : NaN;
    if (!(base > 0)) return null;
    const up = D.o + g.mult * base;
    const dn = D.o - g.mult * base;
    const i = e.i;
    const c = e.s.c[i];
    const pc = e.s.c[i - 1];
    let dir = 0;
    if (c > up && pc <= up) dir = 1;
    else if (c < dn && pc >= dn) dir = -1;
    if (!dir) return null;
    st.used = t0;
    return { dir, stop: g.stopAt === 'other' ? (dir > 0 ? dn : up) : D.o, why: `${g.mult}× ${g.ref === 'stretch' ? 'stretch' : "yesterday's range"} from the open` };
  },

  acd(e, g, st, ev) {
    const W = e.win(`${g.open}·${g.len}`);
    const datr = e.dayAtr;
    if (!W || W.partial || !(datr > 0) || ev.t <= W.t1 || ev.t - W.t1 > 12 * H) return null;
    if (st.w !== W.t0) Object.assign(st, { w: W.t0, aUp: false, aDn: false, upSince: 0, dnSince: 0, done: false, hi: -Infinity, lo: Infinity });
    if (st.done) return null;
    const i = e.i;
    const c = e.s.c[i];
    st.hi = Math.max(st.hi, e.s.h[i]);
    st.lo = Math.min(st.lo, e.s.l[i]);
    const A = g.a * datr;
    const aUp = W.h + A;
    const aDn = W.l - A;
    const need = g.timeRule ? (g.len / 2) * MIN : 0;
    // the A held for half the opening range's time (Fisher's time rule)
    st.upSince = c > aUp ? st.upSince || ev.t : 0;
    st.dnSince = c < aDn ? st.dnSince || ev.t : 0;
    const pv = e.dstat?.pivot;
    if (g.mode === 'a') {
      for (const dir of [1, -1]) {
        const since = dir > 0 ? st.upSince : st.dnSince;
        if (!since || ev.t - since < need) continue;
        if (g.pivot === 'with' && (!pv || (dir > 0 ? c <= pv.hi : c >= pv.lo))) continue;
        st.done = true;
        return { dir, stop: dir > 0 ? W.l : W.h, why: `A ${dir > 0 ? 'up' : 'down'} held` };
      }
      return null;
    }
    // the failed A: an A made, then a close through the far side of the opening range
    if (st.hi > aUp) st.aUp = true;
    if (st.lo < aDn) st.aDn = true;
    if (st.aUp && c < W.l) {
      st.done = true;
      return { dir: -1, stop: st.hi, why: 'failed A up' };
    }
    if (st.aDn && c > W.h) {
      st.done = true;
      return { dir: 1, stop: st.lo, why: 'failed A down' };
    }
    return null;
  },
};

// ----- words

const ORW = (id) => {
  if (id === 'asia') return 'Asian range';
  const [a, n] = id.split('·');
  return `${{ ny930: '9:30', ldn: 'London', mid: 'midnight', utc: '00:00 UTC' }[a]} ${n}m range`;
};

export function schoolWords(model, g) {
  switch (model) {
    case 'crt159':
      return [`${g.c1} 4H range`, g.inside ? 'inside bars allowed' : '', { close: 'on C2 close', c2cisd: 'C2 CISD', c2mss: 'C2 MSS', c3cisd: 'C3 CISD' }[g.ctrig], { mid: 'to 50%', far: 'to the far side', liq: 'to liquidity' }[g.ctgt], { none: '', pd: 'premium/discount', htfFvg: 'into an HTF gap' }[g.key]];
    case 'crtDay':
      return [g.ref === 'day' ? 'daily range' : 'weekly range', `${g.trig.toUpperCase()} entry`, { mid: 'to 50%', far: 'to the far side', liq: 'to liquidity' }[g.ctgt], g.key === 'pd' ? 'premium/discount' : ''];
    case 'monday':
      return [g.mref === 'utc' ? 'UTC Monday' : 'New York Monday', { tue: 'Tuesday raid', wed: 'Wednesday raid', tuewed: 'Tue/Wed raid', any: 'any weekday raid' }[g.days], `${g.trig.toUpperCase()} entry`, { mid: 'to 50%', far: 'to the far side', liq: 'to liquidity' }[g.ctgt], g.sess === 'kz' ? 'killzones' : ''];
    case 'judas':
      return [{ london: 'London Judas', ny: 'New York Judas', both: 'London / New York Judas', asia: 'Asian Judas' }[g.sess], { mo: 'past the midnight open', asia: 'past the Asian range', pd: "past yesterday's high/low", o830: 'past the 8:30 open', o930: 'past the 9:30 open', ldn: "past London's high/low" }[g.ref], g.jdays === 'tuethu' ? 'Tue–Thu' : '', { none: '', pdc: "against yesterday's close", wopen: 'against the weekly open' }[g.jbias], `by ${g.jmin}× ATR`, { reclaim: 'on the reclaim', cisd: 'CISD entry', mss: 'MSS entry' }[g.jtrig], `turn within ${g.late}m`, { asia: 'to the Asian range far side', pd: "to yesterday's far side", mo: 'to the midnight open', liq: 'to liquidity' }[g.jtgt]];
    case 'crtJudas':
      return [g.ctf === 'day' ? 'daily candle' : '4H candle', g.purge ? 'purges the previous candle' : 'past the open', `in the first ${g.early * 100}%`, `by ${g.jmin}× ATR`, { open: 'back through the open', cisd: 'CISD entry', mss: 'MSS entry' }[g.jtrig], { mid: 'to 50%', far: 'to the far side', liq: 'to liquidity' }[g.ctgt]];
    case 'fpfvg':
      return [`after the ${{ ny930: '9:30', mid: 'midnight', ldn: 'London' }[g.open]} open`, `within ${g.until}m`, g.at === 'ce' ? 'at CE' : 'at the edge', g.stopAt === 'gap' ? 'stop past the gap' : 'stop at the swing', g.needSweep ? 'after a sweep' : ''];
    case 'venom':
      return [g.win === 'venom' ? '8:00–9:30 range' : ORW(g.win), `raid within ${g.late}m`, `${g.trig.toUpperCase()} entry`, { far: 'to the far side', mid: 'to 50%', liq: 'to liquidity' }[g.rtgt]];
    case 'macro':
      return [{ all: 'every macro', london: 'London macros', am: 'NY AM macros', pm: 'NY PM macros' }[g.set], { fvg: 'gap entry', cisd: 'CISD entry', raid: 'raid entry' }[g.mtrig], g.needSweep ? 'after a sweep' : ''];
    case 'mmxm':
      return [`${g.consN}-bar consolidation`, `leg ≥ ${g.legK} ATR`, { htf: 'at HTF liquidity', fvg: 'at an HTF gap', any: '' }[g.poi], g.at === 'fvg' ? 'gap entry' : 'market entry', { cons: 'to the consolidation', mid: 'to its middle', liq: 'to liquidity' }[g.mtgt]];
    case 'cbdr':
      return [g.rng === 'cbdr' ? 'CBDR' : g.rng === 'asia' ? 'Asian range' : 'flout', `≤ ${g.maxW} day ATR`, `${g.sd} SD`, g.ent === 'limit' ? 'resting at the SD' : 'CISD at the SD', { edge: 'back to the range', mid: 'to its middle', liq: 'to liquidity' }[g.ctgt]];
    case 'wprofile':
      return [{ tue: 'Tuesday low/high of week', wed: 'Wednesday low/high of week', thu: 'consolidation Thursday reversal' }[g.profile], `${g.trig.toUpperCase()} entry`, { pw: "to last week's extreme", liq: 'to liquidity', rr: `${g.rr}R` }[g.wtgt]];
    case 'bpr':
      return [`gaps within ${g.within} bars`, g.at === 'ce' ? 'at CE' : 'at the edge', g.needSweep ? 'after a sweep' : ''];
    case 'ogap':
      return [{ nwog: 'weekly CME gap', ndog: 'daily CME gap', any: 'CME gaps' }[g.gap], g.mode === 'magnet' ? 'as a magnet' : 'CE turn', `${g.trig.toUpperCase()} entry`, g.mode === 'magnet' ? { near: 'to the near edge', ce: 'to CE', far: 'to the far edge' }[g.gtgt] : ''];
    case 'choch':
      return [`${g.zone} ${g.zone === 'fvg' ? 'gap' : 'block'}`, g.needSweep ? 'after a sweep' : '', g.at === 'mt' ? 'at mean threshold' : 'at the edge'];
    case 'mitig':
      return [g.at === 'mt' ? 'at mean threshold' : 'at the edge', g.needDisp ? 'displaced break' : ''];
    case 'qm':
      return [g.at === 'ls' ? 'at the left shoulder' : 'shoulder–head middle', g.needDisp ? 'displaced break' : '', { ll: 'to the new low', liq: 'to liquidity', rr: `${g.rr}R` }[g.qtgt]];
    case 'flip':
      return ['retest of the broken swing', g.needDisp ? 'displaced break' : '', g.stopAt === 'swing' ? 'stop at the swing' : 'stop 1 ATR'];
    case 'sd':
      return [`base ≤ ${g.baseN}`, `leg ≥ ${g.legK} ATR`, g.at === 'prox' ? 'at the proximal line' : 'at the middle'];
    case 'wyckoff':
      return [`${g.rangeN}-bar range`, `≤ ${g.widthK} ATR`, { close: 'on the reclaim', cisd: 'CISD', sos: 'sign of strength' }[g.confirm], { range: 'to the far side', mid: 'to its middle', liq: 'to liquidity' }[g.wtgt]];
    case 'rejb':
      return [`wick ≥ ${Math.round(g.wickK * 100)}%`, g.trig === 'close' ? 'on the close back' : 'CISD'];
    case 'orb':
      return [ORW(g.or), g.entry === 'retest' ? 'retest entry' : 'close entry', g.filt === 'none' ? '' : g.filt === 'narrow' ? 'narrow range days' : `${g.filt.toUpperCase()} days`, g.stopAt === 'far' ? 'stop at the far side' : 'stop at 50%', { rr: `${g.rr}R`, w1: '1× range', w2: '2× range' }[g.otgt], `within ${g.until}m`];
    case 'orb5':
      return [`first ${g.len}m after ${{ ny930: '9:30', utc: '00:00 UTC', mid: 'midnight', ldn: 'London' }[g.open]}`, g.stopAt === 'or' ? 'stop at the candle' : 'stop 10% day ATR', g.eod ? 'held to the close' : ''];
    case 'volbo':
      return [`${g.mult}× ${g.ref === 'stretch' ? 'stretch' : "yesterday's range"}`, g.dopen === 'utc' ? 'UTC open' : 'New York open', g.filt === 'none' ? '' : `${g.filt.toUpperCase()} days`, `first ${g.early >= 60 ? `${g.early / 60}h` : `${g.early}m`}`, g.stopAt === 'other' ? 'stop at the other side' : 'stop at the open'];
    case 'acd':
      return [`${{ utc: '00:00 UTC', ny930: '9:30', mid: 'midnight' }[g.open]} ${g.len}m range`, `A = ${g.a} day ATR`, g.timeRule ? 'held half the range time' : '', g.pivot === 'with' ? 'pivot filter' : '', g.mode === 'failed' ? 'failed A' : 'A breakout'];
    default:
      return null;
  }
}

/** models whose targets come from their own reading (no generic target words) */
export const OWN_TARGET = new Set(['judas', 'crtJudas', 'crt159', 'crtDay', 'monday', 'venom', 'mmxm', 'cbdr', 'wprofile', 'ogap', 'qm', 'wyckoff', 'orb']);

export const SCHOOL_SOURCES = {
  crt159: 'CRT 1/5/9 am: the 4-hour candles on the New York 17:00 grid — the range, the raid that closes back in, the delivery (Asia range, London manipulation, New York distribution).',
  crtDay: 'CRT on the daily and weekly candle: yesterday or last week as the range, today or this week as the raid and the close back inside.',
  monday: "CRT Monday model: Monday's range as the week's reference candle; Tuesday or Wednesday raids one side and the week delivers to the other.",
  judas: "ICT Judas swing: the false move early in London (2:00–5:00 New York) or New York (7:00–10:00) against the day's direction — past the midnight open, the Asian range, yesterday's high or low or the 8:30 open — then the reversal; the stop past the false move's extreme.",
  crtJudas: "CRT Judas: the manipulation leg inside the range candle (AMD in one candle) — its first part runs past its open and purges the previous candle's high or low, then turns back through the open and delivers to the previous candle's far side.",
  fpfvg: 'ICT first presented fair value gap: the first gap all of whose candles print after the 9:30 open (also midnight and London), entered on the retrace.',
  venom: 'ICT Venom / opening range: the 8:00–9:30 range (or the 9:30–10:00 opening range, Asia, London) run on one side after it forms, then the turn back to the other.',
  macro: 'ICT macros: 2:33, 4:03, 8:50, 9:50, 10:50, 11:50, 13:10, 15:15 New York — windows when liquidity is sought or a gap rebalanced.',
  mmxm: 'ICT market maker buy/sell model: original consolidation → engineered run into a higher-timeframe level → smart money reversal → back to the consolidation.',
  cbdr: "ICT central bank dealers range (14:00–20:00), Asian range and flout: when narrow, 1–4 of their widths beyond them frame the day's high and low.",
  wprofile: 'ICT weekly profiles: the classic Tuesday (or Wednesday) low or high of the week, and the consolidation Thursday reversal.',
  bpr: 'ICT balanced price range: a gap overlapping the opposing gap left just before it — price that has been offered both ways.',
  ogap: 'ICT opening gaps on crypto: the CME weekly gap (Friday 17:00 vs Sunday 18:00 New York) and the daily one, as magnets and at their consequent encroachment.',
  choch: 'SMC change of character: a break against the trend after liquidity is taken, entered at the extreme or the decisional order block, or the gap.',
  mitig: 'SMC mitigation block: a failure swing that makes no new extreme, then the break — the last opposing candle retested.',
  qm: 'Quasimodo / over-and-under: high, low, higher high, lower low; the entry back at the left shoulder, the stop past the head.',
  flip: 'SR flip: a broken swing level retested from the other side (supply turned demand, resistance turned support).',
  sd: 'Supply and demand: a base of small candles left by an explosive move (rally-base-rally, drop-base-drop), traded on its first retest.',
  wyckoff: 'Wyckoff spring and upthrust: a tight range run on one side and reclaimed — the stops taken before the move.',
  rejb: 'ICT rejection block: the long wick at a swing; the body run again and rejected.',
  orb: 'Opening range breakout (Crabel; the London breakout of the Asian range): a close beyond the opening range, with NR4 / NR7 / inside-day filters.',
  orb5: "Zarattini, Barbon & Aziz (2023–24): the first 5 minutes' direction after the open, in at the next candle, stop at its far end, out at the close.",
  volbo: "Volatility breakout from the open: Crabel's stretch (the average smaller excursion from the open) or Williams' share of yesterday's range; early entries, NR days.",
  acd: "Mark Fisher's ACD: the A level beyond the opening range held for half the range's time, with the pivot range; the failed A as the reversal.",
};

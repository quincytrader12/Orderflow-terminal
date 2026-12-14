// The named models the deep research found missing, each written from its rules (where the teachers
// disagree, the disagreement is a gene and the breeder tests both).
//
// ICT
//   osok      One Shot One Kill: last week's high or low raided early in the week (London or New York),
//             the turn, toward last week's other side — one trade a week
//   lcr       London close reversal (10:00–12:00 New York): after a morning that ran far from the
//             midnight open, the turn back — to a 20% or 50% retracement of the day, or the open itself
//   pmSess    the New York PM session: the morning (9:30–12:00) or lunch (12:00–13:30) range raided
//             after 13:30, the turn, toward its other side; out by 16:00
//   lastHour  the last hour (15:00 / 15:15–16:00): continuation to the day's extreme in the direction of
//             the day, or a raid of the New York session's extreme and the turn back to its open
//   ipda      the IPDA 20 / 40 / 60-day ranges: their extreme raided and rejected (back to the middle or
//             the other side), or broken with a close (on toward the longer range's extreme)
//   tsoup     Raschke's turtle soup: a new 20- (or 55-) bar extreme whose previous one is at least a few
//             bars old, rejected on the close — or, "plus one", closed beyond and reclaimed on the next
//   adr       the average daily range spent: once the day has travelled its usual range, the run to a
//             new extreme turns back toward the midnight open or the day's middle
//   propBlock the propulsion block: an order block formed on a tap of an older one, entered on its
//             return (body middle or edge)
//   lvoid     the liquidity void: two or three large one-sided candles with no overlap — a level price
//             returns to (entered at its middle), or a magnet once delivery turns back toward it
// SMC
//   contExt   continuation from the extreme: with the swing trend, inducement taken, then the extreme
//             order block of the leg (in discount for longs, premium for shorts), toward the weak high/low
//   wyLps     Wyckoff's last point of support / supply: a spring (upthrust) out of a tight range, the sign
//             of strength (weakness) through the range's middle or edge, then the first held pullback
// CRT
//   crtPlus   the purge rules: wick close (TWS) or body close (TBS) back inside, the 50% strength filter,
//             the double purge (both sides taken, direction by the close against the middle), and the
//             range held through inside candles (the mother candle)
// ORB / auction
//   orbFade   the failed opening-range breakout: a close outside the range, back inside within a few
//             bars — faded to the middle or the far side; optionally only when the break took yesterday's
//             high or low (turtle soup at the open)
//   ib        the Initial Balance (the first hour): its break with 0.5 / 1 / 2 range extensions, or the
//             fade of an extension back to it; narrow and wide balance filters
//   openType  Dalton's open types: the open drive, the open test drive and the open rejection reverse,
//             read from the first 15 or 30 minutes
//   momo      intraday momentum (Gao et al.; on bitcoin Shen et al.): the first half hour's direction
//             (from the last close) held over the last half hour or hour of the day
import { ny } from './time.mjs';
import { barAt, crtRead, crtTarget, hiSince, loSince, runSince, trig } from './schools.mjs';

const MIN = 60_000;
const H = 3_600_000;

/** the high and low of the bars that start in [t0, t1), or null */
const hiLo = (e, t0, t1) => {
  let h = -Infinity;
  let l = Infinity;
  for (let j = barAt(e, t0); j <= e.i && e.s.t[j] < t1; j++) {
    if (e.s.h[j] > h) h = e.s.h[j];
    if (e.s.l[j] < l) l = e.s.l[j];
  }
  return h > -Infinity ? { h, l } : null;
};
/** the close at time T: the last bar that ended by then */
const closeAt = (e, T) => {
  const j = barAt(e, T) - 1;
  return j >= 0 && j <= e.i && e.s.t[j] + e.tfMs <= T + 1 ? e.s.c[j] : NaN;
};

export const MORE_MODELS = {
  osok: {
    name: 'OSOK',
    title: 'ICT One Shot One Kill',
    school: 'ICT',
    ownTime: true,
    styles: ['intraday'],
    genes: { odays: ['tue', 'montue', 'tuewed'], osess: ['london', 'ny', 'both'], otrig: ['cisd', 'mss'], ostop: ['swing', 'week'], otgt: ['pw', 'mid', 'rr'] },
  },
  lcr: { name: 'LC reversal', title: 'ICT London close reversal', school: 'ICT', ownTime: true, genes: { lwin: ['10', '1030'], move: [0.3, 0.5, 0.8], ltrig: ['cisd', 'mss'], ltgt: ['r20', 'r50', 'mo'] } },
  pmSess: { name: 'PM session', title: 'ICT New York PM session', school: 'ICT', ownTime: true, genes: { pref: ['am', 'lunch'], pstart: ['1330', '1400'], ptrig: ['cisd', 'mss'], ptgt: ['opp', 'mid', 'liq'] } },
  lastHour: { name: 'Last hour', title: 'ICT last-hour model', school: 'ICT', ownTime: true, genes: { lmode: ['cont', 'raid'], lstart: [900, 915], lref: ['mo', 'o930'] } },
  ipda: { name: 'IPDA', title: 'ICT IPDA 20 / 40 / 60-day ranges', school: 'ICT', styles: ['intraday'], genes: { look: [20, 40, 60], imode: ['raid', 'run'], itrig: ['cisd', 'mss'], itgt: ['mid', 'far', 'liq'] } },
  tsoup: { name: 'TS (Raschke)', title: 'Turtle soup (Raschke) / plus one', school: 'ICT', genes: { tsN: [20, 55], tsGap: [3, 4, 6], plus1: [false, true] } },
  adr: { name: 'ADR', title: 'ICT average daily range exhaustion', school: 'ICT', genes: { adrK: [0.8, 1, 1.25], atrig: ['cisd', 'mss'], atgt: ['mo', 'mid', 'liq'] } },
  propBlock: { name: 'Propulsion', title: 'ICT propulsion block', school: 'ICT', genes: { pat: ['mt', 'edge'], pstop: ['ob', 'old'] } },
  lvoid: { name: 'Liq. void', title: 'ICT liquidity void', school: 'ICT', genes: { vN: [2, 3], vK: [2, 3, 5], vmode: ['ce', 'magnet'] } },
  contExt: { name: 'Cont. extreme', title: 'SMC continuation from the extreme', school: 'SMC', genes: { cat: ['edge', 'mt'], cpd: [true, false], xtgt: ['weak', 'liq'] } },
  wyLps: { name: 'LPS/LPSY', title: 'Wyckoff last point of support / supply', school: 'SMC', genes: { rangeN: [24, 48, 96], widthK: [2, 4, 6], sosAt: ['mid', 'edge'], wtgt2: ['width', 'liq'] } },
  crtPlus: { name: 'CRT purge', title: 'CRT purge rules (TBS / TWS, 50%, double purge, inside)', school: 'CRT', genes: { cclose: ['tws', 'tbs'], str50: [false, true], dp: [false, true], inside: [false, true], ctgt: ['mid', 'far', 'liq'] } },
  orbFade: {
    name: 'ORB fade',
    title: 'Failed opening-range breakout',
    school: 'ORB',
    ownTime: true,
    genes: { fwin: ['ny930·15', 'ny930·30', 'ny930·60', 'ldn·30', 'utc·30', 'asia'], failN: [2, 4, 8], funtil: [60, 180], ftgt: ['mid', 'far', 'rr'], needPd: [false, true] },
  },
  ib: { name: 'IB', title: 'Initial Balance', school: 'ORB', ownTime: true, genes: { ibo: ['ny930', 'utc', 'ldn'], imode: ['break', 'fade'], ext: [0.5, 1, 2], iwidth: ['any', 'narrow', 'wide'], istop: ['far', 'mid'], iuntil: [120, 360] } },
  openType: { name: 'Open type', title: 'Open types (Dalton)', school: 'ORB', ownTime: true, genes: { oto: ['ny930', 'utc', 'mid'], otn: [15, 30], otype: ['od', 'otd', 'orr', 'any'] } },
  momo: { name: 'Intraday mom.', title: 'Intraday momentum (first → last half hour)', school: 'ORB', ownTime: true, genes: { mday: ['ny', 'utc'], mth: [0, 0.1, 0.25], mlast: [30, 60], mstop: [0.1, 0.2] } },
};

export const MORE_DECIDE = {
  osok(e, g, st, ev) {
    const q = e.q;
    const W = e.week;
    const P = e.prevWeek;
    if (!q || !W || !P || st.used === W.t) return null;
    const day = { tue: q.wq === 1, montue: q.wq <= 1, tuewed: q.wq === 1 || q.wq === 2 }[g.odays];
    if (!day) return null;
    const m = ny(ev.t - 1).min;
    const inL = m >= 120 && m < 300;
    const inN = m >= 420 && m < 600;
    if (!(g.osess === 'london' ? inL : g.osess === 'ny' ? inN : inL || inN)) return null;
    const raidH = W.h > P.h;
    const raidL = W.l < P.l;
    if (raidH === raidL) return null;
    const dir = raidH ? -1 : 1;
    const p = e.price;
    if (p >= P.h || p <= P.l || !trig(ev, g.otrig, dir)) return null;
    st.used = W.t;
    const target = g.otgt === 'pw' ? (dir > 0 ? P.h : P.l) : g.otgt === 'mid' ? (P.h + P.l) / 2 : NaN;
    // the stop past the swing that shifted, or past the week's extreme (often too far for one trade)
    const stop = g.ostop === 'week' ? (dir > 0 ? W.l : W.h) : dir > 0 ? loSince(e, e.i - 12) : hiSince(e, e.i - 12);
    return { dir, stop, target, why: `One Shot One Kill: last week's ${dir > 0 ? 'low' : 'high'} raided` };
  },

  lcr(e, g, st, ev) {
    const q = e.q;
    const mo = e.midnightOpen;
    const datr = e.dayAtr;
    if (!q || !Number.isFinite(mo) || !(datr > 0) || st.used === q.dayTrue) return null;
    const off = ev.t - q.dayTrue;
    if (off <= (g.lwin === '1030' ? 10.5 : 10) * H || off > 12 * H) return null;
    const r = runSince(e, q.dayTrue);
    if (!r) return null;
    const up = r.hi - mo;
    const dn = mo - r.lo;
    // the morning ran far one way: the reversal is against it
    const dir = up >= g.move * datr && up > dn ? -1 : dn >= g.move * datr && dn > up ? 1 : 0;
    if (!dir || !trig(ev, g.ltrig, dir)) return null;
    st.used = q.dayTrue;
    const ext = dir < 0 ? r.hi : r.lo;
    const target = g.ltgt === 'mo' ? mo : ext + dir * (g.ltgt === 'r20' ? 0.2 : 0.5) * (r.hi - r.lo);
    return { dir, stop: ext, target, why: `London close reversal of the morning's ${dir < 0 ? 'rally' : 'decline'}` };
  },

  pmSess(e, g, st, ev) {
    const q = e.q;
    if (!q || st.used === q.dayTrue) return null;
    const s0 = q.dayTrue + (g.pstart === '1400' ? 14 : 13.5) * H;
    const end = q.dayTrue + 16 * H;
    if (ev.t <= s0 || ev.t >= end - 10 * MIN) return null;
    const R = g.pref === 'am' ? hiLo(e, q.dayTrue + 9.5 * H, q.dayTrue + 12 * H) : hiLo(e, q.dayTrue + 12 * H, q.dayTrue + 13.5 * H);
    if (!R) return null;
    const run = runSince(e, s0);
    const dir = crtRead(e, R, run);
    if (!dir || !trig(ev, g.ptrig, dir)) return null;
    st.used = q.dayTrue;
    const target = g.ptgt === 'opp' ? (dir > 0 ? R.h : R.l) : g.ptgt === 'mid' ? (R.h + R.l) / 2 : NaN;
    return { dir, stop: dir > 0 ? run.lo : run.hi, target, hold: Math.round((end - ev.t) / MIN), why: `PM session raid of the ${g.pref === 'am' ? 'morning' : 'lunch'} ${dir > 0 ? 'low' : 'high'}` };
  },

  lastHour(e, g, st, ev) {
    const q = e.q;
    if (!q || st.used === q.dayTrue) return null;
    const s0 = q.dayTrue + g.lstart * MIN;
    const end = q.dayTrue + 16 * H;
    if (ev.t <= s0 || ev.t >= end - 5 * MIN) return null;
    const j930 = barAt(e, q.dayTrue + 9.5 * H);
    const ref = g.lref === 'mo' ? e.midnightOpen : j930 <= e.i ? e.s.o[j930] : NaN;
    if (!Number.isFinite(ref)) return null;
    const hold = Math.round((end - ev.t) / MIN);
    const p = e.price;
    if (g.lmode === 'cont') {
      if (ev.t - s0 > e.tfMs) return null;
      st.used = q.dayTrue;
      if (Math.abs(p - ref) < 0.25 * e.atr) return null;
      const dir = p > ref ? 1 : -1;
      // the draw: the day's extreme on that side
      const target = dir > 0 ? e.day.h : e.day.l;
      const stop = dir > 0 ? loSince(e, barAt(e, s0 - H)) : hiSince(e, barAt(e, s0 - H));
      return { dir, stop, target, hold, why: `last hour with the day, ${dir > 0 ? 'above' : 'below'} the ${g.lref === 'mo' ? 'midnight' : '9:30'} open` };
    }
    const R = hiLo(e, q.dayTrue + 9.5 * H, s0);
    if (!R) return null;
    const run = runSince(e, s0);
    const dir = crtRead(e, R, run);
    if (!dir || ev.cisd !== dir) return null;
    st.used = q.dayTrue;
    return { dir, stop: dir > 0 ? run.lo : run.hi, target: ref, hold, why: `last hour raid of the session ${dir > 0 ? 'low' : 'high'}` };
  },

  ipda(e, g, st, ev) {
    const D = e.dayHist;
    const day = e.day;
    if (!D || D.length < g.look || !day || st.used === day.t) return null;
    const range = (n) => {
      let h = -Infinity;
      let l = Infinity;
      for (let x = D.length - n; x < D.length; x++) {
        if (D[x].h > h) h = D[x].h;
        if (D[x].l < l) l = D[x].l;
      }
      return { h, l };
    };
    const R = range(g.look);
    const p = e.price;
    if (g.imode === 'raid') {
      const raidH = day.h > R.h;
      const raidL = day.l < R.l;
      if (raidH === raidL) return null;
      const dir = raidH ? -1 : 1;
      if (p >= R.h || p <= R.l || !trig(ev, g.itrig, dir)) return null;
      st.used = day.t;
      return { dir, stop: dir > 0 ? day.l : day.h, target: crtTarget(R, dir, g.itgt), why: `IPDA ${g.look}-day ${dir > 0 ? 'low' : 'high'} raided` };
    }
    const c = e.s.c[e.i];
    const pc = e.s.c[e.i - 1];
    const dir = c > R.h && pc <= R.h ? 1 : c < R.l && pc >= R.l ? -1 : 0;
    if (!dir || !trig(ev, g.itrig, dir)) return null;
    st.used = day.t;
    // on toward the longer lookback's extreme, if it lies beyond
    const next = g.look < 60 && D.length >= g.look + 20 ? range(g.look + 20) : null;
    const target = next ? (dir > 0 ? next.h : next.l) : NaN;
    return { dir, stop: dir > 0 ? loSince(e, e.i - 6) : hiSince(e, e.i - 6), target, why: `IPDA ${g.look}-day ${dir > 0 ? 'high' : 'low'} broken` };
  },

  tsoup(e, g, st, ev) {
    const s = e.s;
    const i = e.i;
    const N = g.tsN;
    if (i < N + 2) return null;
    // plus one: yesterday's bar closed beyond the old extreme; today closes back
    const pd = st.pend;
    if (pd && pd.i === i - 1) {
      st.pend = null;
      if ((s.c[i] - pd.lvl) * pd.dir > 0) return { dir: pd.dir, stop: pd.dir > 0 ? Math.min(pd.ext, s.l[i]) : Math.max(pd.ext, s.h[i]), why: `turtle soup plus one: ${N}-bar ${pd.dir > 0 ? 'low' : 'high'} reclaimed` };
    }
    for (const dir of [1, -1]) {
      // the previous N-bar extreme (before this bar), at least tsGap bars old
      let x = dir > 0 ? Infinity : -Infinity;
      let xi = -1;
      for (let j = i - N; j < i; j++) {
        const v = dir > 0 ? s.l[j] : s.h[j];
        if (dir > 0 ? v < x : v > x) {
          x = v;
          xi = j;
        }
      }
      if (i - xi < g.tsGap) continue;
      if (!(dir > 0 ? s.l[i] < x : s.h[i] > x)) continue;
      const ext = dir > 0 ? s.l[i] : s.h[i];
      if ((s.c[i] - x) * dir > 0) {
        if (g.plus1) continue;
        return { dir, stop: ext, why: `turtle soup: new ${N}-bar ${dir > 0 ? 'low' : 'high'} rejected` };
      }
      if (g.plus1 && (s.c[i] - x) * dir < 0) st.pend = { dir, lvl: x, ext, i };
    }
    return null;
  },

  adr(e, g, st, ev) {
    const D = e.day;
    const datr = e.dayAtr;
    if (!D || !(datr > 0) || st.used === D.t) return null;
    if (D.h - D.l < g.adrK * datr) return null;
    for (const dir of [1, -1]) {
      const ext = dir > 0 ? D.l : D.h;
      // the day's extreme printed in the last few bars, then delivery turns
      const fresh = dir > 0 ? loSince(e, e.i - 5) <= ext : hiSince(e, e.i - 5) >= ext;
      if (!fresh || !trig(ev, g.atrig, dir)) continue;
      st.used = D.t;
      const mo = e.midnightOpen;
      const target = g.atgt === 'mo' ? (Number.isFinite(mo) ? mo : NaN) : g.atgt === 'mid' ? (D.h + D.l) / 2 : NaN;
      return { dir, stop: ext, target, why: `the day has run ${((D.h - D.l) / datr).toFixed(1)}× its average range` };
    }
    return null;
  },

  propBlock(e, g, st, ev) {
    const b = ev.mss;
    if (!b?.ob || !b.displaced) return null;
    const z = b.ob;
    const dir = z.dir;
    const s = e.s;
    // the new block's candle traded into an older block of the same side and held it
    const old = e.obs.find((x) => x !== z && x.dir === dir && x.state !== 'broken' && x.i < z.i - 1 && (dir > 0 ? s.l[z.i] <= x.top && s.l[z.i] >= x.bot : s.h[z.i] >= x.bot && s.h[z.i] <= x.top));
    if (!old) return null;
    const entry = g.pat === 'mt' ? z.mt : dir > 0 ? z.top : z.bot;
    const stop = g.pstop === 'old' ? (dir > 0 ? old.bot : old.top) : dir > 0 ? z.bot : z.top;
    return { dir, type: 'limit', entry, stop, why: 'propulsion block (a block on a block)' };
  },

  lvoid(e, g, st, ev) {
    const s = e.s;
    const i = e.i;
    const n = g.vN;
    if (i < n + 2) return null;
    // the void: n one-sided, large-bodied candles, each closing past the one before's extreme
    const d = s.c[i] > s.o[i] ? 1 : -1;
    let ok = true;
    for (let j = i - n + 1; j <= i && ok; j++) {
      const rng = s.h[j] - s.l[j];
      if (!(rng > 0) || (s.c[j] - s.o[j]) * d < 0.6 * rng) ok = false;
      else if (j > i - n + 1 && (d > 0 ? s.c[j] <= s.h[j - 1] : s.c[j] >= s.l[j - 1])) ok = false;
    }
    const top = d > 0 ? s.h[i] : s.h[i - n + 1];
    const bot = d > 0 ? s.l[i - n + 1] : s.l[i];
    if (ok && top - bot >= g.vK * e.atr) {
      const v = { dir: d, top, bot, ce: (top + bot) / 2, i };
      if (g.vmode === 'ce') return { dir: d, type: 'limit', entry: v.ce, stop: d > 0 ? bot : top, why: 'liquidity void, entered at its middle' };
      st.v = v;
      return null;
    }
    // the magnet: delivery turns back toward an unfilled void
    const v = st.v;
    if (!v || g.vmode !== 'magnet') return null;
    if (i - v.i > 48 || (v.dir > 0 ? s.l[i] <= v.ce : s.h[i] >= v.ce)) {
      st.v = null;
      return null;
    }
    if (ev.cisd !== -v.dir) return null;
    st.v = null;
    return { dir: -v.dir, stop: v.dir > 0 ? hiSince(e, v.i) : loSince(e, v.i), target: v.ce, why: 'back into the liquidity void' };
  },

  contExt(e, g, st, ev) {
    const dir = e.trend;
    const idm = e.idm;
    if (!dir || !idm || idm.dir !== dir || !ev.idmSwept || st.used === idm.i) return null;
    // the extreme order block: the deepest live one in the leg since the last opposite external swing
    const sw = dir > 0 ? e.sl[e.sl.length - 1] : e.sh[e.sh.length - 1];
    if (!sw) return null;
    let z = null;
    for (const x of e.obs) {
      if (x.dir !== dir || x.state === 'broken' || x.i < sw.i - 6) continue;
      if (!z || (dir > 0 ? x.bot < z.bot : x.top > z.top)) z = x;
    }
    if (!z) return null;
    const entry = g.cat === 'mt' ? z.mt : dir > 0 ? z.top : z.bot;
    if (g.cpd && (dir > 0 ? e.pd(entry) >= 0.5 : e.pd(entry) <= 0.5)) return null;
    st.used = idm.i;
    const R = e.range();
    const target = g.xtgt === 'weak' && R ? (dir > 0 ? R.hi : R.lo) : NaN;
    return { dir, type: 'limit', entry, stop: dir > 0 ? Math.min(z.bot, sw.px) : Math.max(z.top, sw.px), target, why: 'inducement taken, the extreme order block' };
  },

  wyLps(e, g, st, ev) {
    const s = e.s;
    const i = e.i;
    if (i < g.rangeN + 8) return null;
    if (st.ph && i - st.ph.k > 3 * g.rangeN) st.ph = null;
    if (!st.ph) {
      // phase C: the spring (upthrust) out of a tight range, closed back inside
      let hi = -Infinity;
      let lo = Infinity;
      for (let x = i - g.rangeN - 4; x < i - 4; x++) {
        hi = Math.max(hi, s.h[x]);
        lo = Math.min(lo, s.l[x]);
      }
      if (hi - lo > g.widthK * e.atr) return null;
      for (const dir of [1, -1]) {
        let k = -1;
        for (let x = i - 3; x <= i; x++) if (dir > 0 ? s.l[x] < lo : s.h[x] > hi) k = x;
        if (k < 0 || st.last === k || !(dir > 0 ? s.c[i] > lo : s.c[i] < hi)) continue;
        st.last = k;
        st.ph = { dir, hi, lo, ext: dir > 0 ? loSince(e, k) : hiSince(e, k), k: i, sos: false };
        return null;
      }
      return null;
    }
    const P = st.ph;
    const dir = P.dir;
    if (dir > 0 ? s.l[i] < P.ext : s.h[i] > P.ext) {
      st.ph = null;
      return null;
    }
    // phase D: the sign of strength (weakness) through the middle or the far edge
    if (!P.sos) {
      const lvl = g.sosAt === 'mid' ? (P.hi + P.lo) / 2 : dir > 0 ? P.hi : P.lo;
      if ((s.c[i] - lvl) * dir > 0) P.sos = true;
      return null;
    }
    // the last point of support (supply): a pullback that holds inside the range's side, and the turn
    if (dir > 0 ? s.l[i] < P.lo : s.h[i] > P.hi) {
      st.ph = null;
      return null;
    }
    if (ev.cisd !== dir) return null;
    st.ph = null;
    const w = P.hi - P.lo;
    const target = g.wtgt2 === 'width' ? (dir > 0 ? P.hi + w : P.lo - w) : NaN;
    return { dir, stop: dir > 0 ? loSince(e, i - 6) : hiSince(e, i - 6), target, why: dir > 0 ? 'last point of support' : 'last point of supply' };
  },

  crtPlus(e, g, st, ev) {
    const hs = e.hs;
    const j = hs.c.length - 1;
    if (j < 2 || st.hj === j) return null;
    st.hj = j;
    // only on the bar the higher candle closed with
    if (ev.t - (hs.t[j] + e.htfMs) >= e.tfMs) return null;
    let R = { h: hs.h[j - 1], l: hs.l[j - 1] };
    let mother = false;
    if (g.inside && hs.h[j - 1] <= hs.h[j - 2] && hs.l[j - 1] >= hs.l[j - 2]) {
      R = { h: hs.h[j - 2], l: hs.l[j - 2] };
      mother = true;
    }
    const o = hs.o[j];
    const c = hs.c[j];
    const h = hs.h[j];
    const l = hs.l[j];
    // back inside: the body (TBS) or just the close (TWS)
    const back = g.cclose === 'tbs' ? Math.max(o, c) < R.h && Math.min(o, c) > R.l : c < R.h && c > R.l;
    if (!back) return null;
    const up = h > R.h;
    const dn = l < R.l;
    const mid = (R.h + R.l) / 2;
    let dir = 0;
    if (up && dn) {
      if (!g.dp) return null;
      dir = c < mid ? -1 : 1;
    } else if (up) dir = -1;
    else if (dn) dir = 1;
    else return null;
    // strong: closed beyond the range's middle on the far side of the purge
    if (g.str50 && (dir < 0 ? c >= mid : c <= mid)) return null;
    const what = up && dn ? 'double purge' : `${dir < 0 ? 'high' : 'low'} purged`;
    return { dir, stop: dir < 0 ? h : l, target: crtTarget(R, dir, g.ctgt), why: `CRT ${what}${mother ? ' of the mother candle' : ''}, ${g.cclose === 'tbs' ? 'body' : 'close'} back inside` };
  },

  orbFade(e, g, st, ev) {
    const W = e.win(g.fwin);
    if (!W || W.partial || ev.t <= W.t1 || ev.t - W.t1 > g.funtil * MIN) return null;
    if (st.w !== W.t0) Object.assign(st, { w: W.t0, br: 0, bi: -1, done: false });
    if (st.done) return null;
    const i = e.i;
    const c = e.s.c[i];
    if (!st.br) {
      st.br = c > W.h ? 1 : c < W.l ? -1 : 0;
      st.bi = i;
      if (st.br && g.needPd) {
        // turtle soup at the open: the break also ran yesterday's high (low)
        const P = e.prevDay;
        const j = barAt(e, W.t0);
        if (!P || !(st.br > 0 ? hiSince(e, j) > P.h : loSince(e, j) < P.l)) st.done = true;
      }
      return null;
    }
    if (i - st.bi > g.failN) {
      st.done = true;
      return null;
    }
    if (!(c < W.h && c > W.l)) return null;
    st.done = true;
    const dir = -st.br;
    const target = g.ftgt === 'mid' ? (W.h + W.l) / 2 : g.ftgt === 'far' ? (dir > 0 ? W.h : W.l) : NaN;
    return { dir, stop: dir < 0 ? hiSince(e, st.bi) : loSince(e, st.bi), target, why: `${g.fwin} breakout failed` };
  },

  ib(e, g, st, ev) {
    const W = e.win(`${g.ibo}·60`);
    if (!W || W.partial || ev.t <= W.t1 || ev.t - W.t1 > g.iuntil * MIN || st.used === W.t0) return null;
    const w = W.h - W.l;
    if (!(w > 0)) return null;
    if (g.iwidth !== 'any') {
      const datr = e.dayAtr;
      if (!(datr > 0)) return null;
      if (g.iwidth === 'narrow' ? w > 0.3 * datr : w < 0.5 * datr) return null;
    }
    const i = e.i;
    const c = e.s.c[i];
    const pc = e.s.c[i - 1];
    if (g.imode === 'break') {
      const dir = c > W.h && pc <= W.h ? 1 : c < W.l && pc >= W.l ? -1 : 0;
      if (!dir) return null;
      st.used = W.t0;
      const edge = dir > 0 ? W.h : W.l;
      return { dir, stop: g.istop === 'far' ? (dir > 0 ? W.l : W.h) : (W.h + W.l) / 2, target: edge + dir * g.ext * w, why: `Initial Balance broken, ${g.ext}× extension` };
    }
    // the fade: an extension of ext × the balance beyond one edge, then delivery turns back to it
    const run = runSince(e, W.t1);
    if (!run) return null;
    for (const dir of [1, -1]) {
      const ext = dir > 0 ? W.l - run.lo : run.hi - W.h;
      if (ext < g.ext * w || ev.cisd !== dir) continue;
      st.used = W.t0;
      return { dir, stop: dir > 0 ? run.lo : run.hi, target: g.istop === 'far' ? (dir > 0 ? W.l : W.h) : (W.h + W.l) / 2, why: `Initial Balance ${g.ext}× extension faded` };
    }
    return null;
  },

  openType(e, g, st, ev) {
    const W = e.W[`${g.oto}·${g.otn}`]?.cur;
    if (!W || !W.done || W.partial || st.used === W.t0) return null;
    if (ev.t < W.t1 || ev.t - W.t1 >= e.tfMs) return null;
    st.used = W.t0;
    const r = W.h - W.l;
    if (!(r >= 0.5 * e.atr)) return null;
    const op = (W.o - W.l) / r;
    const cp = (W.c - W.l) / r;
    let type = null;
    let dir = 0;
    if (op <= 0.15 && cp >= 0.75) [type, dir] = ['od', 1];
    else if (op >= 0.85 && cp <= 0.25) [type, dir] = ['od', -1];
    else {
      // which extreme came first, from the bars inside the window (needs more than one)
      const a = barAt(e, W.t0);
      let ih = -1;
      let il = -1;
      let n = 0;
      for (let j = a; j <= e.i && e.s.t[j] < W.t1; j++, n++) {
        if (ih < 0 || e.s.h[j] > e.s.h[ih]) ih = j;
        if (il < 0 || e.s.l[j] < e.s.l[il]) il = j;
      }
      if (n < 2 || ih === il) return null;
      const third = W.t0 + (W.t1 - W.t0) / 3;
      if (cp >= 0.8 && il < ih && op > 0.15) [type, dir] = [e.s.t[il] < third ? 'otd' : 'orr', 1];
      else if (cp <= 0.2 && ih < il && op < 0.85) [type, dir] = [e.s.t[ih] < third ? 'otd' : 'orr', -1];
    }
    if (!type || (g.otype !== 'any' && g.otype !== type)) return null;
    const words = { od: 'open drive', otd: 'open test drive', orr: 'open rejection reverse' };
    return { dir, stop: dir > 0 ? W.l : W.h, why: `${words[type]} ${dir > 0 ? 'up' : 'down'}` };
  },

  momo(e, g, st, ev) {
    let tEnd;
    let t1;
    let tPrev;
    if (g.mday === 'ny') {
      const q = e.q;
      if (!q) return null;
      tEnd = q.dayTrue + 16 * H;
      t1 = q.dayTrue + 10 * H;
      tPrev = q.dayTrue - 8 * H;
    } else {
      const d0 = Math.floor((ev.t - 1) / (24 * H)) * 24 * H;
      tEnd = d0 + 24 * H;
      t1 = d0 + 30 * MIN;
      tPrev = d0;
    }
    const tIn = tEnd - g.mlast * MIN;
    if (ev.t <= tIn || ev.t - tIn > e.tfMs || st.used === tEnd) return null;
    st.used = tEnd;
    const a = closeAt(e, tPrev);
    const b = closeAt(e, t1);
    const datr = e.dayAtr;
    if (!(a > 0 && b > 0 && datr > 0)) return null;
    const r1 = b - a;
    if (r1 === 0 || Math.abs(r1) < g.mth * datr) return null;
    const dir = r1 > 0 ? 1 : -1;
    const p = e.price;
    return { dir, stop: p - dir * g.mstop * datr, hold: Math.round((tEnd - ev.t) / MIN), far: true, why: `first half hour ${dir > 0 ? 'up' : 'down'}: the day's end follows` };
  },
};

const T = (t) => ({ mid: 'to 50%', far: 'to the far side', liq: 'to liquidity' })[t];

export function moreWords(model, g) {
  switch (model) {
    case 'osok':
      return [{ tue: 'Tuesday', montue: 'Mon–Tue', tuewed: 'Tue–Wed' }[g.odays], { london: 'London', ny: 'New York', both: 'London / New York' }[g.osess], "last week's high/low raided", `${g.otrig.toUpperCase()} entry`, g.ostop === 'week' ? "stop past the week's extreme" : 'stop past the swing', { pw: "to last week's far side", mid: "to last week's middle", rr: '' }[g.otgt]];
    case 'lcr':
      return [g.lwin === '1030' ? '10:30–12:00' : '10:00–12:00', `morning ≥ ${g.move} day ATR`, `${g.ltrig.toUpperCase()} entry`, { r20: '20% retracement', r50: '50% retracement', mo: 'to the midnight open' }[g.ltgt]];
    case 'pmSess':
      return [g.pref === 'am' ? 'morning range' : 'lunch range', `raided after ${g.pstart === '1400' ? '14:00' : '13:30'}`, `${g.ptrig.toUpperCase()} entry`, { opp: 'to the other side', mid: 'to 50%', liq: 'to liquidity' }[g.ptgt], 'out by 16:00'];
    case 'lastHour':
      return [g.lmode === 'cont' ? 'with the day to its extreme' : 'session extreme raided, back to the open', `from ${g.lstart === 915 ? '15:15' : '15:00'}`, g.lref === 'mo' ? 'midnight open' : '9:30 open', 'out by 16:00'];
    case 'ipda':
      return [`${g.look}-day range`, g.imode === 'raid' ? 'raid and turn' : 'break and run', `${g.itrig.toUpperCase()} entry`, g.imode === 'raid' ? T(g.itgt) : 'to the longer range'];
    case 'tsoup':
      return [`new ${g.tsN}-bar extreme`, `previous ≥ ${g.tsGap} bars old`, g.plus1 ? 'plus one (next bar reclaims)' : 'rejected on the close'];
    case 'adr':
      return [`day ≥ ${g.adrK}× its average range`, `${g.atrig.toUpperCase()} entry`, { mo: 'to the midnight open', mid: "to the day's middle", liq: 'to liquidity' }[g.atgt]];
    case 'propBlock':
      return [g.pat === 'mt' ? 'at the body middle' : 'at the edge', g.pstop === 'old' ? 'stop past the older block' : 'stop past the block'];
    case 'lvoid':
      return [`${g.vN} one-sided candles`, `≥ ${g.vK} ATR`, g.vmode === 'ce' ? 'entered at its middle' : 'as a magnet'];
    case 'contExt':
      return ['inducement taken', g.cat === 'mt' ? 'extreme block, mean threshold' : 'extreme block, edge', g.cpd ? 'in discount / premium' : '', g.xtgt === 'weak' ? 'to the weak high/low' : 'to liquidity'];
    case 'wyLps':
      return [`${g.rangeN}-bar range`, `≤ ${g.widthK} ATR`, g.sosAt === 'mid' ? 'strength through the middle' : 'strength through the edge', g.wtgt2 === 'width' ? 'to one range width' : 'to liquidity'];
    case 'crtPlus':
      return [g.cclose === 'tbs' ? 'body close inside (TBS)' : 'close inside (TWS)', g.str50 ? 'past 50%' : '', g.dp ? 'double purge allowed' : '', g.inside ? 'mother candle' : '', T(g.ctgt)];
    case 'orbFade':
      return [g.fwin === 'asia' ? 'Asian range' : g.fwin, `back inside within ${g.failN} bars`, g.needPd ? "took yesterday's high/low" : '', { mid: 'to 50%', far: 'to the far side', rr: '' }[g.ftgt]];
    case 'ib':
      return [`${{ ny930: '9:30', utc: '00:00 UTC', ldn: 'London' }[g.ibo]} first hour`, g.imode === 'break' ? `break to ${g.ext}×` : `fade a ${g.ext}× extension`, g.iwidth === 'any' ? '' : `${g.iwidth} balance`, g.istop === 'far' ? (g.imode === 'break' ? 'stop at the far side' : 'to the edge') : g.imode === 'break' ? 'stop at 50%' : 'to 50%'];
    case 'openType':
      return [`${{ ny930: '9:30', utc: '00:00 UTC', mid: 'midnight' }[g.oto]} first ${g.otn}m`, { od: 'open drive', otd: 'open test drive', orr: 'open rejection reverse', any: 'any open type' }[g.otype]];
    case 'momo':
      return [g.mday === 'ny' ? 'New York day' : 'UTC day', g.mth ? `first half hour ≥ ${g.mth} day ATR` : 'first half hour', `held the last ${g.mlast}m`];
    default:
      return null;
  }
}

/** models whose targets come from their own reading */
export const MORE_OWN_TARGET = new Set(['osok', 'lcr', 'pmSess', 'lastHour', 'ipda', 'adr', 'lvoid', 'contExt', 'wyLps', 'crtPlus', 'orbFade', 'ib', 'momo']);

export const MORE_SOURCES = {
  osok: "ICT One Shot One Kill: one trade a week — last week's high or low raided early in the week in London or New York, the shift, the delivery toward last week's other side.",
  lcr: "ICT London close (10:00–12:00 New York): once the day's objective is met the morning's move retraces — 20–50% of the range or back to the midnight open.",
  pmSess: "ICT New York PM session (13:30–16:00): the morning's or lunch's high or low raided, the turn, toward the other side.",
  lastHour: 'ICT last-hour model (15:00–16:00): continuation to the draw on liquidity, or a raid of the session extreme and the reversal; flat at 16:00.',
  ipda: 'ICT Interbank Price Delivery Algorithm: the highest high and lowest low of the last 20, 40 and 60 trading days as the ranges price is delivered between (2016–17 mentorship). Days here are crypto days (18:00 New York, weekends included).',
  tsoup: "Linda Raschke's turtle soup (Street Smarts, 1995): a new 20-bar extreme whose previous one is at least four bars old, faded on the return; plus one waits a bar.",
  adr: 'ICT average daily range: once the day has travelled its usual range, new extremes tend to be the high or low of the day.',
  propBlock: 'ICT propulsion block: an order block that forms on a retest of an older one — the newer block is expected to hold at its mean threshold.',
  lvoid: 'ICT liquidity void: a fast one-sided run with no overlapping candles — inefficient price that is later rebalanced (a level and a magnet).',
  contExt: 'SMC continuation from the extreme: with the swing trend, after the inducement is taken, the extreme order block of the leg in discount (premium), toward the weak high (low).',
  wyLps: "Wyckoff's last point of support / supply: after the spring (upthrust) and the sign of strength (weakness), the first pullback that holds — the classic phase D entry.",
  crtPlus: 'CRT purge rules: the turtle body/wick split (TBS / TWS), the 50% strength filter, the double purge, and the range kept through inside candles (the mother candle).',
  orbFade: 'Failed opening-range breakouts (opening range reversal; turtle soup at the open): about two thirds of breakouts fail, though independent tests find the fade rarely survives costs.',
  ib: 'Market Profile Initial Balance (Steidlmayer, Dalton): the first hour; its range extensions of 0.5, 1 and 2 times, its fade, and narrow or wide balance days.',
  openType: "Dalton's open types (Mind Over Markets): the open drive, the open test drive and the open rejection reverse — the first minutes say how sure the market is.",
  momo: 'Intraday momentum: Gao, Han, Li & Zhou (2018) — the first half hour predicts the last; Shen, Urquhart & Wang (2022) find the same on bitcoin.',
};

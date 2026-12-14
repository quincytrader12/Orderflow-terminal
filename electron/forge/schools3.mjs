// The last of the research's gaps: Quarterly Theory's divergences with the correlated market, SMC's
// two-level structure, ICT's liquidity tiers and standard-deviation projections.
//
// QT
//   psp       the precision swing point: a three-candle swing that takes the last quarter's high (low)
//             while the correlated market closes the other colour — or PSC, the divergent close on the
//             candle that takes it, with no swing needed
//   ssmt      sequential SMT between consecutive quarters of any cycle (90 minutes, session, day, week):
//             this market takes the last quarter's high (low), the correlated one does not — by wicks, or
//             by closes (HSSMT); optional correlation gate
// SMC
//   smcStruct two-level structure (LuxAlgo): a swing structure of 20 or 50-bar pivots and an internal one
//             of 3 or 5; an internal CHoCH in the swing trend at a swing order block, or the swing CHoCH /
//             BOS order block retested; stops at the block or the protected low (high), targets at the
//             weak high (low)
// ICT
//   liqTier   short-, intermediate- and long-term highs and lows (STH / ITH / LTH): an intermediate high is
//             a swing high with lower swing highs either side, a long-term one an intermediate high with
//             lower intermediate highs either side; their raid and turn
//   sdProj    standard-deviation projections of the leg that shifted structure: delivered to −1, −2, −2.5
//             or −4 of it, or faded there once delivery turns
import { barAt, hiSince, loSince, trig } from './schools.mjs';
import { Structure } from './structure.mjs';

/** the quarter before the current one in cycle C (the last one of the last cycle at its first) */
const lastQuarter = (C) => (C.idx >= 1 ? C.q[C.idx - 1] : (C.prev?.[4] ?? C.prev?.[3] ?? null));
const lastPairQuarter = (C) => (C.idx >= 1 ? C.pq[C.idx - 1] : (C.prevPq?.[4] ?? C.prevPq?.[3] ?? null));

/** Pearson correlation of the two markets' bar returns over the last n bars (NaN without the pair) */
function corr(e, n = 48) {
  const s = e.s;
  const p = e.ps;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  let k = 0;
  for (let j = Math.max(1, e.i - n + 1); j <= e.i; j++) {
    const a = p.c[j];
    const b = p.c[j - 1];
    if (!(a > 0 && b > 0)) continue;
    const x = s.c[j] / s.c[j - 1] - 1;
    const y = a / b - 1;
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
    k++;
  }
  if (k < n / 2) return NaN;
  const v = (sxx - (sx * sx) / k) * (syy - (sy * sy) / k);
  return v > 0 ? (sxy - (sx * sy) / k) / Math.sqrt(v) : NaN;
}
/** the colour of bar j: +1 up, −1 down (close against the close before — the pair has no open) */
const colour = (c, j) => (j > 0 && c[j] > 0 && c[j - 1] > 0 ? Math.sign(c[j] - c[j - 1]) : 0);
const CYC = { c90: 'c90', sess: 'sess', day: 'day', week: 'week' };

/** the order for a raided tier level: stop past the raid, target the nearest opposite tier */
function tierOrder(e, g, dir, ext, word) {
  let target = NaN;
  if (g.ttgt === 'opp') {
    const list = dir > 0 ? e.sh : e.sl;
    for (let j = 1; j < list.length - 1; j++) {
      const x = list[j];
      const tier = dir > 0 ? x.px > list[j - 1].px && x.px > list[j + 1].px : x.px < list[j - 1].px && x.px < list[j + 1].px;
      if (tier && (x.px - e.price) * dir > 0 && (!Number.isFinite(target) || Math.abs(x.px - e.price) < Math.abs(target - e.price))) target = x.px;
    }
  }
  return { dir, stop: ext, target, why: `${word} raided` };
}

export const MORE3_MODELS = {
  psp: { name: 'PSP', title: 'QT precision swing point / PSC', school: 'QT', genes: { pkind: ['psp', 'psc'], pcyc: ['c90', 'sess', 'day'], pcorr: ['off', 'on'], ptgt3: ['opp', 'to', 'rr'] } },
  ssmt: { name: 'SSMT', title: 'QT sequential SMT (and HSSMT)', school: 'QT', genes: { scyc: ['c90', 'sess', 'day', 'week'], sbasis: ['wick', 'close'], strig: ['cisd', 'mss', 'close'], pcorr: ['off', 'on'], stgt: ['opp', 'to', 'rr'] } },
  smcStruct: {
    name: 'SMC structure',
    title: 'SMC two-level structure (swing + internal)',
    school: 'SMC',
    genes: { slen: [20, 50], ilen: [3, 5], sfilter: [true, false], sentry: ['ichoch', 'choch', 'bos'], sat: ['edge', 'mid'], sstop: ['ob', 'prot'], stgt2: ['weak', 'liq'] },
  },
  liqTier: { name: 'ITH / LTH', title: 'ICT short / intermediate / long-term highs and lows', school: 'ICT', genes: { tier: ['ith', 'lth'], ttrig: ['raid', 'cisd'], ttgt: ['opp', 'rr'] } },
  sdProj: { name: 'SD proj.', title: 'ICT standard-deviation projections', school: 'ICT', genes: { sdk: [1, 2, 2.5, 4], smode: ['target', 'fade'], sdat: ['mkt', 'fvg'] } },
};

export const MORE3_DECIDE = {
  psp(e, g, st, ev) {
    const C = e.cyc[CYC[g.pcyc]];
    const R = C && lastQuarter(C);
    if (!R || C.key === null) return null;
    const key = `${C.key}:${C.idx}`;
    if (st.used === key) return null;
    const s = e.s;
    const i = e.i;
    const pc = e.ps.c;
    if (i < 3 || !(pc[i] > 0)) return null;
    for (const dir of [-1, 1]) {
      // dir −1: the high side (a short), +1: the low side (a long)
      let j;
      if (g.pkind === 'psp') {
        // the swing candle is the last one: higher (lower) than both neighbours
        j = i - 1;
        const swing = dir < 0 ? s.h[j] > s.h[j - 1] && s.h[j] > s.h[i] : s.l[j] < s.l[j - 1] && s.l[j] < s.l[i];
        if (!swing) continue;
      } else j = i;
      if (dir < 0 ? !(s.h[j] > R.h) : !(s.l[j] < R.l)) continue;
      // the two markets close different colours on it
      const a = Math.sign(s.c[j] - s.o[j]);
      const b = colour(pc, j);
      if (!a || !b || a === b) continue;
      if (g.pcorr === 'on' && !(corr(e) >= 0.5)) continue;
      st.used = key;
      const target = g.ptgt3 === 'opp' ? (dir > 0 ? R.h : R.l) : g.ptgt3 === 'to' ? C.to : NaN;
      return { dir, stop: dir < 0 ? s.h[j] : s.l[j], target: Number.isFinite(target) ? target : NaN, why: `${g.pkind.toUpperCase()} at the last quarter's ${dir < 0 ? 'high' : 'low'}` };
    }
    return null;
  },

  ssmt(e, g, st, ev) {
    const C = e.cyc[CYC[g.scyc]];
    if (!C || C.key === null) return null;
    const key = `${C.key}:${C.idx}`;
    if (st.used === key) return null;
    const R = lastQuarter(C);
    const PR = lastPairQuarter(C);
    const Q = C.q[C.idx];
    const PQ = C.pq[C.idx];
    if (!R || !PR || !Q || !PQ) return null;
    const w = g.sbasis === 'wick';
    // this market took the last quarter's extreme, the correlated one did not
    const bear = (w ? Q.h > R.h : Q.ch > R.ch) && (w ? PQ.h <= PR.h : PQ.ch <= PR.ch);
    const bull = (w ? Q.l < R.l : Q.cl < R.cl) && (w ? PQ.l >= PR.l : PQ.cl >= PR.cl);
    if (bear === bull) return null;
    const dir = bull ? 1 : -1;
    const p = e.price;
    if (dir < 0 ? p >= R.h : p <= R.l) return null;
    const ok = g.strig === 'close' ? (dir < 0 ? e.s.c[e.i - 1] > R.h : e.s.c[e.i - 1] < R.l) : trig(ev, g.strig, dir);
    if (!ok) return null;
    if (g.pcorr === 'on' && !(corr(e) >= 0.5)) return null;
    st.used = key;
    const target = g.stgt === 'opp' ? (dir > 0 ? R.h : R.l) : g.stgt === 'to' ? C.to : NaN;
    return { dir, stop: dir > 0 ? Q.l : Q.h, target: Number.isFinite(target) ? target : NaN, why: `${w ? 'SSMT' : 'HSSMT'}: the correlated market did not take its last-quarter ${dir < 0 ? 'high' : 'low'}` };
  },

  smcStruct(e, g, st, ev) {
    if (!st.S || st.S.swing.size !== g.slen || st.S.internal.size !== g.ilen) st.S = new Structure({ size: g.slen, isize: g.ilen, filter: g.sfilter });
    const S = st.S;
    const evs = S.update(e);
    if (!evs.length) return null;
    const sw = S.swing;
    const p = e.price;
    for (const x of evs) {
      if (g.sentry === 'ichoch') {
        // an internal CHoCH back in the swing trend's direction, from a swing order block it tapped
        if (x.level !== 'internal' || x.type !== 'choch' || x.dir !== sw.trend) continue;
        const dir = x.dir;
        const lo = dir > 0 ? loSince(e, x.from) : hiSince(e, x.from);
        const poi = sw.obs.find((z) => z.dir === dir && z.state === 'open' && z.touch > 0 && (dir > 0 ? lo <= z.top && lo >= z.bot - (z.top - z.bot) : lo >= z.bot && lo <= z.top + (z.top - z.bot)));
        if (!poi) continue;
        const stop = g.sstop === 'prot' && Number.isFinite(sw.prot) ? sw.prot : lo;
        const target = g.stgt2 === 'weak' ? S.weak(e) : NaN;
        return { dir, stop, target: (target - p) * dir > 0 ? target : NaN, why: 'internal CHoCH at a swing order block' };
      }
      // the swing CHoCH or BOS: its order block retested
      if (x.level !== 'swing' || x.type !== g.sentry || !x.ob) continue;
      const z = x.ob;
      const dir = x.dir;
      const entry = g.sat === 'mid' ? z.mid : dir > 0 ? z.top : z.bot;
      const stop = g.sstop === 'prot' ? x.prot : dir > 0 ? z.bot : z.top;
      const target = g.stgt2 === 'weak' ? S.weak(e) : NaN;
      return { dir, type: 'limit', entry, stop, target: (target - entry) * dir > 0 ? target : NaN, why: `swing ${x.type.toUpperCase()} order block` };
    }
    return null;
  },

  liqTier(e, g, st, ev) {
    const s = e.s;
    const i = e.i;
    // the tiers from the external swings: intermediate = a swing with lower (higher) swings either side
    const tierOf = (list, up) => {
      const out = [];
      for (let j = 1; j < list.length - 1; j++) if (up ? list[j].px > list[j - 1].px && list[j].px > list[j + 1].px : list[j].px < list[j - 1].px && list[j].px < list[j + 1].px) out.push(list[j]);
      return out;
    };
    const levels = (up) => {
      const sw = up ? e.sh : e.sl;
      const ith = tierOf(sw, up);
      return g.tier === 'ith' ? ith : tierOf(ith, up);
    };
    // a pending CISD after a take
    const pd = st.pend;
    if (pd) {
      if (i - pd.i > 6) st.pend = null;
      else if (ev.cisd === pd.dir && (e.price - pd.px) * pd.dir > 0) {
        st.pend = null;
        return tierOrder(e, g, pd.dir, pd.ext, pd.word);
      }
    }
    for (const dir of [-1, 1]) {
      const up = dir < 0;
      for (const lv of levels(up)) {
        if (st.done?.has(lv.i)) continue;
        if (up ? !(s.h[i] > lv.px) : !(s.l[i] < lv.px)) continue;
        // untaken until this bar
        const prior = up ? hiSince(e, lv.i + 1) : loSince(e, lv.i + 1);
        const before = (() => {
          let x = up ? -Infinity : Infinity;
          for (let j = lv.i + 1; j < i; j++) x = up ? Math.max(x, s.h[j]) : Math.min(x, s.l[j]);
          return x;
        })();
        if (up ? before > lv.px : before < lv.px) {
          (st.done ??= new Set()).add(lv.i);
          continue;
        }
        (st.done ??= new Set()).add(lv.i);
        if (st.done.size > 200) st.done = new Set([...st.done].slice(-100));
        const word = `${g.tier.toUpperCase()}${up ? '' : ' low'}`;
        const ext = up ? Math.max(prior, s.h[i]) : Math.min(prior, s.l[i]);
        if (g.ttrig === 'raid') {
          if (up ? s.c[i] < lv.px : s.c[i] > lv.px) return tierOrder(e, g, dir, ext, word);
          continue;
        }
        st.pend = { dir, px: lv.px, ext, i, word };
      }
    }
    return null;
  },

  sdProj(e, g, st, ev) {
    const m = ev.mss;
    if (m && m.displaced && m.sweep) {
      const leg = Math.abs(m.px - m.origin);
      st.leg = { dir: m.dir, px: m.px, origin: m.origin, leg, i: e.i };
      if (g.smode === 'target' && leg > 0) {
        const target = m.px + m.dir * g.sdk * leg;
        const why = `shift after a sweep, to −${g.sdk} SD`;
        if (g.sdat === 'fvg' && m.fvg) return { dir: m.dir, type: 'limit', entry: m.dir > 0 ? m.fvg.top : m.fvg.bot, stop: m.origin, target, why };
        return { dir: m.dir, stop: m.origin, target, why };
      }
      return null;
    }
    // the fade: delivery reached −k SD of the last shift's leg, then turned
    const L = st.leg;
    if (g.smode !== 'fade' || !L || !(L.leg > 0)) return null;
    if (e.i - L.i > 48) {
      st.leg = null;
      return null;
    }
    const zone = L.px + L.dir * g.sdk * L.leg;
    const ext = L.dir > 0 ? hiSince(e, L.i) : loSince(e, L.i);
    if ((ext - zone) * L.dir < 0 || ev.cisd !== -L.dir) return null;
    st.leg = null;
    return { dir: -L.dir, stop: ext, target: L.px, why: `faded at −${g.sdk} SD of the shift` };
  },
};

export function more3Words(model, g) {
  switch (model) {
    case 'psp':
      return [g.pkind === 'psp' ? 'precision swing point' : 'divergent close (PSC)', `${{ c90: '22.5m', sess: '90m', day: 'session' }[g.pcyc]} quarters`, g.pcorr === 'on' ? 'correlation ≥ 0.5' : '', { opp: 'to the quarter far side', to: 'to the true open', rr: '' }[g.ptgt3]];
    case 'ssmt':
      return [g.sbasis === 'wick' ? 'SSMT (wicks)' : 'HSSMT (closes)', `${{ c90: '22.5m', sess: '90m', day: 'session', week: 'daily' }[g.scyc]} quarters`, `${g.strig.toUpperCase()} entry`, g.pcorr === 'on' ? 'correlation ≥ 0.5' : '', { opp: 'to the quarter far side', to: 'to the true open', rr: '' }[g.stgt]];
    case 'smcStruct':
      return [`swing ${g.slen} / internal ${g.ilen}`, { ichoch: 'internal CHoCH at a swing block', choch: 'swing CHoCH block', bos: 'swing BOS block' }[g.sentry], g.sfilter ? 'confluence filter' : '', g.sentry === 'ichoch' ? '' : g.sat === 'mid' ? 'at the middle' : 'at the edge', g.sstop === 'prot' ? 'stop past the protected extreme' : 'stop past the block', g.stgt2 === 'weak' ? 'to the weak high/low' : 'to liquidity'];
    case 'liqTier':
      return [g.tier === 'ith' ? 'intermediate-term highs/lows' : 'long-term highs/lows', g.ttrig === 'raid' ? 'raid and close back' : 'CISD after the take', g.ttgt === 'opp' ? 'to the opposite tier' : ''];
    case 'sdProj':
      return [g.smode === 'target' ? `shift to −${g.sdk} SD` : `fade at −${g.sdk} SD`, g.smode === 'target' ? (g.sdat === 'fvg' ? 'gap entry' : 'market entry') : 'CISD'];
    default:
      return null;
  }
}

export const MORE3_OWN_TARGET = new Set(['psp', 'ssmt', 'smcStruct', 'liqTier', 'sdProj']);

export const MORE3_SOURCES = {
  psp: "Daye's precision swing point: a three-candle swing at the last quarter's high or low where the correlated market closes the other colour (PSC: the divergent close alone). Colours here are close against close — the pair's open is not kept.",
  ssmt: 'Quarterly Theory sequential SMT: between consecutive quarters, one market takes the last quarter\'s extreme and its correlated market does not; HSSMT compares closes. Correlation gate optional.',
  smcStruct: "SMC two-level structure as LuxAlgo's Smart Money Concepts reads it: swing pivots (50 bars) and internal ones (5), BOS with the trend and CHoCH against it, the extreme-candle order block, strong and weak highs and lows.",
  liqTier: 'ICT short-, intermediate- and long-term highs and lows (2016–17 mentorship): an intermediate high has lower short-term highs either side, a long-term high lower intermediate highs either side.',
  sdProj: 'ICT standard-deviation projections: the leg that shifted structure projected −1, −2, −2.5 and −4 times beyond it — targets, and the zone where the next reversal is watched for.',
};

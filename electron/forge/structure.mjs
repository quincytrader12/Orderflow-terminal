// SMC market structure in two levels, the way LuxAlgo's Smart Money Concepts script reads it: a swing
// structure (pivots of `size` bars, 50 by default) and an internal one (5 bars), each with its own trend,
// its breaks — a BOS with the trend, a CHoCH against it — and the order block each break leaves: the
// candle with the extreme low (high) between the broken pivot and the break, skipping candles of more
// than twice the average range. An internal break exactly at the swing level is left to the swing
// structure (LuxAlgo's confluence filter). The swing structure also keeps its strong and weak extremes:
// in an uptrend the low the last break came from is strong (protected), the newest high is weak.
//
// A pivot is LuxAlgo's "leg": the bar `size` bars back is a pivot high when no bar since has traded above
// it, and the leg turns from up to down — so a pivot is known `size` bars after it printed, never before.

class Level {
  constructor(size, internal) {
    this.size = size;
    this.internal = internal;
    this.leg = 0;
    this.top = null;
    this.bot = null;
    this.trend = 0;
    this.obs = [];
    this.last = null;
    // the swing level's strong and weak extremes
    this.prot = NaN;
    this.breakI = -1;
  }
}

export class Structure {
  /** size: the swing pivot length; isize: the internal one; filter: leave breaks at the swing level to it */
  constructor({ size = 50, isize = 5, filter = true } = {}) {
    this.swing = new Level(size, false);
    this.internal = new Level(isize, true);
    this.filter = filter;
    this.j = -1;
    this.events = [];
  }

  /** read every bar of the engine not read yet; returns this bar's breaks */
  update(e) {
    const s = e.s;
    if (this.j < 0) this.j = Math.max(0, e.i - 4 * this.swing.size);
    const out = [];
    for (; this.j <= e.i; this.j++) {
      const i = this.j;
      for (const L of [this.swing, this.internal]) this.pivots(s, L, i);
      for (const L of [this.swing, this.internal]) {
        const ev = this.breaks(s, L, i, e.atr);
        if (ev && i === e.i) out.push(ev);
      }
      for (const L of [this.swing, this.internal]) this.mitigate(s, L, i);
    }
    this.events = out;
    return out;
  }

  pivots(s, L, i) {
    const p = i - L.size;
    if (p < 1) return;
    let hi = -Infinity;
    let lo = Infinity;
    for (let x = p + 1; x <= i; x++) {
      if (s.h[x] > hi) hi = s.h[x];
      if (s.l[x] < lo) lo = s.l[x];
    }
    const prev = L.leg;
    if (s.h[p] > hi) L.leg = -1;
    else if (s.l[p] < lo) L.leg = 1;
    if (L.leg === prev) return;
    if (L.leg === -1) L.top = { px: s.h[p], i: p, crossed: false };
    else L.bot = { px: s.l[p], i: p, crossed: false };
  }

  breaks(s, L, i, atr) {
    const c = s.c[i];
    for (const dir of [1, -1]) {
      const P = dir > 0 ? L.top : L.bot;
      if (!P || P.crossed || (dir > 0 ? !(c > P.px) : !(c < P.px))) continue;
      // an internal break at the swing level is the swing structure's
      if (L.internal && this.filter) {
        const S = dir > 0 ? this.swing.top : this.swing.bot;
        if (S && S.px === P.px) continue;
      }
      P.crossed = true;
      const type = L.trend === -dir ? 'choch' : 'bos';
      L.trend = dir;
      // the order block: the extreme candle of the leg, skipping the very wide ones
      let ob = null;
      for (let x = Math.max(P.i, i - 400); x < i; x++) {
        const rng = s.h[x] - s.l[x];
        if (atr > 0 && rng >= 2 * atr) continue;
        if (!ob || (dir > 0 ? s.l[x] < ob.bot : s.h[x] > ob.top)) ob = { dir, top: s.h[x], bot: s.l[x], i: x, causedI: i, state: 'open', touch: 0 };
      }
      if (ob) {
        ob.mid = (ob.top + ob.bot) / 2;
        L.obs.push(ob);
        if (L.obs.length > 20) L.obs.shift();
      }
      // the strong (protected) extreme: the far end of the leg that broke
      let prot = dir > 0 ? Infinity : -Infinity;
      for (let x = Math.max(P.i, i - 400); x <= i; x++) prot = dir > 0 ? Math.min(prot, s.l[x]) : Math.max(prot, s.h[x]);
      if (!L.internal) {
        L.prot = prot;
        L.breakI = i;
      }
      L.last = { level: L.internal ? 'internal' : 'swing', type, dir, px: P.px, from: P.i, i, ob, prot };
      return L.last;
    }
    return null;
  }

  mitigate(s, L, i) {
    for (const z of L.obs) {
      if (z.state !== 'open' || z.causedI >= i) continue;
      if (z.dir > 0 ? s.l[i] <= z.top : s.h[i] >= z.bot) z.touch++;
      if (z.dir > 0 ? s.c[i] < z.bot : s.c[i] > z.top) z.state = 'broken';
    }
  }

  /** the weak extreme the swing trend is drawn to: the newest high (low) since the last swing break */
  weak(e) {
    const L = this.swing;
    if (!L.trend || L.breakI < 0) return NaN;
    let x = L.trend > 0 ? -Infinity : Infinity;
    for (let j = L.breakI; j <= e.i; j++) x = L.trend > 0 ? Math.max(x, e.s.h[j]) : Math.min(x, e.s.l[j]);
    return x;
  }
}

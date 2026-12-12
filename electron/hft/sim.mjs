// The HFT backtest: the tape replayed event by event, in time order (the coin's trades, book and
// leader ticks, with bitcoin's book merged in for the pair strategies), through the same TickState
// and Runner the live desk uses. Many strategies ride one replay: the market is read once per event,
// each strategy trades it on its own.
import { readFileSync, existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { TickState } from './state.mjs';
import { Runner, HFT_COSTS } from './runner.mjs';
import { FAMILIES } from './families.mjs';
import { hostSeries, biasLookup } from './bias.mjs';
import { BENCH, BOOK, Cursor, LEAD, listTapes, readM1, REC, TRADE } from './tape.mjs';

/** a pause in the tape this long (the app was closed, the feed broke) ends every open paper trade */
export const GAP_MS = 10_000;

/** the coin's recorded days (buffers read from disk), and bitcoin's beside them for the pairs */
export function loadTape(dir, coin, { bench = 'BTC', since = -Infinity, withBench = true, maxBytes = Infinity } = {}) {
  const all = listTapes(dir);
  // the newest first, until the memory allowed is used: a computer with little memory breeds on the
  // newest hours only (a tape day can run to a hundred megabytes; reading days of it every round
  // filled the memory of a small computer and slowed everything on it)
  const want = (all[coin] ?? []).filter((d) => d.start >= since - 86_400_000);
  const days = [];
  let left = maxBytes;
  for (let i = want.length - 1; i >= 0 && left >= REC; i--) {
    const d = want[i];
    const buf = d.bytes <= left ? readFileSync(d.path) : readTail(d.path, d.bytes, left);
    left -= buf.length;
    days.unshift({ start: d.start, buf });
  }
  const benchDays = new Map();
  if (withBench && coin !== bench)
    for (const d of all[bench] ?? []) {
      const mine = days.find((x) => x.start === d.start);
      if (!mine) continue;
      // bitcoin's book over the same stretch of the day only
      const from = mine.buf.length ? mine.buf.readUInt32LE(0) : 0;
      benchDays.set(d.start, from > 0 ? readFrom(d.path, d.bytes, from) : readFileSync(d.path));
    }
  const m1p = join(dir, coin, 'm1.bin');
  const m1 = existsSync(m1p) ? readM1(readFileSync(m1p)) : [];
  return { coin, days, benchDays, m1 };
}

/** the last `bytes` of a tape file, whole records */
function readTail(path, size, bytes) {
  const n = Math.floor(Math.min(size, bytes) / REC) * REC;
  const start = Math.floor(size / REC) * REC - n;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, start);
    return buf;
  } finally {
    closeSync(fd);
  }
}

/** a tape file from the first record at or after `ms` into its day (records are in time order) */
function readFrom(path, size, ms) {
  const n = Math.floor(size / REC);
  const fd = openSync(path, 'r');
  try {
    const b4 = Buffer.alloc(4);
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      readSync(fd, b4, 0, 4, mid * REC);
      if (b4.readUInt32LE(0) < ms) lo = mid + 1;
      else hi = mid;
    }
    const buf = Buffer.alloc((n - lo) * REC);
    if (buf.length) readSync(fd, buf, 0, buf.length, lo * REC);
    return buf;
  } finally {
    closeSync(fd);
  }
}

/** how much of the tape is really recorded (pauses longer than GAP_MS left out), and where a share of it ends */
export function coverage(days) {
  const marks = [];
  let covered = 0;
  let first = null;
  let last = null;
  for (const d of days) {
    const n = Math.floor(d.buf.length / REC);
    for (let i = 0; i < n; i++) {
      const t = d.start + d.buf.readUInt32LE(i * REC);
      if (first === null) first = t;
      if (last !== null && t - last < GAP_MS && t > last) covered += t - last;
      last = t;
      if ((i & 1023) === 0) marks.push([t, covered]);
    }
  }
  if (last !== null) marks.push([last, covered]);
  return {
    from: first ?? 0,
    to: last ?? 0,
    covered,
    /** the time at which `frac` of the recorded time has passed */
    at(frac) {
      const want = covered * frac;
      for (const [t, c] of marks) if (c >= want) return t;
      return last ?? 0;
    },
    /** recorded time between two moments */
    between(a, b) {
      let ca = 0;
      let cb = covered;
      for (const [t, c] of marks) {
        if (t <= a) ca = c;
        if (t <= b) cb = c;
      }
      return Math.max(0, cb - ca);
    },
  };
}

/**
 * Replay the tape through strategies.
 * @param tape     loadTape's result
 * @param specs    [{ fam, p, id? }]
 * @param o.costs  HFT_COSTS-shaped
 * @param o.sampleFrom  keep (time, bid, ask) once a second from this time (the random-entry test)
 * @returns { runners, samples }
 */
export function replay(tape, specs, { costs = HFT_COSTS, sampleFrom = Infinity, from = -Infinity, to = Infinity } = {}) {
  const hosts = new Map();
  const biasFor = (host) => {
    if (!host || host === 'none') return null;
    if (!hosts.has(host)) hosts.set(host, biasLookup(hostSeries(tape.m1, host)));
    return hosts.get(host);
  };
  const runners = specs.map((s) => new Runner({ fam: s.fam, p: s.p, coin: tape.coin, costs, bias: biasFor(s.p.bias), id: s.id ?? '' }));
  const pairsOnly = runners.map((r) => !!FAMILIES[r.fam].bench);
  const anyBench = pairsOnly.some(Boolean);
  const samples = { t: [], bid: [], ask: [] };
  let st = new TickState();
  let last = -Infinity;
  let sampleAt = 0;
  for (const d of tape.days) {
    const cur = new Cursor(d.buf, d.start, anyBench ? tape.benchDays.get(d.start) ?? null : null);
    while (cur.next()) {
      const t = cur.t;
      if (t < from) continue;
      if (t >= to) break;
      if (t - last > GAP_MS && last > -Infinity) {
        for (const r of runners) r.gap(st, last);
        st = new TickState();
      }
      if (t > last) last = t;
      switch (cur.kind) {
        case TRADE:
          st.onTrade(t, cur.a, cur.b, cur.c);
          break;
        case BOOK:
          st.onBook(t, cur.a, cur.b, cur.c, cur.d, cur.e, cur.f);
          if (t >= sampleFrom && t - sampleAt >= 1000) {
            sampleAt = t;
            samples.t.push(t);
            samples.bid.push(cur.a);
            samples.ask.push(cur.b);
          }
          break;
        case LEAD:
          st.onLead(t, cur.a, cur.b);
          break;
        case BENCH:
          st.onBench(t, (cur.a + cur.b) / 2);
          break;
        default:
          continue;
      }
      const isBench = cur.kind === BENCH;
      for (let i = 0; i < runners.length; i++) {
        if (isBench && !pairsOnly[i] && runners[i].state === 'flat' && !runners[i].rest.length) continue;
        runners[i].step(st, t, cur);
      }
    }
  }
  for (const r of runners) r.gap(st, last);
  return { runners, samples };
}

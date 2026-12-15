// The HFT backtest: the tape replayed event by event, in time order (the coin's trades, book and
// leader ticks, with bitcoin's book merged in for the pair strategies), through the same TickState
// and Runner the live desk uses. Many strategies ride one replay: the market is read once per event,
// each strategy trades it on its own.
import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { TickState } from './state.mjs';
import { Runner, HFT_COSTS } from './runner.mjs';
import { FAMILIES } from './families.mjs';
import { hostSeries, biasLookup } from './bias.mjs';
import { BENCH, BOOK, Cursor, LEAD, listTapes, M1_REC, readM1, REC, TapeView, TRADE } from './tape.mjs';

/** a pause in the tape this long (the app was closed, the feed broke) ends every open paper trade */
export const GAP_MS = 10_000;

/**
 * The coin's recorded days, and bitcoin's beside them for the pairs. Each day is a TapeView: left on
 * disk and read a window at a time as the replay walks it (see TapeView in tape.mjs), so the breeder
 * holds a few megabytes of tape however many days it breeds on. `maxBytes` still limits how much tape
 * a round replays — the newest first — which keeps a round short on a small computer.
 */
export function loadTape(dir, coin, { bench = 'BTC', since = -Infinity, withBench = true, maxBytes = Infinity } = {}) {
  const all = listTapes(dir);
  const want = (all[coin] ?? []).filter((d) => d.start >= since - 86_400_000);
  const days = [];
  let left = maxBytes;
  for (let i = want.length - 1; i >= 0 && left >= REC; i--) {
    const d = want[i];
    const whole = Math.floor(d.bytes / REC) * REC;
    const n = Math.min(whole, Math.floor(left / REC) * REC);
    // the newest records of the day when the budget does not reach back to its start
    const buf = new TapeView(d.path, whole - n, n);
    left -= n;
    days.unshift({ start: d.start, buf });
  }
  const benchDays = new Map();
  if (withBench && coin !== bench)
    for (const d of all[bench] ?? []) {
      const mine = days.find((x) => x.start === d.start);
      if (!mine) continue;
      // bitcoin's book over the same stretch of the day only
      const from = mine.buf.length ? mine.buf.readUInt32LE(0) : 0;
      benchDays.set(d.start, viewFrom(d.path, d.bytes, from));
    }
  return { coin, days, benchDays, m1: readM1Since(join(dir, coin, 'm1.bin'), since) };
}

/** the bias rules look back at most a week or so of candles: a month before the tape is plenty */
const M1_BACK = 30 * 86_400_000;

/**
 * The one-minute candles from a month before `since` onwards. `m1.bin` only grows (a year is about
 * 17 MB, half a million candles once read): its tail is read, not the whole of it. The writer appends
 * in time order, so the tail holds the newest minutes; a later copy of a minute still wins.
 */
export function readM1Since(path, since = -Infinity) {
  if (!existsSync(path)) return [];
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return [];
  }
  const from = Number.isFinite(since) ? since - M1_BACK : -Infinity;
  const span = Number.isFinite(from) ? Math.max(0, Date.now() - from) : Infinity;
  // two records a minute of room (a minute can be written twice), whole records
  const bytes = Number.isFinite(span) ? Math.min(size, Math.ceil(span / 60_000) * 2 * M1_REC) : size;
  const n = Math.floor(bytes / M1_REC) * M1_REC;
  const at = Math.floor(size / M1_REC) * M1_REC - n;
  const buf = Buffer.alloc(n);
  const fd = openSync(path, 'r');
  try {
    let got = 0;
    while (got < n) {
      const k = readSync(fd, buf, got, n - got, at + got);
      if (k <= 0) break;
      got += k;
    }
  } finally {
    closeSync(fd);
  }
  const bars = readM1(buf);
  return Number.isFinite(from) ? bars.filter((b) => b.time >= from) : bars;
}

/** the newest `n` one-minute candles of `m1.bin`, read from its tail (twice the records: a minute can be written twice) */
export function readM1Tail(path, n) {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return [];
  }
  const whole = Math.floor(size / M1_REC) * M1_REC;
  const bytes = Math.min(whole, n * 2 * M1_REC);
  if (!bytes) return [];
  const buf = Buffer.alloc(bytes);
  const fd = openSync(path, 'r');
  try {
    let got = 0;
    while (got < bytes) {
      const k = readSync(fd, buf, got, bytes - got, whole - bytes + got);
      if (k <= 0) break;
      got += k;
    }
  } finally {
    closeSync(fd);
  }
  return readM1(buf).slice(-n);
}

/** a tape file as a view from the first record at or after `ms` into its day (records are in time order) */
function viewFrom(path, size, ms) {
  const n = Math.floor(size / REC);
  if (!(ms > 0)) return new TapeView(path, 0, n * REC);
  const fd = openSync(path, 'r');
  let lo = 0;
  try {
    const b4 = Buffer.alloc(4);
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      readSync(fd, b4, 0, 4, mid * REC);
      if (b4.readUInt32LE(0) < ms) lo = mid + 1;
      else hi = mid;
    }
  } finally {
    closeSync(fd);
  }
  return new TapeView(path, lo * REC, (n - lo) * REC);
}

/** how much of the tape is really recorded (pauses longer than GAP_MS left out), and where a share of it ends */
export function coverage(days) {
  const marks = [];
  let covered = 0;
  let first = null;
  let last = null;
  for (const d of days) {
    // the length is read each step: a view ends early if its file is cut while it is read
    for (let i = 0; (i + 1) * REC <= d.buf.length; i++) {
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

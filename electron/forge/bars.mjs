// The Forge's 1-minute candles on disk: one file per coin, rows of six little-endian doubles
// (time, open, high, low, close, volume), in time order. The desk writes them (history once, then
// Hyperliquid's own candles as they close); the breeder's thread reads them.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync, truncateSync, appendFileSync, openSync, readSync, closeSync } from 'node:fs';
import { endianness } from 'node:os';
import { join } from 'node:path';

const LE = endianness() === 'LE';

const ROW = 6;
const MIN = 60_000;

export const barsFile = (dir, coin) => join(dir, `${coin.replace(/[^A-Za-z0-9_-]/g, '_')}.bin`);

/** rows [t,o,h,l,c,v][] from a file (empty when there is none) */
export function readRows(file) {
  if (!existsSync(file)) return new Float64Array(0);
  const buf = readFileSync(file);
  const n = Math.floor(buf.length / (ROW * 8));
  // the file's bytes are the rows (little-endian, as every PC is): one copy, not a read per number
  if (LE) return new Float64Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n * ROW * 8));
  const out = new Float64Array(n * ROW);
  const dv = new DataView(buf.buffer, buf.byteOffset, n * ROW * 8);
  for (let i = 0; i < n * ROW; i++) out[i] = dv.getFloat64(i * 8, true);
  return out;
}

/**
 * Merge candles into a coin's file: newer sources win on the same minute (Hyperliquid's own over the
 * long history), the file keeps the last `keepDays`.
 * @param bars [{ time, open, high, low, close, volume }]
 */
export function mergeBars(dir, coin, bars, keepDays = 75) {
  mkdirSync(dir, { recursive: true });
  const file = barsFile(dir, coin);
  // the common cases without rewriting the file: newer minutes after its end (each top-up), older ones before its
  // start (the history filled in behind) — a full merge only when they overlap or the oldest days are due to go
  const fast = edgeMerge(file, bars, keepDays);
  if (fast) return fast;
  const old = readRows(file);
  const m = new Map();
  for (let i = 0; i < old.length; i += ROW) m.set(old[i], [old[i + 1], old[i + 2], old[i + 3], old[i + 4], old[i + 5]]);
  for (const b of bars) {
    if (!(b.high >= b.low) || !(b.close > 0) || b.time % MIN !== 0) continue;
    m.set(b.time, [b.open, b.high, b.low, b.close, b.volume ?? 0]);
  }
  const keys = [...m.keys()].sort((a, b) => a - b);
  const cut = (keys[keys.length - 1] ?? 0) - keepDays * 86_400_000;
  const kept = keys.filter((t) => t >= cut);
  const buf = Buffer.alloc(kept.length * ROW * 8);
  kept.forEach((t, k) => {
    const r = m.get(t);
    buf.writeDoubleLE(t, k * 48);
    for (let j = 0; j < 5; j++) buf.writeDoubleLE(r[j], k * 48 + 8 + j * 8);
  });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, buf);
  renameSync(tmp, file);
  return { rows: kept.length, first: kept[0] ?? 0, last: kept[kept.length - 1] ?? 0 };
}

/** a coin's file size in bytes (0 when there is none): cheap, no read */
export function fileSize(dir, coin) {
  try {
    return statSync(barsFile(dir, coin)).size;
  } catch {
    return 0;
  }
}

const rowsBuf = (list) => {
  const buf = Buffer.alloc(list.length * ROW * 8);
  list.forEach((b, k) => {
    buf.writeDoubleLE(b.time, k * 48);
    buf.writeDoubleLE(b.open, k * 48 + 8);
    buf.writeDoubleLE(b.high, k * 48 + 16);
    buf.writeDoubleLE(b.low, k * 48 + 24);
    buf.writeDoubleLE(b.close, k * 48 + 32);
    buf.writeDoubleLE(b.volume ?? 0, k * 48 + 40);
  });
  return buf;
};

function edgeMerge(file, bars, keepDays) {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return null;
  }
  const n = Math.floor(size / 48);
  if (!n || size % 48) return null;
  const good = bars.filter((b) => b.high >= b.low && b.close > 0 && b.time % MIN === 0).sort((a, b) => a.time - b.time);
  const list = good.filter((b, i) => i === good.length - 1 || b.time !== good[i + 1].time);
  if (!list.length) return null;
  const fd = openSync(file, 'r');
  const head = Buffer.alloc(8);
  const tail = Buffer.alloc(8);
  readSync(fd, head, 0, 8, 0);
  readSync(fd, tail, 0, 8, (n - 1) * 48);
  closeSync(fd);
  const first = head.readDoubleLE(0);
  const last = tail.readDoubleLE(0);
  const keep = keepDays * 86_400_000;
  if (list[0].time > last) {
    const newLast = list[list.length - 1].time;
    // the oldest days are due to go (a day past the window): the full merge cuts them
    if (first < newLast - keep - 86_400_000) return null;
    appendFileSync(file, rowsBuf(list));
    return { rows: n + list.length, first, last: newLast };
  }
  if (list[list.length - 1].time < first) {
    const kept = list.filter((b) => b.time >= last - keep);
    if (!kept.length) return { rows: n, first, last };
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, Buffer.concat([rowsBuf(kept), readFileSync(file)]));
    renameSync(tmp, file);
    return { rows: n + kept.length, first: kept[0].time, last };
  }
  return null;
}

export function fileInfo(dir, coin) {
  const file = barsFile(dir, coin);
  if (!existsSync(file)) return { rows: 0, first: 0, last: 0, mtime: 0 };
  const st = statSync(file);
  const rows = Math.floor(st.size / (ROW * 8));
  if (!rows) return { rows: 0, first: 0, last: 0, mtime: st.mtimeMs };
  const buf = readFileSync(file);
  return { rows, first: buf.readDoubleLE(0), last: buf.readDoubleLE((rows - 1) * 48), mtime: st.mtimeMs };
}

/**
 * A coin's candles as columns, gaps filled with flat minutes at the last close (the engine's clock
 * must not skip), with the correlated market's high, low and close beside them (NaN where missing).
 */
export function toData(rows, pairRows = null, days = 60) {
  const n0 = rows.length / ROW;
  if (!n0) return null;
  const tLast = rows[(n0 - 1) * ROW];
  const tFirst = Math.max(rows[0], tLast - days * 86_400_000);
  const n = Math.round((tLast - tFirst) / MIN) + 1;
  const d = { t: new Float64Array(n), o: new Float32Array(n), h: new Float32Array(n), l: new Float32Array(n), c: new Float32Array(n), v: new Float32Array(n) };
  let j = 0;
  while (j < n0 && rows[j * ROW] < tFirst) j++;
  let last = rows[Math.max(0, j - 1) * ROW + 4];
  for (let x = 0; x < n; x++) {
    const t = tFirst + x * MIN;
    d.t[x] = t;
    while (j < n0 && rows[j * ROW] < t) j++;
    if (j < n0 && rows[j * ROW] === t) {
      const r = j * ROW;
      d.o[x] = rows[r + 1];
      d.h[x] = rows[r + 2];
      d.l[x] = rows[r + 3];
      d.c[x] = rows[r + 4];
      d.v[x] = rows[r + 5];
      last = rows[r + 4];
    } else {
      d.o[x] = d.h[x] = d.l[x] = d.c[x] = last;
      d.v[x] = 0;
    }
  }
  if (pairRows && pairRows.length) {
    d.ph = new Float32Array(n).fill(NaN);
    d.pl = new Float32Array(n).fill(NaN);
    d.pc = new Float32Array(n).fill(NaN);
    for (let i = 0; i < pairRows.length; i += ROW) {
      const x = Math.round((pairRows[i] - tFirst) / MIN);
      if (x < 0 || x >= n) continue;
      d.ph[x] = pairRows[i + 2];
      d.pl[x] = pairRows[i + 3];
      d.pc[x] = pairRows[i + 4];
    }
  }
  return d;
}

/** the correlated market each coin is compared with for SMT */
export const pairOf = (coin) => (coin === 'BTC' ? 'ETH' : 'BTC');

/** the basket as data, read from disk */
export function loadBasket(dir, coins, days = 60, minDays = 1) {
  const out = new Map();
  const cache = new Map();
  const rowsOf = (c) => {
    if (!cache.has(c)) cache.set(c, readRows(barsFile(dir, c)));
    return cache.get(c);
  };
  for (const coin of coins) {
    const rows = rowsOf(coin);
    if (rows.length / ROW < minDays * 1440) continue;
    const d = toData(rows, rowsOf(pairOf(coin)), days);
    if (d) out.set(coin, d);
  }
  // the basket is tested over the minutes every coin has: a coin with only its newest days (no exchange in reach
  // has its older ones) waits until its history grows, rather than cutting the others' sixty days down to it
  const span = (d) => d.t[d.t.length - 1] - d.t[0];
  const longest = Math.max(0, ...[...out.values()].map(span));
  const full = [...out].filter(([, d]) => span(d) >= longest * 0.5);
  return full.length >= 2 ? new Map(full) : out;
}

/** the last `n` rows of a coin's file (a chart's history): one read at the end, not the whole file */
export function tailRows(file, n) {
  try {
    if (!existsSync(file)) return new Float64Array(0);
    const size = statSync(file).size;
    const rows = Math.floor(size / (ROW * 8));
    const k = Math.min(rows, Math.max(0, n));
    if (!k) return new Float64Array(0);
    const buf = Buffer.alloc(k * ROW * 8);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buf, 0, buf.length, (rows - k) * ROW * 8);
    } finally {
      closeSync(fd);
    }
    const out = new Float64Array(k * ROW);
    for (let i = 0; i < k * ROW; i++) out[i] = buf.readDoubleLE(i * 8);
    return out;
  } catch {
    return new Float64Array(0);
  }
}

/**
 * The months before the desk's own window, in a folder of their own (`dir`): the exam reads them, nothing else
 * does. Minutes are only added after the end or before the start; what falls out of `keepDays` goes in one cut now
 * and then, by bytes.
 */
export function addPast(dir, coin, bars, keepDays = 250, slack = 30) {
  mkdirSync(dir, { recursive: true });
  const file = barsFile(dir, coin);
  const had = existsSync(file) ? statSync(file).size : 0;
  // a write cut off part-way (the power went): the half row goes
  if (had % 48) truncateSync(file, had - (had % 48));
  if (had < 48) {
    rmSync(file, { force: true });
    return mergeBars(dir, coin, bars, 1e5);
  }
  const { first, last } = spanOf(file);
  for (const list of [bars.filter((b) => b.time > last), bars.filter((b) => b.time < first)]) if (list.length) edgeMerge(file, list, 1e5);
  const s = spanOf(file);
  if (s.last - s.first > (keepDays + slack) * 86_400_000) {
    const buf = readFileSync(file);
    const from = s.last - keepDays * 86_400_000;
    let k = 0;
    while (k * 48 < buf.length && buf.readDoubleLE(k * 48) < from) k++;
    writeFileSync(`${file}.tmp`, buf.subarray(k * 48));
    renameSync(`${file}.tmp`, file);
  }
  return spanOf(file);
}

/** the first and last minute of a coin's file ({ first: 0, last: 0 } when there is none), without reading it all */
export function spanOf(file) {
  try {
    const n = Math.floor(statSync(file).size / 48);
    if (!n) return { rows: 0, first: 0, last: 0 };
    const fd = openSync(file, 'r');
    try {
      const b = Buffer.alloc(16);
      readSync(fd, b, 0, 8, 0);
      readSync(fd, b, 8, 8, (n - 1) * 48);
      return { rows: n, first: b.readDoubleLE(0), last: b.readDoubleLE(8) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { rows: 0, first: 0, last: 0 };
  }
}

/** a coin's minutes from `from` to its newest, the past joined to the desk's own file, as the engines read them */
export function coinData(dir, past, coin, from) {
  const joined = (c) => {
    const a = readRows(barsFile(past, c));
    const b = readRows(barsFile(dir, c));
    const t0 = b.length ? b[0] : Infinity;
    let i = 0;
    while (i < a.length && a[i] < from) i += ROW;
    let j = a.length;
    while (j > i && a[j - ROW] >= t0) j -= ROW;
    let k = 0;
    while (k < b.length && b[k] < from) k += ROW;
    const out = new Float64Array(j - i + b.length - k);
    out.set(a.subarray(i, j));
    out.set(b.subarray(k), j - i);
    return out;
  };
  const rows = joined(coin);
  return rows.length ? toData(rows, joined(pairOf(coin)), 1e4) : null;
}

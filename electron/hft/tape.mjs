// The tick + depth tape: every trade, every top-of-book change and the leader market's best bid and
// ask, saved to disk as compact binary records — the raw material the HFT desk breeds and tests on.
//
// One file per coin per UTC day (`<dir>/<COIN>/<YYYY-MM-DD>.bin`), records of 32 bytes:
//   u32  milliseconds since the day began
//   u8   kind (1 trade · 2 book · 3 leader) and three spare bytes
//   f32 ×6
//        trade   price, size, side (+1 buy / −1 sell), 0, 0, 0
//        book    best bid, best ask, size at the bid, size at the ask, size on the 5 best bids, on the 5 best asks
//        leader  best bid, best ask, size at the bid, size at the ask, 0, 0
// A 32-bit float keeps 7 significant digits (well under a hundredth of a basis point), so a busy coin
// costs about 30 MB a day. One-minute candles built from the trades go to `<COIN>/m1.bin`
// (f64 open time + f32 open, high, low, close, volume, buying volume).
//
// The writer keeps a small buffer per file and appends it every few seconds (asynchronously: the
// desktop process never waits on the disk); old days are deleted to stay under a size cap.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync, unlinkSync, promises as fsp } from 'node:fs';
import { join } from 'node:path';

export const REC = 32;
export const M1_REC = 32;
export const TRADE = 1;
export const BOOK = 2;
export const LEAD = 3;
/** in a merged replay, the bench coin's (bitcoin's) book */
export const BENCH = 4;
export const DAY = 86_400_000;

export const dayOf = (t) => Math.floor(t / DAY) * DAY;
export const dayName = (t) => new Date(dayOf(t)).toISOString().slice(0, 10);
export const dayStartOf = (name) => Date.parse(`${name}T00:00:00Z`);

/** encode one record into `buf` at `off` */
export function putRec(buf, off, dayStart, kind, t, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0) {
  buf.writeUInt32LE(Math.max(0, Math.min(DAY - 1, Math.round(t - dayStart))), off);
  buf.writeUInt8(kind, off + 4);
  buf.writeFloatLE(a, off + 8);
  buf.writeFloatLE(b, off + 12);
  buf.writeFloatLE(c, off + 16);
  buf.writeFloatLE(d, off + 20);
  buf.writeFloatLE(e, off + 24);
  buf.writeFloatLE(f, off + 28);
}

/** how much of a tape file a view holds at once: 64k records */
export const WIN = 65_536 * REC;

/**
 * A day of tape left on disk and read a window at a time, in place of the whole file in memory.
 * Node has no memory mapping, so this does what one would do for the breeder: the bytes stay in the
 * file, Windows keeps the parts in use in its file cache (memory it can hand back at any moment,
 * because the file is already on disk — unlike the breeder's own memory, which goes to the page file
 * when the computer runs short), and the breeder holds just the window it is reading. The replays
 * read each day front to back, so a window is read once per pass.
 *   `start` is the byte in the file where the view begins, `length` how many bytes it covers (whole
 *   records). A file deleted or cut short while it is read ends the view where the file ends.
 * It answers the few Buffer reads the replay code uses (length, readUInt32LE, readUInt8, readFloatLE).
 */
export class TapeView {
  constructor(path, start = 0, length = 0, win = WIN) {
    this.path = path;
    this.start = start;
    this.length = Math.floor(Math.max(0, length) / REC) * REC;
    this.winBytes = Math.max(REC, Math.floor(win / REC) * REC);
    this.w = null;
    this.lo = 0;
    this.hi = 0;
  }
  /** the whole of a tape file (whole records only: the writer may be adding to it) */
  static of(path, bytes) {
    let size = bytes;
    if (!(size >= 0)) {
      try {
        size = statSync(path).size;
      } catch {
        size = 0;
      }
    }
    return new TapeView(path, 0, size);
  }
  /** the window index of the record at byte `off` (−1 past the end): the window is read when needed */
  at(off) {
    if (off >= this.lo && off + REC <= this.hi) return off - this.lo;
    if (off < 0 || off + REC > this.length) return -1;
    const lo = Math.floor(off / this.winBytes) * this.winBytes;
    const want = Math.min(this.winBytes, this.length - lo);
    this.w ??= Buffer.allocUnsafe(this.winBytes);
    let got = 0;
    try {
      const fd = openSync(this.path, 'r');
      try {
        while (got < want) {
          const n = readSync(fd, this.w, got, want - got, this.start + lo + got);
          if (n <= 0) break;
          got += n;
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      got = 0;
    }
    got = Math.floor(got / REC) * REC;
    // the file is shorter than when the view was made (deleted or cut): the tape ends here
    if (got < want) this.length = lo + got;
    this.lo = lo;
    this.hi = lo + got;
    return off + REC <= this.hi ? off - lo : -1;
  }
  readUInt32LE(off) {
    const i = this.at(off - (off % REC));
    return i < 0 ? 0 : this.w.readUInt32LE(i + (off % REC));
  }
  readUInt8(off) {
    const i = this.at(off - (off % REC));
    return i < 0 ? 0 : this.w.readUInt8(i + (off % REC));
  }
  readFloatLE(off) {
    const i = this.at(off - (off % REC));
    return i < 0 ? 0 : this.w.readFloatLE(i + (off % REC));
  }
  /** let the window go (the file stays where it is) */
  drop() {
    this.w = null;
    this.lo = this.hi = 0;
  }
}

/** a whole buffer as a view (the tests and the live desk hand the cursor buffers) */
class BufView {
  constructor(buf) {
    this.w = buf;
    this.length = Math.floor(buf.length / REC) * REC;
  }
  at(off) {
    return off >= 0 && off + REC <= this.length ? off : -1;
  }
  drop() {}
}
const viewOf = (x) => (x == null ? null : x instanceof TapeView ? x : new BufView(x));

/** a reader over one day's records (and optionally the bench coin's day, merged in time order as BENCH records) */
export class Cursor {
  /** `buf` and `bench`: a Buffer or a TapeView */
  constructor(buf, dayStart, bench = null) {
    this.A = viewOf(buf);
    this.i = 0;
    this.day = dayStart;
    this.B = viewOf(bench);
    this.bi = 0;
    this.skipBenchToBook();
    this.kind = 0;
    this.t = 0;
    this.a = this.b = this.c = this.d = this.e = this.f = 0;
  }
  skipBenchToBook() {
    const B = this.B;
    if (!B) return;
    for (;;) {
      const j = B.at(this.bi * REC);
      if (j < 0 || B.w.readUInt8(j + 4) === BOOK) return;
      this.bi++;
    }
  }
  /** the next record into this.kind/t/a…f; false at the end */
  next() {
    const A = this.A;
    const B = this.B;
    const ia = A.at(this.i * REC);
    const ib = B ? B.at(this.bi * REC) : -1;
    const ta = ia >= 0 ? A.w.readUInt32LE(ia) : Infinity;
    const tb = ib >= 0 ? B.w.readUInt32LE(ib) : Infinity;
    if (ta === Infinity && tb === Infinity) {
      // done: the windows are let go at once (a replay walks several days in turn)
      A.drop();
      B?.drop();
      return false;
    }
    let src;
    let off;
    if (tb < ta) {
      src = B.w;
      off = ib;
      this.bi++;
      this.kind = BENCH;
    } else {
      src = A.w;
      off = ia;
      this.i++;
      this.kind = src.readUInt8(off + 4);
    }
    this.t = this.day + src.readUInt32LE(off);
    this.a = src.readFloatLE(off + 8);
    this.b = src.readFloatLE(off + 12);
    this.c = src.readFloatLE(off + 16);
    this.d = src.readFloatLE(off + 20);
    this.e = src.readFloatLE(off + 24);
    this.f = src.readFloatLE(off + 28);
    if (this.kind === BENCH) this.skipBenchToBook();
    return true;
  }
}

/** one-minute candles from `m1.bin`, oldest first, one per minute (a later copy of a minute wins) */
export function readM1(buf) {
  const by = new Map();
  for (let off = 0; off + M1_REC <= buf.length; off += M1_REC) {
    const time = buf.readDoubleLE(off);
    if (!Number.isFinite(time)) continue;
    by.set(time, { time, open: buf.readFloatLE(off + 8), high: buf.readFloatLE(off + 12), low: buf.readFloatLE(off + 16), close: buf.readFloatLE(off + 20), volume: buf.readFloatLE(off + 24), buyVolume: buf.readFloatLE(off + 28) });
  }
  return [...by.values()].sort((a, b) => a.time - b.time);
}

export function m1Buf(bars) {
  const buf = Buffer.alloc(bars.length * M1_REC);
  bars.forEach((b, i) => {
    const o = i * M1_REC;
    buf.writeDoubleLE(b.time, o);
    buf.writeFloatLE(b.open, o + 8);
    buf.writeFloatLE(b.high, o + 12);
    buf.writeFloatLE(b.low, o + 16);
    buf.writeFloatLE(b.close, o + 20);
    buf.writeFloatLE(b.volume ?? 0, o + 24);
    buf.writeFloatLE(b.buyVolume ?? 0, o + 28);
  });
  return buf;
}

/** the days recorded for each coin: { coin: [{ name, start, bytes, path }] } (oldest first) */
export function listTapes(dir) {
  const out = {};
  if (!existsSync(dir)) return out;
  for (const coin of readdirSync(dir)) {
    const cdir = join(dir, coin);
    let names;
    try {
      if (!statSync(cdir).isDirectory()) continue;
      names = readdirSync(cdir).filter((f) => /^\d{4}-\d{2}-\d{2}\.bin$/.test(f));
    } catch {
      continue;
    }
    out[coin] = names
      .sort()
      .map((f) => {
        const path = join(cdir, f);
        let bytes = 0;
        try {
          bytes = statSync(path).size;
        } catch {
          /* gone */
        }
        return { name: f.slice(0, 10), start: dayStartOf(f.slice(0, 10)), bytes, path };
      });
  }
  return out;
}

/**
 * The recorder's writer: records go into a buffer per coin and day, appended to the file every
 * `flushMs`. Appends to one file are chained, never interleaved.
 */
export class TapeWriter {
  constructor({ dir, maxBytes = 2.5e9, keepDays = 21, now = Date.now, log = () => {} }) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.keepDays = keepDays;
    this.now = now;
    this.log = log;
    /** "COIN|day" → { buf, len, dayStart, path } */
    this.open = new Map();
    /** path → pending append */
    this.chain = new Map();
    /** coin → events this session, last event time */
    this.counts = {};
    this.m1 = new Map();
    this.failed = null;
  }

  slot(coin, t) {
    const day = dayOf(t);
    const key = `${coin}|${day}`;
    let s = this.open.get(key);
    if (!s) {
      const cdir = join(this.dir, coin);
      if (!existsSync(cdir)) mkdirSync(cdir, { recursive: true });
      s = { buf: Buffer.allocUnsafe(REC * 2048), len: 0, dayStart: day, path: join(cdir, `${dayName(t)}.bin`) };
      this.open.set(key, s);
    }
    if (s.len + REC > s.buf.length) {
      const bigger = Buffer.allocUnsafe(s.buf.length * 2);
      s.buf.copy(bigger, 0, 0, s.len);
      s.buf = bigger;
    }
    return s;
  }

  push(coin, kind, t, a, b, c, d, e, f) {
    if (!Number.isFinite(t)) return;
    const s = this.slot(coin, t);
    putRec(s.buf, s.len, s.dayStart, kind, t, a, b, c, d, e, f);
    s.len += REC;
    const k = (this.counts[coin] ??= { events: 0, last: 0, first: t });
    k.events++;
    k.last = t;
  }

  /** a closed one-minute candle */
  pushM1(coin, bar) {
    let q = this.m1.get(coin);
    if (!q) this.m1.set(coin, (q = []));
    q.push(bar);
  }

  append(path, data) {
    const prev = this.chain.get(path) ?? Promise.resolve();
    const next = prev
      .then(() => fsp.appendFile(path, data))
      .catch((err) => {
        if (!this.failed) this.log('warn', `HFT tape: could not write ${path} (${err?.message ?? err})`);
        this.failed = String(err?.message ?? err);
      });
    this.chain.set(path, next);
    void next.finally(() => {
      if (this.chain.get(path) === next) this.chain.delete(path);
    });
    return next;
  }

  /** append what is buffered; days that have ended are closed */
  flush() {
    const today = dayOf(this.now());
    const work = [];
    for (const [key, s] of this.open) {
      if (s.len) {
        work.push(this.append(s.path, Buffer.from(s.buf.subarray(0, s.len))));
        s.len = 0;
      }
      if (s.dayStart < today) this.open.delete(key);
    }
    for (const [coin, q] of this.m1) {
      if (!q.length) continue;
      const cdir = join(this.dir, coin);
      if (!existsSync(cdir)) mkdirSync(cdir, { recursive: true });
      work.push(this.append(join(cdir, 'm1.bin'), m1Buf(q.splice(0))));
    }
    return Promise.all(work);
  }

  /** delete the oldest days beyond the size cap or the days kept */
  prune() {
    const all = Object.entries(listTapes(this.dir)).flatMap(([coin, days]) => days.map((d) => ({ coin, ...d })));
    const today = dayOf(this.now());
    let total = all.reduce((s, d) => s + d.bytes, 0);
    const removed = [];
    for (const d of all.sort((a, b) => a.start - b.start)) {
      if (d.start >= today) continue;
      if (total <= this.maxBytes && today - d.start < this.keepDays * DAY) continue;
      try {
        unlinkSync(d.path);
        total -= d.bytes;
        removed.push(`${d.coin} ${d.name}`);
      } catch {
        /* in use or gone */
      }
    }
    return removed;
  }

  async close() {
    await this.flush();
    await Promise.all([...this.chain.values()]);
  }
}

// The Strategy Lab in the desktop process: candle history, research runs (in
// a worker thread so the terminal never freezes), the latest result, and the
// strategies deployed into the swarms.
//
// History comes from public exchange data through CCXT — Binance spot first
// (the longest history), then OKX, Bybit and Hyperliquid — and is cached on
// disk so the next run only fetches what is new. Funding history (for the
// carry rule and the crowding filter) is best-effort: Binance USDⓈ-M, then
// Hyperliquid.
import { totalmem } from 'node:os';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { buildSpec, STYLE_MAP } from '../../src/lab/flow.ts';

export const LAB_DEFAULTS = {
  coins: ['BTC', 'ETH', 'SOL'],
  timeframe: '1h',
  years: 3,
  source: 'auto',
  isShare: 0.7,
  combos: 400,
  sides: 'both',
  feeBps: 4.5,
  slipBps: 2,
  meta: true,
  funding: true,
};
export const TF_H = { '10s': 10 / 3600, '1m': 1 / 60, '5m': 1 / 12, '15m': 0.25, '1h': 1, '4h': 4, '1d': 24 };
/** the second-level order-flow pace: 10-second candles with aggressive buy volume, built from trades (never an exchange download) */
export const FLOW_TF = '10s';
/** the most history worth downloading per timeframe, in years (a year of 15-minute candles is 35,000 of them) */
export const MAX_YEARS = { '1m': 30 / 365, '5m': 120 / 365, '15m': 1 };
const SOURCES = ['binance', 'okx', 'bybit', 'hyperliquid'];
const HOUR = 3_600_000;

export const spotSymbol = (id, coin) => (id === 'hyperliquid' ? `${coin}/USDC:USDC` : `${coin}/USDT`);

/** funding per interval → funding per bar, aligned with the bars (the last known rate, scaled to the bar length) */
export function alignFunding(bars, rows, tfH) {
  if (!rows.length) return null;
  const out = new Array(bars.length).fill(0);
  let j = 0;
  // each exchange's funding interval, from the data itself
  const gaps = rows.slice(1, 50).map((r, i) => r.time - rows[i].time).filter((g) => g > 0).sort((a, b) => a - b);
  const intervalH = gaps.length ? Math.max(1, Math.round(gaps[Math.floor(gaps.length / 2)] / HOUR)) : 8;
  for (let i = 0; i < bars.length; i++) {
    while (j + 1 < rows.length && rows[j + 1].time <= bars[i].time) j++;
    // (a row may carry its own interval: funding joined from two exchanges, 8-hourly then hourly)
    if (rows[j].time <= bars[i].time) out[i] = (rows[j].rate * tfH) / (rows[j].h ?? intervalH);
  }
  return out;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : NaN;
};

/**
 * One history from two: the long one (another exchange's spot candles, years of them) and
 * Hyperliquid's own recent candles in its place from the first of them on — Hyperliquid
 * keeps only its last 5,000 candles of each size. The older candles are scaled to
 * Hyperliquid's price and volume where the two overlap, so the seam does not look like a
 * move. The recent stretch — the vault and the fresh data that decide what is proven — is
 * Hyperliquid's real prices: the market the swarm trades.
 */
export function spliceCandles(long, recent) {
  if (!recent?.length) return { bars: long, from: null };
  const t0 = recent[0].time;
  const before = long.filter((b) => b.time < t0);
  if (!before.length) return { bars: recent, from: t0 };
  const byT = new Map(long.map((b) => [b.time, b]));
  const pr = [];
  const vr = [];
  for (const b of recent.slice(0, 500)) {
    const a = byT.get(b.time);
    if (!a || !(a.close > 0) || !(b.close > 0)) continue;
    pr.push(b.close / a.close);
    if (a.volume > 0 && b.volume > 0) vr.push(b.volume / a.volume);
  }
  const kp = pr.length ? median(pr) : recent[0].open / before[before.length - 1].close;
  const kv = vr.length ? median(vr) : 1;
  const scaled = before.map((b) => ({ time: b.time, open: b.open * kp, high: b.high * kp, low: b.low * kp, close: b.close * kp, volume: b.volume * kv }));
  return { bars: [...scaled, ...recent], from: t0 };
}

/** the funding interval of a list of rows, in hours, from the rows themselves */
const intervalOf = (rows) => {
  const gaps = rows.slice(1, 50).map((r, i) => r.time - rows[i].time).filter((g) => g > 0);
  return gaps.length ? Math.max(1, Math.round(median(gaps) / HOUR)) : 8;
};

/**
 * Candles kept in memory, packed: six numbers a candle in one block (48 bytes) instead of a
 * list of objects (about 176 bytes a candle once read from a file), so the research and test
 * runs keep their candles at hand without running a 4 GB computer short of memory.
 */
export function packBars(bars) {
  const n = bars.length;
  const p = new Float64Array(n * 6);
  for (let i = 0, k = 0; i < n; i++, k += 6) {
    const b = bars[i];
    p[k] = b.time;
    p[k + 1] = b.open;
    p[k + 2] = b.high;
    p[k + 3] = b.low;
    p[k + 4] = b.close;
    p[k + 5] = b.volume;
  }
  return p;
}

/** packed candles back to a list of candle objects (fresh ones every time) */
export function unpackBars(p, w = 6) {
  const n = Math.floor(p.length / w);
  const out = new Array(n);
  for (let i = 0, k = 0; i < n; i++, k += w) out[i] = { time: p[k], open: p[k + 1], high: p[k + 2], low: p[k + 3], close: p[k + 4], volume: p[k + 5] };
  return out;
}

/** how much memory the candle files kept at hand may take: a share of the computer's memory (a 4 GB one keeps about 100 MB) */
export const barBudget = (total = totalmem()) => Math.round(Math.min(320e6, Math.max(32e6, total / 40)));

export class LabService {
  /**
   * @param o {{ ccxt, dir: string, emit: (ch, msg) => void, makeWorker: () => import('node:worker_threads').Worker, now?: () => number, fetchTimeout?: number, retryPause?: number }}
   */
  constructor(o) {
    this.ccxt = o.ccxt;
    this.dir = o.dir;
    this.emit = o.emit;
    this.makeWorker = o.makeWorker;
    this.now = o.now ?? Date.now;
    /** the costs measured on your live trades (assumed costs in, the costs to test with out) */
    this.costsFn = o.costs ?? null;
    /** a coin's 10-second order-flow candles since a time, packed seven numbers each (the database worker): (coin, from) => Promise<Float64Array> */
    this.flowFn = o.flowBars ?? null;
    /** which coins the 10-second order flow is being recorded for now: { recorder, swarm } */
    this.flowRecFn = o.flowRecording ?? null;
    mkdirSync(join(this.dir, 'cache'), { recursive: true });
    this.cfg = { ...LAB_DEFAULTS, ...this.read('config.json', {}) };
    this.deployedList = this.read('deployed.json', []);
    this.worker = null;
    this.progress = null;
    this.error = null;
    // how long a download may take and the pause before its second try
    this.fetchTimeout = o.fetchTimeout ?? 90_000;
    this.retryPause = o.retryPause ?? 1500;
  }

  /** when each coin was first listed on each exchange (read once) */
  listedOf() {
    this.listedMem ??= this.read('cache/listed.json', {});
    return this.listedMem;
  }

  /**
   * A candle cache file, kept in memory once read (the last few dozen files, packed); the read
   * itself runs off this thread, so a research run never holds the windows up.
   */
  async cachedBars(key) {
    this.barMem ??= new Map();
    const got = this.barMem.get(key);
    if (got) {
      this.barMem.delete(key);
      this.barMem.set(key, got);
      return unpackBars(got);
    }
    let bars = [];
    try {
      bars = JSON.parse(await fsp.readFile(join(this.dir, key), 'utf8'));
      if (!Array.isArray(bars)) bars = [];
    } catch {
      bars = [];
    }
    this.remember(key, bars);
    return bars;
  }

  /** kept packed, the least recently used let go first once over the memory budget (barBudget) */
  remember(key, bars) {
    this.barMem ??= new Map();
    this.barMem.delete(key);
    this.barMem.set(key, packBars(bars));
    this.fitBars();
  }

  /** the least recently used candle files let go until the rest fit the budget (the newest one always stays) */
  fitBars() {
    if (!this.barMem) return;
    const budget = this.barBudget ?? barBudget();
    let used = 0;
    for (const p of this.barMem.values()) used += p.byteLength;
    while (used > budget && this.barMem.size > 1) {
      const [k, p] = this.barMem.entries().next().value;
      this.barMem.delete(k);
      used -= p.byteLength;
    }
  }

  /**
   * The computer is short of memory: the candle files kept at hand are let go down to half the
   * budget, and the budget stays halved (not below 16 MB) — they are on disk, and reading one
   * again costs far less than Windows swapping.
   */
  trimMemory() {
    const before = this.barMem?.size ?? 0;
    const cur = this.barBudget ?? barBudget();
    this.barBudget = Math.min(cur, Math.max(16e6, Math.round(cur / 2)));
    this.fitBars();
    return before - (this.barMem?.size ?? 0);
  }

  /**
   * Writes a cache file only when it changed. When only newer candles were added (the usual
   * top-up) they are appended to the end of the file; the whole file is written only the
   * first time or when its history changed. Writes to one file go one after another.
   */
  async storeBars(key, before, after) {
    this.remember(key, after);
    const n = before.length;
    const same = after.length === n && (n === 0 || after[n - 1] === before[n - 1]) && after[0] === before[0];
    if (same) return;
    const grown = n > 0 && after.length > n && after[0] === before[0] && after[n - 1] === before[n - 1];
    const path = join(this.dir, key);
    this.writing ??= new Map();
    const job = (this.writing.get(key) ?? Promise.resolve()).then(async () => {
      try {
        if (grown) {
          const fh = await fsp.open(path, 'r+');
          try {
            const { size } = await fh.stat();
            const last = Buffer.alloc(1);
            if (size >= 2) await fh.read(last, 0, 1, size - 1);
            if (size >= 2 && last.toString() === ']') {
              await fh.write(`,${JSON.stringify(after.slice(n)).slice(1)}`, size - 1);
              return;
            }
          } finally {
            await fh.close();
          }
        }
        await fsp.mkdir(join(this.dir, 'cache'), { recursive: true });
        await fsp.writeFile(`${path}.tmp`, JSON.stringify(after));
        await fsp.rename(`${path}.tmp`, path);
      } catch {
        /* the Lab keeps going without its cache */
      }
    });
    this.writing.set(key, job);
    await job;
  }

  read(name, fallback) {
    try {
      const p = join(this.dir, name);
      return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback;
    } catch {
      return fallback;
    }
  }
  write(name, v) {
    try {
      writeFileSync(join(this.dir, name), JSON.stringify(v));
    } catch {
      /* the Lab keeps going without its cache */
    }
  }

  /** what a test charges for fees and slippage: the assumed costs, raised to what your live trades measured once there are enough */
  testCosts(cfg = this.cfg) {
    const c = this.costInfo(cfg);
    return { feeBps: c.feeBps, slipBps: c.slipBps };
  }
  costInfo(cfg = this.cfg) {
    const assumed = { feeBps: cfg.feeBps, slipBps: cfg.slipBps };
    try {
      const m = this.costsFn?.(assumed);
      if (m && m.measured) return m;
      return { ...assumed, measured: false, n: m?.n ?? 0, why: m?.why ?? 'the assumed costs' };
    } catch {
      return { ...assumed, measured: false, n: 0, why: 'the assumed costs' };
    }
  }

  status() {
    const last = this.read('result.json', null);
    return {
      costs: this.costInfo(),
      running: !!this.worker,
      progress: this.progress,
      error: this.error,
      cfg: this.cfg,
      deployed: this.deployedList.map(({ spec, ...d }) => ({ ...d, name: spec.name, spec: { ...spec, meta: spec.meta ? { threshold: spec.meta.threshold, trees: spec.meta.model?.trees.length ?? 0, nn: !!spec.meta.nn } : undefined } })),
      last: last ? { at: last.at, trials: last.trials, top: last.top.length, verdicts: last.top.map((t) => t.verdict) } : null,
    };
  }

  /** the full last result (without the trained models, which stay here) */
  result() {
    const r = this.read('result.json', null);
    if (!r) return null;
    return { ...r, top: r.top.map((t) => ({ ...t, spec: { ...t.spec, meta: t.spec.meta ? { threshold: t.spec.meta.threshold, trees: t.spec.meta.model?.trees.length ?? 0, nn: !!t.spec.meta.nn } : undefined } })) };
  }

  setConfig(patch) {
    this.cfg = { ...this.cfg, ...patch };
    this.write('config.json', this.cfg);
    this.push();
    return this.cfg;
  }

  push() {
    this.emit('lab:state', this.status());
  }

  note(text) {
    this.progress = { ...(this.progress ?? { done: 0, total: 1 }), stage: text };
    this.push();
  }

  /**
   * Candles for one coin: from the cache, topped up from the exchange. When no
   * exchange answers (no connection, an outage, a rate limit), the candles
   * already on disk are returned with `stale: true` — old data is better than
   * none, and the caller can try again later. `o.any`: try every exchange,
   * the chosen one first.
   */
  async candles(coin, tf, years0, source, o = {}) {
    const tfH = TF_H[tf];
    const years = Math.min(years0, MAX_YEARS[tf] ?? years0);
    const since = this.now() - years * 365 * 24 * HOUR;
    const need = Math.ceil((years * 365 * 24) / tfH);
    const tried = [];
    let stale = null;
    const order = (source === 'auto' ? SOURCES : o.any ? [source, ...SOURCES.filter((x) => x !== source)] : [source]).filter((x) => x !== o.skip);
    for (const id of order) {
      const key = `cache/${id}-${coin}-${tf}.json`;
      const cached = await this.cachedBars(key);
      const have = cached.filter((b) => b.time >= since);
      // a coin younger than the history asked for (SOL, DOGE on eight years): its first candle on this exchange, once known
      const listed = this.listedOf()[`${id}-${coin}-${tf}`] ?? 0;
      try {
        const from = have.length && have[0].time <= Math.max(since, listed) + 7 * 24 * HOUR ? have[have.length - 1].time + tfH * HOUR : since;
        const fresh = from < this.now() - tfH * HOUR ? await this.fetchHistory(id, spotSymbol(id, coin), tf, from, need + 50) : [];
        const bars = [...(from === since ? [] : have), ...fresh.filter((b) => !have.length || b.time > have[have.length - 1].time)];
        // only closed candles
        const closed = bars.filter((b) => b.time + tfH * HOUR <= this.now());
        if (fresh.partial) {
          // a big download that ran out of time: what came in is kept, and the next try carries on from there
          // (it used to be thrown away, so a slow connection started from nothing every time and never got through)
          if (closed.length) {
            const older = cached.filter((b) => b.time < closed[0].time);
            await this.storeBars(key, cached, older.length ? [...older, ...closed] : closed);
          }
          throw new Error(`only part of the history came in time (to ${new Date(closed[closed.length - 1]?.time ?? from).toISOString().slice(0, 16).replace('T', ' ')} UTC) — kept, the rest on the next try`);
        }
        if (closed.length < (o.min ?? 600)) throw new Error(`only ${closed.length} candles`);
        // the whole history was asked for and it starts later: that is when the coin was listed here (later refreshes only top it up)
        if (from === since && closed[0].time > since + 7 * 24 * HOUR && this.listedOf()[`${id}-${coin}-${tf}`] !== closed[0].time) {
          const all = this.listedOf();
          all[`${id}-${coin}-${tf}`] = closed[0].time;
          this.write('cache/listed.json', all);
        }
        // the cache keeps the older candles too: a shorter request must not throw away history a longer one will want
        const older = cached.filter((b) => b.time < closed[0].time);
        await this.storeBars(key, cached, older.length ? [...older, ...closed] : closed);
        return { bars: closed, source: id };
      } catch (err) {
        tried.push(`${id}: ${err?.message ?? err}`);
        // what is on disk from this exchange: kept as a fallback (the freshest of them wins)
        const closed = have.filter((b) => b.time + tfH * HOUR <= this.now());
        if (closed.length >= (o.min ?? 600) && (!stale || closed[closed.length - 1].time > stale.bars[stale.bars.length - 1].time)) stale = { bars: closed, source: id, stale: true };
      }
    }
    if (stale && o.stale !== false) return { ...stale, error: tried.join('; ') };
    throw new Error(`no history for ${coin} — ${tried.join('; ')}`);
  }

  /** one download, with a time limit (a hung connection must not hang the Lab) and one quick second try */
  async fetchHistory(id, symbol, tf, from, max) {
    const once = () =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${id} did not answer in ${Math.round(this.fetchTimeout / 1000)} s`)), this.fetchTimeout);
        t.unref?.();
        // no new page once there is no longer time for one (a page may take up to 30 s): what came in by then is kept (see candles)
        this.ccxt.history(id, symbol, tf, from, max, { stopAt: Date.now() + Math.max(this.fetchTimeout * 0.5, this.fetchTimeout - 35_000) }).then(
          (v) => (clearTimeout(t), resolve(v)),
          (e) => (clearTimeout(t), reject(e)),
        );
      });
    try {
      return await once();
    } catch (err) {
      // a coin the exchange does not list will not appear on a second try
      if (/not listed|does not have|BadSymbol/i.test(String(err?.message ?? err))) throw err;
      // asked to slow down (Hyperliquid allows so many requests a minute): wait it out before the second try
      const limited = /429|rate.?limit|too many|ddos|exceeded/i.test(String(err?.message ?? err) + (err?.constructor?.name ?? ''));
      await new Promise((r) => setTimeout(r, limited ? this.retryPause * 12 : this.retryPause));
      return once();
    }
  }

  /**
   * Candles for testing what the swarm trades (Hyperliquid perpetuals): the long history
   * from the other exchanges, with Hyperliquid's own recent candles joined on (see
   * spliceCandles). If Hyperliquid cannot be reached, the long history alone, said so.
   */
  async hlCandles(coin, tf, years) {
    // the long history (Binance) and Hyperliquid's own recent candles, asked for together
    let hlError = '';
    const [long, hl] = await Promise.all([
      this.candles(coin, tf, years, 'binance', { any: true, skip: 'hyperliquid' }).catch(() => null),
      this.candles(coin, tf, years, 'hyperliquid', { min: 100 }).catch((err) => {
        hlError = String(err?.message ?? err).slice(0, 200);
        return null;
      }),
    ]);
    if (!long && !hl) throw new Error(`no history for ${coin} — ${hlError}`);
    if (!hl) return { ...long, hl: null, hlError };
    if (!long) return { ...hl, hl: hl.bars[0].time, source: 'hyperliquid' };
    const sp = spliceCandles(long.bars, hl.bars);
    return { bars: sp.bars, source: `${long.source} + hyperliquid`, hl: sp.from, stale: long.stale || hl.stale, error: long.error || hl.error };
  }

  /** funding the swarm pays: Binance's for the long past, Hyperliquid's own (hourly) from its first record on */
  async hlFunding(coin, since, hlFrom = null) {
    // Hyperliquid's own funding is needed only where its own prices are (its last 5,000 candles): asking it for years
    // of hourly rows was dozens of requests a coin, enough to hit its limit and have the candles refused too
    const hlSince = hlFrom ? Math.max(since, hlFrom - 2 * 24 * HOUR) : since;
    const [bin, hl] = await Promise.all([
      this.fundingRows('binanceusdm', `${coin}/USDT:USDT`, since).catch(() => []),
      this.fundingRows('hyperliquid', `${coin}/USDC:USDC`, hlSince).catch(() => []),
    ]);
    if (hl.length < 20) return bin;
    const hB = intervalOf(bin);
    const hH = intervalOf(hl);
    return [...bin.filter((r) => r.time < hl[0].time).map((r) => ({ ...r, h: hB })), ...hl.map((r) => ({ ...r, h: hH }))];
  }

  /**
   * Funding history, kept on disk and in memory: the first time the stretch is downloaded,
   * after that only the rows since the last one (once every half hour at most — funding is
   * paid every hour or eight), and only the older rows when a longer stretch is wanted.
   * Years of rows used to be downloaded again for every coin and candle size every 15
   * minutes and at every start.
   */
  async fundingRows(id, sym, since) {
    this.fundMem ??= new Map();
    const key = `${id}|${sym}`;
    const file = `cache/funding-${id}-${sym.replace(/[^A-Za-z0-9]+/g, '_')}.json`;
    let m = this.fundMem.get(key);
    if (!m) {
      try {
        const d = JSON.parse(await fsp.readFile(join(this.dir, file), 'utf8'));
        if (Array.isArray(d?.rows) && d.rows.length) m = { rows: d.rows, from: d.from ?? d.rows[0].time, at: 0 };
      } catch {
        /* none yet */
      }
    }
    const cut = (rows) => rows.filter((r) => r.time >= since);
    const keep = async (next) => {
      this.fundMem.set(key, next);
      try {
        await fsp.mkdir(join(this.dir, 'cache'), { recursive: true });
        await fsp.writeFile(join(this.dir, `${file}.tmp`), JSON.stringify({ from: next.from, rows: next.rows }));
        await fsp.rename(join(this.dir, `${file}.tmp`), join(this.dir, file));
      } catch {
        /* the Lab keeps going without its cache */
      }
    };
    if (!m || !m.rows.length) {
      const rows = await this.ccxt.fundingHistory(id, sym, since);
      if (rows.length) await keep({ rows, at: this.now(), from: since });
      return rows;
    }
    let rows = m.rows;
    let changed = false;
    // a longer stretch than held: the older rows, in front
    if (since < m.from && since < rows[0].time - 9 * HOUR) {
      const older = (await this.ccxt.fundingHistory(id, sym, since, 20_000, rows[0].time)).filter((r) => r.time < rows[0].time);
      rows = [...older, ...rows];
      changed = true;
    }
    // the newest rows, at most every half hour
    if (this.now() - m.at >= 30 * 60_000) {
      const last = rows[rows.length - 1].time;
      const more = await this.ccxt.fundingHistory(id, sym, last + 1);
      const add = more.filter((r) => r.time > last);
      if (add.length) {
        rows = [...rows, ...add];
        changed = true;
      }
      m = { ...m, at: this.now() };
    }
    const next = { rows, at: m.at, from: Math.min(m.from, since) };
    if (changed) await keep(next);
    else this.fundMem.set(key, next);
    return cut(rows);
  }

  async funding(coin, since) {
    for (const [id, sym] of [
      ['binanceusdm', `${coin}/USDT:USDT`],
      ['hyperliquid', `${coin}/USDC:USDC`],
    ]) {
      try {
        const rows = await this.fundingRows(id, sym, since);
        if (rows.length > 20) return rows;
      } catch {
        /* next source */
      }
    }
    return [];
  }

  async markets(cfg) {
    const tfH = TF_H[cfg.timeframe] ?? 1;
    const out = [];
    const notes = [];
    for (const coin of cfg.coins) {
      this.note(`Downloading ${coin} history (${cfg.years} years of ${cfg.timeframe} candles)…`);
      try {
        // Hyperliquid keeps only its last 5,000 candles: its own recent prices are joined onto the long history
        const hl = cfg.source === 'hyperliquid';
        const got = hl ? await this.hlCandles(coin, cfg.timeframe, cfg.years) : await this.candles(coin, cfg.timeframe, cfg.years, cfg.source);
        const { bars, source, stale } = got;
        if (hl) notes.push(got.hl ? `${coin}: Hyperliquid's own prices from ${new Date(got.hl).toISOString().slice(0, 10)}, the years before from ${String(source).split(' ')[0]} (scaled to Hyperliquid's)` : `${coin}: Hyperliquid's candles could not be had (${got.hlError || 'no answer'}) — tested on ${source}`);
        if (stale) notes.push(`${coin}: no exchange answered — tested on the candles already on this computer (to ${new Date(bars[bars.length - 1].time).toISOString().slice(0, 16).replace('T', ' ')} UTC)`);
        let funding = null;
        if (cfg.funding) {
          this.note(`Downloading ${coin} funding history…`);
          const rows = await (hl ? this.hlFunding(coin, bars[0].time) : this.funding(coin, bars[0].time));
          funding = alignFunding(bars, rows, tfH);
          if (!funding) notes.push(`${coin}: no funding history`);
        }
        out.push({ coin, tfH, bars, funding, source });
      } catch (err) {
        notes.push(String(err?.message ?? err));
      }
    }
    return { markets: out, notes };
  }

  /** run the research in a worker; resolves with the result summary */
  async run(patch = {}) {
    if (this.worker) throw new Error('a research run is already going');
    const cfg = this.setConfig(patch);
    this.error = null;
    this.progress = { stage: 'Starting…', done: 0, total: 1 };
    this.push();
    try {
      const { markets, notes } = await this.markets(cfg);
      if (!markets.length) throw new Error(notes.join(' · ') || 'no history downloaded');
      const result = await this.inWorker({
        type: 'research',
        markets: markets.map((m) => ({ ...m, funding: m.funding ? Float64Array.from(m.funding) : null })),
        cfg: { isShare: cfg.isShare, combos: cfg.combos, sides: cfg.sides, meta: cfg.meta, costs: this.testCosts(cfg) },
      });
      result.notes = [...notes, ...result.notes];
      result.sources = markets.map((m) => ({ coin: m.coin, source: m.source }));
      this.write('result.json', result);
      this.progress = null;
      this.push();
      this.emit('lab:event', { kind: 'done', at: result.at });
      return this.status().last;
    } catch (err) {
      this.error = String(err?.message ?? err);
      this.progress = null;
      this.push();
      throw err;
    }
  }

  /** backtest one strategy (built by hand in the Lab) on the configured coins */
  async test(spec, patch = {}) {
    const cfg = { ...this.cfg, ...patch };
    const { markets } = await this.markets(cfg);
    if (!markets.length) throw new Error('no history downloaded');
    this.progress = null;
    this.push();
    return this.inWorker({ type: 'evaluate', markets: markets.map((m) => ({ ...m, funding: m.funding ? Float64Array.from(m.funding) : null })), spec, isShare: cfg.isShare, costs: this.testCosts(cfg) });
  }

  /**
   * The optimizer: measure versions of a strategy (the bot as it is, and each one-step change) on the
   * validation stretch inside the training years — the unseen data is not read.
   */
  async optimize(specs, patch = {}) {
    if (!Array.isArray(specs) || !specs.length) throw new Error('nothing to try');
    const cfg = { ...this.cfg, ...patch };
    const { markets } = await this.markets(cfg);
    if (!markets.length) throw new Error('no history downloaded');
    try {
      return await this.inWorker({ type: 'score', markets: markets.map((m) => ({ ...m, funding: m.funding ? Float64Array.from(m.funding) : null })), specs: specs.slice(0, 120), isShare: cfg.isShare, costs: this.testCosts(cfg) });
    } finally {
      this.progress = null;
      this.push();
    }
  }

  /** is the Lab's worker free (no research, test or optimisation of yours running)? */
  idle() {
    return !this.worker && !this.retuning;
  }

  /**
   * The re-tuner, for one deployed strategy: its settings checked again on the latest candles,
   * in the Lab's worker (never on the desktop process's thread). Only when the Lab is idle.
   */
  async retune(d) {
    if (!this.idle()) throw new Error('the Lab is busy');
    this.retuning = true;
    try {
      return await this.retuneNow(d);
    } finally {
      this.retuning = false;
    }
  }

  async retuneNow(d) {
    const tf = d.tfH === 24 ? '1d' : d.tfH < 1 ? `${Math.round(d.tfH * 60)}m` : `${d.tfH}h`;
    const years = d.tfH >= 24 ? 6 : d.tfH >= 4 ? 4 : d.tfH >= 1 ? 2 : 1;
    const { markets } = await this.markets({ ...this.cfg, coins: d.coins, timeframe: tf, years });
    if (!markets.length) throw new Error('no history downloaded');
    if (this.worker) throw new Error('the Lab is busy');
    try {
      return await this.inWorker({ type: 'retune', markets: markets.map((m) => ({ ...m, funding: m.funding ? Float64Array.from(m.funding) : null })), spec: d.spec, costs: this.testCosts() });
    } finally {
      this.progress = null;
      this.push();
    }
  }

  inWorker(msg) {
    return new Promise((resolve, reject) => {
      const w = this.makeWorker();
      this.worker = w;
      const done = (fn, v) => {
        this.worker = null;
        void w.terminate();
        fn(v);
      };
      w.on('message', (m) => {
        if (m.type === 'progress') {
          this.progress = m.progress;
          const t = this.now();
          if (!this.lastPush || t - this.lastPush > 250) {
            this.lastPush = t;
            this.push();
          }
        } else if (m.type === 'result') done(resolve, m.result);
        else if (m.type === 'error') done(reject, new Error(m.error));
      });
      w.on('error', (e) => done(reject, e));
      w.on('exit', (code) => {
        if (this.worker === w) done(reject, new Error(code ? `the research stopped (code ${code})` : 'cancelled'));
      });
      w.postMessage(msg);
    });
  }

  cancel() {
    if (this.worker) void this.worker.terminate();
  }

  // ---------- deployment ----------

  /** deploy one of the last result's top five (by rank), or a hand-built spec */
  deploy({ rank, spec, tfH, stats, authority }, targets = { crypto: true, meme: false }, coins) {
    let s = spec;
    let st = stats;
    let tf = tfH;
    if (rank) {
      const r = this.read('result.json', null);
      const t = r?.top.find((x) => x.rank === rank);
      if (!t) throw new Error('no such strategy in the last research');
      s = t.spec;
      tf = r.tfH;
      const yrs = t.oos.bars / ((24 * 365) / (r.tfH ?? 1));
      st = { sharpe: t.oos.sharpe, t: t.oos.t, dsr: t.dsr, trades: t.oos.trades, verdict: t.verdict, winRate: t.oos.winRate, avgR: t.oos.avgR, perYear: yrs > 0 ? t.oos.trades / yrs : undefined, maxDD: t.oos.maxDD };
    }
    if (!s) throw new Error('nothing to deploy');
    // every new deployment starts on probation: a quarter of the size until its first live trades match its test
    const d = { id: randomUUID(), spec: s, tfH: tf ?? 1, coins: coins ?? this.cfg.coins, targets, stats: st ?? { sharpe: 0, t: 0, dsr: 0, trades: 0, verdict: 'untested' }, deployedAt: this.now(), on: true, authority: authority === 'tested' ? 'tested' : 'council', scale: 0.25, probation: { since: this.now() } };
    this.deployedList = [...this.deployedList, d];
    this.write('deployed.json', this.deployedList);
    this.push();
    this.emit('lab:event', { kind: 'deployed', id: d.id, name: s.name });
    return d.id;
  }

  undeploy(id) {
    this.deployedList = this.deployedList.filter((d) => d.id !== id);
    this.write('deployed.json', this.deployedList);
    this.push();
  }

  /** who decides a deployed strategy's trades: the swarm's council (it can block a signal), or the strategy as tested (only the safety bots can) */
  setAuthority(id, authority) {
    this.deployedList = this.deployedList.map((d) => (d.id === id ? { ...d, authority: authority === 'tested' ? 'tested' : 'council' } : d));
    this.write('deployed.json', this.deployedList);
    this.push();
  }

  /** a deployed strategy's size: ¼ on probation, 1 once it has earned it (and the reason, for the screen) */
  setScale(id, scale, why = '') {
    this.deployedList = this.deployedList.map((d) => (d.id === id ? { ...d, scale, probation: scale < 1 ? { since: this.now(), why } : null, graduatedAt: scale >= 1 ? this.now() : d.graduatedAt } : d));
    this.write('deployed.json', this.deployedList);
    this.push();
  }

  /** a strategy's settings changed (the re-tuner, with your tap): the same deployment, new rules */
  setSpec(id, spec, note = '') {
    this.deployedList = this.deployedList.map((d) => (d.id === id ? { ...d, spec, retunedAt: this.now(), retuneNote: note } : d));
    this.write('deployed.json', this.deployedList);
    this.push();
  }

  toggle(id, on, by = 'you') {
    this.deployedList = this.deployedList.map((d) => (d.id === id ? { ...d, on, pausedBy: on ? null : by } : d));
    this.write('deployed.json', this.deployedList);
    this.push();
  }

  /** the strategies live in a swarm */
  deployed(target = 'crypto') {
    return this.deployedList.filter((d) => d.on && d.targets[target]);
  }
}

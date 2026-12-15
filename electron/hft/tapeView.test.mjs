// The tape left on disk: the breeder reads it a window at a time and gets exactly what the whole file
// in memory gave it.
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, truncateSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOOK, Cursor, LEAD, M1_REC, REC, TapeView, TapeWriter, TRADE, listTapes, m1Buf } from './tape.mjs';
import { coverage, loadTape, readM1Since, replay } from './sim.mjs';
import { rngOf } from './gauntlet.mjs';
import { FAMILY_IDS, randomParams } from './families.mjs';

const T0 = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;

/** a few thousand records of ETH (trades, books, leader ticks) and bitcoin's book over two days */
async function tape(dir) {
  const w = new TapeWriter({ dir, now: () => T0 + 2 * DAY });
  const r = rngOf(7);
  let p = 3000;
  for (let d = 0; d < 2; d++)
    for (let i = 0; i < 3000; i++) {
      const t = T0 + d * DAY + i * 250;
      p *= 1 + (r() - 0.5) / 1e3;
      w.push('ETH', LEAD, t, p - 0.1, p + 0.1, 1, 1, 0, 0);
      w.push('ETH', BOOK, t + 40, p - 0.15, p + 0.15, 2, 3, 10, 11);
      if (i % 3 === 0) w.push('ETH', TRADE, t + 80, p, 0.5, r() < 0.5 ? 1 : -1);
      w.push('BTC', BOOK, t + 20, 1e5, 1e5 + 1, 1, 1, 0, 0);
    }
  await w.close();
}

const drain = (c) => {
  const out = [];
  while (c.next()) out.push([c.kind, c.t, c.a, c.b, c.c, c.d, c.e, c.f]);
  return out;
};

describe('the tape on disk (read a window at a time)', () => {
  it('a view over small windows gives every record the whole file gives, the bench merged the same way', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-'));
    try {
      await tape(dir);
      const eth = listTapes(dir).ETH[0];
      const btc = listTapes(dir).BTC[0];
      const whole = drain(new Cursor(readFileSync(eth.path), eth.start, readFileSync(btc.path)));
      // windows of 7 records: the reads cross window edges all the time
      const view = drain(new Cursor(new TapeView(eth.path, 0, eth.bytes, 7 * REC), eth.start, new TapeView(btc.path, 0, btc.bytes, 5 * REC)));
      expect(whole.length).toBeGreaterThan(9000);
      expect(view).toEqual(whole);
      // the Buffer-style reads land on the right bytes inside any record
      const v = new TapeView(eth.path, 0, eth.bytes, 3 * REC);
      const b = readFileSync(eth.path);
      for (const off of [0, 4, 8, 28, 3 * REC + 12, 1000 * REC + 20]) {
        expect(v.readUInt32LE(off - (off % 4))).toBe(b.readUInt32LE(off - (off % 4)));
        expect(v.readFloatLE(off - (off % 4))).toBe(b.readFloatLE(off - (off % 4)));
      }
      expect(v.readUInt8(4)).toBe(b.readUInt8(4));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the breeder holds views, not the file: the same replay and coverage as before, a window of memory each', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-'));
    try {
      await tape(dir);
      const t = loadTape(dir, 'ETH');
      expect(t.days.every((d) => d.buf instanceof TapeView) && [...t.benchDays.values()].every((v) => v instanceof TapeView)).toBe(true);
      // the same tape with every day read into memory
      const mem = { ...t, days: t.days.map((d) => ({ start: d.start, buf: readFileSync(d.buf.path) })), benchDays: new Map([...t.benchDays].map(([k, v]) => [k, readFileSync(v.path).subarray(v.start, v.start + v.length)])) };
      const ca = coverage(t.days);
      const cb = coverage(mem.days);
      expect([ca.from, ca.to, ca.covered]).toEqual([cb.from, cb.to, cb.covered]);
      for (const f of [0.25, 0.5, 0.7, 0.9]) expect(ca.at(f)).toBe(cb.at(f));
      // every family, with random settings (the pairs among them read bitcoin's book)
      const rng = rngOf(11);
      const specs = FAMILY_IDS.flatMap((fam) => [0, 1, 2].map(() => ({ fam, p: { ...randomParams(fam, rng), bias: 'none' } })));
      const a = replay(t, specs);
      const b = replay(mem, specs);
      expect(a.runners.map((r) => r.trades.length)).toEqual(b.runners.map((r) => r.trades.length));
      expect(a.runners.map((r) => JSON.stringify(r.trades))).toEqual(b.runners.map((r) => JSON.stringify(r.trades)));
      expect(a.runners.reduce((x, r) => x + r.trades.length, 0)).toBeGreaterThan(0);
      // a finished pass lets its windows go
      expect(t.days.every((d) => d.buf.w === null)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a file cut or deleted while it is read ends the tape there, without an error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-'));
    try {
      await tape(dir);
      const eth = listTapes(dir).ETH[0];
      const v = new TapeView(eth.path, 0, eth.bytes, 100 * REC);
      const c = new Cursor(v, eth.start);
      for (let i = 0; i < 50; i++) c.next();
      truncateSync(eth.path, 150 * REC + 5);
      let n = 50;
      while (c.next()) n++;
      expect(n).toBe(150);
      rmSync(eth.path);
      const gone = new Cursor(new TapeView(eth.path, 0, eth.bytes), eth.start);
      expect(gone.next()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('only the newest month of one-minute candles is read, a later copy of a minute still winning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-'));
    try {
      const path = join(dir, 'm1.bin');
      const now = Date.now();
      const MIN = 60_000;
      const start = Math.floor((now - 120 * DAY) / MIN) * MIN;
      const bars = [];
      for (let t = start; t < now - MIN; t += MIN) bars.push({ time: t, open: 1, high: 1, low: 1, close: 1, volume: 1 });
      appendFileSync(path, m1Buf(bars));
      const last = bars[bars.length - 1].time;
      appendFileSync(path, m1Buf([{ time: last, open: 2, high: 2, low: 2, close: 2, volume: 2 }]));
      const since = now - 2 * DAY;
      const got = readM1Since(path, since);
      expect(got[0].time).toBeGreaterThanOrEqual(since - 30 * DAY);
      expect(got[0].time).toBeLessThan(since - 30 * DAY + 2 * MIN);
      expect(got[got.length - 1]).toMatchObject({ time: last, close: 2 });
      expect(got.length).toBeLessThan(bars.length / 3);
      // with no start, every candle (as before)
      expect(readM1Since(path).length).toBe(bars.length);
      expect(readM1Since(join(dir, 'none.bin'), since)).toEqual([]);
      expect(M1_REC).toBe(32);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the newest one-minute candles', () => {
  it('readM1Tail gives what reading the whole file gives, newest n', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { m1Buf, readM1 } = await import('./tape.mjs');
    const { readM1Tail } = await import('./sim.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'm1tail-'));
    const bars = [];
    for (let i = 0; i < 9000; i++) bars.push({ time: 1.7e12 + i * 60_000, open: 1, high: 2, low: 0.5, close: 1 + i / 1e4, volume: 3, buyVolume: 1 });
    // a minute written twice (the later copy wins), as the recorder can
    bars.push({ ...bars[8990], close: 9 });
    const p = join(dir, 'm1.bin');
    writeFileSync(p, m1Buf(bars));
    const all = readM1(m1Buf(bars)).slice(-3000);
    expect(readM1Tail(p, 3000)).toEqual(all);
    expect(readM1Tail(join(dir, 'none.bin'), 3000)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

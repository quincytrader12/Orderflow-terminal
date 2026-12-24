import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from './concepts.mjs';
import { runMany } from './backtest.mjs';
import { randomGenes, MIN_STOP, momentumOf, withMomentum } from './models.mjs';
import { scanMany, replay, play, playMany, fitPattern, patternKey, paramsOf } from './patterns.mjs';
import { BotSim } from './sim.mjs';
import { Crowd, leanOf, CROWD } from './crowd.mjs';
import { proofShare, costGap, COSTGAP, PROOF } from './rank.mjs';
import { ForgeLive } from './live.mjs';
import { ForgeDesk } from './forge.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 5, 1);
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function walk(days, r, wild = 0.003) {
  const n = 1440 * days;
  const d = {};
  for (const k of ['t', 'o', 'h', 'l', 'c', 'v', 'ph', 'pl', 'pc']) d[k] = new Float64Array(n);
  let p = 100;
  let q = 50;
  let drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 240 === 0) drift = (r() - 0.5) * 0.0006;
    const o = p;
    const c = o * (1 + drift + (r() - 0.5) * wild);
    d.t[i] = T0 + i * MIN;
    d.o[i] = o;
    d.c[i] = c;
    d.h[i] = Math.max(o, c) * (1 + r() * 0.0012);
    d.l[i] = Math.min(o, c) * (1 - r() * 0.0012);
    d.v[i] = 1 + r();
    p = c;
    const qc = q * (c / o) * (1 + (r() - 0.5) * 0.002);
    d.ph[i] = Math.max(q, qc) * 1.0005;
    d.pl[i] = Math.min(q, qc) * 0.9995;
    d.pc[i] = qc;
    q = qc;
  }
  return d;
}

describe('the rules every bot trades by', () => {
  it('resting entries and the larger trend: the fit reads exactly the trades the bot makes', () => {
    const r = rng(17);
    const datas = new Map([
      ['A', walk(14, r)],
      ['B', walk(14, r)],
    ]);
    const bots = [];
    for (const m of ['turtle', 'crt', 'ifvg', 'qt', 'ict2022'])
      for (const [k, rules] of [{ wait: true, wt: true }, { wait: true }, { wt: true }, {}].entries()) {
        const g = randomGenes(m, 'scalp', rng(k < 4 ? 40 : 41));
        Object.assign(g, { tf: 5, htf: 60, anchor: 'ny17', k: 2, dispK: 1.2, kz: 'any', bias: 'none', news: 'off', wknd: true, ...rules });
        bots.push({ id: `${m}${k}`, model: m, g });
      }
    const real = runMany(datas, bots);
    const occ = scanMany(datas, bots);
    const n = [0, 0, 0, 0];
    for (const b of bots) {
      const a = real.get(b.id);
      const rp = replay(datas, occ.get(b.id), b.g, b.model);
      n[Number(b.id.at(-1))] += a.length;
      expect(rp.length).toBe(a.length);
      rp.forEach((x, i) => {
        expect(x.t0).toBe(a[i].t0);
        expect(x.r).toBeCloseTo(a[i].r, 9);
      });
      // a bot that rests its entries never pays the taker fee to get in
      if (b.g.wait) expect(a.every((x) => x.makerIn)).toBe(true);
    }
    expect(n[0]).toBeGreaterThan(20);
    // the trend rule takes some trades away, and only takes away
    expect(n[0]).toBeLessThan(n[1]);
    expect(n[2]).toBeLessThan(n[3]);
  });

  it('one walk for many targets gives the same as each on its own, resting entries too', () => {
    const r = rng(23);
    const data = walk(6, r);
    let filled = 0;
    let missed = 0;
    for (let x = 1500; x < data.t.length - 700; x += 11) {
      const dir = x % 2 ? 1 : -1;
      const c = data.c[x];
      const oc = { dir, type: 'market', entry: c, stop: c * (1 - dir * 0.004), t: data.t[x], x, tfMs: 5 * MIN, atr: c * 0.002, lad: [], far: false, tgt: NaN, hold: NaN };
      const ps = [1.5, 2, 3].map((rr) => ({ pad: 0, minStop: 30, tfix: true, tgt: 'rr', rr, minRR: 1, be: 0, hold: 120, ttl: 2, lk: 0, lkAt: 2, mo: 0, raw: true, wait: true }));
      const many = playMany(data, oc, ps);
      ps.forEach((p, k) => {
        const one = play(data, oc, p);
        if (one.kind === 2) {
          filled++;
          expect(many[k]).toBeCloseTo(one.r, 9);
          expect(one.maker).toBe(true);
        } else {
          missed++;
          expect(many[k]).toBe(null);
        }
      });
    }
    expect(filled).toBeGreaterThan(50);
    // the entries price never came back to are missed, not filled anyway
    expect(missed).toBeGreaterThan(0);
  });

  it('a resting entry is missed when price runs away, and lapses', () => {
    const sim = new BotSim();
    sim.place({ dir: 1, type: 'limit', entry: 100, stop: 99, target: 102, hold: 60, ttl: 10 * MIN }, 0);
    for (let k = 0; k < 10; k++) sim.bar(k * MIN, 100.2 + k / 10, 100.4 + k / 10, 100.1 + k / 10, 100.3 + k / 10);
    expect(sim.state).toBe('pending');
    sim.bar(10 * MIN, 101, 101, 99.5, 100);
    expect(sim.state).toBe('flat');
    expect(sim.tot).toMatchObject({ filled: 0, expired: 1 });
  });

  it('the momentum signs: against a straight reading, and the gate that asks for five of them', () => {
    const r = rng(8);
    const d = walk(16, r, 0.002);
    const e = new Engine({ tf: 5, htf: 60 });
    const DAY_M = 1440;
    let known = 0;
    let open = 0;
    for (let x = 0; x < d.t.length; x++) {
      e.push(d.t[x], d.o[x], d.h[x], d.l[x], d.c[x], d.v[x]);
      if (x === 3 * DAY_M - 2) expect(e.momentum()).toBe(null);
      if (x < 8 * DAY_M || x % 101 || x % 5 !== 4) continue;
      const mv = (n) => {
        let s = 0;
        for (let k = x - n + 1; k <= x; k++) s += Math.abs(Math.log(d.c[k] / d.c[k - 1]));
        return s;
      };
      const z = mv(DAY_M) / 38;
      const back = (n) => Math.log(d.c[x] / d.c[x - n]) / z;
      let pv = 0;
      let sv = 0;
      for (let k = x - (x % DAY_M); k <= x; k++) {
        pv += d.c[k] * d.v[k];
        sv += d.v[k];
      }
      let hi = 0;
      let lo = Infinity;
      for (let k = x - DAY_M + 1; k <= x; k++) {
        hi = Math.max(hi, d.h[k]);
        lo = Math.min(lo, d.l[k]);
      }
      const pos = (d.c[x] - lo) / (hi - lo);
      const long = [e.trendSide() === 1, back(60) > 0.13, back(240) > 0.2, back(DAY_M - 1) > 0.6, Math.log(d.c[x] / d.c[x - 4 - 5 * 2015]) / z / 2.6 > 0.75, Math.log(d.c[x] / (pv / sv)) / z > 0.16, pos > 0.67];
      const m = e.momentum();
      expect([0, 1, 2, 3, 4, 5, 6].map((k) => !!(m.L & (1 << k)))).toEqual(long);
      expect(m.L & m.S).toBe(0);
      expect(m.vol).toBeCloseTo((mv(7 * DAY_M) / 7 / 38) * 1e4, 3);
      known++;
      const q = momentumOf(e, 1);
      expect(q.n).toBe(long.filter(Boolean).length);
      if (withMomentum(q, 5)) open++;
    }
    expect(known).toBeGreaterThan(15);
    expect(open).toBeLessThan(known);
    expect([withMomentum({ n: 5, calm: true }, 5), withMomentum({ n: 4, calm: true }, 5), withMomentum({ n: 7, calm: false }, 5), withMomentum({ n: -1, calm: true }, 5)]).toEqual([true, false, false, true]);
  });

  it('the larger trend: not known for three days, then the side of the day and the week', () => {
    const e = new Engine({ tf: 5, htf: 60 });
    let p = 100;
    for (let k = 0; k < 3 * 1440 - 1; k++) e.trendPush((p *= 1.00001), 1);
    expect(e.trendSide()).toBe(null);
    e.trendPush(p, 1);
    expect(e.trendSide()).toBe(1);
    // against a straight sum, long after the buffers have wrapped
    const cs = [];
    const vs = [];
    const f = new Engine({ tf: 5, htf: 60 });
    const r = rng(3);
    let q = 100;
    const seen = new Set();
    for (let k = 0; k < 16_000; k++) {
      cs.push((q *= 1 + (r() - 0.5) * 0.004));
      vs.push(Math.fround(1 + r()));
      f.trendPush(q, vs[k]);
      if (k < 11_000 || k % 97) continue;
      let pv = 0;
      let sv = 0;
      for (let j = k - 1439; j <= k; j++) {
        pv += cs[j] * vs[j];
        sv += vs[j];
      }
      const wk = cs[5 * Math.floor(k / 5) - 5 * 2015];
      const a = Math.sign(q - pv / sv);
      const want = a === Math.sign(q - wk) ? a : 0;
      seen.add(want);
      expect(f.trendSide()).toBe(want);
    }
    expect(seen.size).toBe(3);
  });

  it('the fit gives every new bot the rules, and they are not part of what names its pattern', () => {
    const r = rng(9);
    const datas = new Map([['A', walk(30, r, 0.002)], ['B', walk(30, r, 0.002)]]);
    const g = { ...randomGenes('turtle', 'scalp', rng(2)), tf: 5, htf: 60, level: 'any', confirm: 'raid' };
    const occ = scanMany(datas, [{ id: 'x', model: 'turtle', g }]);
    const f = fitPattern(datas, occ.get('x'), g, 'turtle', 'scalp', { minN: 5, card: false });
    expect(f.g).toMatchObject({ wait: true, wt: true, mom: 5, hold: 1440 });
    expect(f.g.minStop).toBeGreaterThanOrEqual(MIN_STOP);
    expect(patternKey('turtle', f.g)).toBe(patternKey('turtle', g));
    // an older bot carries neither: it trades as it was tested
    expect(paramsOf({ rr: 2 }).wait).toBe(false);
  });
});

describe('the crowd', () => {
  const rows = (now, last, n = 360) => Array.from({ length: n }, (_, k) => ({ symbol: 'BTCUSDT', longShortRatio: String(k === n - 1 ? last : 1.5), timestamp: now - (n - 1 - k) * 2 * HOUR }));

  it('reads the lean against its own average, and only from enough numbers', () => {
    expect(leanOf(rows(T0, 2)).lean).toBeGreaterThan(0.2);
    expect(leanOf(rows(T0, 1.1)).lean).toBeLessThan(-0.2);
    expect(leanOf(rows(T0, 2, 10))).toBe(null);
    expect(leanOf({ code: -1, msg: 'no' })).toBe(null);
  });

  it('holds back only the side the crowd already took, and nothing without fresh numbers', async () => {
    let now = T0;
    let asked = 0;
    const c = new Crowd({ now: () => now, fetchText: async (u) => (asked++, expect(u).toMatch(/^https:\/\/fapi\.binance\.com\//), JSON.stringify(rows(now, u.includes('BTC') ? 2 : 1.1))) });
    expect(c.against('BTC', 1)).toBe(false);
    expect(await c.refresh(['BTC', 'ETH'])).toBe(true);
    expect(c.against('BTC', 1)).toBe(true);
    expect(c.against('BTC', -1)).toBe(false);
    expect(c.against('ETH', 1)).toBe(false);
    expect(c.against('ETH', -1)).toBe(true);
    expect(c.status()).toMatchObject({ on: true });
    // once an hour, not more
    await c.refresh(['BTC', 'ETH']);
    expect(asked).toBe(2);
    // old numbers hold nothing back
    now += CROWD.staleMs + MIN;
    expect(c.against('BTC', 1)).toBe(false);
    expect(c.status().on).toBe(false);
  });

  it('a site that cannot be reached stops at the first try and blocks nothing', async () => {
    let asked = 0;
    const c = new Crowd({ now: () => T0, fetchText: async () => (asked++, Promise.reject(new Error('403'))) });
    expect(await c.refresh(['BTC', 'ETH', 'SOL'])).toBe(false);
    expect(asked).toBe(1);
    expect(c.against('BTC', 1)).toBe(false);
    expect(c.error).toMatch(/403/);
  });
});

describe('size by proof', () => {
  it('starts at half, grows with the record, never passes what you set', () => {
    expect(proofShare({ trades: 0 })).toBe(PROOF.none);
    expect(proofShare({ trades: 40, t: 2.5 })).toBe(1);
    expect(proofShare({ trades: 40, t: 9 })).toBe(1);
    const mid = proofShare({ trades: 40, t: 1 });
    expect(mid).toBeGreaterThan(0.6);
    expect(mid).toBeLessThan(1);
    expect(proofShare({ trades: 40, t: -3 })).toBe(PROOF.min);
    // the live record counts double: a poor one holds a good paper record back
    expect(proofShare({ trades: 40, t: 2 }, { trades: 20, t: -2 })).toBeLessThan(0.6);
    expect(proofShare({ trades: 1, t: Infinity })).toBe(PROOF.none);
  });
});

describe('the real cost', () => {
  it('is only held against a bot once enough trades are measured', () => {
    const last = (n, real) => ({ last: Array.from({ length: n }, () => ({ real, assumed: 7, riskBps: 80 })) });
    expect(costGap(last(0, 9))).toBe(null);
    expect(costGap(last(COSTGAP.n - 1, 30)).over).toBe(false);
    expect(costGap(last(COSTGAP.n, 30)).over).toBe(true);
    expect(costGap(last(20, 9)).over).toBe(false);
  });

  const setup = (fills) => {
    let n = 0;
    const orders = [];
    const ccxt = {
      orders,
      placeOrder: async (_s, o) => (orders.push(o), { id: `o${++n}`, amount: o.size, filled: 0 }),
      orderStatus: async () => ({ status: 'open', filled: 0 }),
      cancelOrder: async () => true,
      positionContracts: async () => 1,
      closePosition: async () => true,
      myFills: async () => fills,
    };
    const costs = [];
    const live = new ForgeLive({ ccxt, secretOf: () => 'k', priceOf: () => 100, now: () => T0, onCost: (x) => costs.push(x), settleMs: 0 });
    return { ccxt, live, costs };
  };
  const fill = (side, price, amount, fee) => ({ side, price, amount, fee: { cost: fee, currency: 'USDC' }, time: T0 });

  it('is read from the exchange\'s fills: fees and slippage of both ends, beside the test\'s', async () => {
    const { live, costs } = setup([fill('buy', 100.02, 5, 0.225), fill('sell', 98.95, 5, 0.223)]);
    const p = await live.enter({ id: 'b', name: 'B' }, 'BTC', { dir: 1, type: 'market', stop: 99, target: 102, hold: 60 }, { riskUsd: 5, maxUsd: 1000 });
    Object.assign(p, { filled: 5, entryPx: 100.02, stopHit: true });
    live.finish(p, 98.95, 'stop', false);
    await new Promise((r) => setTimeout(r, 5));
    expect(costs.length).toBe(1);
    // 2 bps in, 5 bps out, about 9 bps of fees
    expect(costs[0].real).toBeGreaterThan(15);
    expect(costs[0].real).toBeLessThan(17);
    expect(costs[0].assumed).toBe(11);
    expect(costs[0].riskBps).toBeCloseTo(100);
  });

  it('is not guessed when the fills are not this trade\'s alone', async () => {
    const { live, costs } = setup([fill('buy', 100, 9, 0.4), fill('sell', 99, 5, 0.2)]);
    const p = await live.enter({ id: 'b', name: 'B' }, 'BTC', { dir: 1, type: 'market', stop: 99, target: 102, hold: 60 }, { riskUsd: 5, maxUsd: 1000 });
    Object.assign(p, { filled: 5, entryPx: 100, stopHit: true });
    live.finish(p, 99, 'stop', false);
    await new Promise((r) => setTimeout(r, 5));
    expect(costs.length).toBe(0);
  });

  it('a resting order the price has passed rests behind it, and is sent once more if refused', async () => {
    const { ccxt, live } = setup([]);
    let refuse = 1;
    const place = ccxt.placeOrder;
    ccxt.placeOrder = async (s, o) => {
      if (refuse-- > 0) {
        ccxt.orders.push(o);
        throw new Error('Post only order would have immediately matched, bbo was 99.99@100.');
      }
      return place(s, o);
    };
    const ord = { dir: 1, type: 'limit', entry: 100.4, stop: 99, target: 102, hold: 60, ttl: T0 + MIN };
    const p = await live.enter({ id: 'b', name: 'B' }, 'BTC', ord, { riskUsd: 5, maxUsd: 200 });
    expect(ccxt.orders.length).toBe(2);
    expect(ccxt.orders[0].price).toBeCloseTo(99.995, 6);
    expect(ccxt.orders[1].price).toBeCloseTo(99.97, 6);
    // the position cap makes the trade smaller: what is at risk says so
    expect(p.riskUsd).toBeCloseTo((200 / 100.4) * 1.4, 6);
    // any other refusal is not sent again
    refuse = 0;
    ccxt.placeOrder = async () => {
      refuse++;
      throw new Error('insufficient margin');
    };
    await expect(live.enter({ id: 'b', name: 'B' }, 'ETH', ord, { riskUsd: 5, maxUsd: 200 })).rejects.toThrow(/margin/);
    expect(refuse).toBe(1);
  });
});

describe('the desk', () => {
  const desk = () => {
    const sent = [];
    const live = { open: [], holds: () => false, restore() {}, snapshot: () => [], tick: async () => {}, enter: async (d, c, o, x) => sent.push({ id: d.id, c, ...x }) };
    const told = [];
    const fd = new ForgeDesk({ ccxt: {}, dir: mkdtempSync(join(tmpdir(), 'house-')), now: () => T0, live, secretOf: () => 'k', onTrial: async (x) => told.push(x) });
    return { fd, live, sent, told };
  };
  const bot = (id, over = {}) => ({ id, name: id, model: 'crt', style: 'scalp', coins: ['BTC'], g: { tf: 5, htf: 60, wait: true, wt: true, minStop: 100 }, key: id, at: T0, mode: 'live', armed: true, params: [], ...over });
  const ord = (dir) => ({ dir, type: 'limit', entry: 100, stop: 100 - dir, target: 100 + 2 * dir, hold: 60, ttl: T0 + MIN });

  it('longs on many coins are one bet: the risk one way has a limit, the other way does not share it', async () => {
    const { fd, live, sent } = desk();
    const d = bot('a');
    fd.deployed = [d];
    fd.armed = true;
    fd.records.a = { trades: [], tot: { n: 40, wins: 25, r: 20, rss: 40, up: 30, dn: 10, net: 0 }, curve: [], from: T0 - DAY };
    expect(fd.riskFor(d)).toBe(5);
    live.open = [
      { coin: 'ETH', dir: 1, riskUsd: 5 },
      { coin: 'SOL', dir: 1, riskUsd: 5 },
    ];
    await fd.liveEntry(d, 'BTC', ord(1));
    expect(sent.length).toBe(0);
    expect(fd.notes.at(-1).text).toMatch(/already at risk on longs/);
    await fd.liveEntry(d, 'BTC', ord(-1));
    expect(sent.length).toBe(1);
    // off when you set it to 0
    fd.setCfg({ on: false, gate: { sideR: 0 } });
    await fd.liveEntry(d, 'BTC', ord(1));
    expect(sent.length).toBe(2);
  });

  it('a trial never risks above half, a losing record less', () => {
    const { fd } = desk();
    const d = bot('a', { trial: { state: 'trial', live: [], paper: [] } });
    fd.deployed = [d];
    fd.records.a = { trades: [], tot: { n: 40, wins: 25, r: 20, rss: 40, up: 30, dn: 10, net: 0 }, curve: [], from: T0 - DAY };
    expect(fd.riskFor(d)).toBe(2.5);
    d.trial.state = 'full';
    expect(fd.riskFor(d)).toBe(5);
    fd.records.a.tot = { n: 40, wins: 5, r: -30, rss: 50, up: 5, dn: 35, net: 0 };
    expect(fd.riskFor(d)).toBe(2);
  });

  it('a live bot whose trades cost far more than tested goes back on paper, once enough are measured', () => {
    const { fd, told } = desk();
    const d = bot('a', { trial: { state: 'full', live: [], paper: [] } });
    fd.deployed = [d];
    fd.armed = true;
    for (let k = 0; k < COSTGAP.n - 1; k++) fd.liveCost({ id: 'a', coin: 'BTC', real: 16, assumed: 7, riskBps: 80 });
    expect(d.mode).toBe('live');
    expect(fd.view().deployed[0].cost).toMatchObject({ n: COSTGAP.n - 1, real: 16, assumed: 7 });
    fd.liveCost({ id: 'a', coin: 'BTC', real: 16, assumed: 7, riskBps: 80 });
    expect(d).toMatchObject({ mode: 'paper', armed: false });
    expect(fd.armed).toBe(false);
    expect(told[0]).toMatchObject({ kind: 'paused' });
    expect(told[0].why).toMatch(/cost 16\.0 bps against the 7\.0/);
  });

  it('an older desk: paper bots take the rules and are re-fitted next, untested finds go, a live bot is left alone', () => {
    const { fd } = desk();
    const g = { tf: 5, htf: 60, minStop: 30 };
    fd.cands = [{ id: 'c1', g }, { id: 'c2', g: { ...g, minStop: MIN_STOP, wait: true, wt: true, mom: 5 } }];
    fd.deployed = [bot('p', { mode: 'paper', g, retunedAt: T0 }), bot('l', { g })];
    fd.houseRules();
    expect(fd.cands.map((c) => c.id)).toEqual(['c2']);
    expect(fd.deployed[0].g).toMatchObject({ wait: true, wt: true, mom: 5, minStop: 300, hold: 1440, rr: 3 });
    expect(fd.deployed[0].retunedAt).toBe(0);
    expect(fd.deployed[0].params.at(-1).from).toMatch(/resting entry/);
    expect(fd.deployed[1].g).toBe(g);
  });
});

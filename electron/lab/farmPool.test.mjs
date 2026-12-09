// The edge finder on several processor cores: helper threads train bots and run the gauntlet on
// their own copy of the candles, and their answers are exactly the ones the edge finder's own
// thread would have got — so the tests (fresh data, significance) are the same at every speed.
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { Farm } from '../../src/lab/farm.ts';
import { createFarmHelper, createFarmRunner } from './farmLoop.mjs';
import { farmHelpers } from './lab.mjs';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1);

/** hourly candles with slow trends a trend rule can ride */
function trendWalk(n, seed) {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const g = () => Math.sqrt(-2 * Math.log(Math.max(1e-9, rnd()))) * Math.cos(2 * Math.PI * rnd());
  let p = 100;
  let mu = 0;
  return Array.from({ length: n }, (_, i) => {
    mu = 0.997 * mu + 0.00045 * g();
    const o = p;
    p *= Math.exp(mu + 0.005 * g());
    return { time: NOW - (n - i) * HOUR, open: o, high: Math.max(o, p) * 1.0015, low: Math.min(o, p) * 0.9985, close: p, volume: 100 + ((i * 37) % 11) * 20 };
  });
}
const markets = () => ({ '1h': ['BTC', 'ETH'].map((coin, k) => ({ coin, tfH: 1, bars: trendWalk(5000, 3 + k), funding: null })) });
const CFG = { coins: ['BTC', 'ETH'], styles: ['intraday'], pace: 'full' };

/** a helper thread, in-process: it answers on the next turn of the event loop, as a real one would */
function inlineHelper(spy = {}) {
  const w = new EventEmitter();
  const h = createFarmHelper((m) => setImmediate(() => w.emit('message', m)));
  w.postMessage = (msg) => {
    spy.jobs = (spy.jobs ?? 0) + (msg.type === 'job' ? 1 : 0);
    setImmediate(() => h.onMessage(structuredClone(msg)));
  };
  w.terminate = async () => {
    spy.terminated = true;
  };
  return w;
}

describe('the edge finder on several cores', () => {
  it('a helper gets exactly the answer the edge finder would have got itself — training and the gauntlet', () => {
    const own = new Farm(CFG, { seed: 5, now: () => NOW });
    own.setMarkets(markets());
    const helper = new Farm(CFG, { seed: 99, now: () => NOW });
    helper.setMarkets(markets());
    let trains = 0;
    let gauntlets = 0;
    for (let i = 0; i < 400 && (trains < 20 || gauntlets < 2); i++) {
      const job = own.takeJob();
      if (!job) continue;
      const res = helper.doJob(job);
      if (job.kind === 'train') {
        trains++;
        expect(res.r.fit).toBe(own.train(job.flow).fit);
      } else {
        gauntlets++;
        const mine = own.gauntlet(job.flow, job.is);
        expect(res.res.ok).toBe(mine.ok);
        if (mine.ok) expect({ oos: res.res.s.oos, beat: res.res.s.beat, nudge: res.res.s.nudge, mc: res.res.s.mc, forward: res.res.s.forward?.trades }).toEqual({ oos: mine.s.oos, beat: mine.s.beat, nudge: mine.s.nudge, mc: mine.s.mc, forward: mine.s.forward?.trades });
        else expect(res.res.why).toBe(mine.why);
      }
      own.finishJob(job.id, res);
    }
    expect(trains).toBeGreaterThanOrEqual(20);
    expect(gauntlets).toBeGreaterThanOrEqual(2);
    expect(own.jobsOut()).toBe(0);
    // every bot it bred was counted once, as if it had trained them all itself
    expect(own.tried).toBe(own.funnel.bred);
  }, 60_000);

  it('work done on candles since replaced is done again, and a helper that stops gives its work back', () => {
    const own = new Farm(CFG, { seed: 5, now: () => NOW });
    own.setMarkets(markets());
    const helper = new Farm(CFG, { seed: 9, now: () => NOW });
    helper.setMarkets(markets());
    const job = own.takeJob();
    expect(job?.kind).toBe('train');
    // fresher candles arrive while the helper is on it: its answer is not used, the bot goes back in line
    own.setMarkets(markets());
    expect(own.finishJob(job.id, helper.doJob(job)).what).toBe('idle');
    expect(own.tried).toBe(0);
    const again = own.takeJob();
    expect(again.flow).toEqual(job.flow);
    // a helper that stops: its job goes back too
    own.dropJob(again.id);
    expect(own.jobsOut()).toBe(0);
    expect(own.takeJob().flow).toEqual(job.flow);
  });

  it('runs with helper threads, keeps going when one stops, and stops them all with it', async () => {
    const spies = [{}, {}];
    const made = [];
    const r = createFarmRunner(() => {}, { sleep: () => new Promise((ok) => setImmediate(ok)), makeHelper: (i) => (made[i] = inlineHelper(spies[i])) });
    await r.onMessage({ type: 'start', cfg: CFG, helpers: 2, save: null, markets: markets() });
    expect(r.helpers).toBe(2);
    expect(r.farm.state(true).threads).toBe(3);
    const until = async (fn, ms = 60_000) => {
      const end = Date.now() + ms;
      while (!fn() && Date.now() < end) await new Promise((ok) => setTimeout(ok, 20));
      return fn();
    };
    expect(await until(() => r.farm.tried >= 10)).toBe(true);
    // both helpers did work (the edge finder's own thread only hands it out)
    expect(spies[0].jobs).toBeGreaterThan(0);
    expect(spies[1].jobs).toBeGreaterThan(0);
    // one stops (out of memory, a crash): the edge finder carries on with the other
    made[0].emit('exit', 1);
    expect(r.helpers).toBe(1);
    const t = r.farm.tried;
    expect(await until(() => r.farm.tried >= t + 5)).toBe(true);
    await r.onMessage({ type: 'stop' });
    expect(spies[1].terminated).toBe(true);
    expect(r.farm.jobsOut()).toBe(0);
    expect(r.farm.state(false).threads).toBe(1);
  }, 120_000);

  it('gentle never starts helpers', async () => {
    const r = createFarmRunner(() => {}, { sleep: () => new Promise((ok) => setImmediate(ok)), makeHelper: () => inlineHelper() });
    await r.onMessage({ type: 'start', cfg: { ...CFG, pace: 'gentle' }, helpers: 4, save: null, markets: markets() });
    expect(r.helpers).toBe(0);
    await r.onMessage({ type: 'stop' });
  });
});

describe('how many helper threads', () => {
  const GB = 1e9;
  it('none at gentle; up to two at balanced; every spare core at full — one core left to the app and one to the edge finder', () => {
    expect(farmHelpers('gentle', { cores: 16, free: 32 * GB })).toBe(0);
    expect(farmHelpers('balanced', { cores: 4, free: 16 * GB })).toBe(1);
    expect(farmHelpers('balanced', { cores: 8, free: 16 * GB })).toBe(2);
    expect(farmHelpers('full', { cores: 4, free: 16 * GB })).toBe(2);
    expect(farmHelpers('full', { cores: 8, free: 16 * GB })).toBe(6);
    expect(farmHelpers('full', { cores: 2, free: 16 * GB })).toBe(0);
  });
  it('each helper must fit in the free memory with 2.5 GB to spare', () => {
    expect(farmHelpers('full', { cores: 8, free: 3 * GB })).toBe(0);
    expect(farmHelpers('full', { cores: 8, free: 5 * GB })).toBe(2);
    expect(farmHelpers('full', { cores: 32, free: 64 * GB })).toBe(8);
  });
});

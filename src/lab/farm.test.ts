// The edge finder: bots bred from the bot builder's blocks, trained on the
// first 70 %, and only kept if they survive the holdout, the steadiness and
// double-cost checks, 100 random bots, their settings nudged and 1,000
// shuffles — then ranked for significance allowing for every bot tried,
// forward-tested on fresh data, and put together as a team.
import { describe, expect, it } from 'vitest';
import { checkFlow, buildSpec, FLOW_DEFAULT, type Flow } from './flow';
import { dailyOf, etaOf, etaWords, Farm, recruitPace, recruitStalled, RECRUIT_MIN_PER_DAY, farmKey, farmKind, farmNiche, ladderOf, paceIdOf, PACES, provenEdge, scoreOf, slipWhy, STAGES, VAULT, type FarmSave, type Survivor } from './farm';
import { COSTS } from './backtest';
import { ctxOf, type Market } from './library';
import { runAll, withBench } from './research';
import { perf } from './stats';
import { rngOf } from './ml';
import { tapeOf } from './armyTape';

const HOUR = 3_600_000;
const gauss = (rnd: () => number) => () => Math.sqrt(-2 * Math.log(Math.max(1e-9, rnd()))) * Math.cos(2 * Math.PI * rnd());
/** hourly candles; with trend > 0, slow drifts that a trend rule can ride */
function market(coin: string, n: number, seed: number, trend = 0, t0 = Date.UTC(2024, 0, 1)): Market {
  const g = gauss(rngOf(seed));
  let p = 100;
  let mu = 0;
  const bars = Array.from({ length: n }, (_, i) => {
    mu = 0.997 * mu + trend * 0.00045 * g();
    const o = p;
    p *= Math.exp(mu + 0.005 * g());
    return { time: t0 + i * HOUR, open: o, high: Math.max(o, p) * 1.0015, low: Math.min(o, p) * 0.9985, close: p, volume: 100 + ((i * 37) % 11) * 20 };
  });
  return { coin, tfH: 1, bars, funding: null };
}
const trending = () => ({ '1h': [market('BTC', 6000, 3, 1), market('ETH', 6000, 4, 1)] });
const noise = () => ({ '1h': [market('BTC', 6000, 5, 0), market('ETH', 6000, 6, 0)] });
const flow = (p: Partial<Flow>): Flow => ({ ...FLOW_DEFAULT, style: 'intraday', coins: 'BTC ETH', models: [], risks: [], ...p });

describe('breeding', () => {
  const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 3 });
  farm.setMarkets(trending());
  it('random bots are built from the blocks, never clash, and use only the paces and coins it has', () => {
    for (let i = 0; i < 60; i++) {
      const f = farm.randomFlow()!;
      expect(f).toBeTruthy();
      expect(f.style).toBe('intraday');
      expect(f.coins).toBe('BTC ETH');
      expect(f.decider).toBe('none');
      expect(checkFlow(f).some((x) => x.tone === 'clash'), JSON.stringify(f)).toBe(false);
      expect(f.risks).not.toContain('kelly');
      expect(buildSpec(f).timeframe).toBe('1h');
    }
  });
  it('a mutation changes one thing; a child takes blocks from both parents', () => {
    const a = flow({ strategies: ['tsmom'], stopWidth: 'normal' });
    const b = flow({ strategies: ['donchian'], models: ['trend'], stopWidth: 'wide', takeProfit: 'r2' });
    for (let i = 0; i < 30; i++) {
      const m = farm.mutate(a);
      expect(farmKey(m)).not.toBe(farmKey(a));
      expect(checkFlow(m).some((x) => x.tone === 'clash')).toBe(false);
      const c = farm.cross(a, b);
      for (const k of ['stopWidth', 'takeProfit'] as const) expect([a[k], b[k]]).toContain(c[k]);
      expect([a.strategies.join(), b.strategies.join()]).toContain(c.strategies.join());
    }
  });
  it('a mutation never empties a bot, and merging two bots joins the strategies of both', () => {
    const a = flow({ strategies: ['tsmom', 'donchian'], combine: 'all' });
    for (let i = 0; i < 80; i++) {
      const m = farm.mutate(a);
      expect(m.strategies.length).toBeGreaterThanOrEqual(1);
      expect(m.strategies.length).toBeLessThanOrEqual(3);
      expect(new Set(m.strategies).size).toBe(m.strategies.length);
    }
    const x = flow({ strategies: ['tsmom'], models: ['trend'] });
    const y = flow({ strategies: ['volbrk'], tunes: { 'strategy:volbrk': { n: 4 } } });
    let merged = 0;
    for (let i = 0; i < 20; i++) {
      const m = farm.merge(x, y);
      expect(checkFlow(m).some((f) => f.tone === 'clash')).toBe(false);
      if (m.strategies.length === 2) {
        merged++;
        expect([...m.strategies].sort()).toEqual(['tsmom', 'volbrk']);
        expect(m.tunes?.['strategy:volbrk']).toEqual({ n: 4 });
        expect([x.models.join(), y.models.join()]).toContain(m.models.join());
      }
    }
    expect(merged).toBeGreaterThan(10);
    // a trend rule merged with a dip rule is joined by the regime switch or by “all must agree” — never a clash
    const z = farm.merge(flow({ strategies: ['tma'] }), flow({ strategies: ['rsi2'] }));
    if (z.strategies.length === 2) expect(['switch', 'all']).toContain(z.combine);
  });
  it('the order of the strategies only matters for “setup, then trigger”; the kind of a bot is its pace, families and sides', () => {
    const ab = flow({ strategies: ['donchian', 'volbrk'], combine: 'all' });
    const ba = flow({ strategies: ['volbrk', 'donchian'], combine: 'all' });
    expect(farmKey(ab)).toBe(farmKey(ba));
    expect(farmKey({ ...ab, combine: 'then' })).not.toBe(farmKey({ ...ba, combine: 'then' }));
    // one strategy: how it would be joined is no difference
    expect(farmKey(flow({ strategies: ['tsmom'], combine: 'all' }))).toBe(farmKey(flow({ strategies: ['tsmom'], combine: 'any' })));
    expect(farmNiche(flow({ strategies: ['tsmom'] }))).toBe(farmNiche(flow({ strategies: ['vsmom'], stopWidth: 'wide' })));
    expect(farmNiche(flow({ strategies: ['tsmom'] }))).not.toBe(farmNiche(flow({ strategies: ['zrev'] })));
    expect(farmNiche(flow({ strategies: ['tsmom'] }))).not.toBe(farmNiche(flow({ strategies: ['tsmom'], sides: 'long' })));
  });
  it('nudges every setting one step each way', () => {
    const n = farm.neighbours(flow({ strategies: ['tsmom'], stopWidth: 'normal', hold: 'normal', takeProfit: 'r2', tunes: { 'strategy:tsmom': { lookback: 72 } } }));
    const looks = n.map((x) => buildSpec(x).spec.signal.p.lookback).filter((v) => v !== 72);
    expect(looks.sort((x, y) => x - y)).toEqual([24, 168]);
    expect(n.some((x) => x.stopWidth === 'tight') && n.some((x) => x.stopWidth === 'wide')).toBe(true);
    expect(n.some((x) => x.hold === 'half') && n.some((x) => x.hold === 'long')).toBe(true);
    expect(n.some((x) => x.takeProfit === 'r15') && n.some((x) => x.takeProfit === 'r3')).toBe(true);
  });
});

describe('training never reads the unseen data', () => {
  it('another future gives the same training score', () => {
    const m = trending();
    const cut = Math.floor(6000 * 0.7);
    const other = { '1h': m['1h'].map((x) => ({ ...x, bars: x.bars.map((b, i) => (i >= cut ? { ...b, close: b.close * 0.6, open: b.open * 0.6, high: b.high * 0.6, low: b.low * 0.5 } : b)) })) };
    const a = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 1 });
    const b = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 1 });
    a.setMarkets(m);
    b.setMarkets(other);
    for (const f of [flow({ strategies: ['tsmom'] }), flow({ strategies: ['donchian'], models: ['trend'] }), flow({ strategies: ['zrev'] })]) expect(a.train(f).fit).toBe(b.train(f).fit);
  });
});

describe('the training score', () => {
  it('a bot carried by one half of the training years scores well below its Sharpe ratio', () => {
    // a trend through the first 2,000 hours only; the training bars are the first 4,200
    const g = gauss(rngOf(17));
    const mk = (coin: string, seed: number): Market => {
      const h = gauss(rngOf(seed));
      let p = 100;
      let mu = 0;
      const bars = Array.from({ length: 6000 }, (_, i) => {
        mu = i < 2000 ? 0.997 * mu + 3 * 0.00045 * h() : 0;
        const o = p;
        p *= Math.exp(mu + 0.005 * h());
        return { time: Date.UTC(2024, 0, 1) + i * HOUR, open: o, high: Math.max(o, p) * 1.0015, low: Math.min(o, p) * 0.9985, close: p, volume: 100 };
      });
      return { coin, tfH: 1, bars, funding: null };
    };
    void g;
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    farm.setMarkets({ '1h': [mk('BTC', 3), mk('ETH', 4)] });
    const half = farm.train(flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } } }));
    const whole = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    whole.setMarkets(trending());
    const all = whole.train(flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } } }));
    expect(half.is!.sharpe).toBeGreaterThan(0.5);
    expect(half.fit).toBeLessThan(0.7 * half.is!.sharpe);
    // steady through the whole of training: the score stays close to the Sharpe ratio
    expect(all.fit).toBeGreaterThan(0.6 * all.is!.sharpe);
    // and it reports the eight stretches the overfit meter reads
    expect(all.blocks!.length).toBe(8);
    expect(all.tf).toBe('1h');
  });
  it('a learned rule is scored on training bars its model never saw — not on the ones it learned from', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    farm.setMarkets(noise());
    const f = flow({ strategies: ['rf'], takeProfit: 'r2' });
    const honest = farm.train(f);
    // on the bars the forest learned from it looks like an edge; there is none in this market
    const x = buildSpec(f);
    const ctxs = withBench(noise()['1h']).map((m, k) => ctxOf(m, Math.floor(m.bars.length * 0.7), 42 + k));
    const flattered = runAll(ctxs, x.spec, 'is', COSTS);
    const inSample = perf(flattered.rets, flattered.trades, 24 * 365).sharpe;
    expect(inSample).toBeGreaterThan(1.5);
    expect(honest.is ? honest.is.sharpe : -1).toBeLessThan(inSample - 1);
    expect(honest.fit).toBeLessThan(0.7);
    // no part of its score reads the unseen 30 %: another future, the same score
    const cut = Math.floor(6000 * 0.7);
    const other = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    other.setMarkets({ '1h': noise()['1h'].map((m) => ({ ...m, bars: m.bars.map((b, i) => (i >= cut ? { ...b, close: b.close * 0.6, open: b.open * 0.6, high: b.high * 0.6, low: b.low * 0.5 } : b)) })) });
    expect(other.train(f).fit).toBe(honest.fit);
  }, 60_000);
  it('more blocks for the same result score lower', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    farm.setMarkets(trending());
    const lean = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } } });
    // the same rule twice over: the second copy changes nothing about the trades
    const fat = { ...lean, strategies: ['tsmom', 'vsmom'], combine: 'any' as const, risks: ['garchstop'], models: ['weekdays', 'hmm-calm'] };
    const a = farm.train(lean);
    const b = farm.train(fat);
    if (b.is && Math.abs(b.is.sharpe - a.is!.sharpe) < 0.05) expect(b.fit).toBeLessThan(a.fit);
    expect(a.fit).toBeGreaterThan(0.7);
  });
});

describe('the gauntlet', () => {
  it('a trend rule in a trending market survives every check, with the numbers to show it', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    farm.setMarkets(trending());
    const f = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'trail', sides: 'both' });
    const t = farm.train(f);
    expect(t.fit).toBeGreaterThan(0.7);
    const g = farm.gauntlet(f, t.is!);
    expect(g.ok, g.ok ? '' : `${g.at}: ${g.why}`).toBe(true);
    if (!g.ok) return;
    expect(g.s.beat).toBeGreaterThanOrEqual(75);
    expect(g.s.nudge.kept / g.s.nudge.tried).toBeGreaterThanOrEqual(0.5);
    expect(g.s.mc.dd95).toBeLessThanOrEqual(0.2);
    expect(g.s.oos.sharpe).toBeGreaterThan(0.5);
    expect(g.s.summary.length).toBeGreaterThan(3);
    expect(g.s.curve.length).toBeGreaterThan(50);
    // found on the history before the vault (its last 15 %), then tested on the vault at once
    const cut = Math.floor(6000 * (1 - VAULT));
    expect(g.s.seenTo).toBe(trending()['1h'][0].bars[cut - 1].time);
    expect(g.s.vault!.bars).toBe(6000 - cut);
    expect(g.s.vault!.trades).toBeGreaterThan(0);
    expect(g.s.vault!.ret).toBeGreaterThan(0);
    expect(g.s.forward).toMatchObject({ bars: 6000 - cut, trades: g.s.vault!.trades });
    // it is on the ladder at once: fewer than 5 trades in the vault is incubating, 5 to 14 proving, more proven
    expect(g.s.stage).toBe(g.s.vault!.trades < 5 ? 'incubating' : g.s.vault!.trades < 15 ? 'proving' : 'proven');
    // the steadiness and cost checks, with their numbers
    expect(g.s.checks!.thirds).toBeGreaterThanOrEqual(2);
    expect(g.s.checks!.coinsUp).toBeGreaterThanOrEqual(1);
    expect(g.s.checks!.noBest).toBeGreaterThan(0);
    expect(g.s.checks!.cost2).toBeGreaterThan(0);
    expect(g.s.checks!.cost2).toBeLessThan(g.s.oos.sharpe);
    expect(g.s.p!).toBeLessThan(0.05);
    // a return for every day of the unseen stretch (30 % of the 5,100 hours before the vault: 63 days)
    expect(g.s.daily!.r.length).toBeGreaterThanOrEqual(63);
    expect(Math.abs(g.s.daily!.r.reduce((a, b) => a + b, 0) - Math.log(1 + g.s.oos.totalReturn))).toBeLessThan(0.15);
  });

  it('an edge thinner than its costs is thrown out at the cost check, after it has passed the holdout and the steadiness check', () => {
    const f = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'trail', sides: 'both' });
    // the same bot and the same fees; only the multiple of the costs it must survive differs
    const at = (stress: number) => {
      const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2, stress });
      farm.setMarkets(trending());
      const g = farm.gauntlet(f, farm.train(f).is!);
      return g.ok ? 'ok' : `${g.at}: ${g.why}`;
    };
    expect(at(2)).toBe('ok');
    expect(at(40)).toMatch(/^costs: loses at double the fees and slippage/);
  }, 60_000);

  it('a result carried by one stretch of the unseen data is thrown out as not steady', () => {
    // trending through training and the first third of the unseen stretch (bars 3,570 to 5,100), then a choppy market with no trend
    const mk = (coin: string, seed: number): Market => {
      const h = gauss(rngOf(seed));
      let p = 100;
      let mu = 0;
      const bars = Array.from({ length: 6000 }, (_, i) => {
        mu = i < 4050 ? 0.997 * mu + 0.00045 * h() : 0;
        const o = p;
        p *= Math.exp(mu + (i < 4050 ? 0.005 : 0.007) * h());
        return { time: Date.UTC(2024, 0, 1) + i * HOUR, open: o, high: Math.max(o, p) * 1.0015, low: Math.min(o, p) * 0.9985, close: p, volume: 100 };
      });
      return { coin, tfH: 1, bars, funding: null };
    };
    const stages: string[] = [];
    for (const [a, b] of [[3, 4], [13, 14], [23, 24], [33, 34], [43, 44], [53, 54]]) {
      const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
      farm.setMarkets({ '1h': [mk('BTC', a), mk('ETH', b)] });
      const f = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'trail' });
      const t = farm.train(f);
      if (!t.is) continue;
      const g = farm.gauntlet(f, t.is);
      stages.push(g.ok ? 'ok' : g.at);
    }
    // it never survives; it is stopped at the holdout or — when the early run was big enough to pass that — at the steadiness check
    expect(stages).not.toContain('ok');
    expect(stages.every((x) => x === 'holdout' || x === 'steady')).toBe(true);
  }, 60_000);

  it('in a market with no edge, almost nothing gets through — and where they fail is recorded', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 9 });
    farm.setMarkets(noise());
    for (let i = 0; i < 200; i++) farm.step();
    const st = farm.state(true);
    expect(st.tried).toBeGreaterThan(120);
    expect(st.funnel.bred).toBe(st.tried);
    // each stage holds no more than the one before
    const counts = STAGES.map((s) => st.funnel[s.id]);
    for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeLessThanOrEqual(counts[i - 1]);
    // the checks let a few lucky ones through when hundreds are tried; significance — allowing for all of them — stops them reaching the top five
    expect(st.funnel.shuffle).toBeLessThanOrEqual(Math.max(3, st.tried * 0.05));
    expect(st.funnel.proof).toBe(0);
    // whatever is listed is a candidate, never called significant
    for (const w of st.top) expect(w.sig).toBe(false);
    expect(st.watch).toEqual([]);
    expect(st.gen).toBeGreaterThan(2);
    for (const r of st.recent) expect(r.why.length).toBeGreaterThan(10);
    // the overfit meter: with no edge to find, the best bot in training is no better than the rest on other data
    expect(st.entrants).toBe(st.funnel.trained);
    expect(st.pbo === null || (st.pbo! > 0.3 && st.pbo! <= 1), `pbo ${st.pbo}`).toBe(true);
    expect(st.niches!).toBeGreaterThan(3);
  }, 60_000);

  it('in a trending market the loop finds survivors and keeps a top five of different families', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 4 });
    farm.setMarkets(trending());
    for (let i = 0; i < 700 && farm.state(true).survivors < 3; i++) farm.step();
    const st = farm.state(true);
    expect(st.survivors).toBeGreaterThan(0);
    expect(st.top.length).toBeGreaterThan(0);
    expect(st.top.length).toBeLessThanOrEqual(5);
    const fams = st.top.map((s) => JSON.stringify([s.style, [...s.flow.strategies].sort(), [...s.flow.models].sort()]));
    expect(new Set(fams).size).toBe(fams.length);
    for (const s of st.top) expect(s.beat).toBeGreaterThanOrEqual(75);
    // every survivor made money in the vault, and stands on the ladder for it
    for (const s of st.top) {
      expect(s.vault!.trades).toBeGreaterThan(0);
      expect(s.stage).not.toBe('faded');
    }
    // the same five, as the intraday pace's board (a newcomer waits at the end of the board until the 20-second clock re-ranks it)
    const board = st.tops!.find((b) => b.id === 'intraday')!;
    expect(board.rows.map((r) => r.id).sort()).toEqual(st.top.map((r) => r.id).sort());
    expect(st.tops!.map((b) => b.id)).toEqual(['intraday']);
  }, 120_000);
});

describe('fresh data: forward tests, the ladder and the fleet', () => {
  it('a survivor is forward-tested on candles that arrive after it was found', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    farm.setMarkets(trending());
    const f = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'trail' });
    const t = farm.train(f);
    const g = farm.gauntlet(f, t.is!);
    expect(g.ok).toBe(true);
    if (!g.ok) return;
    farm.survivors.push(g.s);
    const inVault = g.s.forward!.bars;
    expect(inVault).toBe(900);
    // a thousand more hours of the same markets (the same seeds: the first 6,000 hours are the same)
    farm.setMarkets({ '1h': [market('BTC', 7000, 3, 1), market('ETH', 7000, 4, 1)] });
    const s = farm.survivors[0];
    expect(s.forward).toBeTruthy();
    // its record carries on from the vault into the new candles
    expect(s.forward!.bars).toBeGreaterThan(inVault + 900);
    expect(s.forward!.bars).toBeLessThanOrEqual(inVault + 1001);
    expect(s.vault!.bars).toBe(inVault);
    expect(['incubating', 'proving', 'proven', 'faded']).toContain(s.stage);
  });

  it('keeps each survivor’s stop distances, fills them in for older ones, and judges them for your account', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    farm.setMarkets(trending());
    const f = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'trail' });
    const g = farm.gauntlet(f, farm.train(f).is!);
    expect(g.ok).toBe(true);
    if (!g.ok) return;
    const stops = g.s.stops!;
    expect(stops).toHaveLength(21);
    expect(stops[0]).toBeGreaterThan(0);
    expect(stops[20]).toBeGreaterThanOrEqual(stops[10]);
    // one found by an older version, without them: worked out again, the same
    farm.survivors.push({ ...g.s, id: 'old', stops: undefined });
    expect(farm.stopsPending()).toBe(1);
    farm.stopsSome();
    expect(farm.stopsPending()).toBe(0);
    expect(farm.survivors[0].stops).toEqual(stops);
    // judged for the account in the settings (about R1,000 until you say): fits a big one, not a tiny one
    farm.cfg.accountUsd = 100_000;
    expect(farm.fitsAccount(farm.survivors[0])).toBe(true);
    farm.cfg.accountUsd = 4;
    expect(farm.fitOf(farm.survivors[0])!.share).toBe(0);
    expect(farm.fitsAccount(farm.survivors[0])).toBe(false);
    // the screen's view carries it, in rand when given in rand
    farm.cfg.accountUsd = 100_000;
    farm.cfg.accountZar = 1_800_000;
    const st = farm.state(true, '', '');
    const row = [...st.top, ...(st.tops ?? []).flatMap((b) => b.rows)].find((x) => x.id === 'old');
    if (row) expect(row.card!.fit!.zar).toBe(1_800_000);
  }, 120_000);

  it('the ladder: new, incubating, proving, proven — or faded', () => {
    const oos = { maxDD: 0.08 } as Survivor['oos'];
    const fw = (trades: number, ret: number, maxDD = 0.02, sharpe = ret > 0 ? 1 : -1) => ({ forward: { bars: 100, trades, ret, sharpe, maxDD, days: 30 }, oos });
    expect(ladderOf({ forward: null, oos })).toBe('new');
    expect(ladderOf(fw(2, 0.01))).toBe('incubating');
    expect(ladderOf(fw(8, 0.02))).toBe('proving');
    // proven takes 25 trades on fresh data, in profit, with a Sharpe of at least 0.75 — the vault alone rarely does it
    expect(ladderOf(fw(20, 0.05))).toBe('proving');
    expect(ladderOf(fw(25, 0.05))).toBe('proven');
    expect(ladderOf(fw(30, 0.01, 0.02, 0.5))).toBe('proving');
    expect(ladderOf(fw(20, -0.02))).toBe('faded');
    expect(ladderOf(fw(9, -0.01))).toBe('incubating');
    // a drop a little past its tested one is not the end of it (8 % against 8 % tested); a much deeper one is
    expect(ladderOf(fw(12, 0.04, 0.09))).toBe('proving');
    expect(ladderOf(fw(12, 0.04, 0.2))).toBe('faded');
    // once proven it is kept while its Sharpe stays above the lower bar (0.5): one trade either way does not flip it
    const proven = (x: ReturnType<typeof fw>) => ({ ...x, stage: 'proven' as const });
    expect(ladderOf(fw(30, 0.04, 0.02, 0.6))).toBe('proving');
    expect(ladderOf(proven(fw(30, 0.04, 0.02, 0.6)))).toBe('proven');
    // a real slide still takes the badge away, and the reason is said
    expect(ladderOf(proven(fw(30, 0.04, 0.02, 0.4)))).toBe('proving');
    expect(slipWhy({ ...fw(30, 0.04, 0.02, 0.4), stage: 'proving' })).toMatch(/Sharpe on fresh data slid to 0\.40, under the 0\.50/);
    expect(slipWhy({ ...fw(20, 0.04), stage: 'proving' })).toMatch(/20 trades on fresh data — proven needs 25/);
    // a loss fades it, proven or not
    expect(ladderOf(proven(fw(30, -0.02)))).toBe('faded');
    // fresh-data results move the score
    const base = { oos: { sharpe: 1.5, trades: 40 } as Survivor['oos'], nudge: { kept: 8, tried: 10 }, beat: 90 };
    expect(scoreOf({ ...base, forward: { bars: 100, trades: 10, ret: 0.05, sharpe: 2, maxDD: 0.02, days: 30 } })).toBeGreaterThan(scoreOf({ ...base, forward: null }));
    expect(scoreOf({ ...base, forward: { bars: 100, trades: 10, ret: -0.05, sharpe: -1.5, maxDD: 0.05, days: 30 } })).toBeLessThan(scoreOf({ ...base, forward: null }));
  });

  it('deployed strategies are watched on fresh data; a fading one is flagged', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    farm.setMarkets(trending());
    const at = trending()['1h'][0].bars[3000].time;
    const good = buildSpec(flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'trail' })).spec;
    const bad = { ...good, sides: 'short' as const };
    farm.checkFleet([
      { id: 'a', name: 'trend', spec: good, tfH: 1, coins: ['BTC', 'ETH'], deployedAt: at, stats: { sharpe: 1 } },
      { id: 'b', name: 'short only', spec: { ...good, signal: { id: 'tsmom', p: { lookback: 72 } }, sides: 'both', filters: [], exit: { ...good.exit } }, tfH: 1, coins: ['BTC'], deployedAt: trending()['1h'][0].bars[5995].time },
      { id: 'c', name: 'elsewhere', spec: good, tfH: 4, coins: ['BTC'], deployedAt: at },
    ]);
    const [a, b, c] = farm.fleet;
    expect(a.forward!.trades).toBeGreaterThan(5);
    expect(['healthy', 'slipping', 'fading']).toContain(a.status);
    expect(b.status).toBe('watching');
    expect(c.status).toBe('no data');
    void bad;
  });
});

describe('it survives a restart', () => {
  it('saves and restores its survivors, counters and population', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 4 });
    farm.setMarkets(trending());
    for (let i = 0; i < 60; i++) farm.step();
    const saved = JSON.parse(JSON.stringify(farm.save()));
    const again = new Farm(saved.cfg, { seed: 5, save: saved });
    again.setMarkets(trending());
    expect(again.tried).toBe(farm.tried);
    expect(again.gen).toBe(farm.gen);
    expect(again.survivors.length).toBe(farm.survivors.length);
    expect(again.state(false).funnel).toEqual(farm.state(false).funnel);
    // and carries on
    for (let i = 0; i < 20; i++) again.step();
    expect(again.tried).toBeGreaterThan(farm.tried);
  }, 60_000);
});

describe('significance allows for every bot tried', () => {
  const fake = (id: string, t: number, strategies: string[], extra: Partial<Survivor> = {}): Survivor =>
    ({ id, key: id, flow: flow({ strategies }), name: id, style: 'intraday', tfH: 1, coins: ['BTC'], foundAt: 0, seenTo: 0, is: { sharpe: 2 }, oos: { sharpe: 2, trades: 40, t, maxDD: 0.05 }, beat: 90, nudge: { kept: 8, tried: 10 }, mc: { dd95: 0.1, pLoss: 0.1 }, periods: { unit: 'month', list: [], up: 1, worst: 0, avg: 0 }, dsr: 0.9, tried: 1, score: 1, forward: null, stage: 'new', summary: [], sig: true, curve: [], split: 0, ...extra }) as unknown as Survivor;

  /** a farm that has had `kinds` kinds of bot reach the unseen data */
  const after = (kinds: number, survivors: Survivor[]) => {
    const save: FarmSave = { v: 3, cfg: { coins: ['BTC'], styles: ['intraday'], sides: 'both', pace: 'gentle', maxDD: 0.2 }, gen: 1, tried: 9000, funnel: { bred: 9000, trained: 5000, holdout: 0, steady: 0, costs: 0, random: 0, nudge: 0, shuffle: 0, vault: 0, proof: 0 }, survivors, population: [], seen: [], startedAt: 1, recent: [], entered: Array.from({ length: kinds }, (_, i) => `kind${i}`) };
    return new Farm(save.cfg, { seed: 1, save });
  };
  // t of 3.3, 3.0, 2.1 and 0.8: one-sided p of about 0.0005, 0.0013, 0.018 and 0.21
  const four = () => [fake('a', 3.3, ['tsmom']), fake('b', 3.0, ['donchian']), fake('c', 2.1, ['zrev']), fake('d', 0.8, ['macd'])];

  it('the bar rises with the number of KINDS of bot that reached the unseen data — copies of a kind are one idea', () => {
    // 5,000 bots faced the gauntlet, but they were 100 kinds: the bar is set by the 100
    const farm = after(100, four());
    expect(farm.survivors.map((s) => s.sig)).toEqual([true, true, false, false]);
    // q: the false-discovery rate at which each would be called significant
    expect(farm.survivors[0].q!).toBeCloseTo(0.0484, 2);
    expect(farm.survivors[1].q!).toBeGreaterThan(farm.survivors[0].q!);
    expect(farm.survivors[3].q!).toBe(1);
    const st = farm.state(false);
    expect(st.kinds).toBe(100);
    expect(st.funnel.proof).toBe(2);
    // the top five lists every survivor still standing, the significant ones first; the rest are candidates
    expect(farm.top().map((s) => s.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(farm.watch()).toEqual([]);
    // ten times as many kinds tried: what was significant no longer is — and one proven on fresh data leads the list
    const more = four();
    more[1].stage = 'proven';
    const farm2 = after(1000, more);
    expect(farm2.survivors.map((s) => s.sig)).toEqual([false, false, false, false]);
    expect(farm2.top()[0].id).toBe('b');
    // with only a handful tried, t = 2.1 is enough
    expect(after(4, four()).survivors.map((s) => s.sig)).toEqual([true, true, true, false]);
  });

  it('a save from before (significant at t ≥ 2) is ranked again when restored', () => {
    const save: FarmSave = { v: 1, cfg: { coins: ['BTC'], styles: ['intraday'], sides: 'both', pace: 'gentle', maxDD: 0.2 }, gen: 9, tried: 4000, funnel: { bred: 4000, trained: 600, holdout: 30, random: 20, nudge: 12, shuffle: 10, proof: 6 } as FarmSave['funnel'], survivors: [fake('old', 2.2, ['tsmom'])], population: [], seen: [], startedAt: 1, recent: [] };
    const farm = new Farm(save.cfg, { seed: 1, save: JSON.parse(JSON.stringify(save)) });
    expect(farm.survivors[0].sig).toBe(false);
    expect(farm.survivors[0].p!).toBeCloseTo(0.0139, 3);
    const st = farm.state(false);
    expect(st.funnel.steady).toBe(0);
    expect(st.funnel.proof).toBe(0);
    // (that save did not count kinds: its 600 gauntlet entrants stand in for them)
    expect(st.kinds).toBe(600);
    expect(st.top.map((s) => s.id)).toEqual(['old']);
    expect(st.top[0].sig).toBe(false);
    expect(farm.save().v).toBe(4);
  });

  it('the team pool: up to five teams of one scalping, one intraday and one swing strategy, weighted by risk, steady, never two that move as one', () => {
    const g = gauss(rngOf(5));
    // noise with exactly the mean asked for (the draws' own average is taken out)
    const series = (mu: number, sd: number, n = 160) => {
      const e = Array.from({ length: n }, () => g());
      const m = e.reduce((a, b) => a + b, 0) / e.length;
      return e.map((x) => mu + sd * (x - m));
    };
    const farm = new Farm({ coins: ['BTC'], styles: ['scalp', 'intraday', 'swing'] }, { seed: 1 });
    const S1 = series(0.002, 0.01);
    const at = (id: string, style: Survivor['style'], r: number[], extra: Partial<Survivor> = {}) =>
      fake(id, 3, [id === 'i1' ? 'zrev' : id === 'w1' ? 'donchian' : 'tsmom'], {
        style,
        // the unseen stretch, then the vault and fresh candles carry on from it
        daily: { d0: 20_000, r: r.slice(0, 100) },
        forward: { bars: 60, trades: 30, ret: 0.05, sharpe: 2, maxDD: 0.02, days: 60, daily: { d0: 20_100, r: r.slice(100) } },
        stage: 'proven',
        score: 2,
        ...extra,
      });
    farm.survivors = [
      at('s1', 'scalp', S1, { score: 3 }),
      at('s2', 'scalp', series(0.0015, 0.012), { flow: flow({ strategies: ['macd'] }) }),
      at('i1', 'intraday', series(0.003, 0.02)),
      at('i2', 'intraday', S1.map((x) => x * 1.02 + 0.00001 * g()), { flow: flow({ strategies: ['rsi2'] }) }),
      at('w1', 'swing', series(0.002, 0.015)),
      at('w2', 'swing', series(-0.001, 0.01), { flow: flow({ strategies: ['kalman'] }) }),
      at('gone', 'swing', series(0.01, 0.01), { stage: 'faded', score: 9, flow: flow({ strategies: ['ou'] }), forward: { bars: 60, trades: 30, ret: -0.08, sharpe: -1, maxDD: 0.1, days: 60 } }),
    ];
    const pool = farm.teams(true);
    expect(pool.length).toBeGreaterThan(0);
    expect(pool.length).toBeLessThanOrEqual(5);
    for (const t of pool) {
      // one of each pace
      expect(t.members.map((m) => m.pace).sort()).toEqual(['intraday', 'scalp', 'swing']);
      const ids = t.members.map((m) => m.id);
      // w2 loses, gone has faded, and i2 moves with s1
      expect(ids).not.toContain('w2');
      expect(ids).not.toContain('gone');
      expect(ids.includes('s1') && ids.includes('i2')).toBe(false);
      expect(t.members.reduce((x, m) => x + m.weight, 0)).toBeCloseTo(1, 6);
      // read over the unseen stretch AND the fresh candles
      expect(t.days).toBe(160);
      // every team in the pool is ready: proven edges only, and strong together
      expect(t.ready).toBe(true);
      expect(t.sharpe).toBeGreaterThanOrEqual(1);
      expect(t.key).toBe(ids.join('+'));
    }
    // a strategy is in at most two teams
    const uses: Record<string, number> = {};
    for (const t of pool) for (const m of t.members) uses[m.id] = (uses[m.id] ?? 0) + 1;
    expect(Math.max(...Object.values(uses))).toBeLessThanOrEqual(2);
    // the pool is saved and comes back in the same order after a restart
    const again = new Farm(farm.cfg, { seed: 2, save: JSON.parse(JSON.stringify(farm.save())) });
    expect(again.teams(true).map((t) => t.key)).toEqual(pool.map((t) => t.key));
    expect(farm.state(false).teams!.length).toBe(pool.length);
    // only proven edges make teams: a swing strategy that is proving, or proven but not significant, is no member
    const w1 = farm.survivors.find((x) => x.id === 'w1')!;
    w1.stage = 'proving';
    expect(farm.teams(true)).toEqual([]);
    w1.stage = 'proven';
    w1.sig = false;
    expect(farm.teams(true)).toEqual([]);
    const wait = farm.teamWait();
    expect(wait.map((x) => x.pace)).toEqual(['scalp', 'intraday', 'swing']);
    // (w2 is a proven edge on paper, but it loses on the team's days: it counts here, and still makes no team)
    expect(wait[2].proven).toBe(1);
    expect(wait[2].best!.missing.join()).toMatch(/not yet significant on the unseen data/);
    expect(wait[0].proven).toBeGreaterThan(0);
    w1.sig = true;
    expect(farm.teams(true).length).toBeGreaterThan(0);
    expect(farm.teams(true).every((t) => t.ready)).toBe(true);
    // with no swing strategy standing there is no team
    farm.survivors = farm.survivors.filter((x) => x.style !== 'swing');
    expect(farm.teams(true)).toEqual([]);
  });

  it('the scalping army: proven scalpers that fit into each other — the best first, never two that move as one, read over every day any of them traded', () => {
    const g = gauss(rngOf(11));
    const series = (mu: number, sd: number, n = 120) => {
      const e = Array.from({ length: n }, () => g());
      const m = e.reduce((a, b) => a + b, 0) / e.length;
      return e.map((x) => mu + sd * (x - m));
    };
    const farm = new Farm({ coins: ['BTC'], styles: ['scalp1', 'scalp5', 'scalp15', 'scalp'] }, { seed: 1 });
    const S1 = series(0.003, 0.01);
    let k = 0;
    const scalper = (id: string, style: Survivor['style'], r: number[], win: number, extra: Partial<Survivor> = {}, d0 = 20_000) =>
      fake(id, 3, [['tsmom', 'macd', 'zrev', 'donchian', 'rsi2', 'kalman', 'ou', 'ofi'][k++ % 8]], {
        style,
        tfH: style === 'scalp1' ? 1 / 60 : style === 'scalp5' ? 1 / 12 : style === 'scalp15' ? 0.25 : 1,
        coins: [['BTC', 'ETH'], ['SOL'], ['XRP', 'DOGE'], ['BNB'], ['AVAX'], ['LINK']][k % 6],
        oos: { sharpe: 3, trades: 100 + k, t: 3, maxDD: 0.05, winRate: win } as Survivor['oos'],
        daily: { d0, r: r.slice(0, 80) },
        forward: { bars: 60, trades: 30, ret: 0.05, sharpe: 2, maxDD: 0.02, days: 40, daily: { d0: d0 + 80, r: r.slice(80) } },
        stage: 'proven',
        score: 2,
        ...extra,
      });
    farm.survivors = [
      scalper('a1', 'scalp1', S1, 0.62),
      scalper('a2', 'scalp5', series(0.0025, 0.012), 0.58),
      scalper('a3', 'scalp15', series(0.002, 0.011), 0.55),
      // a 5-minute scalper on a later stretch of days: the army is read over every day any member traded
      scalper('a4', 'scalp5', series(0.0022, 0.01), 0.6, {}, 20_040),
      // moves with a1: never both
      scalper('twin', 'scalp1', S1.map((x) => x * 1.01 + 0.00001 * g()), 0.61),
      // not proven yet: a recruit
      scalper('r1', 'scalp5', series(0.002, 0.01), 0.7, { stage: 'proving', oos: { sharpe: 3, trades: 105, t: 3, maxDD: 0.05, winRate: 0.7, bars: 288 * 30 } as Survivor['oos'], forward: { bars: 20, trades: 12, ret: 0.02, sharpe: 1.2, maxDD: 0.01, days: 10 } }),
      // not a scalper
      scalper('i1', 'intraday', series(0.004, 0.01), 0.5),
    ];
    const a = farm.army(true)!;
    const ids = a.members.map((m) => m.id);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    expect(ids).not.toContain('i1');
    expect(ids).not.toContain('r1');
    expect(ids.includes('a1') && ids.includes('twin')).toBe(false);
    expect(ids[0]).toBe('a1');
    expect(a.members.every((m) => m.pace === 'scalp')).toBe(true);
    expect(a.members.reduce((x, m) => x + m.weight, 0)).toBeCloseTo(1, 6);
    // every day any member traded (a4 runs 40 days later than the rest)
    expect(a.days).toBe(160);
    // the army's win rate: every member's trades counted
    const ms = farm.survivors.filter((x) => ids.includes(x.id));
    const want = ms.reduce((x, m) => x + m.oos.winRate * m.oos.trades, 0) / ms.reduce((x, m) => x + m.oos.trades, 0);
    expect(a.winRate).toBeCloseTo(want, 6);
    expect(a.coins.length).toBeGreaterThan(2);
    expect(a.corr).toBeLessThan(0.6);
    expect(a.sharpe).toBeGreaterThan(1.5);
    expect(a.ready).toBe(true);
    // on the screen, with the recruits and what they still need
    const st = farm.state(false);
    expect(st.army!.key).toBe(a.key);
    expect(st.armyRecruits!.map((r) => r.id)).toEqual(['r1']);
    expect(st.armyRecruits![0].missing.join()).toMatch(/12 of 25 fresh-data trades/);
    // every member on coins of its own where it can be
    const own = a.members.map((m) => m.assigned ?? []);
    expect(own.every((c) => c.length >= 1)).toBe(true);
    expect(a.coins).toEqual([...new Set(own.flat())]);
    // rotation: a benched member (paused for drifting, retired) is left out, and the army is picked again without it
    const lead = a.members[0];
    expect(farm.setBench([lead.name])).toBe(true);
    expect(farm.setBench([lead.name])).toBe(false);
    const without = farm.army()!;
    expect(without.members.map((m) => m.id)).not.toContain(lead.id);
    expect(without.members.length).toBeGreaterThanOrEqual(2);
    // its stand-in keeps the place when it comes back (the army holds still)
    farm.setBench([]);
    expect(farm.army()!.members.map((m) => m.id).sort()).toEqual(without.members.map((m) => m.id).sort());
    // fewer than three proven scalpers: forming, not ready
    farm.survivors = farm.survivors.filter((x) => ['a1', 'a2', 'i1'].includes(x.id));
    const small = farm.army(true)!;
    expect(small.members.length).toBe(2);
    expect(small.ready).toBe(false);
    farm.survivors = farm.survivors.filter((x) => x.id === 'i1');
    expect(farm.army(true)).toBeNull();
  });

  it('the army tested trade by trade: every member’s trades replayed under the swarm’s rules, once each candidate’s trades are kept', () => {
    const g = gauss(rngOf(5));
    const H = 3_600_000;
    const t0 = Date.UTC(2026, 8, 1);
    const bars = Array.from({ length: 24 * 90 }, (_, i) => ({ time: t0 + i * H }));
    // a scalper's trades: one every few hours on its coin, mostly small wins
    const tapeFor = (coin: string, every: number, off: number, mu: number) => tapeOf([{ m: { coin, bars }, bt: { trades: Array.from({ length: Math.floor((bars.length - off - 1) / every) }, (_, i) => ({ side: (i % 2 ? 1 : -1) as 1 | -1, entryI: off + i * every, exitI: off + i * every, ret: mu + 0.004 * g() })) } }], H, 2000);
    const daily = (mu: number) => ({ d0: 20_400, r: Array.from({ length: 90 }, () => mu + 0.01 * g()) });
    const farm = new Farm({ coins: ['BTC'], styles: ['scalp5'] }, { seed: 2 });
    const mk = (id: string, coin: string, every: number, off: number, kinds: string[]) =>
      fake(id, 3, kinds, { style: 'scalp5', tfH: 1 / 12, coins: [coin], oos: { sharpe: 3, trades: 300, t: 3, maxDD: 0.05, winRate: 0.6 } as Survivor['oos'], daily: daily(0.003), forward: { bars: 60, trades: 30, ret: 0.05, sharpe: 2, maxDD: 0.02, days: 40 }, stage: 'proven', score: 2, tape: tapeFor(coin, every, off, 0.0015) });
    farm.survivors = [mk('b1', 'BTC', 3, 0, ['tsmom']), mk('b2', 'ETH', 4, 1, ['zrev']), mk('b3', 'SOL', 5, 2, ['ofi'])];
    const a = farm.army(true)!;
    expect(a.replay).toBeTruthy();
    expect(a.replay!.taken).toBeGreaterThan(1000);
    expect(a.replay!.peak).toBeGreaterThanOrEqual(1);
    expect(a.members.length).toBe(3);
    expect(a.sharpe).toBeGreaterThan(1.5);
    expect(a.perDay).toBeGreaterThan(10);
    // one candidate without its trades kept: day by day until they are
    farm.survivors[2].tape = undefined;
    expect(farm.army(true)!.replay).toBeNull();
  });

  it('two strategies with the same result are one, whatever their blocks are called; a kept one never goes', () => {
    const farm = new Farm({ coins: ['BTC'], styles: ['intraday'] }, { seed: 1 });
    const oos = { sharpe: 2.67, trades: 40, t: 3, maxDD: 0.008, totalReturn: 0.09 } as Survivor['oos'];
    const save = { ...farm.save(), survivors: [fake('a', 3, ['tsmom'], { oos }), fake('b', 3, ['zrev'], { oos }), fake('c', 3, ['donchian'], { oos: { ...oos, trades: 41 } })], pinned: ['b'] };
    const again = new Farm(farm.cfg, { seed: 1, save: JSON.parse(JSON.stringify(save)) });
    // a and b are the same strategy: the kept one stays
    expect(again.survivors.map((x) => x.id).sort()).toEqual(['b', 'c']);
    expect(again.state(false).kept!.map((x) => x.id)).toEqual(['b']);
    // a kept strategy is not pruned, even faded
    again.survivors[0].stage = 'faded';
    again.pin('b', true);
    again.setMarkets({});
    expect(again.survivors.some((x) => x.id === 'b')).toBe(true);
    again.pin('b', false);
    expect(again.state(false).kept).toEqual([]);
    // the screen gets no long series
    expect(again.state(false).kept).toBeDefined();
  });

  it('daily returns from bar returns', () => {
    const t0 = Date.UTC(2025, 0, 1);
    const times = Array.from({ length: 72 }, (_, i) => t0 + i * HOUR);
    const d = dailyOf(times.map(() => 0.001), times)!;
    expect(d.d0).toBe(Math.floor(t0 / 86_400_000));
    expect(d.r).toEqual([0.024, 0.024, 0.024]);
    expect(dailyOf([], [])).toBeUndefined();
  });
});

describe('the farm learns which blocks work', () => {
  it('blocks that keep passing are drawn more often, ones that never do less — but never dropped', () => {
    const save: FarmSave = { v: 2, cfg: { coins: ['BTC', 'ETH'], styles: ['intraday'], sides: 'both', pace: 'gentle', maxDD: 0.2 }, gen: 1, tried: 400, funnel: { bred: 400, trained: 60, holdout: 0, steady: 0, costs: 0, random: 0, nudge: 0, shuffle: 0, vault: 0, proof: 0 }, survivors: [], population: [], seen: [], startedAt: 1, recent: [], stats: { 'strategy:tsmom': [120, 50, 4], 'strategy:zrev': [120, 0, 0], 'strategy:donchian': [3, 1, 0] } };
    const farm = new Farm(save.cfg, { seed: 11, save });
    farm.setMarkets(trending());
    const count: Record<string, number> = {};
    for (let i = 0; i < 2500; i++) for (const id of farm.randomFlow()!.strategies) count[id] = (count[id] ?? 0) + 1;
    expect(count.tsmom).toBeGreaterThan(4 * count.zrev);
    expect(count.zrev).toBeGreaterThan(0);
    const blocks = farm.blocks();
    expect(blocks[0]).toMatchObject({ id: 'tsmom', kind: 'strategy', tried: 120, passed: 50, survived: 4 });
    // too few tries, or nothing passed: not listed yet
    expect(blocks.some((b) => b.id === 'zrev' || b.id === 'donchian')).toBe(false);
  });

  it('running it fills the block table, the niches and the overfit meter, and all of it survives a restart', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 4 });
    farm.setMarkets(trending());
    for (let i = 0; i < 260; i++) farm.step();
    const st = farm.state(true);
    expect(st.blocks!.length).toBeGreaterThan(2);
    for (const b of st.blocks!) expect(b.passed).toBeLessThanOrEqual(b.tried);
    expect(st.niches!).toBeGreaterThan(5);
    expect(st.pbo).not.toBeNull();
    // where there IS an edge to find, the best bot in training usually stays ahead on other data
    expect(st.pbo!, `pbo ${st.pbo}`).toBeLessThan(0.4);
    const again = new Farm(st.cfg, { seed: 5, save: JSON.parse(JSON.stringify(farm.save())) });
    again.setMarkets(trending());
    const st2 = again.state(false);
    expect(st2.blocks).toEqual(st.blocks);
    expect(st2.niches).toBe(Math.min(80, st.niches!));
    expect(st2.pbo).toBeCloseTo(st.pbo!, 9);
  }, 120_000);
});

describe('the vault: the most recent candles, which nothing is bred or checked on', () => {
  const tsmom = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'trail' });
  /** the same markets with the vault's candles (the last 15 %) replaced by something else entirely */
  const otherVault = (): Record<string, Market[]> => {
    const cut = Math.floor(6000 * (1 - VAULT));
    return { '1h': trending()['1h'].map((m) => ({ ...m, bars: m.bars.map((b, i) => (i >= cut ? { ...b, open: b.open * 0.5, high: b.high * 0.55, low: b.low * 0.45, close: b.close * 0.5 } : b)) })) };
  };

  it('training and every check of the gauntlet read nothing from the vault: another vault, the same results', () => {
    const a = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    const b = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
    a.setMarkets(trending());
    b.setMarkets(otherVault());
    const ta = a.train(tsmom);
    const tb = b.train(tsmom);
    expect(tb.fit).toBe(ta.fit);
    const ga = a.gauntlet(tsmom, ta.is!);
    const gb = b.gauntlet(tsmom, tb.is!);
    expect(ga.ok).toBe(true);
    // the unseen 30 %, the random bots, the nudges and the shuffles came out the same …
    const part = (g: typeof ga) => (g.ok ? { oos: g.s.oos, beat: g.s.beat, nudge: g.s.nudge, mc: g.s.mc, checks: g.s.checks, seenTo: g.s.seenTo } : null);
    if (gb.ok) expect(part(gb)).toEqual(part(ga));
    // … only the vault's own verdict can differ
    if (!gb.ok) expect(gb.at).toBe('vault');
    else expect(gb.s.vault!.ret).not.toBe(ga.ok ? ga.s.vault!.ret : NaN);
  });

  it('a bot that loses in the vault is out, and its kind has had its one look', () => {
    // the trend the bot rides ends where the vault begins: after it, a choppy market
    const mk = (coin: string, seed: number): Market => {
      const h = gauss(rngOf(seed));
      let p = 100;
      let mu = 0;
      const bars = Array.from({ length: 6000 }, (_, i) => {
        mu = i < 5100 ? 0.997 * mu + 0.00045 * h() : 0;
        const o = p;
        p *= Math.exp(mu + (i < 5100 ? 0.005 : 0.009) * h());
        return { time: Date.UTC(2024, 0, 1) + i * HOUR, open: o, high: Math.max(o, p) * 1.0015, low: Math.min(o, p) * 0.9985, close: p, volume: 100 };
      });
      return { coin, tfH: 1, bars, funding: null };
    };
    let out = 0;
    for (const [x, y] of [[13, 14], [23, 24]]) {
      const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 2 });
      farm.setMarkets({ '1h': [mk('BTC', x), mk('ETH', y)] });
      const f = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'r15', hold: 'half' });
      const t = farm.train(f);
      expect(t.fit).toBeGreaterThan(0.7);
      const g = farm.gauntlet(f, t.is!);
      expect(g.ok).toBe(false);
      if (g.ok) continue;
      expect(g.at).toBe('vault');
      expect(g.why).toMatch(/lost [\d.]+ % over \d+ trades in the vault/);
      out++;
      // through the farm's own loop the kind is ruled out: a copy with another stop is not tested again
      expect(farm.taken(f)).toBe(false);
      (farm as unknown as { runGauntlet: (g: unknown) => unknown }).runGauntlet({ flow: f, key: farmKey(f), fit: t.fit, done: true, is: t.is });
      expect(farm.taken(f)).toBe(true);
      expect(farm.taken({ ...f, stopWidth: 'wide' })).toBe(true);
      expect(farm.taken({ ...f, strategies: ['donchian'] })).toBe(false);
      const st = farm.state(false);
      // it passed everything before the vault, and is counted there
      expect(st.funnel.shuffle).toBe(1);
      expect(st.funnel.vault).toBe(0);
      expect(st.survivors).toBe(0);
      expect(st.recent[0]).toMatchObject({ at: 'vault' });
      // and the ruling survives a restart
      expect(new Farm(st.cfg, { seed: 3, save: JSON.parse(JSON.stringify(farm.save())) }).taken(f)).toBe(true);
    }
    expect(out).toBe(2);
  }, 60_000);
});

describe('one survivor of a kind, and steady lists', () => {
  it('copies of a kind that already holds its place are not tested again; every survivor is a different kind', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 4 });
    farm.setMarkets(trending());
    for (let i = 0; i < 600; i++) farm.step();
    const st = farm.state(true);
    expect(st.survivors).toBeGreaterThan(3);
    const kinds = farm.survivors.map((s) => farmKind(s.flow));
    expect(new Set(kinds).size).toBe(kinds.length);
    // in this market most bots that train well are copies of a kind already held: they are skipped, not put through the gauntlet
    expect(st.dupes!).toBeGreaterThan(0);
    expect(st.kinds!).toBeLessThanOrEqual(st.funnel.trained);
    for (const s of farm.survivors) expect(farm.taken(s.flow)).toBe(true);
    expect(farm.taken({ ...farm.survivors[0].flow, stopWidth: farm.survivors[0].flow.stopWidth === 'wide' ? 'normal' : 'wide' })).toBe(true);
    // far more of the work now goes into new ideas: the gauntlet ran for at most a bot of each kind that survived, plus those that failed
    expect(st.funnel.vault).toBeGreaterThanOrEqual(farm.survivors.length);
    expect(farm.survivors.filter((x) => x.stage !== 'faded').length).toBeLessThanOrEqual(40);
  }, 120_000);

  it('each pace has its own population and its own top five', () => {
    const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['scalp', 'intraday'] }, { seed: 6 });
    farm.setMarkets(trending());
    for (let i = 0; i < 700; i++) farm.step();
    const st = farm.state(true);
    expect(st.tops!.map((b) => b.id)).toEqual(['scalp', 'intraday']);
    for (const b of st.tops!) {
      expect(b.rows.length).toBeGreaterThan(0);
      expect(b.rows.length).toBeLessThanOrEqual(5);
      for (const r of b.rows) expect(paceIdOf(r.style)).toBe(b.id);
      expect(b.live).toBeGreaterThanOrEqual(b.rows.length);
    }
    // two populations of forty, bred side by side
    expect(st.population).toBe(80);
    expect(PACES.map((p) => p.id)).toEqual(['scalp', 'intraday', 'swing', 'position']);
    // the overall five are drawn from the paces' own
    const ids = new Set(st.tops!.flatMap((b) => b.rows.map((r) => r.id)));
    for (const s of st.top) expect(ids.has(s.id)).toBe(true);
  }, 120_000);

  it('the lists hold still: they are worked out on a clock, and a listed strategy keeps its place unless a newcomer is clearly better', () => {
    let now = 1_000_000;
    const farm = new Farm({ coins: ['BTC'], styles: ['intraday'] }, { seed: 1, now: () => now });
    const fake = (id: string, score: number, strategies: string[], extra: Partial<Survivor> = {}): Survivor =>
      ({ id, key: id, flow: flow({ strategies }), name: id, style: 'intraday', tfH: 1, coins: ['BTC'], foundAt: 0, seenTo: 0, is: { sharpe: 2 }, oos: { sharpe: 2, trades: 40, t: 1, maxDD: 0.05 }, beat: 90, nudge: { kept: 8, tried: 10 }, mc: { dd95: 0.1, pLoss: 0.1 }, periods: { unit: 'month', list: [], up: 1, worst: 0, avg: 0 }, dsr: 0.9, tried: 1, score, forward: null, stage: 'incubating', summary: [], sig: false, curve: [], split: 0, ...extra }) as unknown as Survivor;
    const five = ['tsmom', 'donchian', 'zrev', 'macd', 'rsi2'].map((x, i) => fake(`s${i}`, 2 - i * 0.1, [x]));
    farm.survivors = [...five];
    const ids = () => farm.tops()[0].rows.map((r) => r.id);
    expect(ids()).toEqual(['s0', 's1', 's2', 's3', 's4']);
    // a newcomer a little better than the fifth arrives: nothing moves, however often the screen asks
    farm.survivors.push(fake('n1', 1.65, ['tma']));
    for (let i = 0; i < 20; i++) {
      now += 1000;
      expect(ids()).toEqual(['s0', 's1', 's2', 's3', 's4']);
    }
    // after the clock comes round it is still not enough: 1.65 against 1.6 is within the listed one's margin
    now += 20_000;
    expect(ids()).toEqual(['s0', 's1', 's2', 's3', 's4']);
    // a newcomer found significant by the ranking does not jump the queue either: it waits for the clock
    farm.survivors.push(fake('n0', 1.7, ['squeeze'], { oos: { sharpe: 2, trades: 40, t: 6, maxDD: 0.05 } as Survivor['oos'] }));
    farm.rank();
    expect(farm.survivors.find((x) => x.id === 'n0')!.sig).toBe(true);
    expect(ids()).toEqual(['s0', 's1', 's2', 's3', 's4']);
    now += 20_000;
    // (significant goes ahead of not, whatever the score)
    expect(ids()).toEqual(['n0', 's0', 's1', 's2', 's3']);
    // one that is clearly better on the score does take a place, at the next round
    farm.survivors.push(fake('n2', 2.6, ['vsmom']));
    expect(ids()).toEqual(['n0', 's0', 's1', 's2', 's3']);
    now += 20_000;
    expect(ids()).toEqual(['n0', 'n2', 's0', 's1', 's2']);
    // one further up the ladder goes first, whatever its score — and fresh candles are shown at once
    farm.survivors.push(fake('p', 0.5, ['kalman'], { stage: 'proven' }));
    farm.setMarkets({});
    expect(ids()[0]).toBe('p');
    // a listed strategy that fades leaves at once
    farm.survivors.find((s) => s.id === 'n2')!.stage = 'faded';
    expect(ids()).not.toContain('n2');
    expect(ids().length).toBe(5);
  });

  it('a pace keeps forty standing at most: those with the most behind them stay', () => {
    const farm = new Farm({ coins: ['BTC'], styles: ['intraday'] }, { seed: 1 });
    const names = ['tsmom', 'donchian', 'zrev', 'macd', 'rsi2', 'tma', 'vsmom', 'kalman', 'bbreak', 'ou'];
    const save: FarmSave = { v: 3, cfg: farm.cfg, gen: 1, tried: 1, funnel: farm.funnel, survivors: [], population: [], seen: [], startedAt: 1, recent: [], entered: [] };
    // 50 kinds: every pair of two strategies
    let k = 0;
    for (let i = 0; i < names.length && k < 50; i++)
      for (let j = i + 1; j < names.length && k < 50; j++, k++)
        save.survivors.push({ id: `s${k}`, key: `s${k}`, flow: flow({ strategies: [names[i], names[j]] }), name: `s${k}`, style: 'intraday', tfH: 1, coins: ['BTC'], foundAt: k, seenTo: 0, is: { sharpe: 2 }, oos: { sharpe: 2, trades: 40, t: 1, maxDD: 0.05 }, beat: 90, nudge: { kept: 8, tried: 10 }, mc: { dd95: 0.1, pLoss: 0.1 }, periods: { unit: 'month', list: [], up: 1, worst: 0, avg: 0 }, dsr: 0.9, tried: 1, score: k, forward: k < 3 ? { bars: 100, trades: 12, ret: 0.05, sharpe: 1, maxDD: 0.02, days: 60 } : { bars: 100, trades: 3, ret: 0.01, sharpe: 1, maxDD: 0.01, days: 60 }, stage: k < 3 ? 'proving' : 'incubating', summary: [], sig: false, curve: [], split: 0 } as unknown as Survivor);
    // and a copy of a kind already there, from a save made before kinds were kept one each
    save.survivors.push({ ...save.survivors[0], id: 'copy', score: -5, stage: 'new' });
    const again = new Farm(save.cfg, { seed: 1, save });
    expect(again.survivors.some((s) => s.id === 'copy')).toBe(false);
    again.setMarkets({});
    expect(again.survivors.length).toBe(40);
    // the three that are proving stay, though their scores are the lowest
    for (const id of ['s0', 's1', 's2']) expect(again.survivors.some((s) => s.id === id)).toBe(true);
    expect(again.survivors.some((s) => s.id === 's3')).toBe(false);
  });
});

describe('confirmation on coins it never saw', () => {
  it('a proven trend rule is re-tested on new trending coins and confirmed — on coins with no trend it is not — and confirmed counts as a proven edge', () => {
    const run = (trend: number) => {
      const farm = new Farm({ coins: ['BTC', 'ETH'], styles: ['intraday'] }, { seed: 4 });
      farm.setMarkets(trending());
      const f = flow({ strategies: ['tsmom'], tunes: { 'strategy:tsmom': { lookback: 72 } }, takeProfit: 'trail' });
      const s = { id: 'x1', name: 'Ride the trend', flow: f, style: 'intraday', tfH: 1, coins: ['BTC', 'ETH'], stage: 'proven', sig: false, oos: { sharpe: 1, maxDD: 0.1, cagr: 0.2, trades: 50 }, forward: { bars: 900, trades: 30, ret: 0.05, sharpe: 1, maxDD: 0.03, days: 40 }, score: 1 } as unknown as Survivor;
      farm.survivors.push(s);
      farm.setConfirm({ '1h': [market('LINK', 6000, 11, trend), market('LTC', 6000, 12, trend), market('ADA', 6000, 13, trend)] });
      expect(farm.confirmPending()).toBe(1);
      while (farm.confirmPending()) farm.confirmSome(1000);
      return s;
    };
    const good = run(1);
    expect(good.confirm).toMatchObject({ coins: ['LINK', 'LTC', 'ADA'] });
    expect(good.confirm!.trades).toBeGreaterThan(20);
    expect(good.confirmed).toBe(true);
    expect(provenEdge(good)).toBe(true);
    const bad = run(0);
    expect(bad.confirmed).toBe(false);
    expect(provenEdge(bad)).toBe(false);
  });
});

describe('variety in the top lists, and the deploy card', () => {
  it('at most two of a family in a top five, unless there are not enough families', async () => {
    const { varied, deployCard, cardWords } = await import('./farm');
    const mk = (id: string, s: string) => ({ id, flow: { strategies: [s] } }) as never as Survivor;
    // five trend-following bots ranked first, then one ICT and one breakout
    const ranked = [mk('a', 'tsmom'), mk('b', 'mac'), mk('c', 'tma'), mk('d', 'macd'), mk('e', 'kalman'), mk('f', 'fvg'), mk('g', 'donchian')];
    expect(varied(ranked, 5).map((x) => x.id)).toEqual(['a', 'b', 'f', 'g', 'c']);
    expect(varied(ranked.slice(0, 5), 5).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    // the card: trades a week, a bad run from the shuffles, the longest time below its best
    const card = deployCard({ tfH: 1, oos: { bars: 8760, trades: 104, maxDD: 0.05, cagr: 0.3 }, mc: { dd95: 0.12, pLoss: 0.1 }, daily: { d0: 0, r: [0.01, -0.02, 0.005, 0.005, 0.02, -0.01] } } as never);
    expect(card.perWeek).toBeCloseTo(2, 5);
    expect(card.dd95).toBe(0.12);
    expect(card.recoverDays).toBe(3);
    expect(cardWords(card).join(' | ')).toMatch(/about 2\.0 trades a week \| a bad run: −12 %.*\| longest stretch below its best: 3 days \| starts on probation at ¼ size/);
  });
});

describe('v2.8: families that proved themselves are bred from more — the tests stay the same', () => {
  const sv = (id: string, strategies: string[], stage: Survivor['stage']) =>
    ({ id, key: id, flow: flow({ strategies }), name: id, style: 'intraday', tfH: 1, coins: ['BTC'], stage, oos: { sharpe: 2, trades: 40 } }) as unknown as Survivor;

  it('a block in proven strategies is drawn more often (up to three times), others as before', () => {
    let t = 1_000_000;
    const farm = new Farm({ coins: ['BTC'], styles: ['intraday'] }, { seed: 1, now: () => t });
    const w = (k: string) => (farm as unknown as { weight(k: string): number }).weight(k);
    const before = { macd: w('strategy:macd'), rsi: w('strategy:rsi') };
    farm.survivors = [sv('a', ['macd'], 'proven'), sv('b', ['macd', 'rsi'], 'proving'), sv('c', ['macd'], 'proven')];
    t += 61_000;
    expect(w('strategy:macd')).toBeCloseTo(before.macd * 2, 9);
    expect(w('strategy:rsi')).toBe(before.rsi);
    // four or more proven: three times, no more
    farm.survivors = Array.from({ length: 7 }, (_, i) => sv(`p${i}`, ['macd'], 'proven'));
    t += 61_000;
    expect(w('strategy:macd')).toBeCloseTo(before.macd * 3, 9);
  });
});

describe('v2.8: about how long each recruit has to go', () => {
  const x = (o: Partial<Survivor>) => ({ tfH: 1 / 12, oos: { trades: 0, bars: 0 }, forward: null, ...o }) as unknown as Survivor;
  it('from its fresh-data pace, or its live paper pace when faster, or its test pace before it has either', () => {
    // 10 fresh trades in 4 days: 15 to go at 2.5 a day
    expect(etaOf(x({ forward: { trades: 10, days: 4 } as Survivor['forward'] }))).toMatchObject({ need: 15, days: 6, from: 'fresh' });
    // live paper is faster: 20 in 2 days, 5 to go
    expect(etaOf(x({ forward: { trades: 10, days: 4 } as Survivor['forward'], shadow: { trades: 20, days: 2, ret: 0, winRate: 0, sharpe: 0, at: 0 } }))).toMatchObject({ need: 5, days: 0.5, from: 'paper' });
    // nothing fresh yet: its unseen stretch — 365 trades over a year of 5-minute candles is one a day
    const e = etaOf(x({ oos: { trades: 365, bars: 105_120 } as Survivor['oos'] }));
    expect(e).toMatchObject({ need: 25, from: 'test' });
    expect(e!.days).toBeCloseTo(25, 6);
    expect(etaOf(x({}))).toBeNull();
    expect(etaOf(x({ forward: { trades: 30, days: 3 } as Survivor['forward'] }))).toMatchObject({ need: 0 });
  });
  it('in words', () => {
    expect(etaWords({ need: 13, days: 2.2, perDay: 6, from: 'fresh' })).toBe('about 2 days to 25 trades (13 to go)');
    expect(etaWords({ need: 3, days: 0.2, perDay: 15, from: 'paper' })).toBe('about 5 hours to 25 trades (3 to go, on live paper)');
    expect(etaWords({ need: 25, days: 100, perDay: 0.25, from: 'test' })).toBe('about 3 months to 25 trades (25 to go, at its test pace)');
    expect(etaWords({ need: 0, days: 0, perDay: 1, from: 'fresh' })).toBe('has its 25 trades');
    expect(etaWords(null)).toBe('no pace to go by yet');
  });
});

describe('v2.8: one look at the vault for a kind, however many bots are tested at once', () => {
  it('a queued bot whose kind failed at the vault since it was queued is dropped', () => {
    const farm = new Farm({ coins: ['BTC'], styles: ['intraday'] }, { seed: 1 });
    const f = flow({ strategies: ['macd'] });
    const F = farm as unknown as { queue: { flow: Flow; is: unknown }[]; burn(f: Flow): void; nextQueued(): unknown };
    const other = flow({ strategies: ['rsi'] });
    F.queue.push({ flow: f, is: {} }, { flow: other, is: {} });
    F.burn(f);
    // (step and takeJob both take the next bot this way)
    expect((F.nextQueued() as { flow: Flow }).flow).toBe(other);
    expect(F.queue).toHaveLength(0);
  });
});

describe('scalping recruits that never fire do not hold up the line', () => {
  const H = 3_600_000;
  // one minute candles: 525 600 a year, so 1 440 bars are a day
  const rec = (trades: number, days: number, shadow = 0) => ({ tfH: 1 / 60, oos: { trades, bars: days * 1440 } as Survivor['oos'], shadow: shadow ? ({ trades: shadow } as Survivor['shadow']) : undefined });
  it('pace is trades a day in its own test', () => {
    expect(recruitPace(rec(40, 4))).toBeCloseTo(10, 5);
    expect(recruitPace(rec(3, 6))).toBeCloseTo(0.5, 5);
    expect(recruitPace(rec(5, 0.5))).toBe(0); // under a day of test: no pace to go by
    expect(RECRUIT_MIN_PER_DAY).toBeGreaterThan(0);
  });
  it('a recruit with no paper trade for three of its usual gaps (six hours to a day) gives up its place', () => {
    const fast = rec(48, 2); // a trade every two hours: six hours is its chance
    expect(recruitStalled(fast, 0, 5 * H)).toBe(false);
    expect(recruitStalled(fast, 0, 6 * H)).toBe(true);
    const slow = rec(4, 2); // one every 12 h: three gaps are 36 h, but a day is the most it waits
    expect(recruitStalled(slow, 0, 23 * H)).toBe(false);
    expect(recruitStalled(slow, 0, 24 * H)).toBe(true);
    // one paper trade and it keeps its place
    expect(recruitStalled(rec(48, 2, 1), 0, 48 * H)).toBe(false);
  });
});

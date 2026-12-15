// The HFT breeder's thread: rounds of strategies bred and put through the gauntlet on each coin's
// newest tape in turn, away from the desktop process. It reads the tape from disk (the desk writes
// it) and reports each round; the desk keeps the results.
import { freemem } from 'node:os';
import { parentPort } from 'node:worker_threads';
import { loadTape } from './sim.mjs';
import { breedRound, retest, stageRank } from './gauntlet.mjs';

const DAY = 86_400_000;
let cfg = null;
let states = {};
let running = false;
let stop = false;
let wake = null;
const sleep = (ms) =>
  new Promise((ok) => {
    const t = setTimeout(ok, ms);
    wake = () => {
      clearTimeout(t);
      ok();
    };
  });
const post = (m) => parentPort.postMessage(m);

async function loop() {
  if (running) return;
  running = true;
  stop = false;
  let k = 0;
  // coins in a row that were not ready (too little tape): the breeder rests only once none of them is
  let idle = 0;
  const retested = {};
  try {
    while (!stop) {
      const coins = cfg?.coins ?? [];
      if (!coins.length) {
        await sleep(30_000);
        continue;
      }
      const coin = coins[k++ % coins.length];
      // the computer is short of memory: the breeder waits (it is the one part that can)
      if (freemem() < (cfg.minFreeBytes ?? 200e6)) {
        post({ type: 'note', coin, note: `paused: ${Math.round(freemem() / 1e6)} MB free` });
        await sleep(60_000);
        continue;
      }
      const t0 = Date.now();
      let tape;
      try {
        tape = loadTape(cfg.dir, coin, { since: Date.now() - (cfg.breedDays ?? 2) * DAY, maxBytes: cfg.tapeBytes ?? Infinity });
      } catch (err) {
        post({ type: 'note', coin, note: `could not read the ${coin} tape (${err?.message ?? err})` });
        await sleep(30_000);
        continue;
      }
      const st = (states[coin] ??= { tried: 0, cands: [] });
      let res;
      try {
        res = breedRound(tape, st, { batch: cfg.batch ?? 24, costs: cfg.costs, pace: cfg.minPerDay, seed: (Date.now() ^ (k * 2654435761)) >>> 0 });
        // every half hour, the kept strategies re-tested on the newest tape: the market moves on
        if (res.ok && st.cands.length && Date.now() - (retested[coin] ?? 0) > 30 * 60_000) {
          retested[coin] = Date.now();
          const now = retest(tape, st.cands, { costs: cfg.costs, pace: cfg.minPerDay });
          for (const r of now) {
            const c = st.cands.find((x) => x.id === r.id);
            if (!c) continue;
            c.newest = { stage: r.stage, why: r.why, avgNet: r.oos.avgNet, perDay: r.oos.perDay, trades: r.oos.trades, at: Date.now() };
            c.stale = stageRank(r.stage) < stageRank('holdout');
          }
        }
      } catch (err) {
        post({ type: 'note', coin, note: `breeding on ${coin} stopped for a moment (${err?.message ?? err})` });
        res = { ok: false, why: String(err?.message ?? err) };
      }
      tape = null;
      const ms = Date.now() - t0;
      post({ type: 'round', coin, ok: res.ok, why: res.why ?? '', ms, state: st, hours: (res.cov?.covered ?? 0) / 3_600_000 });
      // the pace: gentle about 40 % of a core, balanced about 75 %, full all of one
      const rest = cfg.pace === 'full' ? 200 : cfg.pace === 'balanced' ? ms * 0.33 : ms * 1.5;
      idle = res.ok ? 0 : idle + 1;
      await sleep(res.ok ? Math.max(2000, rest) : idle >= coins.length ? 30_000 : 500);
    }
  } finally {
    running = false;
  }
}

parentPort.on('message', (m) => {
  if (m.type === 'start') {
    cfg = m.cfg;
    states = m.states ?? states;
    void loop();
  } else if (m.type === 'config') {
    cfg = { ...cfg, ...m.cfg };
    wake?.();
  } else if (m.type === 'stop') {
    stop = true;
    wake?.();
  }
});

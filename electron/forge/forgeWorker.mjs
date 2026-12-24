// The Forge breeder's thread: generations of bots bred on the basket's 1-minute history and put
// through the gauntlet, away from the desktop process. It reads the candles the desk writes, answers
// re-tune and re-test requests for the bots on paper, and reports its own memory so the governor
// can share the computer fairly.
import { freemem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { parentPort } from 'node:worker_threads';
import { loadBasket, fileSize } from './bars.mjs';
import { Breeder, learn, retune } from './breed.mjs';
import { judge, windows } from './gauntlet.mjs';
import { scanMany, cardOf } from './patterns.mjs';
import { runMany } from './backtest.mjs';
import { newsFromFile } from './news.mjs';
import { newFinal, finalStep } from './final.mjs';
import { examine } from './exam.mjs';

let cfg = null;
let states = {};
let running = false;
let stop = false;
let wake = null;
const queue = [];
/** final checks before live: one at a time, a small step between the desk's requests */
const finals = [];
const sleep = (ms) =>
  new Promise((ok) => {
    const t = setTimeout(ok, ms);
    wake = () => {
      clearTimeout(t);
      ok();
    };
  });
const post = (m) => parentPort.postMessage(m);
const heap = () => {
  const h = getHeapStatistics();
  return { used: h.used_heap_size, total: h.total_heap_size, limit: h.heap_size_limit };
};

// the basket's data, read again only when the files changed
const baskets = new Map();
function basket(style) {
  // the desk's economic calendar (re-read only when the file changed)
  newsFromFile(cfg?.calendar);
  const coins = cfg?.basket?.[style] ?? [];
  const sizes = coins.map((c) => fileSize(cfg.dir, c));
  const sig = coins.map((c, i) => `${c}:${sizes[i]}`).join('|');
  const had = baskets.get(style);
  // re-read at most every 30 minutes (the newest hour matters little to sixty days) — at once when a coin's history
  // grew by a tenth or more (the older days arriving behind the first ones) or a coin's first candles landed
  const grew = had && sizes.some((z, i) => z > (had.sizes?.[i] ?? 0) * 1.1 + 48 * 360);
  if (had && !grew && (had.sig === sig || Date.now() - had.at < 30 * 60_000) && had.coins.join() === coins.join()) return had;
  // the scalpers and the intraday bots trade the same basket by default: one copy of the candles for both
  const twin = [...baskets.entries()].find(([k, x]) => k !== style && x.sig === sig && x.coins.join() === coins.join());
  const datas = twin ? twin[1].datas : loadBasket(cfg.dir, coins, cfg.days ?? 60, cfg.minDays ?? 1);
  const b = { sig, sizes, at: Date.now(), coins, datas, breeder: null };
  // the breeder keeps its parents across a re-read
  if (had?.breeder) {
    had.breeder.setData(datas);
    b.breeder = had.breeder;
  }
  baskets.set(style, b);
  return b;
}

/** what paper taught, when the desk has sent something new */
function givePaper(br) {
  if (!cfg.paper || br.paperSeen === cfg.paper) return;
  br.paperSeen = cfg.paper;
  br.setPaper(cfg.paper);
}

function breederFor(style, b) {
  if (b.breeder) {
    b.breeder.costs = cfg.costs ?? b.breeder.costs;
    givePaper(b.breeder);
    return b.breeder;
  }
  const br = new Breeder({ datas: b.datas, style, costs: cfg.costs, seed: (Date.now() ^ 0x5bd1e995) >>> 0, perGen: cfg.perGen ?? 72 });
  // restore the islands from the desk's saved state
  const st = states[style];
  if (st?.islands)
    for (const [m, x] of Object.entries(st.islands)) {
      const I = br.islands.get(m);
      if (!I) continue;
      I.elite = (x.elite ?? []).filter((e) => e && e.g);
      I.tried = x.tried ?? 0;
      I.passed = x.passed ?? 0;
      I.best = Number.isFinite(x.best) ? x.best : -Infinity;
    }
  if (st) {
    br.gen = st.gen ?? 0;
    br.tested = st.tested ?? 0;
  }
  // the saved parents were scored on the candles of their day: they are scored again on today's
  for (const I of br.islands.values()) for (const e of I.elite) e.v = 0;
  givePaper(br);
  b.breeder = br;
  return br;
}

function saveState(style, br) {
  states[style] = {
    gen: br.gen,
    tested: br.tested,
    islands: Object.fromEntries([...br.islands.entries()].map(([m, x]) => [m, { elite: x.elite, tried: x.tried, passed: x.passed, best: Number.isFinite(x.best) ? x.best : null }])),
  };
  return states[style];
}

/** the desk's requests (re-tune a paper bot, re-test it on the newest data) come before breeding */
async function serveQueue() {
  while (queue.length && !stop) {
    const q = queue.shift();
    if (q.type === 'exam') {
      serveExam(q);
      await sleep(50);
      continue;
    }
    try {
      const b = basket(q.bot.style);
      const datas = q.bot.coins?.length ? new Map([...b.datas].filter(([c]) => q.bot.coins.includes(c))) : b.datas;
      if (!datas.size) throw new Error('no candles yet for its coins');
      if (q.type === 'retune') {
        const r = retune(datas, q.bot, { costs: cfg.costs, shouldStop: () => stop, onStep: (step) => post({ type: 'progress', reqId: q.reqId, id: q.bot.id, step }) });
        post({ type: 'retuned', reqId: q.reqId, id: q.bot.id, result: r });
      } else if (q.type === 'learn') {
        const r = learn(datas, q.bot, q.lesson, { costs: cfg.costs, shouldStop: () => stop });
        post({ type: 'learned', reqId: q.reqId, id: q.bot.id, lesson: q.lesson, result: r });
      } else if (q.type === 'retest') {
        const one = [{ id: 'x', model: q.bot.model, g: q.bot.g }];
        const res = runMany(datas, one, { costs: cfg.costs, shouldStop: () => stop });
        if (!res) continue;
        // the pattern's occurrences on the newest data: how often it repeats there and how it resolves
        const occ = scanMany(datas, one, { shouldStop: () => stop })?.get('x') ?? null;
        const w = windows(datas);
        const card = occ ? cardOf(datas, occ, q.bot.g, q.bot.model, q.bot.style ?? 'scalp', { costs: cfg.costs, t0: w.tFrom, t1: w.tSplit }) : null;
        const j = judge(datas, q.bot, { trades: res.get('x') }, { trials: q.trials ?? 200, costs: cfg.costs, shouldStop: () => stop, pattern: occ ? { occ, card } : null });
        post({ type: 'retested', reqId: q.reqId, id: q.bot.id, stage: j.stage, report: j.report, trades: res.get('x').slice(-200) });
      }
    } catch (err) {
      post({ type: 'reqFailed', reqId: q.reqId, id: q.bot?.id, why: String(err?.message ?? err) });
    }
    await sleep(50);
  }
}

/** a few bots on the six months before their fit; one coin's candles are in memory at a time */
function serveExam(q) {
  const ids = q.bots.map((b) => b.id);
  try {
    if (freemem() < (cfg.minFreeBytes ?? 200e6) + 150e6) return post({ type: 'examined', reqId: q.reqId, ids, results: [], why: 'memory' });
    newsFromFile(cfg?.calendar);
    const res = examine({ dir: cfg.dir, past: cfg.past, bots: q.bots, costs: cfg.costs, now: q.now, shouldStop: () => stop });
    post({ type: 'examined', reqId: q.reqId, ids, results: [...(res ?? [])].map(([id, r]) => ({ id, ...r })), why: res ? null : 'stopped' });
  } catch (err) {
    post({ type: 'examined', reqId: q.reqId, ids, results: [], why: String(err?.message ?? err) });
  }
}

/** one step of the first final check in line; the check's copies of the candles live only while it runs */
function finalChunk() {
  const q = finals[0];
  try {
    if (!q.st) {
      const b = basket(q.bot.style);
      const datas = q.bot.coins?.length ? new Map([...b.datas].filter(([c]) => q.bot.coins.includes(c))) : b.datas;
      if (!datas.size) throw new Error('no candles yet for its coins');
      q.st = newFinal(datas, q.bot, { costs: cfg.costs });
    }
    const p = finalStep(q.st, { shouldStop: () => stop });
    post({ type: 'finalProgress', reqId: q.reqId, id: q.bot.id, gKey: q.st.gKey, ...p });
    if (q.st.done) {
      finals.shift();
      post({ type: 'finalDone', reqId: q.reqId, id: q.bot.id, result: q.st.result });
    }
  } catch (err) {
    finals.shift();
    post({ type: 'finalDone', reqId: q.reqId, id: q.bot?.id, result: null, why: String(err?.message ?? err) });
  }
}

async function loop() {
  if (running) return;
  running = true;
  stop = false;
  let k = 0;
  try {
    while (!stop) {
      await serveQueue();
      if (stop) break;
      if (cfg.paused) {
        post({ type: 'heap', heap: heap(), note: cfg.pausedWhy || 'paused' });
        await sleep(15_000);
        continue;
      }
      if (freemem() < (cfg.minFreeBytes ?? 200e6)) {
        post({ type: 'note', note: `waiting: the computer has ${Math.round(freemem() / 1e6)} MB of memory free — breeding resumes when more is free`, heap: heap() });
        await sleep(30_000);
        continue;
      }
      // a final check before live comes before breeding: one step, then a rest in proportion (the pace)
      if (finals.length) {
        const t0 = Date.now();
        finalChunk();
        const ms = Date.now() - t0;
        const pace = cfg.pace ?? 'balanced';
        await sleep(Math.max(50, pace === 'full' ? ms * 0.1 : pace === 'balanced' ? ms * 0.5 : ms * 1.5));
        continue;
      }
      const styles = (cfg.styles ?? ['scalp', 'intraday']).filter((s) => cfg.basket?.[s]?.length);
      if (!styles.length) {
        await sleep(20_000);
        continue;
      }
      // scalpers first: two scalping generations for each intraday one
      const style = styles.length > 1 ? (k++ % 3 === 2 ? styles[1] : styles[0]) : styles[0];
      const t0 = Date.now();
      let b;
      try {
        b = basket(style);
      } catch (err) {
        post({ type: 'note', note: `could not read the candles (${err?.message ?? err})` });
        await sleep(30_000);
        continue;
      }
      if (b.datas.size < Math.min(2, b.coins.length)) {
        post({ type: 'note', note: `loading candles (${b.datas.size}/${b.coins.length} coins ready)`, heap: heap() });
        await sleep(2000);
        continue;
      }
      let res = null;
      try {
        const br = breederFor(style, b);
        res = br.step({ shouldStop: () => stop || queue.some((q) => q.type !== 'exam') });
        if (res) post({ type: 'gen', style, gen: res.gen, tested: res.tested, found: res.found, summary: br.summary(), state: saveState(style, br), ms: Date.now() - t0, coins: [...b.datas.keys()], heap: heap() });
      } catch (err) {
        post({ type: 'note', note: `a ${style} generation stopped (${err?.message ?? err})`, heap: heap() });
        await sleep(20_000);
        continue;
      }
      const ms = Date.now() - t0;
      // the pace: gentle about 40 % of a core, balanced about 75 %, full all of one
      const pace = cfg.pace ?? 'balanced';
      const rest = pace === 'full' ? 150 : pace === 'balanced' ? ms * 0.33 : ms * 1.5;
      await sleep(Math.max(500, rest));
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
  } else if (m.type === 'retune' || m.type === 'retest' || m.type === 'learn' || m.type === 'exam') {
    queue.push(m);
    wake?.();
  } else if (m.type === 'final') {
    // a newer request for the same bot replaces the one in line (its settings may have changed); a request the
    // desk needs now (you asked for live) goes next — behind the one running, so only one holds its copies
    const i = finals.findIndex((x) => x.bot.id === m.bot.id);
    if (i >= 0) {
      const same = JSON.stringify(finals[i].bot.g) === JSON.stringify(m.bot.g);
      if (same && (!m.first || i === 0 || finals[i].st)) return;
      if (!same || i > 0) finals.splice(i, 1);
    }
    if (m.first) finals.splice(finals[0]?.st ? 1 : 0, 0, m);
    else finals.push(m);
    wake?.();
  } else if (m.type === 'finalCancel') {
    const i = finals.findIndex((x) => x.bot.id === m.id);
    if (i >= 0) finals.splice(i, 1);
  } else if (m.type === 'heap?') {
    post({ type: 'heap', heap: heap() });
  } else if (m.type === 'stop') {
    stop = true;
    wake?.();
  }
});

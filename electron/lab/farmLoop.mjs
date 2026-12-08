// The edge finder's loop, in its own thread: breed, train, test, forward-test —
// one bot at a time, posting its state to the desktop process as it goes.
// Kept apart from the thread wiring (farmWorker.mjs) so tests can drive it.
import { Farm } from "../../src/lab/farm.ts";
import { setBeat } from "../../src/lab/beat.ts";
import { setCacheCap } from "../../src/lab/library.ts";

// the worked-out series the rules reuse are kept to about 320 MB (they grew without end and ran laptops short of memory)
setCacheCap(320e6);

/** candles as they arrive: packed (six numbers a candle, see packMarkets in lab.mjs) or as objects */
export const unpack = (p, w = 6) => {
  const bars = new Array(p.length / w);
  for (let i = 0, k = 0; i < bars.length; i++, k += w) {
    bars[i] = { time: p[k], open: p[k + 1], high: p[k + 2], low: p[k + 3], close: p[k + 4], volume: p[k + 5] };
    // 10-second order-flow candles carry their aggressive buy volume
    if (w >= 7) bars[i].buyVol = p[k + 6];
  }
  return bars;
};
export const toMarkets = (byTf) =>
  Object.fromEntries(
    Object.entries(byTf ?? {}).map(([tf, ms]) => [
      tf,
      ms.map((m) => ({
        coin: m.coin,
        tfH: m.tfH,
        bars: m.packed ? unpack(m.packed, m.w ?? 6) : m.bars,
        funding: m.funding ? Float64Array.from(m.funding) : null,
      })),
    ]),
  );

/**
 * @param post (msg) => void — posts to the desktop process
 * @param o {{ now?: () => number, sleep?: (ms: number) => Promise<void> }}
 */
export function createFarmRunner(post, o = {}) {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  /** (i) => a helper thread: { postMessage, on(ev, fn), terminate } (farmWorker.mjs starts real ones) */
  const makeHelper = o.makeHelper ?? null;
  let farm = null;
  /** the helper threads: { w, job (the id it is on, or 0) } */
  let helpers = [];
  /** something came back from a helper: the loop wakes at once */
  let wake = null;
  const woke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  /** copies of packed candles, one per helper, handed over (not copied again) */
  const copies = (packed) => {
    const transfer = [];
    const markets = Object.fromEntries(
      Object.entries(packed ?? {}).map(([tf, ms]) => [
        tf,
        ms.map((m) => {
          const c = { ...m };
          if (m.packed) {
            c.packed = m.packed.slice();
            transfer.push(c.packed.buffer);
          }
          if (m.funding) {
            c.funding = Float64Array.from(m.funding);
            transfer.push(c.funding.buffer);
          }
          return c;
        }),
      ]),
    );
    return { markets, transfer };
  };
  const startHelpers = (n, msg) => {
    if (!makeHelper || !(n > 0)) return;
    for (let i = 0; i < n; i++) {
      let w;
      try {
        w = makeHelper(i);
      } catch (err) {
        note = `helper thread could not start (${String(err?.message ?? err).slice(0, 80)}) — carrying on with ${1 + helpers.length}`;
        break;
      }
      const h = { w, job: 0 };
      helpers.push(h);
      w.on("message", (m) => {
        if (m?.type !== "done" || !farm) return;
        const id = h.job;
        h.job = 0;
        if (id && id === m.id) farm.finishJob(id, m.res);
        woke();
      });
      const gone = (why) => {
        if (!helpers.includes(h)) return;
        helpers = helpers.filter((x) => x !== h);
        if (farm) {
          if (h.job) farm.dropJob(h.job);
          farm.helpers = helpers.length;
        }
        h.job = 0;
        if (running) note = `a helper thread stopped (${String(why).slice(0, 80)}) — breeding carries on with ${1 + helpers.length} thread${helpers.length ? "s" : ""}`;
        woke();
      };
      w.on("error", (err) => gone(err?.message ?? err));
      w.on("exit", (code) => gone(`code ${code}`));
      const c = copies(msg.markets);
      w.postMessage({ type: "init", cfg: msg.cfg, costs: msg.costs ?? null, markets: c.markets }, c.transfer);
    }
    farm.helpers = helpers.length;
  };
  const stopHelpers = () => {
    const hs = helpers;
    helpers = [];
    for (const h of hs) {
      if (h.job && farm) farm.dropJob(h.job);
      try {
        void h.w.terminate();
      } catch {
        /* gone already */
      }
    }
    if (farm) farm.helpers = 0;
  };
  /** every idle helper is given the next piece of work; false: none had anything to do */
  const dispatch = () => {
    let gave = false;
    for (const h of helpers) {
      if (h.job) continue;
      const job = farm.takeJob();
      if (!job) break;
      h.job = job.id;
      h.w.postMessage({ type: "job", job });
      gave = true;
    }
    return gave;
  };
  let running = false;
  let deployed = [];
  let note = "";
  let looping = null;
  // the heartbeat the desktop process watches (a counter in memory both threads share)
  let beats = null;
  const beat = () => {
    if (beats) Atomics.add(beats, 0, 1);
  };
  const state = () => farm?.state(running, note, "");
  // what was last sent, field by field: only the fields that changed go over, so the desktop
  // process and the screen do not handle (and redraw) the same lists every second and a half
  let sent = new Map();
  const changed = (st, full) => {
    if (full) sent = new Map();
    const out = {};
    for (const [k, v] of Object.entries(st)) {
      const j = JSON.stringify(v ?? null);
      if (full || sent.get(k) !== j) {
        sent.set(k, j);
        out[k] = v;
      }
    }
    return out;
  };
  const send = (full = false) => farm && post({ type: "state", full, state: changed(state(), full) });
  // the save is turned into text here, in this thread, not in the desktop process
  const save = () =>
    farm && post({ type: "save", saveText: JSON.stringify(farm.save()), full: false, state: changed(state(), false) });

  async function loop() {
    let lastPost = 0;
    let lastSave = now();
    while (running) {
      const t0 = performance.now();
      beat();
      try {
        // fresh candles arrived: the survivors' fresh-data records are read again first, a slice at a time
        // (the thread keeps answering; breeding carries on once they are all up to date)
        // (breeding carries on beside it: a slice of re-reading, then a bot)
        const left = farm.forwardPending();
        if (left) {
          farm.forwardSome(250);
          note = farm.forwardPending() ? `Checking ${left} strateg${left === 1 ? "y" : "ies"} against the newest candles…` : "";
        } else if (farm.confirmPending()) {
          // proven strategies re-tested on coins they never saw, a slice at a time
          farm.confirmSome(200);
        } else if (farm.stopsPending()) {
          // strategies found before their stop distances were kept: read again, a few at a time (how they fit your account)
          farm.stopsSome(150);
        } else {
          // strategies found before their per-coin and regime records were kept: worked out again, a few at a time
          farm.enrichSome(150);
        }
        // helper threads do the training and the gauntlets; alone, this thread does them itself
        if (helpers.length) dispatch();
        else farm.step();
      } catch (err) {
        note = `a bot could not be tested: ${String(err?.message ?? err).slice(0, 120)}`;
      }
      const dt = performance.now() - t0;
      if (now() - lastPost > 1500) {
        lastPost = now();
        send();
      }
      if (now() - lastSave > 60_000) {
        lastSave = now();
        save();
      }
      if (helpers.length) {
        // with helpers: wait for one to answer (or a moment, for the housekeeping above)
        await Promise.race([new Promise((r) => (wake = r)), sleep(farm.forwardPending() || farm.confirmPending() ? 0 : 250)]);
        wake = null;
      } else
        // gentle: rest as long as the work took (about half of one core); balanced and full: just let messages in
        await sleep(farm.cfg.pace === "gentle" ? Math.max(5, Math.min(2000, dt)) : 0);
    }
  }

  return {
    async onMessage(msg) {
      if (msg.type === "start") {
        // the costs to test with: measured on your live trades once there are enough of them
        if (msg.beat) {
          beats = new Int32Array(msg.beat);
          setBeat(beat);
        }
        beat();
        const saved = msg.saveText ? JSON.parse(msg.saveText) : (msg.save ?? null);
        farm = new Farm(msg.cfg, { save: saved, now, ...(msg.costs ? { costs: msg.costs } : {}) });
        farm.setMarkets(toMarkets(msg.markets), { defer: true });
        farm.setConfirm(toMarkets(msg.confirm));
        deployed = msg.deployed ?? [];
        farm.checkFleet(deployed);
        farm.setBench(msg.bench ?? []);
        note = "";
        running = true;
        // balanced and full: helper threads (as many as the desktop process judged the computer has room for)
        if (farm.cfg.pace !== "gentle") startHelpers(Math.max(0, Math.min(16, Number(msg.helpers) || 0)), msg);
        send(true);
        looping = loop();
      } else if (msg.type === "markets" && farm) {
        // fresher candles: the survivors' and the fleet's forward tests move on (read again a slice at a time)
        beat();
        // the helpers get them too; work they did on the old candles is done again on the new
        for (const h of helpers) {
          const c = copies(msg.markets);
          h.w.postMessage({ type: "markets", markets: c.markets }, c.transfer);
        }
        farm.setMarkets(toMarkets(msg.markets), { defer: true });
        if (msg.confirm) farm.setConfirm(toMarkets(msg.confirm));
        farm.checkFleet(deployed);
        send();
        save();
      } else if (msg.type === "account" && farm) {
        // the account the strategies are judged for: the lists and offers follow at once (nothing is re-tested)
        farm.cfg.accountUsd = msg.usd;
        farm.cfg.accountZar = msg.zar ?? null;
        farm.reboard();
        send();
        save();
      } else if (msg.type === "pin" && farm) {
        farm.pin(msg.id, msg.on);
        send();
        save();
      } else if (msg.type === "shadow" && farm) {
        // the swarm's live paper records of the army's recruits: a second route to proven (or to faded)
        if (farm.setShadow(msg.records ?? {})) save();
        send();
      } else if (msg.type === "bench" && farm) {
        // the army's benched members: the army is picked again without them
        if (farm.setBench(msg.names ?? [])) send();
      } else if (msg.type === "fleet" && farm) {
        deployed = msg.deployed ?? [];
        farm.checkFleet(deployed);
        send();
      } else if (msg.type === "stop") {
        running = false;
        woke();
        await looping;
        stopHelpers();
        if (farm) post({ type: "save", saveText: JSON.stringify(farm.save()), full: true, state: changed(state(), true) });
        post({ type: "stopped" });
      }
    },
    /** for tests */
    get farm() {
      return farm;
    },
    get helpers() {
      return helpers.length;
    },
  };
}

/**
 * A helper thread's side (farmHelper.mjs): the same candles and costs as the edge finder's own
 * thread, and the same training and gauntlet — so its answer is exactly the one the edge finder
 * would have got itself. It keeps nothing between jobs except the candles.
 */
export function createFarmHelper(post) {
  let farm = null;
  return {
    onMessage(msg) {
      if (msg.type === "init") {
        farm = new Farm(msg.cfg, { now: Date.now, ...(msg.costs ? { costs: msg.costs } : {}) });
        farm.setMarkets(toMarkets(msg.markets));
      } else if (msg.type === "markets" && farm) farm.setMarkets(toMarkets(msg.markets));
      else if (msg.type === "job" && farm) post({ type: "done", id: msg.job.id, res: farm.doJob(msg.job) });
    },
  };
}

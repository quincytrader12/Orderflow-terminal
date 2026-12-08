// A helper thread for the edge finder (farmLoop.mjs, createFarmHelper): it trains bots and puts
// them through the gauntlet on its own copy of the candles, so the edge finder can use more than
// one processor core. The edge finder's own thread keeps the books — the populations, the funnel,
// the survivors and the significance test — and records each answer as if it had done the work.
import { parentPort } from "node:worker_threads";
import { createFarmHelper } from "./farmLoop.mjs";
import { setCacheCap } from "../../src/lab/library.ts";

// a helper keeps a smaller store of worked-out series than the edge finder's own thread
setCacheCap(200e6);
const helper = createFarmHelper((msg) => parentPort.postMessage(msg));
parentPort.on("message", (msg) => {
  try {
    helper.onMessage(msg);
  } catch (err) {
    // a job that could not be done is answered as failed, never left hanging
    if (msg?.type === "job") parentPort.postMessage({ type: "done", id: msg.job.id, res: msg.job.kind === "train" ? { kind: "train", r: { fit: -Infinity, is: null } } : { kind: "gauntlet", res: { ok: false, at: "holdout", why: `could not be tested (${String(err?.message ?? err).slice(0, 80)})` } } });
  }
});

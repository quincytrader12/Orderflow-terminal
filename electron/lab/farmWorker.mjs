// The edge finder's thread (see farmLoop.mjs): it runs for as long as the farm
// does, away from the desktop process's event loop and from the windows. At the
// balanced and full paces it starts helper threads (farmHelper.mjs) beside it.
import { parentPort, Worker } from "node:worker_threads";
import { createFarmRunner } from "./farmLoop.mjs";

const helperPath = new URL("./farmHelper.mjs", import.meta.url);
const runner = createFarmRunner((msg) => parentPort.postMessage(msg), {
  makeHelper: () => new Worker(helperPath, { resourceLimits: { maxOldGenerationSizeMb: 1536 } }),
});
parentPort.on("message", (msg) => {
  runner
    .onMessage(msg)
    .catch((err) =>
      parentPort.postMessage({
        type: "error",
        error: String(err?.message ?? err),
      }),
    );
});

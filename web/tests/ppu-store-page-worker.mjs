import { parentPort, workerData } from "node:worker_threads";

// Clear the write slot after the first store, then map a different
// physical page after the helper has handled the second store.
const { phase, memory, offset, second } = workerData;
const slot = new BigUint64Array(memory.buffer, offset, 1);
parentPort.postMessage("ready");
for (const [expected, page] of [[0, 0n], [2, BigInt(second)]]) {
  if (Atomics.wait(phase, 0, expected, 5000) === "timed-out") throw new Error("PPU store did not arrive");
  Atomics.store(slot, 0, page);
  Atomics.store(phase, 0, expected + 2);
  Atomics.notify(phase, 0);
}

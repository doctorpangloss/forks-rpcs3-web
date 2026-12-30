import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

// Exercise the production pool hook without loading Emscripten's generated glue.
const pre = readFileSync(new URL("../host/rpcs3_web_pre.js", import.meta.url), "utf8");
const start = pre.indexOf('Module["rpcs3PinWorkerPools"] =');
const end = pre.indexOf('if (typeof self !== "undefined"', start);
assert.ok(start > 0 && end > start);
const install = new Function("Module", "PThread", "navigator", pre.slice(start, end));

class Worker extends EventTarget {
  postMessage() {}
  terminate() { this.terminated = true; }
}

function fixture(size, { paged = true, safari = true } = {}) {
  const flags = new Uint32Array(new SharedArrayBuffer(16));
  const notices = [];
  const module = {
    HEAPU8: new Uint8Array(flags.buffer),
    printErr: message => notices.push(message),
    _rpcs3_web_is_paged_memory: () => +paged,
  };
  const pool = {
    unusedWorkers: Array.from({ length: size }, () => new Worker()),
    runningWorkers: [],
    getNewWorker() {
      if (this.failAllocation) throw new Error("no workers");
      return this.unusedWorkers.pop() ?? new Worker();
    },
    returnWorkerToPool(w) {
      this.runningWorkers.splice(this.runningWorkers.indexOf(w), 1);
      this.unusedWorkers.push(w);
    },
  };
  install(module, pool, { userAgent: safari ? "Mobile Safari" : "Chrome Safari" });
  module.rpcs3PinWorkerPools(4);
  const take = slot => {
    if (slot) Atomics.add(flags, slot, 1);
    const w = pool.getNewWorker();
    pool.runningWorkers.push(w);
    return w;
  };
  return { pool, module, notices, take };
}

test("a helper can exit without discarding the paged Safari warm pool", () => {
  const { pool, module, take, notices } = fixture(10);
  const first = take();
  pool.returnWorkerToPool(first);
  assert.equal(pool.unusedWorkers.length, 10);
  assert.equal(take(), first);
  first.dispatchEvent(new Event("error"));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /general error/);
  assert.deepEqual(module.rpcs3WorkerStats, { checkouts: 2, reused: 1, retired: 0, failures: 1 });
  const burst = Array.from({ length: 16 }, () => take());
  for (const worker of burst) pool.returnWorkerToPool(worker);
  assert.equal(pool.unusedWorkers.length, 9);
  assert.equal(module.rpcs3WorkerStats.retired, 7);
});

test("when saturated, a PPU never borrows an idle GPU or SPU worker", () => {
  const { pool, module, take } = fixture(2);
  const [spu, gpu] = pool.unusedWorkers;
  spu.__rpcs3Role = "spu";
  gpu.__rpcs3GpuDevice = true;
  module.__rpcs3GpuWorker = gpu;
  pool.__rpcs3RoleScoped = true;
  const sent = [];
  pool.__rpcs3AotSenders = { rpcs3PpuAot: worker => sent.push(worker) };
  const ppu = take(2);
  assert.equal(ppu.__rpcs3Role, "ppu");
  assert.deepEqual(sent, [ppu]);
  assert.deepEqual(pool.unusedWorkers, [spu, gpu]);
  assert.equal(take(1), gpu);
  assert.equal(take(3), spu);
  pool.returnWorkerToPool(ppu);
  assert.equal(take(2), ppu);
  assert.equal(sent.length, 1);
});

test("the GPU stays pinned across cleanup, including an exception during allocation", () => {
  const { pool, module, take } = fixture(1, { paged: false });
  const [gpu] = pool.unusedWorkers;
  gpu.__rpcs3GpuDevice = true;
  module.__rpcs3GpuWorker = gpu;
  const service = take();
  assert.notEqual(service, gpu);
  pool.returnWorkerToPool(service);
  assert.equal(service.terminated, true);
  assert.equal(gpu.terminated, undefined);
  pool.__rpcs3RoleScoped = true;
  pool.failAllocation = true;
  assert.throws(() => take(3), /no workers/);
  assert.deepEqual(pool.unusedWorkers, [gpu]);
  assert.equal(take(1), gpu);
});

test("the desktop pool retains burst workers", () => {
  const { pool, take } = fixture(1, { safari: false });
  const burst = Array.from({ length: 12 }, () => take());
  for (const w of burst) pool.returnWorkerToPool(w);
  assert.equal(pool.unusedWorkers.length, 12);
});

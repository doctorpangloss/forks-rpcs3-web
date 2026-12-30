import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker, workerData } from "node:worker_threads";

const root = fileURLToPath(new URL("../../", import.meta.url));
const memory64 = Number(process.versions.node.split(".")[0]) >= 24;
const ptr = memory64 ? BigInt : Number;
const lsSize = 0x40000;

function exercise({ module, memory, base, seed }) {
  const { apply } = new WebAssembly.Instance(module, { env: { memory } }).exports;
  const ls = new Uint8Array(memory.buffer, base, lsSize);
  const expected = new Uint8Array(lsSize);
  for (let i = 0; i < lsSize; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    expected[i] = seed >>> 24;
  }
  ls.set(expected);
  for (const [count, scale, floor] of [[1, 0, 0], [63, 1, 255], [64, 89, 10], [65, 300, 1],
    [127, 65535, 0], [128, 1, 256], [720, 120, 22], [1280, 256, 0], [16384, 89, 10]]) {
    const length = Math.ceil(count / 64) * 256;
    const address = lsSize - length;
    for (let i = address; i < lsSize; i += 4) {
      const maxRgb = Math.max(...expected.subarray(i + 1, i + 4));
      expected[i] = Math.max((maxRgb * scale & 0xffff) >>> 8, floor & 255);
    }
    assert.equal(apply(ptr(base), address, count, scale, floor), length);
    assert.deepEqual(ls, expected);
  }
  for (const [address, count] of [[0, 0], [0, 16385], [1, 64], [lsSize - 16, 64], [0xfffffff0, 1], [0, -1]]) {
    assert.equal(apply(ptr(base), address, count, 89, 10), 0);
    assert.deepEqual(ls, expected);
  }
}

if (!isMainThread && workerData?.thresholdTile) {
  exercise(workerData);
} else {
  test("the SDK threshold SIMD leaf respects rounded tile bounds and independent SPU stores", async t => {
    const dir = mkdtempSync(join(tmpdir(), "rpcs3-threshold-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const output = join(dir, "threshold.wasm");
    execFileSync(process.env.RPCS3_CLANGXX || "clang++-22", [
      "--target=" + (memory64 ? "wasm64" : "wasm32") + "-unknown-unknown", "-msimd128",
      "-matomics", "-mbulk-memory", "-O3", "-ffreestanding", "-nostdlib", "-std=c++20",
      "-Wl,--no-entry,--export=apply,--shared-memory,--import-memory,--initial-memory=1048576,--max-memory=1048576",
      "-I", root, join(root, "web/tests/spu-mlaa-threshold.cpp"), "-o", output,
    ]);
    const module = new WebAssembly.Module(readFileSync(output));
    const memory = new WebAssembly.Memory({ address: memory64 ? "i64" : "i32", shared: true,
      initial: ptr(16), maximum: ptr(16) });
    await Promise.all([0, 1, 2].map(index => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: {
        thresholdTile: true, module, memory, base: 0x20000 + index * lsSize, seed: 1 + index,
      } });
      worker.on("error", reject);
      worker.on("exit", code => code === 0 ? resolve() : reject(new Error("threshold worker failed")));
    })));
    const { apply } = new WebAssembly.Instance(module, { env: { memory } }).exports;
    const base = 0x20000;
    const ls = new Uint8Array(memory.buffer, base, lsSize);
    for (const path of process.env.RPCS3_TEST_MLAA_THRESHOLD_CALLS?.split(delimiter) ?? []) {
      const image = readFileSync(path), registers = readFileSync(path + ".gpr");
      assert.equal(image.length, 2 * lsSize);
      assert.equal(registers.length, 4096);
      const lane = reg => registers.readUInt32LE(16 * reg + 12);
      ls.set(image.subarray(0, lsSize));
      const length = apply(ptr(base), lane(3), lane(4), lane(5), lane(6));
      assert.ok(length);
      assert.deepEqual(ls, new Uint8Array(image.subarray(lsSize)));
      for (let i = 0; i < 4; i++) {
        const at = 48 + i * 4;
        assert.equal(registers.readUInt32LE(2048 + at), (registers.readUInt32LE(at) + length) >>> 0);
      }
      t.diagnostic(`Verified all ${lsSize} LS bytes and r3 for ${lane(4)} guest pixels`);
    }
  });
}

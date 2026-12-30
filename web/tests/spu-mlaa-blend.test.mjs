import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { SPU_RECIPROCAL_WGSL } from "../public/rpcs3-spu-wgsl.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const memory64 = Number(process.versions.node.split(".")[0]) >= 24;
const ptr = memory64 ? BigInt : Number;
const lsSize = 0x40000, descriptor = 0x368c0, rowA = 0x18880, rowB = 0x21480;
const lut = 0x10000;
const fractions = [...SPU_RECIPROCAL_WGSL.split(");")[0].matchAll(/0x([a-f0-9]+)u/ig)]
  .map(match => parseInt(match[1], 16));

function exercise({ module, memory, base, index }) {
  const { apply } = new WebAssembly.Instance(module, { env: { memory } }).exports;
  const ls = new Uint8Array(memory.buffer, base, lsSize);
  const view = new DataView(memory.buffer, base, lsSize);
  const invoke = (count, address = descriptor, masks = 0xb4c0) => apply(ptr(base), address, count, masks, ptr(lut));
  for (let i = 0; i < ls.length; i++) ls[i] = (i + index * 17) & 255;
  const record = (slot, left, right, a, b, wa = 32768, wb = 32768) => {
    const off = descriptor - 32 * slot;
    view.setUint16(off, left * 4);
    view.setUint16(off + 2, right * 4);
    view.setUint16(off + 4, wa);
    view.setUint16(off + 6, wb);
    view.setUint32(off + 8, a);
    view.setUint32(off + 12, b);
  };
  record(0, 0, 1279, rowA, rowB);
  for (const [left, right, a, b] of [[2, 1, rowA, rowB], [2, 1280, rowA, rowB], [1, 2, rowA, rowA],
    [1, 2, rowA + 1, rowB], [1, 2, rowA, 0xfffffff0], [1, 2, rowA, rowA + 5120], [0.25, 2, rowA, rowB]]) {
    record(1, left, right, a, b);
    const before = ls.slice();
    assert.equal(invoke(2), 0);
    assert.deepEqual(ls, before);
  }
  for (const args of [[0], [1281], [1, descriptor - 16], [1, descriptor, 0]]) assert.equal(invoke(...args), 0);
  // The second span reads the first span's updates, with reversed rows.
  record(0, 1, 1, rowA, rowB);
  record(1, 1, 1, rowB, rowA);
  record(2, 1279, 1279, rowA, rowB, 0, 0);
  ls.set([31, 0, 255, 0], rowA + 4);
  ls.set([79, 255, 0, 255], rowB + 4);
  const expected = ls.slice();
  assert.equal(invoke(3), 3);
  // A one-pixel span at an odd midpoint retains 225/256. Each pass
  // truncates separately, so the first pass produces 30 and 224.
  const retain = (x, y) => (225 * x + 31 * y) >> 8;
  const dark = retain(0, 255), light = retain(255, 0);
  const lo = retain(dark, light), hi = retain(light, dark);
  expected.set([31, lo, hi, lo], rowA + 4);
  expected.set([79, hi, lo, hi], rowB + 4);
  assert.deepEqual(ls, expected);
  // A boundary where the legacy Wasm division lowering places 0x10000
  // in the middle lane. MPYA sees 256 after ROTMI, giving keep = 257.
  record(0, 137, 139, rowA, rowB, 32788, 32768);
  ls.set([128, 4, 3, 3], rowA + 138 * 4);
  ls.set([4, 44, 17, 12], rowB + 138 * 4);
  assert.equal(apply(ptr(base), descriptor, 1, 0xb4c0, ptr(0)), 1);
  assert.deepEqual([...ls.subarray(rowA + 552, rowA + 556)], [128, 3, 2, 2]);
  assert.deepEqual([...ls.subarray(rowB + 552, rowB + 556)], [4, 44, 17, 12]);
}

if (!isMainThread && workerData?.blendRows) {
  exercise(workerData);
} else {
  test("primary blending is ordered, isolated and leaves rejected lists untouched", async t => {
    const dir = mkdtempSync(join(tmpdir(), "rpcs3-blend-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const output = join(dir, "blend.wasm");
    execFileSync(process.env.RPCS3_CLANGXX || "clang++-22", [
      "--target=" + (memory64 ? "wasm64" : "wasm32") + "-unknown-unknown", "-msimd128",
      "-matomics", "-mbulk-memory", "-O3", "-ffreestanding", "-nostdlib", "-std=c++20",
      "-Wl,--no-entry,--export=apply,--shared-memory,--import-memory,--initial-memory=1048576,--max-memory=1048576",
      "-I", root, join(root, "web/tests/spu-mlaa-blend.cpp"), "-o", output,
    ]);
    const module = new WebAssembly.Module(readFileSync(output));
    const memory = new WebAssembly.Memory({ address: memory64 ? "i64" : "i32", shared: true,
      initial: ptr(16), maximum: ptr(16) });
    assert.equal(fractions.length, 32);
    new Uint32Array(memory.buffer, lut, 32).set(fractions);
    await Promise.all([0, 1, 2].map(index => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: {
        blendRows: true, module, memory, base: 0x20000 + index * lsSize, index,
      } });
      worker.on("error", reject);
      worker.on("exit", code => code === 0 ? resolve() : reject(new Error("primary blend worker failed")));
    })));
    const { apply } = new WebAssembly.Instance(module, { env: { memory } }).exports;
    const base = 0x20000;
    const ls = new Uint8Array(memory.buffer, base, lsSize);
    const paths = [
      ...(process.env.RPCS3_TEST_MLAA_BLEND_CALLS?.split(delimiter) ?? []).map(path => [path, lut]),
      ...(process.env.RPCS3_TEST_MLAA_DIV_BLEND_CALLS?.split(delimiter) ?? []).map(path => [path, 0]),
    ];
    for (const [path, table] of paths) {
      const image = readFileSync(path), registers = readFileSync(path + ".gpr");
      assert.equal(image.length, 2 * lsSize);
      assert.equal(registers.length, 4096);
      const lane = reg => registers.readUInt32LE(16 * reg + 12);
      ls.set(image.subarray(0, lsSize));
      const count = apply(ptr(base), lane(3), lane(4), lane(5), ptr(table));
      assert.equal(count, lane(4));
      const expected = image.subarray(lsSize);
      const first = ls.findIndex((value, offset) => value !== expected[offset]);
      if (first >= 0) {
        const pixel = first & ~3;
        const spans = [];
        for (let i = 0; i < count; i++) {
          const p = lane(3) - 32 * i;
          const [left, right, wa, wb] = [0, 2, 4, 6].map(o => image.readUInt16BE(p + o));
          const [a, b] = [8, 12].map(o => image.readUInt32BE(p + o));
          for (const row of [a, b]) {
            const offset = pixel - row;
            if (offset < left - 16 || offset > right + 16) continue;
            const rgba = addr => image.subarray(addr, addr + 4).toString("hex");
            spans.push({ i, x: offset / 4, left: left / 4, right: right / 4, wa, wb, side: row === a ? "a" : "b",
              before: [rgba(a + offset), rgba(b + offset)], after: [rgba(lsSize + a + offset), rgba(lsSize + b + offset)] });
          }
        }
        t.diagnostic(JSON.stringify({ count, first, actual: Buffer.from(ls.subarray(pixel, pixel + 4)).toString("hex"),
          expected: expected.subarray(pixel, pixel + 4).toString("hex"), spans: spans.slice(0, 6) }));
      }
      assert.equal(first, -1, "every byte of the guest local store must match");
      for (const [reg, amount] of [[3, 32 * count], [4, count], [5, 0]]) {
        for (let i = 0; i < 4; i++) {
          const at = reg * 16 + i * 4;
          assert.equal(registers.readUInt32LE(2048 + at), (registers.readUInt32LE(at) - amount) >>> 0);
        }
      }
      t.diagnostic(`Verified all ${lsSize} LS bytes and r3 through r5 for ${count} spans`);
    }
  });
}

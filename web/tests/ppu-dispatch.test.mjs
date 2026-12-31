import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { aotMemory } from "../public/rpcs3-aot-workers.mjs";

for (const source of ["ppu-dispatch.cpp", "ppu-direct-profile.cpp", "ppu-store-history.cpp", "ppu-reservation-store.cpp"]) test(`${source} boundaries and concurrent publication`, () => {
  const dir = mkdtempSync(join(tmpdir(), "rpcs3-dispatch-"));
  try {
    const binary = join(dir, "test");
    execFileSync(process.env.CXX ?? "c++", ["-std=c++20", "-pthread", "-O2",
      fileURLToPath(new URL(source, import.meta.url)), "-o", binary]);
    execFileSync(binary);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wasm64 AOT addresses keep the high word, including malloc and free arguments", () => {
  const { pointer, allocate } = aotMemory({
    _rpcs3_web_is_memory64: () => 1,
    _malloc(bytes) { assert.equal(bytes, 64n); return 0x1_0000_0040n; },
  }, "SPU");
  assert.equal(pointer(allocate(64)), 0x1_0000_0040n);
  assert.equal(aotMemory({ _malloc: () => -32 }, "PPU").allocate(32), 0xffff_ffe0);
  assert.throws(() => aotMemory({ _malloc: () => 0 }, "SPU").allocate(64), /Cannot allocate/);
});

const pre = readFileSync(new URL("../host/rpcs3_web_pre.js", import.meta.url), "utf8");
const makeWorker = new Function("wasmExports", "wasmMemory", "self", "rpcs3InstantiatePpuSide", "console",
  pre.slice(pre.indexOf("function rpcs3TableLen"), pre.indexOf("function rpcs3ReserveAotTable")) +
  pre.slice(pre.indexOf("function rpcs3ReserveHotRegion"), pre.indexOf('Module["rpcs3PpuHotStats"]')) +
  "\nreturn { ensure: rpcs3PpuHotEnsureImpl, sync: rpcs3PpuHotSyncImpl };");

for (const wide of [false, true]) test(`worker fills only its own prefix and handles a late shard before sync (memory${wide ? 64 : 32})`, () => {
  const ptr = wide ? BigInt : Number;
  const memory = { buffer: new ArrayBuffer(1024) };
  const bases = [8, 14];
  const stub = () => {};
  function worker() {
    const slots = Array(5).fill(null);
    const table = {
      get length() { return ptr(slots.length); },
      grow(n, value = null) { assert.equal(n, ptr(n)); slots.push(...Array(Number(n)).fill(value)); },
      get(i) { assert.equal(i, ptr(i)); assert.ok(i < slots.length); return slots[i]; },
      set(i, value) { assert.equal(i, ptr(i)); assert.ok(i < slots.length); slots[i] = value; },
    };
    const placed = [];
    const info = (i, address) => {
      assert.equal(address, ptr(64));
      new BigUint64Array(memory.buffer, 64, 8).set([0, 0, 1, bases[i], 2, 0, 0, i].map(BigInt));
    };
    const functions = makeWorker({
      __indirect_function_table: table,
      rpcs3_web_hot_table_base: () => 8, rpcs3_web_hot_table_direct_limit: () => 11,
      rpcs3_web_ppu_direct_unplaced: stub, rpcs3_web_is_memory64: () => wide,
      malloc(n) { assert.equal(n, ptr(64)); return ptr(64); },
      rpcs3_web_ppu_hot_count: () => bases.length, rpcs3_web_ppu_hot_info: info,
      rpcs3_web_ppu_hot_find_entry(target, address) {
        const id = bases.findIndex(base => target >= base && target < base + 2);
        if (id < 0) return 0;
        info(id, address);
        return 1;
      },
    }, memory, { __rpcs3SharedHotModules: new Map([[0, {}], [1, {}]]) }, (_, base) => {
      placed.push(base);
      table.set(ptr(base), () => base);
      if (base === 8) table.set(ptr(base + 1), () => base + 1);
    }, { log() {}, error() {} });
    return { ...functions, placed, slots };
  }
  const a = worker(), b = worker();
  assert.equal(a.ensure(27, 0), 0);
  assert.equal(a.slots.length, 11);
  assert.equal(a.slots[8], stub);
  assert.equal(a.ensure(14, ptr(16)), 1);
  assert.deepEqual([...new Uint32Array(memory.buffer, 16, 2)], [14, 16]);
  assert.equal(a.slots.length, 16);
  assert.equal(a.slots[12], null);
  assert.equal(b.slots.length, 5);
  assert.equal(a.sync(), 15);
  assert.deepEqual(a.placed, [14, 8]);
  assert.equal(a.ensure(9, ptr(16)), 1);
  assert.equal(a.slots[9](), 9);
  assert.equal(b.ensure(8, 0), 1);
  assert.equal(b.slots.length, 11);
  assert.equal(a.ensure(15, 0), 0);
});

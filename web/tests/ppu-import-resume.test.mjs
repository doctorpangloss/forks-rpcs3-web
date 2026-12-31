import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ensureWasmRegionTool } from "../scripts/wasm-region-tool.mjs";

test("fixed PPU tail imports must dereference their declared slot, including negative displacements", t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "rpcs3-ppu-slots-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "slots");
  execFileSync("c++", ["-std=c++20", "-I", root, join(root, "web/tests/ppu-import-slot.cpp"), "-o", output]);
  execFileSync(output);
});

// Model a non-leaf PPU routine. The stack pointer changes before the
// import. Both the return block and an interrupted dispatcher must see
// the new pointer, and the caller's TOC must be saved just once.
const caller = `target triple = "wasm64-unknown-unknown"
%context_t = type { ${Array(167).fill("i64").join(", ")} }
declare void @__0x4000(ptr, ptr, i64, ptr, i64, i64, i64)
define void @__0x1000(ptr %0, ptr %1, i64 %2, ptr %3, i64 %4, i64 %5, i64 %6) {
entry:
  %cia = getelementptr %context_t, ptr %1, i32 0, i32 166
  %r1 = getelementptr %context_t, ptr %1, i32 0, i32 4
  %pc = load i32, ptr %cia
  %resume = icmp eq i32 %pc, 4252
  br i1 %resume, label %__bb_0x109c, label %body
body:
  %lr = getelementptr %context_t, ptr %1, i32 0, i32 163
  store i64 4252, ptr %lr
  %stack = sub i64 %5, 144
  musttail call void @__0x4000(ptr %0, ptr %1, i64 %2, ptr %3, i64 %4, i64 %stack, i64 %6)
  ret void
__bb_0x109c:
  %live = load i64, ptr %r1
  %restored = add i64 %live, 144
  store i64 %restored, ptr %r1
  store i32 4256, ptr %cia
  ret void
}`;

function exercise(code) {
  const results = [];
  for (const mode of ["normal", "suspended", "transfer", "other"]) {
    const writes = [];
    let data, imports = 0;
    const ctx = 4096, field = n => ctx + 8 * n;
    const w = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(code)), { env: {
      rpcs3_web_vm_write64_raw(ea, toc) { writes.push([ea >>> 0, BigInt.asUintN(64, toc).toString(16)]); },
      __hle_call_fnid(thread, slot, fnid, continuation) {
        if (thread !== BigInt(ctx) || (slot >>> 0) !== 0x80006010 || fnid !== 0x12345678 ||
            continuation !== 0x109c || data.getUint32(field(166), true) !== 0x4000 ||
            data.getBigUint64(field(4), true) !== 0x7f70n || data.getBigUint64(field(5), true) !== 0x1122334455667788n)
          throw new Error("Wrong import ABI");
        if (++imports > 1) throw new Error("Replayed the guest prologue");
        if (mode === "suspended") data.setUint32(field(1), 32, true);
        const destination = mode === "transfer" ? 0x2010 : mode === "other" ? 0x3000 : continuation;
        data.setUint32(field(166), destination, true);
        return mode === "transfer" ? 0 : destination;
      },
    } }).exports;
    data = new DataView(w.memory.buffer);
    const pc = () => data.getUint32(field(166), true);
    const sp = () => Number(data.getBigUint64(field(4), true));
    const enter = stack => w.__0x1000(0n, BigInt(ctx), 0n, 0n, 0n, BigInt(stack), 0x1122334455667788n);
    enter(0x8000);
    const paused = [pc(), sp()];
    if (mode === "suspended") {
      data.setUint32(field(1), 0, true);
      enter(sp());
    }
    results.push({ mode, paused, exit: [pc(), sp()], imports, writes });
  }
  return results;
}

function exerciseLock(code) {
  const ctx = 4096, field = n => ctx + 8 * n;
  const addr = 0x12345678, timeout = 1234567890123n;
  const results = [];
  for (const state of [0, 32, 128, 160]) {
    let data, imports = 0;
    const w = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(code)), { env: {
      rpcs3_web_vm_write64_raw() {},
      rpcs3_direct_hle_sys_lwmutex_lock(thread, mutex, us) {
        if (thread !== BigInt(ctx) || mutex !== addr || us !== timeout || data.getUint32(field(166), true) !== 0x4000)
          throw new Error("Invalid lock arguments or stub PC");
        ++imports;
        data.setUint32(field(1), state, true);
        // fast_call rewinds one instruction when serializing a retry.
        data.setUint32(field(166), state & 128 ? 0x4004 : 0x109c, true);
        return state & 128 ? BigInt(addr) : 0xffffffff8001000bn;
      },
    } }).exports;
    data = new DataView(w.memory.buffer);
    data.setBigUint64(field(6), BigInt(addr), true);
    data.setBigUint64(field(7), timeout, true);
    w.__0x1000(0n, BigInt(ctx), 0n, 0n, 0n, 0x8000n, 0n);
    results.push([state, imports, data.getUint32(field(166), true), Number(data.getBigUint64(field(4), true)),
      data.getBigUint64(field(6), true), data.getBigUint64(field(7), true)]);
  }
  return results;
}

test("Wasm64 import returns preserve stack frames across interruption and alternate destinations",
  { skip: !process.env.RPCS3_TEST_CHROME && Number(process.versions.node.split(".")[0]) < 24 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "rpcs3-ppu-return-"));
    let browser;
    try {
      writeFileSync(join(dir, "caller.ll"), caller);
      const opts = { cwd: dir, env: { ...process.env, RPCS3_WASM64: "1" } };
      execFileSync(ensureWasmRegionTool(), ["caller.ll", "caller.o", "--stubs-only", "--stub", "4000:6010:12345678"], opts);
      execFileSync("wasm-ld-22", ["-mwasm64", "--no-entry", "--export-all", "--allow-undefined",
        "caller.o", "-o", "caller.wasm"], opts);
      const code = [...readFileSync(join(dir, "caller.wasm"))];
      let results;
      if (process.env.RPCS3_TEST_CHROME) {
        const { chromium } = await import("playwright");
        browser = await chromium.launch({ executablePath: process.env.RPCS3_TEST_CHROME });
        results = await (await browser.newPage()).evaluate(exercise, code);
      } else results = exercise(code);
      for (const { mode, paused, exit, imports, writes } of results) {
        assert.equal(imports, 1);
        assert.deepEqual(writes, [[0x7f98, "8877665544332211"]]);
        if (mode === "suspended") assert.deepEqual(paused, [0x109c, 0x7f70]);
        const expected = mode === "transfer" ? [0x2010, 0x7f70] : mode === "other" ? [0x3000, 0x7f70] : [0x10a0, 0x8000];
        assert.deepEqual(exit, expected);
      }
      execFileSync(ensureWasmRegionTool(), ["caller.ll", "lock.o", "--stubs-only", "--sys-prx-stub", "4000:6010:1573dc3f"], opts);
      execFileSync("wasm-ld-22", ["-mwasm64", "--no-entry", "--export-all", "--allow-undefined",
        "lock.o", "-o", "lock.wasm"], opts);
      const lockCode = [...readFileSync(join(dir, "lock.wasm"))];
      const locks = browser ? await (await browser.newPage()).evaluate(exerciseLock, lockCode) : exerciseLock(lockCode);
      assert.deepEqual(locks, [
        [0, 1, 0x10a0, 0x8000, 0xffffffff8001000bn, 1234567890123n],
        [32, 1, 0x109c, 0x7f70, 0xffffffff8001000bn, 1234567890123n],
        [128, 1, 0x4004, 0x7f70, 0x12345678n, 1234567890123n],
        [160, 1, 0x4004, 0x7f70, 0x12345678n, 1234567890123n],
      ]);
    } finally {
      await browser?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

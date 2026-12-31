// Run with Node 24+ and LLVM 22. This exercises the actual optimized Wasm
// instructions, including 64-bit offsets that would truncate in a wasm32 ABI.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { once } from "node:events";

const root = fileURLToPath(new URL("../../", import.meta.url));
const haveToolchain = Number(process.versions.node.split(".")[0]) >= 24 &&
  ["clang++-22", "llc-22", "wasm-ld-22", "llvm-config-22"].every(bin => spawnSync(bin, ["--version"]).status === 0);

function compileFixture(dir) {
  const flags = execFileSync("llvm-config-22", ["--cxxflags", "--ldflags", "--libs", "core", "--system-libs"],
    { encoding: "utf8" }).trim().split(/\s+/);
  const run = (bin, args) => execFileSync(bin, args, { cwd: dir });
  run("clang++-22", ["-I", root, join(root, "web/tests/ppu-memory-policy.cpp"), ...flags, "-std=c++20", "-o", "lift"]);
  const ir = openSync(join(dir, "fixture.ll"), "w");
  try {
    execFileSync(join(dir, "lift"), [], { stdio: ["ignore", ir, "inherit"] });
  } finally {
    closeSync(ir);
  }
  run("llc-22", ["-O3", "-filetype=obj", "-mattr=+atomics,+bulk-memory,+simd128", "fixture.ll", "-o", "fixture.o"]);
  run("wasm-ld-22", ["-mwasm64", "--no-entry", "--allow-undefined", "--export-all", "--shared-memory",
    "--max-memory=4295098368", "fixture.o", "-o", "fixture.wasm"]);
  return new WebAssembly.Module(readFileSync(join(dir, "fixture.wasm")));
}

test("paged wasm64 guest uses 32-bit EAs, 64-bit host pages, and precise slow paths",
  { skip: !haveToolchain && "requires Node 24+ and LLVM 22 with Wasm" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rpcs3-lowering-"));
    let mod;
    try {
      mod = compileFixture(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const calls = [];
    const env = {};
    for (const { name } of WebAssembly.Module.imports(mod)) {
      env[name] = (ea, ...args) => {
        calls.push([name, ea >>> 0, ...args]);
        return name.includes("read64") ? 123n : 123;
      };
    }
    const w = new WebAssembly.Instance(mod, { env }).exports;
    const base = 2 ** 32 + 0x1000;
    w.memory.grow(65538n - BigInt(w.memory.buffer.byteLength / 65536));
    const data = new DataView(w.memory.buffer);
    const slot = (table, ea, host) => data.setBigUint64(Number(w[table].value) + (ea >>> 12) * 8, BigInt(host), true);
    const ea = 0xc0010000;
    const alias = 0x40010000;
    slot("__rpcs3_guest_pages", ea, base);
    slot("__rpcs3_guest_pages", alias, base);
    slot("__rpcs3_guest_write_pages", ea, base);
    const values = [0xfedad00dcafe0102n, 0x0123456789abcdefn, 0x8070605004030201n];
    w.save(ea + 4072, ...values);
    assert.deepEqual(values.map((_, i) => data.getBigUint64(base + 4072 + i * 8)), values);
    assert.equal(w.restore(alias + 4072), BigInt.asIntN(64, values.reduce((a, b) => a + b)));
    assert.equal(w.isolated(alias + 4072), BigInt.asIntN(64, values[0]));
    w.save(ea + 4080, ...values);
    assert.deepEqual(calls.splice(0), [["rpcs3_web_vm_write64_raw", ea + 4096, 0x0102030450607080n]]);
    assert.equal(w.restore(alias + 4080), BigInt.asIntN(64, 3n * (123n << 56n)));
    assert.deepEqual(calls.splice(0), [4080, 4088, 4096].map(off => ["rpcs3_web_vm_read64_raw", alias + off]));
    for (const [i, n] of [13, 29, 51].entries()) data.setUint32(base + i * 4, n, true);
    assert.equal(w.triplet(alias + 4), 67);
    assert.deepEqual(calls, []);
    slot("__rpcs3_guest_pages", 0xe0040000, base);
    for (const address of [alias, 0, 0xfffffffc, 0xe0040004, 0x3000004]) {
      assert.equal(w.triplet(address), 123);
      assert.deepEqual(calls.splice(0), [0, -4, 4].map(off => ["rpcs3_web_vm_read32_raw", (address + off) >>> 0]));
    }
    w.wide(ea);
    assert.equal(calls.length, 2050);
    for (let i = 0; i < 1025; ++i) {
      assert.deepEqual(calls[2 * i], ["rpcs3_web_vm_read32_raw", ea]);
      assert.deepEqual(calls[2 * i + 1], i % 2
        ? ["rpcs3_web_vm_write128_parts", ea, 123n, BigInt(i)]
        : ["rpcs3_web_vm_write32_raw", ea, 123 + i]);
    }
    calls.length = 0;
    for (const width of [8, 16, 32, 64]) {
      const bytes = width / 8;
      const value = width === 64 ? 0x1122334455667788n : 97;
      const at = ea + 4096 - bytes;
      w["write" + width](at, value);
      assert.equal(w["read" + width](alias + 4096 - bytes), value);
      assert.equal(calls.length, 0, "in-page scalar access");
      assert.equal(w["ordered" + width](at), width === 64 ? 123n : 123);
      assert.deepEqual(calls.splice(0), [["rpcs3_web_vm_read" + width + "_raw", at]],
        "even a mapped page must use a coherent read before lwsync");
      w["write" + width](at + 1, value);
      assert.equal(w["read" + width](at + 1), width === 64 ? 123n : 123);
      assert.deepEqual(calls.splice(0), [
        ["rpcs3_web_vm_write" + width + "_raw", at + 1, value],
        ["rpcs3_web_vm_read" + width + "_raw", at + 1],
      ]);
    }
    w.write128(ea + 4080, 11n, 22n);
    assert.equal(w.readLane(ea + 4080, 0), 11n);
    assert.equal(w.readLane(ea + 4080, 1), 22n);
    assert.equal(data.getBigUint64(base + 4088, true), 22n);
    w.write128(ea + 4081, 33n, 44n);
    assert.deepEqual(calls.splice(0), [["rpcs3_web_vm_write128_parts", ea + 4081, 33n, 44n]]);
    assert.equal(w.readLane(ea + 4088, 1), 123n);
    assert.deepEqual(calls.splice(0), [["rpcs3_web_vm_read64_raw", ea + 4088], ["rpcs3_web_vm_read64_raw", ea + 4096]]);
    // A mapped alias with no write capability must still visit the helper.
    w.write32(alias, 52);
    slot("__rpcs3_guest_write_pages", ea, 0);
    w.write64(ea + 3, 41n);
    slot("__rpcs3_guest_pages", 0xe0040000, base);
    assert.equal(w.read32(0xe0040000), 123);
    assert.deepEqual(calls, [["rpcs3_web_vm_write32_raw", alias, 52], ["rpcs3_web_vm_write64_raw", ea + 3, 41n],
      ["rpcs3_web_vm_read32_raw", 0xe0040000]]);
  });

test("PPU stores respect concurrent page revocation, remapping and 32-bit wrap",
  { skip: !haveToolchain && "requires Node 24+ and LLVM 22 with Wasm" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "rpcs3-stores-"));
    let mod;
    try {
      mod = compileFixture(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const calls = [];
    const env = {};
    for (const { name } of WebAssembly.Module.imports(mod)) {
      env[name] = (ea, ...args) => calls.push([name, ea >>> 0, ...args]);
    }
    const phase = new Int32Array(new SharedArrayBuffer(4));
    let active = false;
    env.interleave = () => {
      if (!active) return;
      const step = Atomics.add(phase, 0, 1) + 1;
      Atomics.notify(phase, 0);
      assert.notEqual(Atomics.wait(phase, 0, step, 5000), "timed-out");
      assert.equal(Atomics.load(phase, 0), step + 1);
    };
    const w = new WebAssembly.Instance(mod, { env }).exports;
    w.memory.grow(65538n - BigInt(w.memory.buffer.byteLength / 65536));
    const data = new DataView(w.memory.buffer);
    const page = 0xc0010000;
    const first = 2 ** 32 + 4096, second = first + 4096;
    const slot = new BigUint64Array(w.memory.buffer,
      Number(w.__rpcs3_guest_write_pages.value) + (page >>> 12) * 8, 1);
    Atomics.store(slot, 0, BigInt(first));
    w.scatter(BigInt(page + 4080));
    assert.deepEqual(calls, []);
    assert.equal(data.getUint16(first + 4076, true), 0x3344);
    assert.equal(data.getBigUint64(first + 4088, true), 0x100000001n);
    w.scatter(BigInt(page + 4081));
    assert.deepEqual(calls.splice(0), [["rpcs3_web_vm_write64_raw", page + 4089, 0x100000001n]]);
    for (const addr of [0, 0xfffffff8, 0x40010004]) {
      w.scatter(BigInt(addr));
      assert.deepEqual(calls.splice(0), [
        ["rpcs3_web_vm_write32_raw", addr, 0x12345678],
        ["rpcs3_web_vm_write16_raw", (addr - 4) >>> 0, 0x3344],
        ["rpcs3_web_vm_write64_raw", (addr + 8) >>> 0, 0x100000001n],
        ["rpcs3_web_vm_write8_raw", (addr + 4) >>> 0, 0x55],
      ]);
    }
    active = true;
    const worker = new Worker(new URL("./ppu-store-page-worker.mjs", import.meta.url),
      { workerData: { phase, memory: w.memory, offset: slot.byteOffset, second } });
    try {
      await once(worker, "message", { signal: AbortSignal.timeout(5000) });
      w.scatter(0x100000000n + BigInt(page + 12));
      assert.deepEqual(calls, [["rpcs3_web_vm_write16_raw", page + 8, 0x3344]]);
      assert.equal(data.getUint32(first + 12, true), 0x12345678);
      assert.equal(data.getUint16(first + 8, true), 0);
      assert.equal(data.getBigUint64(first + 20, true), 0n);
      assert.equal(data.getBigUint64(second + 20, true), 0x100000001n);
      assert.equal(data.getUint8(second + 16), 0x55);
    } finally {
      await worker.terminate();
    }
  });

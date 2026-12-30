import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../../", import.meta.url));
const memory64 = Number(process.versions.node.split(".")[0]) >= 24;

test("Wasm SIMD compares exact SPU overlay bytes even at the memory boundary", t => {
  const dir = mkdtempSync(join(tmpdir(), "rpcs3-image-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "image.wasm");
  execFileSync(process.env.RPCS3_CLANGXX || "clang++-22", [
    "--target=" + (memory64 ? "wasm64" : "wasm32") + "-unknown-unknown",
    "-O3", "-msimd128", "-ffreestanding", "-nostdlib", "-std=c++20",
    "-Wl,--no-entry", "-Wl,--export=compare", "-Wl,--export-memory", "-I", root,
    join(root, "web/tests/spu-mlaa-image.cpp"), "-o", output,
  ]);
  const { memory, compare } = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(output))).exports;
  const bytes = new Uint8Array(memory.buffer);
  const ptr = memory64 ? BigInt : Number;
  for (const size of [0, 1, 15, 16, 17, 31, 32, 63, 64, 65, 112, 0x19c, 0x4a0, 0xa54]) {
    const a = 8129, b = bytes.length - size;
    for (let i = 0; i < size; i++) bytes[a + i] = bytes[b + i] = (i * 137) & 255;
    bytes[a - 1] = bytes[b - 1] ^ 1;
    assert.equal(compare(ptr(a), ptr(b), size), 1);
    for (let i = 0; i < size; i++) {
      const bit = 1 << (i % 8);
      bytes[b + i] ^= bit;
      assert.equal(compare(ptr(a), ptr(b), size), 0, `missed mutation at ${i} of ${size}`);
      bytes[b + i] ^= bit;
    }
    assert.equal(compare(ptr(b), ptr(a), size), 1);
  }
});

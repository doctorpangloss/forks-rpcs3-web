import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function encodeUleb128(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeSection(id, payload) {
  return [id, ...encodeUleb128(payload.length), ...payload];
}

function encodeString(str) {
  const bytes = Array.from(Buffer.from(str, "utf8"));
  return [...encodeUleb128(bytes.length), ...bytes];
}

function buildSpuFenceTestModule({ memory64 = false } = {}) {
  const ptrType = memory64 ? 0x7e : 0x7f;
  // Type section: 1 type (ptr, ptr, i64) -> ()
  const typeSection = encodeSection(1, [
    1,
    0x60, 3, ptrType, ptrType, 0x7e, 0,
  ]);
  // Import section: env.memory matching SPUWasmRecompiler.cpp
  // wasm32: 0x02 0x03 uleb(0) uleb(65536)
  // wasm64: 0x02 0x07 uleb(0) uleb(98304)
  const memFlags = memory64 ? 0x07 : 0x03;
  const memMax = memory64 ? 98304 : 65536;
  const importSection = encodeSection(2, [
    1,
    ...encodeString("env"),
    ...encodeString("memory"),
    0x02, memFlags, ...encodeUleb128(0), ...encodeUleb128(memMax),
  ]);
  // Function section: 1 function of type 0
  const funcSection = encodeSection(3, [1, 0]);
  // Export section: export "__spu-0x00000-wfence" -> func 0
  const exportSection = encodeSection(7, [
    1,
    ...encodeString("__spu-0x00000-wfence"),
    0x00, 0,
  ]);
  // Code section: atomic.fence (0xfe 0x03 0x00), end (0x0b)
  const body = [0, 0xfe, 0x03, 0x00, 0x0b];
  const codeSection = encodeSection(10, [1, ...encodeUleb128(body.length), ...body]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection,
    ...importSection,
    ...funcSection,
    ...exportSection,
    ...codeSection,
  ]);
}

test("SPUWasmRecompiler atomic.fence (0xfe 0x03 0x00) validates and executes with shared env.memory", () => {
  const wasm32Bytes = buildSpuFenceTestModule({ memory64: false });
  assert.equal(WebAssembly.validate(wasm32Bytes), true, "wasm32 shared-memory module with atomic.fence must validate");
  const mod = new WebAssembly.Module(wasm32Bytes);
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });
  const inst = new WebAssembly.Instance(mod, { env: { memory } });
  assert.equal(typeof inst.exports["__spu-0x00000-wfence"], "function");
  inst.exports["__spu-0x00000-wfence"](0, 0, 0n);

  // Also check memory64 shared-memory encoding if this Node/V8 runtime supports memory64
  const wasm64Bytes = buildSpuFenceTestModule({ memory64: true });
  if (WebAssembly.validate(new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...encodeSection(2, [1, ...encodeString("env"), ...encodeString("memory"), 0x02, 0x04, ...encodeUleb128(0)]),
  ]))) {
    assert.equal(WebAssembly.validate(wasm64Bytes), true, "wasm64 shared-memory module with atomic.fence must validate");
  }
});

test("SPUWasmRecompiler inlines DSYNC, SYNC, MTSPR, FSCRWR and raises compact-heap limit to 2500u", () => {
  const cpp = readFileSync(path.join(repoRoot, "rpcs3/Emu/Cell/SPUWasmRecompiler.cpp"), "utf8");
  const hdr = readFileSync(path.join(repoRoot, "rpcs3/Emu/Cell/SPUWasmRecompiler.h"), "utf8");

  assert.match(hdr, /void emit_atomic_fence\(\);/);
  assert.match(cpp, /void spu_wasm_recompiler::emit_atomic_fence\(\)\s*\{[\s\S]*?m_code\.emit8\(0xfe\);\s*m_code\.emit8\(0x03\);\s*m_code\.emit8\(0x00\);/);
  assert.match(cpp, /void spu_wasm_recompiler::DSYNC\(spu_opcode_t\)\s*\{\s*emit_atomic_fence\(\);\s*\}/);
  assert.match(cpp, /void spu_wasm_recompiler::SYNC\(spu_opcode_t\)\s*\{\s*emit_atomic_fence\(\);\s*store_pc\(m_pc \+ 4\);\s*m_code\.br\(m_exit_depth \+ m_depth\);\s*\}/);
  assert.match(cpp, /void spu_wasm_recompiler::MTSPR\(spu_opcode_t\)\s*\{\}/);
  assert.match(cpp, /void spu_wasm_recompiler::FSCRWR\(spu_opcode_t\)\s*\{\}/);
  assert.match(cpp, /extern u32 spu_web_hot_find_entry\(u32 target_index, u64\* out\)/);

  const limitMatches = cpp.match(/g_spu_web_hot_count\.load\(\)\s*>=\s*2500u/g) ?? [];
  assert.equal(limitMatches.length, 2, "both compile() and spu_web_try_compile() must use 2500u compact-heap limit");
  assert.doesNotMatch(cpp, /g_spu_web_hot_count\.load\(\)\s*>=\s*900u/);
});

test("SPUThread re-enters AOT after 1-instruction interpreter bail, ensures hot indices lazily, and raises compact-heap max SPURS to 4u", () => {
  const src = readFileSync(path.join(repoRoot, "rpcs3/Emu/Cell/SPUThread.cpp"), "utf8");

  assert.match(src, /extern "C" u32 rpcs3_web_spu_hot_ensure\(u32 index\);/);
  assert.match(src, /if \(!rpcs3_web_spu_hot_ensure\(index\)\)/);
  assert.match(src, /if \(next_index >= hot_base && !ensure_hot_index\(next_index\)\)/);
  assert.match(src, /const bool force_reenter_aot = aot_same_pc;[\s\S]{0,120}?aot_same_pc = false;[\s\S]{0,120}?const u32 op = spu\._ref<be_t<u32>>\(spu\.pc\);[\s\S]{0,120}?at_branch_target = !table\.decode\(op\)\(spu, \{op\}\);[\s\S]{0,120}?if \(!at_branch_target\)\s*spu\.pc \+= 4;[\s\S]{0,120}?if \(force_reenter_aot\)\s*at_branch_target = true;/);
  assert.match(src, /std::min<u32>\(g_cfg\.core\.max_spurs_threads,\s*4u\)/);
  assert.doesNotMatch(src, /std::min<u32>\(g_cfg\.core\.max_spurs_threads,\s*2u\)/);
});

test("rpcs3_web_pre.js shares compiled hot SPU WebAssembly.Modules across workers with lazy per-index instantiation", () => {
  const pre = readFileSync(path.join(repoRoot, "web/host/rpcs3_web_pre.js"), "utf8");
  const lib = readFileSync(path.join(repoRoot, "web/host/rpcs3_web_lib.js"), "utf8");
  const mainCpp = readFileSync(path.join(repoRoot, "web/host/rpcs3_web_main.cpp"), "utf8");

  assert.match(pre, /Module\["__rpcs3SpuHotCompiledModules"\]\s*\?\?=\s*new Map\(\)/);
  assert.match(pre, /self\.__rpcs3SpuHotModules\s*\?\?=\s*new Map\(\)/);
  assert.match(pre, /function rpcs3SpuHotEnsureImpl\(index\)/);
  assert.match(pre, /wasmExports\["rpcs3_web_spu_hot_find_entry"\]/);
  assert.match(pre, /self\.postMessage\(\{\s*rpcs3SpuHotModule:/);
  assert.match(pre, /if \(data\.rpcs3SpuHotModule\)/);
  assert.match(pre, /if \(role === "spu"\) replaySpuHotModules\(worker\)/);
  assert.match(lib, /rpcs3_web_spu_hot_ensure:\s*function\(index\)\s*\{\s*return rpcs3SpuHotEnsureImpl\(Number\(index\) >>> 0\) >>> 0;\s*\}/);
  assert.match(mainCpp, /EMSCRIPTEN_KEEPALIVE u32 rpcs3_web_spu_hot_find_entry\(u32 target_index, u64\* out\)/);
});

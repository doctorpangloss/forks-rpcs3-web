import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "../..");
const read = (rel) => readFileSync(resolve(repoRoot, rel), "utf8");

test("nv406e calls vm::web_set_write_page_waiter matching RSXFIFO", () => {
  const src = read("rpcs3/Emu/RSX/NV47/HW/nv406e.cpp");
  assert.match(src, /vm::web_set_write_page_waiter\(/,
    "nv406e must register/unregister write-page waiter so fused DMA note_put_t stays sound");
});

test("wasm64 portability: vm.cpp web_notify_rsx_waiter and SPUThread do_cell_atomic_128_store guard on __wasm__/RPCS3_WEB", () => {
  const vmCpp = read("rpcs3/Emu/Memory/vm.cpp");
  const spuCpp = read("rpcs3/Emu/Cell/SPUThread.cpp");
  assert.doesNotMatch(vmCpp, /#ifdef ARCH_WASM32\s*\n\s*if \(s32\* rsx_wait_ptr/,
    "web_notify_rsx_waiter must not be gated only on ARCH_WASM32 (breaks wasm64)");
  assert.match(spuCpp, /#if defined\(RPCS3_WEB\) \|\| defined\(ARCH_WASM32\)/,
    "do_cell_atomic_128_store must stay on web path under wasm64 too");
});

test("check active watches once per DMA list, before grouped or inline copies", () => {
  const spuCpp = read("rpcs3/Emu/Cell/SPUThread.cpp");
  // The old diagnostic mask was never set. Its presence alone said
  // nothing about whether a watched transfer actually took the slow path.
  const observe = spuCpp.slice(spuCpp.indexOf("static inline bool spu_web_observe_dma("),
    spuCpp.indexOf("static bool spu_web_try_fast_mfc_cmd("));
  for (const watch of ["g_spu_web_capture_mode", "spu_web_dma_watch_address()", "g_spu_web_watch_ls_address",
    "g_spu_web_fault_watch_eas", "g_spu_web_reservation_trace_us", "g_spu_web_atomic_history", "history->pcs"]) {
    assert.ok(observe.includes(watch), `missing DMA observer ${watch}`);
  }
  const list = spuCpp.slice(spuCpp.indexOf("bool spu_thread::do_list_transfer("), spuCpp.indexOf("const auto web_batch_put ="));
  assert.match(list, /spu_web_observe_dma\(\*this\)[^{}]*\{\s*optimization_compatible = 0;/);
  const fast = spuCpp.slice(spuCpp.indexOf("static bool spu_web_try_fast_mfc_cmd("), spuCpp.indexOf("static bool spu_web_copy_dma_put_batch("));
  assert.match(fast, /spu_web_observe_dma\(spu\)/);
  assert.doesNotMatch(fast, /g_spu_web_dispatch_profile/);
  assert.match(spuCpp, /if \(!spu_web_try_fast_mfc_cmd\(spu\)\)\s*return false;[\s\S]*?stats\.dma_direct_copies\[direction\]\+\+/);
  assert.match(spuCpp, /spu_web_copy_dma_put_batch/,
    "must implement deadlock-free try_lock batched PUT on reserved pages");
  assert.match(spuCpp, /web_note_write_page\(/,
    "fused PUT epilogue must bump g_web_page_versions once per spanned page");
});

test("#6: do_putllc uses 16-bit diff_mask to avoid redundant atomic loads/CASes", () => {
  const spuCpp = read("rpcs3/Emu/Cell/SPUThread.cpp");
  assert.match(spuCpp, /const u32 diff_mask =/,
    "do_putllc must compute diff_mask between to_write and rdata");
});

test("Rank 4: GETL lowers batch threshold and adds symmetric web_batch_put", () => {
  const spuCpp = read("rpcs3/Emu/Cell/SPUThread.cpp");
  assert.match(spuCpp, /web_batch_put/,
    "do_list_transfer must support symmetric batched PUTL transfers");
  assert.match(spuCpp, /web_batch_get_fixed/,
    "do_list_transfer must support single-fence fixed-size GETL batching");
});

test("Sound Rank 1: page-epoch DMA tracks active GETLLAR/LWARX/LDARX reservations via sticky web_set_thread_rsrv_page", () => {
  const vmCpp = read("rpcs3/Emu/Memory/vm.cpp");
  const ppuCpp = read("rpcs3/Emu/Cell/PPUThread.cpp");
  const spuCpp = read("rpcs3/Emu/Cell/SPUThread.cpp");
  assert.match(vmCpp, /void web_set_thread_rsrv_page\(/, "vm.cpp must define web_set_thread_rsrv_page");
  assert.match(ppuCpp, /vm::web_set_thread_rsrv_page\(addr\)/, "PPU LWARX/LDARX must register reserved page");
  assert.match(spuCpp, /vm::web_set_thread_rsrv_page\(addr\)/, "SPU GETLLAR must register reserved page");
});

test("Rank 3: Memory64 flat 64 KiB summary bitmap (g_web_flat_rw_64k) avoids 4 KiB page-splitting", () => {
  const vmH = read("rpcs3/Emu/Memory/vm.h");
  const vmCpp = read("rpcs3/Emu/Memory/vm.cpp");
  const spuCpp = read("rpcs3/Emu/Cell/SPUThread.cpp");
  assert.match(vmH, /g_web_flat_rw_64k/, "vm.h must declare g_web_flat_rw_64k bitmap");
  assert.match(vmCpp, /g_web_flat_rw_64k/, "vm.cpp must maintain g_web_flat_rw_64k on map/unmap");
  assert.match(spuCpp, /g_web_flat_rw_64k/, "spu_web_dma_contiguous_ptr must use g_web_flat_rw_64k under Memory64");
});

test("Rank 5: per-SPU tag-group MFC_PUT write-combining buffer (8 x 128 B)", () => {
  const spuH = read("rpcs3/Emu/Cell/SPUThread.h");
  const spuCpp = read("rpcs3/Emu/Cell/SPUThread.cpp");
  assert.match(spuH, /spu_web_put_wc_line/, "SPUThread.h must define 128 B write-combining slot");
  assert.match(spuCpp, /web_flush_put_wc/, "SPUThread.cpp must flush dirty write-combining slots on ordering points");
});

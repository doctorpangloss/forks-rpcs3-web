import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("VM fast-write unpoisoning: separate g_web_stream_version_tracked bitmap and untrack path for dynamic vertex streams", () => {
  const vmH = readFileSync(path.join(repoRoot, "rpcs3/Emu/Memory/vm.h"), "utf8");
  const vmCpp = readFileSync(path.join(repoRoot, "rpcs3/Emu/Memory/vm.cpp"), "utf8");
  const rsxCpp = readFileSync(path.join(repoRoot, "rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.cpp"), "utf8");

  assert.match(vmH, /extern std::array<std::atomic<u32>, 0x8000> g_web_stream_version_tracked;/);
  assert.match(vmH, /void web_track_stream_page_versions\(u32 addr, u32 size\) noexcept;/);
  assert.match(vmH, /void web_untrack_stream_page_versions\(u32 addr, u32 size\) noexcept;/);
  assert.match(
    vmH,
    /g_web_version_tracked\[page >> 5\]\.load\(std::memory_order_relaxed\)\s*\|\s*g_web_stream_version_tracked\[page >> 5\]\.load\(std::memory_order_relaxed\)/,
    "web_note_write_page must check both g_web_version_tracked and g_web_stream_version_tracked",
  );

  assert.match(vmCpp, /std::array<std::atomic<u32>, 0x8000> g_web_stream_version_tracked\{\};/);
  assert.match(
    vmCpp,
    /g_web_version_tracked\[page >> 5\]\.load\(std::memory_order_acquire\)\s*\|\s*g_web_stream_version_tracked\[page >> 5\]\.load\(std::memory_order_acquire\)/,
    "web_refresh_write_page must OR both tracking bitmaps before updating g_web_flat_fast_write_4k",
  );
  assert.match(vmCpp, /void web_track_stream_page_versions\(u32 addr, u32 size\) noexcept/);
  assert.match(vmCpp, /void web_untrack_stream_page_versions\(u32 addr, u32 size\) noexcept/);
  assert.match(
    vmCpp,
    /word\.fetch_and\(~bit, std::memory_order_release\);\s*web_refresh_write_page\(page\);/,
    "web_untrack_stream_page_versions must clear stream bit and refresh write page",
  );
  assert.match(
    vmCpp,
    /g_web_stream_version_tracked\[guest_page >> 5\]\.fetch_and\(~\(1u << \(guest_page & 31\)\), std::memory_order_relaxed\);/,
    "web_unmap must clear g_web_stream_version_tracked alongside g_web_version_tracked",
  );

  assert.match(rsxCpp, /vm::web_track_stream_page_versions\(address, bytes\);/);
  assert.match(
    rsxCpp,
    /if \(mutated_dynamic && next_mutations >= 2\)[\s\S]*?vm::web_untrack_stream_page_versions\(address, bytes\);/,
    "dynamic vertex streams promoted to next_mutations >= 2 must untrack their pages",
  );
});

test("RSX texture bind-group cache hit skips stack WGPUBindGroupEntry array and checks 1-entry MRU first", () => {
  const rsxH = readFileSync(path.join(repoRoot, "rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.h"), "utf8");
  const rsxCpp = readFileSync(path.join(repoRoot, "rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.cpp"), "utf8");

  assert.match(rsxH, /draw_bind_key m_last_tex_bind_key\{\};/);
  assert.match(rsxH, /WGPUBindGroup m_last_tex_bind_group = nullptr;/);
  assert.match(
    rsxCpp,
    /void WebGPUDirectGSRender::clear_draw_bind_groups\(\)[\s\S]*?m_last_tex_bind_group = nullptr;/,
    "clear_draw_bind_groups must invalidate m_last_tex_bind_group",
  );
  assert.match(
    rsxCpp,
    /if \(m_last_tex_bind_group == it->second\) m_last_tex_bind_group = nullptr;/,
    "retired view eviction must invalidate m_last_tex_bind_group",
  );

  const mruIdx = rsxCpp.indexOf("if (m_last_tex_bind_group && texture_key == m_last_tex_bind_key)");
  const mapIdx = rsxCpp.indexOf("else if (auto found = m_draw_bind_groups.find(texture_key); found != m_draw_bind_groups.end())");
  const entriesIdx = rsxCpp.indexOf("std::array<WGPUBindGroupEntry, 32> tex_entries{};");
  assert.ok(mruIdx > 0 && mapIdx > mruIdx && entriesIdx > mapIdx,
    "tex_entries must only be allocated in the cache-miss branch after MRU and hash-map lookups");
});

test("RSX logic_op handling supports COPY, NOOP, and CLEAR without unsupported inflation and logs remaining ops once", () => {
  const rsxCpp = readFileSync(path.join(repoRoot, "rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.cpp"), "utf8");

  assert.match(
    rsxCpp,
    /if \(state\.logic_operation != CELL_GCM_COPY[\s\S]*?state\.logic_operation != CELL_GCM_NOOP[\s\S]*?state\.logic_operation != CELL_GCM_CLEAR\)/,
    "COPY, NOOP, and CLEAR must not increment m_stats.unsupported",
  );
  assert.match(rsxCpp, /logged_unsupported_logic_ops/);
  assert.match(rsxCpp, /rsx_log\.error\("WebGPU direct: unsupported logic_operation=0x%x", state\.logic_operation\);/);
  assert.match(
    rsxCpp,
    /const bool logic_noop = state\.logic_op_enabled && state\.logic_operation == CELL_GCM_NOOP;[\s\S]*?const u32 mask = logic_noop \? 0u : state\.color_write_mask\[output\];/,
    "get_pipeline must force color writeMask to 0 for CELL_GCM_NOOP",
  );
  assert.match(
    rsxCpp,
    /if \(logic_clear\)\s*\{\s*blends\[i\]\.color = \{ WGPUBlendOperation_Add, WGPUBlendFactor_Zero, WGPUBlendFactor_Zero \};\s*blends\[i\]\.alpha = \{ WGPUBlendOperation_Add, WGPUBlendFactor_Zero, WGPUBlendFactor_Zero \};/,
    "get_pipeline must override blend to Add(Zero, Zero) for CELL_GCM_CLEAR",
  );
  assert.match(
    rsxCpp,
    /if \(logic_clear && canonical_blend_mask\)[\s\S]*?pipeline_id\.blend_rgb = 0x8006u << 16;\s*pipeline_id\.blend_alpha = 0x8006u << 16;/,
    "pipeline_id must reflect CELL_GCM_CLEAR blend override so pipelines stay distinct",
  );
});

test("PPU cmd_queue dispatch guards cia < 4 / unmapped cia - 4 to avoid 0xfffffffc sink-page traps", () => {
  const ppuCpp = readFileSync(path.join(repoRoot, "rpcs3/Emu/Cell/PPUThread.cpp"), "utf8");

  assert.match(
    ppuCpp,
    /const auto cmd_op_ptr = \[&\]\(\) -> decltype\(vm::_ptr<u32>\(0\)\)\s*\{\s*return \(cia >= 4 && vm::check_addr\(cia - 4\)\) \? vm::_ptr<u32>\(cia - 4\) : nullptr;\s*\};/,
  );
  assert.doesNotMatch(
    ppuCpp,
    /cmd_pop\([^)]*\),\s*(?:g_fxo->get<ppu_interpreter_rt>\(\)\.decode\(arg\)|::at32\(ppu_function_manager::get\(\), arg\)|func)\([^)]*vm::_ptr<u32>\(cia - 4\)/,
    "cmd_queue opcode/hle_call/ptr_call must not unconditionally call vm::_ptr<u32>(cia - 4)",
  );
});

test("Wave-2: atomic16_mutex uses 1024 cache-line-padded stripes with high-bit pointer mixing", () => {
  const atomicCpp = readFileSync(path.join(repoRoot, "rpcs3/util/atomic.cpp"), "utf8");
  assert.match(atomicCpp, /struct alignas\(64\) atomic16_stripe/);
  assert.match(atomicCpp, /static atomic16_stripe stripes\[1024\];/);
  assert.match(atomicCpp, /return stripes\[\(\(v >> 4\) \^ \(v >> 12\) \^ \(v >> 18\)\) & 1023\]\.mtx;/);
});

test("Wave-2: ppu_web_direct_hle_fnid preserves cmd_queue unwind semantics and suppresses normal exit spam", () => {
  const ppuCpp = readFileSync(path.join(repoRoot, "rpcs3/Emu/Cell/PPUThread.cpp"), "utf8");
  assert.match(ppuCpp, /if \(!target_pc \|\| state\) \[\[unlikely\]\]/);
  assert.match(ppuCpp, /const u32 final_state = static_cast<u32>\(\+state_after_call\);/);
  assert.match(ppuCpp, /const bool expected_exit = fnid == 0xaff080a4u \|\| is_stopped\(state_after_call\) \|\| !!\(state_after_call & cpu_flag::ret\);/);
});

test("Wave-2: cellGcmSys ring wait uses bounded spin + timed thread_ctrl::wait_on instead of infinite busy_wait", () => {
  const gcmCpp = readFileSync(path.join(repoRoot, "rpcs3/Emu/Cell/Modules/cellGcmSys.cpp"), "utf8");
  assert.match(gcmCpp, /const be_t<u32> rawGet = ctrl\.get\.load\(\);/);
  assert.match(gcmCpp, /if \(\+\+spin <= 32\)\s*\{\s*busy_wait\(\);\s*\}\s*else\s*\{\s*thread_ctrl::wait_on\(ctrl\.get, rawGet, 250\);\s*\}/);
});

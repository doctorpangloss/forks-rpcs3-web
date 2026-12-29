# Burnout Paradise (Europe) — Profile & Optimization Dossier

- **Core**: `web/public/core/static-burnout-m64/rpcs3-burnout-m64.mjs` (`wasm64` + JSPI)
- **ISO**: `/opfs/games/Burnout Paradise (Europe).iso` (`3.2 GB`, 2 static `EM_SPU` ELFs = `123 KB`)
- **Reusable Trace**: `web/public/traces/burnout-3d-drive.json` (32 entries: boot → DMV Learner Permit → Junkyard Hunter Cavalry → Paradise City open-world driving)
- **Video Evidence**: `test-results/workstream-evidence/videos/burnout-3d-gameplay-fps.mp4`, `burnout-3d-after-fps.mp4`
- **Profile Artifacts**: `test-results/workstream-evidence/profiles/burnout/desktop-profile*.json`

---

## 1. HLE / Runtime Fixes That Unblocked Playable 3D
1. **`cellGcmSetSecondVHandler` (`0f477022f`)**: Stored `rsx->second_v_handler` and dispatched on `_gcm_intr_thread` VBlank, unblocking the `0x6e6b2c` `sys_timer_usleep` boot spin loop.
2. **SPU chain runner `hot_base` clamp (`92a98ff43`)**: Prevented `function signature mismatch` when sibling SPU workers jumped into unsynced `SPUWasmRecompiler` slots; cut SPU interpreter insns **1,030×** (`803.4M → 779k` in boot).
3. **Chrome `rpcs3-runtime-session.mjs` `spuDecoder=asmjit` preservation (`031fbe047`)**: Stopped `strictAot: true` from clobbering `asmjit` to `static`, eliminating Burnout's flip-4049 `Dead FIFO commands queue` desync and cutting load time 3.5×.

---

## 2. Measured Profile Breakdown (Desktop Dawn Wasm, 8,200 frames)

| Metric | Pass 0 (45 dpf, pre-3D) | Pass 1 (`apply_surface_ops` + 8-way tex cache, `11.85M` draws) | Pass 2 (`vconst` partial-copy + `memcmp` reuse, `23.80M` draws) |
|---|---:|---:|---:|
| **Active 3D Gameplay FPS** | — | `12.96 FPS` (`77.16 ms/frame`, `2,527` 3D frames) | **`15.41 FPS` (`64.88 ms/frame`, `5,812` 3D frames, +18.9%!)** |
| **PPU Interpreted** | `0` | `0` | `0` |
| **SPU Static AOT Dispatches** | `32.36B` | `36.35B` | `51.93B` |
| **SPU Hot JIT Blocks / Dispatches** | `1,375` / `393.2M` | `6,299` / `1.18B` | `6,276` / `2.29B` |
| **`drawSetup` (per-draw)** | `14.60 µs/draw` | `0.55 µs/draw` | **`0.43 µs/draw` (34× faster than Pass 0!)** |
| **`drawTextures` (per-draw)** | `27.40 µs/draw` | `1.33 µs/draw` | **`0.59 µs/draw` (46× faster than Pass 0!)** |
| **`drawEncode` (per-draw)** | `22.87 µs/draw` | `5.67 µs/draw` | **`4.19 µs/draw` (-26.1% vs Pass 1!)** |
| **`submitUploads` (per-draw)** | `2.85 µs/draw` | `2.69 µs/draw` | **`2.18 µs/draw` (-19.0% vs Pass 1!)** |
| **`textureInvalidations`** | `2,993` | `3,848` | **`783` (4.9× fewer!)** |
| **`unsupported` RSX count** | `0` | `6,410,792` | `13,190,193` |

---

## 3. Root-Cause Interpretation & Next Optimizations
1. **`m_uniform_ring` 64.4 GB upload (`Pass 2` — implemented)**: `fill_vertex_program_constants_data(..., {})` unconditionally `memcpy`d all 7,488 bytes per draw and re-allocated even when the shader's `needed_vconsts` slice was unchanged. Partial-copy `std::memcpy` + `memcmp` reuse directly targets `submitUploads` (`3.89 ms/frame`) and `drawUniform` (`1.78 ms/frame`).
2. **`drawEncode` (`8.20 ms/frame` at 5,500 dpf)**: Caused by issuing ~5,500 individual `wgpuRenderPassEncoderSetBindGroup` + `DrawIndexed` calls per frame; next cross-game win is **indirect draw / multi-draw batching** or skipping redundant `SetBindGroup(1, ...)` when dynamic offsets haven't changed.
3. **`unsupported: 6,410,792` + dark car panels**: Needs exact breakdown between `logic_op_enabled`, unsupported texture formats (e.g. `HILO8` / depth sampling), and cubemap reflections.
## 4. Wave-1 + Wave-2 Honest Chrome WebGPU Active-3D Benchmark (`wave2-rebench/burnout`)
- **Active-3D (`compositorActive3d`, `1,543` samples, `dpfMean = 3,529.1`)**: **`16.4 FPS`** (**+25.2%** vs `13.1 FPS` honest baseline, `1% low 6.0 / 8.6 steady`, `p50 50.0ms`, `p95 66.7ms`, `gpuFps 16.2`, `0` skipped draws, `0` PPU interpreted).
- **SPU & RSX Wins**: `spuInstructions` cut **2.9×** (`406M → 141.1M` with `4,845` hot SPU modules / `748.7M` dispatches); fixed inverted WebGPU `frontFace` winding (resolved dark car panels on Hunter Cavalry) and added MRU texture bind-group cache + semantic `logic_op` (`COPY`/`NOOP`/`CLEAR`).
- **60 FPS HUD MP4 Evidence**: `test-results/workstream-evidence/videos/burnout-3d-drive-v2-fps.mp4` (`1280×720 @ 60 FPS`, `371` unique frames / `19.98s`).

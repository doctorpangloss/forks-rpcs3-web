# Tekken 6 (Europe) — Profile & Optimization Dossier

- **Core**: `web/public/core/static-tekken6-m64/rpcs3-tekken6-m64.mjs` (`wasm64` + JSPI)
- **ISO**: `/opfs/games/tekken6.iso` (`12 GB`, 2 static `EM_SPU` ELFs = `126 KB`)
- **Reusable Traces**:
  - `web/public/traces/tekken6-3d-gameplay.json` (boot → title → main menu → Offline Mode)
  - `web/public/traces/tekken6-3d-fight.json` (boot → Offline Mode → Arcade Battle)
  - `web/public/traces/tekken6-practice.json` (boot → Offline Mode → Practice)
- **Video Evidence**: `test-results/workstream-evidence/videos/tekken6-3d-gameplay-fps.mp4`, `tekken6-3d-fight-fps.mp4`, `tekken6-practice-fps.mp4`

---

## 1. SPU AOT & HLE Milestones
1. **Static SPU entry discovery (`075ad7c5f`)**: `discoverSpuLsEntries()` boosted statically lifted SPU entries from **`1,651 → 3,203`** (+3.1× on `spu_0`) with zero runtime tracing.
2. **100% miss verification (`daeed6aa9`)**: Confirmed `163/163` boot SPU misses live verbatim inside `EBOOT.ps3r` (`148/163` in the 2 `EM_SPU` ELFs; `15/163` in raw `.rodata` SPURS overlays).
3. **NV40 FP16/FP32 aliasing (`9f8854e18`) & `web_msg_dialog` (`0fb332998`)**: Fixed black UI menus and `CELL_SYSUTIL_ERROR_BUSY` spin.
4. **SPU `hot_base` clamp (`92a98ff43`) + Chrome `asmjit` activation (`031fbe047`)**: Eliminated `table index out of bounds` and enabled `SPUWasmRecompiler` in Chrome at **locked `59.5–61.3 FPS`** (`0` `workerErrors`, `0` PPU interpreted).

---

## 2. Verified Live 3D Fight Metrics (Chrome WebGPU + Desktop Dawn Wasm)
- **Root Cause Fixed (`rpcs3/Emu/Cell/lv2/sys_prx.cpp:50-51`)**: Paired `libatrac3plus.sprx` (`0`) + `libatxdec.sprx` (`0`) as LLE (both already precompiled in `firmware-wasm-m64/index.json`). Previously, RPCS3's HLE `cellAtrac.cpp` stub left `CnuSound2Thread` & `bnusCoreDecoderAT3PThread` permanently asleep in `sys_cond_wait`, blocking menu BGM teardown (`sys_fs_close(DATA214.BIN)`) — even on native RPCS3 LLVM!
- **Chrome WebGPU Live 3D Fight (`STAGE 1`, Lars vs Lili)**:
  - `6,703` frames, `2,436,957` draws (`~702` dpf), **`25–34.4 FPS`** live 3D fighting (`41.9 FPS` Character Select, `39–61 FPS` menus)
  - `0` PPU interpreted, `0` `workerErrors`, `0` `unsupported`, `0` `translationFailures`, `167` programs, `213` pipelines
  - Video: `test-results/workstream-evidence/videos/tekken6-3d-fight-fps.mp4` (`1280×720`, `201.6s`)
  - Trace: `web/public/traces/tekken6-3d-fight.json` (`132` entries)
- **M4 iPad Pro Mobile Safari (`iPadOS 27.3.1`, `wasm64 + JSPI + WebGPU`)**:
  - Menus: locked **`59.8–60.2 FPS`** (`16.6–16.7ms`, `p95 16.9–17.8ms`, `180–241 dpf`)
  - Character Select (`Lars` 3D): **`59.6–59.9 FPS`** (`16.7ms`, `569–1,098 dpf`)
  - Stage 1 Live 3D Fight (`Lars vs. Lee` / `Lars vs. Baek`): **`30.3–35.1 FPS`** steady-state (`32.6–33.6ms`, `445–788 dpf`, `4,727` frames, `1.21M` draws, `0` PPU interpreted, `0` `unsupported`, `0` `workerErrors`)
  - Smooth 30 FPS `MediaRecorder` MP4 (`1570×1080`, `17.97s`, `8.5 MB`, zero black screens): `test-results/workstream-evidence/ipad/ipad-tekken6-gameplay.mp4`
  - Live DVT screenshots: `test-results/workstream-evidence/ipad/ipad-tekken6-3d-fight-action.png`
- **Desktop Dawn Wasm (`4,500` frames)**: `dpfMax: 1,291`, `1.325M` draws, `32.76 FPS` gameplay / `43.41 FPS` steady-state, `0` PPU interpreted, `0` `unsupported`, `1,086` `SPUWasmRecompiler` blocks / `194.6M` hot dispatches.
- **Wave-1 + Wave-2 Honest Active-3D Benchmarks (`compositorActive3d`, `dpf >= 100`, `wasm64 + JSPI + WebGPU`)**:
  - **Desktop Chrome WebGPU (`wave2-rebench/tekken6`, `5,471` active-3D samples)**: **`49.6 FPS`** mean (`58.1 FPS` steady 1v1 fight at `699 dpf`, `1% low 20.0 / 30.0 steady`, `p50 16.7ms`, `p95 33.3ms`, `p99 50.0ms`, `gpuFps 58.4`, `0` skipped draws, `0` WGSL failures, `0` PPU interpreted). Inlining `DSYNC`/`SYNC`/`MTSPR`/`FSCRWR` + `force_reenter_aot` cut `spuInstructions` **274×** (`1,090,992,018 → 3,979,665`). Fixed inverted WebGPU `frontFace` winding (`CW`/`CCW`) and NV40 vertex control flow (`BRB`/`CLB`/`BRA`/`CAL`/`RET`), eliminating inside-out faces and black floors.
  - **M4 iPad Pro Mobile Safari (`iPadOS 27.3.1`, `4` SPURS threads, `2,500` shared hot SPU modules, zero Jetsam)**: **`37.9 FPS`** active-3D (`642` samples, `dpfMean 419.4`, `1% low 12.0`, `p50 16.7ms`, `p95 50.0ms`, `0` stalls ≥250ms, `0` PPU interpreted).
  - **60 FPS HUD MP4 Evidence**: `test-results/workstream-evidence/videos/tekken6-3d-fight-v2-fps.mp4` (`1280×720 @ 60 FPS`, `1,067` unique frames / `20.03s`) and `test-results/workstream-evidence/ipad/ipad-tekken6-gameplay-v2.mp4` (`7.71 MB`, M4 iPad Pro).

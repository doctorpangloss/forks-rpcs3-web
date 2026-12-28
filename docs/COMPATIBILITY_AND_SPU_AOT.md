# RPCS3-Web Compatibility, Performance & SPU AOT Playbook

> **Living engineering document** — updated continuously as we diagnose games, improve static/dynamic SPU AOT, and fix HLE/LLE and RSX WebGPU bugs.
> Targets: **`wasm64` + WebGPU + JSPI** (Chrome & Desktop Dawn parity), plus **Asyncify + `SPUWasmRecompiler`** for stock iOS `WKWebView` / Mobile Safari.
> **Per-game profiling & optimization dossiers**: see [docs/games/README.md](./games/README.md).

---

## 1. SPU AOT Strategy & Learnings

### 1.1 Three-Tier SPU Execution Architecture
| Tier | Mechanism | Compile Cost | Throughput | Best For |
|---|---|---|---|---|
| **Tier 1: Static AOT** | `ps3recomp spu-ir` + `discoverSpuLsEntries()` + `scan-disc-spu.mjs` | Offline (0 ms runtime) | ~400–1,200+ MIPS (Wasm SIMD128) | All `EM_SPU` ELFs, firmware SPURS, indirect vtable/switch entries, PSARC/zlib SPU jobs |
| **Tier 2: Direct-to-Wasm Baseline JIT** | `SPUWasmRecompiler` (`spuDecoder=asmjit`, zero LLVM) | < 0.2 ms/block | ~400–1,000 MIPS (Wasm SIMD128; WebKit BBQ/OMG ARM64 JIT on iOS) | Dynamic overlays, runtime-templated SPU jobs, compressed asset decompressors (e.g. Burnout `.BNDL` jobs: **1,030×** fewer interpreted insns) |
| **Tier 3: Interpreter Fallback** | `spu_web_interpreter_loop` (`spuInterpFallback=1`) | 0 ms | ~15–40 MIPS | Cold / one-off SPU utilities and refused blocks |

### 1.2 Static SPU Discovery Rules (`web/scripts/scan-disc-spu.mjs` & `build-title-aot.mjs`)
Stock RPCS3 has **zero** ahead-of-time SPU discovery (it compiles SPU blocks 100% lazily at runtime). For static AOT, we implemented five game-agnostic discovery layers:
1. **Embedded `EM_SPU` ELF extraction** (`\x7fELF\x01\x02`, `e_machine == 0x17`) across decrypted `EBOOT.BIN`, `*.self`, `*.sprx`.
2. **PSARC v1.4 archive unpacking** (`PSAR` magic, TOC + zlib blocks) + recursive scanning.
3. **Zlib-compressed `EM_SPU` ELF scanning** (`0x78 0x9c/0xda/0x01` streams).
4. **Unreachable / indirect SPU entry discovery (`discoverSpuLsEntries`)** inside every 256 KiB `.ls` image (with `--allow-uncompiled-entries` so heuristic data pointers never fail a build):
   - SPU ABI prologues (`stqd $lr, 16($sp)` = `0x24000401`, `ai $sp, $sp, -N`)
   - `ila $rt, imm18` indirect code-address loads (function pointers & switch tables)
   - Post-return (`bi $lr` = `0x35000000`) aligned function starts
   - 32-bit big-endian vtable / dispatch pointer tables
   - *Measured impact on Tekken 6 `EBOOT.BIN`*: **1,651 → 3,203** statically lifted SPU entries (+3.1× on `spu_0`).
5. **Relocatable overlay parameterization**: all game SPU images lift with `--overlay-catalog` (`relocatable = true`), matching live Local Store by `(LS address, instruction-word signature)`.

### 1.3 Open SPU AOT Opportunities
- **Raw `.rodata` SPURS job extraction**: Tekken 6 has 15/163 boot misses (e.g. `0x4c00`..`0x5340`) stored as raw PIC SPURS jobs in `EBOOT.ps3r` outside `EM_SPU` ELF headers; Burnout Paradise stores `.BNDL` SPU decompressor jobs outside `EBOOT.BIN` `EM_SPU` headers (`258 KB` misses). Extending `scan-disc-spu.mjs` with `CellSpursJobHeader` (`eaBinary` + 16-byte aligned `sizeBinary`) resolution in PPU `PT_LOAD` segments will capture these statically too.
- **Static chain runner vs hot-JIT table sync**: Always clamp `chain.table_end = std::min<u32>(0x100000u, hot_base)` and guard `index < hot_base` in `SPUThread.cpp` so sibling SPU workers never jump into an unsynced `SPUWasmRecompiler` table slot (`null function or function signature mismatch`).

---

## 2. HLE / LLE & RSX WebGPU Bug Catalog (Fixed & Open)

### 2.1 Fixed Cross-Game Bugs
| Area | Symptom | Root Cause | Fix & Commit | Games Unblocked |
|---|---|---|---|---|
| **cellMsgDialog** | Infinite `CELL_SYSUTIL_ERROR_BUSY` loop or stalled prompt | No `MsgDialogBase` handler on Web; `state` wasn't set to `Open`; `BUTTON_TYPE_NONE \| DISABLE_CANCEL_OFF` (`type=0x1`) ignored | Implemented `web_msg_dialog` in `rpcs3_web_main.cpp`, added `cell_msg_dialog_has_pending_close()` in `cellMsgDialog.cpp`, auto-dismissed cancelable notices with `CELL_MSGDIALOG_BUTTON_ESCAPE` (`0fb332998`, `9f8854e18`, `453eff0f9`, `92a98ff43`) | **Tekken 6**, **Ridge Racer 7** |
| **cellGcmSys / RSX VBlank** | Infinite `sys_timer_usleep` boot spin (`0x6e6b2c`) | `cellGcmSetSecondVHandler` was a `TODO` stub; never stored or dispatched `second_v_handler` on VBlank | Added `rsx->second_v_handler` and VBlank dispatch on `_gcm_intr_thread` in `RSXThread.{h,cpp}` + `cellGcmSys.cpp` (`0f477022f`) | **Burnout Paradise** |
| **Firmware PRX LLE/HLE Mix** | Crash jumping to guest `PC 0x00000000` inside `libfont.sprx` | `libfont.sprx` was LLE (`0`) while `libfontFT`/`libfreetype`/`libfreetypeTT` were HLE (`1`), leaving `CellFontLibrary` vtable NULL | Set `libfontFT.sprx`, `libfreetype.sprx`, `libfreetypeTT.sprx` to `0` (LLE) in `sys_prx.cpp` matching precompiled `firmware-wasm-m64/` (`b8098e425`) | **Ridge Racer 7** (all `cellFontFT` games) |
| **RSX WebGPU Depth Blit** | Black screen + 100% invalid command buffers after Dolby logo | Partial `copyTextureToTexture` on `Depth24Plus` (`1280×720` from `1408×768`) violates WebGPU spec | Guarded depth `copyTextureToTexture` to full-subresource matching format; added `RenderAttachment` to 2D depth regions; routed partial depth copies to shader depth-blit pass in `WebGPUDirectGSRender.cpp` & `rpcs3-webgpu-renderer.mjs` (`92a98ff43`) | **Ridge Racer 7** |
| **RSX NV40 FP16/FP32 Aliasing** | Black screen on UI/menus despite draws | Fragment shaders wrote `r32[0]` while ROP exported `r16[0]` (`h0`) | Implemented `pack2x16float`/`unpack2x16float` register aliasing in `rpcs3-webgpu-renderer.mjs` (`9f8854e18`) | **Tekken 6** |
| **RSX Vertex Control Flow** | Skipped UI draws (`scalar vertex opcode 9 not translated`) | RSX scalar vertex opcodes `BRA/BRI/CAL/CLI/RET` (`8..12`) threw in translator | Handled `8..12` in `rpcs3-webgpu-renderer.mjs` (`0fb332998`) | **Shadow of the Colossus** |
| **SPU Chain / Hot JIT Sync** | `function signature mismatch` / `table index out of bounds` after dynamic SPU blocks | `RPCS3_STATIC_SPU_LINK` set `chain.table_end = 0x100000u`, bypassing `rpcs3_web_spu_hot_sync()` on sibling SPU workers | Guarded `index < hot_base` and clamped `chain.table_end = std::min<u32>(0x100000u, hot_base)` in `SPUThread.cpp` (`92a98ff43`) | **Burnout Paradise**, **Tekken 6** (all monolithic `asmjit` builds) |
| **Chrome `play.html` `SPUWasmRecompiler` Clobber** | `spuDecoder=asmjit` silently ran as `"static"` in Chrome, causing 4.83B SPU interpreted insns & Burnout FIFO desync at flip 4049 | `rpcs3-runtime-session.mjs:54` unconditionally rewrote `spuDecoder` to `"static"` whenever `strictAot: true` | Preserved `overrides.spuDecoder === "asmjit"` under `strictAot: true` in `web/public/rpcs3-runtime-session.mjs` + regression test in `web/tests/tekken6-sotc-fixes.test.mjs` | **Burnout Paradise** (3.5× faster load, 0 FIFO desyncs, live 3D driving!), **Tekken 6** (locked 60 FPS) |
| **RSX WebGPU Direct Renderer (5 fixes)** | Dynamic vertex corruption/spikes, invalid depth-only clears, stale scissor rects, self-blit hazards, FP16 `pow()` NaNs | (1) `m_transient_ring` double-allocation could grow & invalidate `transient_offset`; (2) `get_clear_pipeline` emitted `@location(0)` when `targets.colors.empty()`; (3) `end()` & `clear_surface()` ignored `rsx::rtt_config_valid` after `get_scissor`; (4) `scaled_image_from_memory` lacked `src_view == dst_view` scratch copy; (5) `blit_wgsl` ran `pow()` on unclamped negative FP16 | Upfront `combined_guard` ring reservation, depth-only `@builtin(frag_depth)` clear shader, `rtt_config_valid` guard after `get_scissor`, self-blit scratch copy, and `max(color.rgb, vec3f(0.0))` in `WebGPUDirectGSRender.cpp` | **Ridge Racer 7**, **3D Dot Game Heroes**, **Burnout Paradise**, **Tekken 6** |

### 2.2 Open Bugs & Next Optimization Targets
1. **Burnout Paradise dark car panels & flat road shading**: In live 3D Paradise City driving, HUD/sky/minimap/particles/skidmarks/geometry render cleanly, while car bodies render dark with bright specular rims and road surfaces appear flat (`unsupported` draw/feature count is high — likely missing cubemap/reflection/texture format or blend feature in `WebGPUDirectGSRender.cpp`).
2. **RSX WebGPU Stencil & Depth Texture Sampling**:
   - `host_format_d24s8` currently maps to `Depth24Plus` (no stencil aspect); switching to `Depth24PlusStencil8` + stencil state/ops + `WGPUTextureAspect_DepthOnly` views will fix stencil-masked clears/post-FX/cutouts.
   - `alias_surface_texture` currently skips `is_depth_surface()` because the main texture bind group layout uses `WGPUTextureSampleType_Float`; adding a depth-to-filterable-color scratch pass (or unfilterable/depth sampler path) will enable games that sample depth buffers directly (DoF, shadows, fog).
3. **Fallback JS renderer vertex control flow**: `web/public/rpcs3-webgpu-renderer.mjs:349-361` drops `CAL`/`CLI`/`RET` and conditional `BRA`/`BRI` (`cond !== 7`) — only affects the packet fallback path (`WebGPUDirectGSRender` uses C++ WGSL).
4. **Tekken 6 Practice/Arcade stage load**: With `SPUWasmRecompiler` active, Tekken 6 now reaches Main Menu & Offline Mode → Practice `NOW LOADING` at locked **60.0 FPS** (`0` errors); next step is a dedicated Helium driver pass through character select into a 3D fight.
5. **Virtua Fighter 5 mandatory HDD install**: Runs 100% strict AOT (`0` SPU misses) and performs a one-time PS3 HDD install (`thr_transferdata` to `/dev_hdd0/game/BLES00029/`).

---

## 3. Verified Game Compatibility Matrix (`wasm64` + Chrome WebGPU)

| Game | ISO Size | Static SPU ELFs | Status | Active FPS | Verified Artifacts |
|---|---|---|---|---|---|
| **LittleBigPlanet 2** | ~7 GB | Full stock + overlays | **Playable 3D** | 25–30 FPS | `test-results/workstream-evidence/videos/lbp2-wasm64-fps.mp4` |
| **3D Dot Game Heroes (EU)** | 3.4 GB | 26 `EM_SPU` (501 KB) | **Playable 3D** (`6,821` frames, `1.97M` draws, `0` errors) | **28.7 avg / 32.0 max FPS** (locked 30) | `web/public/traces/3ddot-3d-world.json`, `videos/3ddot-3d-gameplay-fps.mp4` |
| **Ridge Racer 7 (Asia)** | 7.0 GB | 42 `EM_SPU` (914 KB) | **Playable 3D Racing** (`15,106` frames, `6.65M` draws, `0` errors) | **52.0 avg / 60.6 max FPS** | `web/public/traces/rr7-3d-race.json`, `videos/rr7-3d-gameplay-fps.mp4` |
| **Burnout Paradise (EU)** | 3.2 GB | 2 `EM_SPU` (123 KB) | **Playable 3D Open-World Driving** (`10,416` frames, `19.39M` draws, `0` errors) | **15.8–33.8 FPS** (open road peak 33.8) | `web/public/traces/burnout-3d-drive.json`, `videos/burnout-3d-gameplay-fps.mp4` |
| **Tekken 6 (EU)** | 12 GB | 2 `EM_SPU` (126 KB, 3,203 lifted entries) | **Menus & Practice Loading** (`4,916` frames, `288.8k` draws, `0` errors, `asmjit` active) | **59.5 avg / 61.3 max FPS** (locked 60) | `web/public/traces/tekken6-3d-gameplay.json`, `videos/tekken6-3d-gameplay-fps.mp4` |
| **Virtua Fighter 5 (EU)** | 4.0 GB | 4 `EM_SPU` (297 KB) | **HDD Install** (`strictAotVerified: true`, 0 SPU misses) | **~55 FPS** | `videos/vf5-wasm64-fps.mp4` |
| **Shadow of the Colossus** | 12 GB | 8 `EM_SPU` (`Shadow.self`, 218 KB) | **Collection Launcher** | **60 FPS** | `static-sotc-m64` |

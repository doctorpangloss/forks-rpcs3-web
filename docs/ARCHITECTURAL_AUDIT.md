# RPCS3-Web Architectural Audit (`86f453f67..HEAD`)

Deep audit of the `217`-file fork diff from upstream RPCS3 across `rpcs3/Emu/Cell/`, `rpcs3/Emu/Memory/`, `rpcs3/Emu/RSX/WG/`, `rpcs3/util/`, `Utilities/`, and `web/`.

---

## 1. Wave-1 Root Causes Mitigated

### 1.1 SPU `DSYNC`/`SYNC`/`FSCRWR`/`MTSPR` Bail-to-Interpreter + `at_branch_target = false` Straight-Line Trap
- **Locations**: `rpcs3/Emu/Cell/SPUWasmRecompiler.cpp:713–723`, `rpcs3/Emu/Cell/SPUThread.cpp:4559, 4946–4952`.
- **Mistake**: `DSYNC` (after nearly every MFC DMA), `SYNC`, `FSCRWR` (math/skinning prologues), and `MTSPR` called `bail_to_interpreter()`. When `spu_web_interpreter_loop` ran that 1 non-branching instruction, `at_branch_target = !table.decode(op)(spu, {op})` became `false`, disabling AOT/hot-JIT re-entry until the next taken branch — trapping Tekken 6 (`1.09B` SPU insts) and Burnout Paradise (`406M` SPU insts) in the interpreter.
- **Mitigation**: Inline `DSYNC` (fence/no-op), `SYNC` (clean block exit at `m_pc + 4`), `MTSPR` (no-op), and `FSCRWR` (no-op matching `FSCRRD == 0`), and preserve `at_branch_target = true` after any genuine 1-instruction `interpret_tail` bail (`STOP`, `STOPD`, `BI(de)`, `BISLED`, `HEQ*`, `IRET`).

### 1.2 6× Duplicated Synchronous `new WebAssembly.Module(bytes)` Across SPU Workers & iPad SPU Starvation
- **Locations**: `web/host/rpcs3_web_pre.js:283–312`, `rpcs3/Emu/Cell/SPUThread.cpp:10463`, `rpcs3/Emu/Cell/SPUWasmRecompiler.cpp:2574, 2619`.
- **Mistake**: Every SPU pthread worker independently compiled every hot SPU module synchronously (`6 × 1,761 = 10,566` compilations in Tekken 6; `29,664` in Burnout), multiplying stalls and Safari JSC JIT memory by 6× and forcing compact-heap iPad caps (`2` SPURS threads, `900` hot modules).
- **Mitigation**: Compile each hot SPU `WebAssembly.Module` once, broadcast the structured-cloneable `WebAssembly.Module` handle across SPU workers via `postMessage` (sharing a single native JIT allocation in both V8 and JSC), instantiate lazily per worker on first dispatch (`rpcs3_web_spu_hot_ensure`), and restore iPad compact-heap capacity (`4` SPURS threads, `2,500` hot modules).

### 1.3 `vm::web_track_page_versions` Permanently Poisoning `g_web_flat_fast_write_4k`
- **Locations**: `rpcs3/Emu/Memory/vm.{h,cpp}:280–289, 343–358`, `rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.cpp:3705–3808`.
- **Mistake**: Probing candidate static vertex streams (`mutations < 2`) permanently set `g_web_version_tracked` with no untrack path, clearing `g_web_flat_fast_write_4k` forever. Dynamic SPU-skinned vertex buffers and ring buffers forced every subsequent PPU inline store and SPU MFC `PUT` DMA onto `web_note_write_slow` + atomic RMW contention even after `mutations >= 2` routed them to `m_transient_ring`.
- **Mitigation**: Split pinned tracking (`g_web_version_tracked` for textures/FP ucode) from transient stream tracking (`g_web_stream_version_tracked`), untracking stream pages as soon as `mutations >= 2` to restore `g_web_flat_fast_write_4k = 1`.

### 1.4 High-`dpf` RSX Bind-Group Stack Zeroing & `logic_op` `2.32M` False-Unsupported Count
- **Locations**: `rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.cpp:3574–3608`.
- **Mistake**: Every `end()` call zeroed `1.8 KB` of `WGPUBindGroupEntry[32]` before probing `m_draw_bind_groups` (`99.97%` hit rate), and `state.logic_op_enabled` counted `CELL_GCM_COPY (0x1503)` / `NOOP (0x1505)` / `CLEAR (0x1500)` as `unsupported` (`2.32M` hits in Burnout Paradise).
- **Mitigation**: 1-entry MRU + key-only lookup before allocating `WGPUBindGroupEntry[32]`, and semantic handling of `COPY`, `NOOP` (`colorWriteMask = 0`), and `CLEAR` (`Zero/Zero` blend).

### 1.5 PPU `cia == 0` / `0xfffffffc` Unmapped Sink-Page Trap
- **Locations**: `rpcs3/Emu/Cell/PPUThread.cpp`, `rpcs3/Emu/Memory/vm.cpp:335`.
- **Mistake**: PPU threads at startup/exit with `cia == 0` probed `cia - 4 = 0xfffffffc` through the sink page, triggering bogus unmapped-memory boundary dumps on every title.
- **Mitigation**: Guard `cia == 0` cleanly before probing `cia - 4`.

---

## 2. Wave-2 Mitigations Implemented & Architectural Invariants Proven

### 2.1 `atomic16_mutex` Cache-Line False Sharing & SPU LS Stride Aliasing — **MITIGATED**
- **Locations**: `rpcs3/util/atomic.cpp:64–112`, `rpcs3/Emu/Cell/lv2/sys_mutex.h:42–49, 178`.
- **Issue**: `static std::mutex locks[256]` packed ~16 mutexes onto each 64-byte CPU cache line (false sharing across cores), and `(ptr >> 4) & 255` had no high-bit mixing — so identical offsets across all 6 `0x40000`-byte SPU Local Stores (`0x40000 % 0x1000 == 0`) hashed to the exact same mutex.
- **Invariant Proven**: A lock-free seqlock on `atomic_load16_web` is **unsafe** against RPCS3's `lv2_mutex::control` (`atomic_t<control_data_t>`), because `lv2_mutex::reown()` directly mutates the 32-bit sub-field `control.raw().owner` via `atomic_storage<u32>::release` outside `atomic_store16_web`.
- **Mitigation**: Upgraded to `1,024` cache-line-isolated `alignas(64) atomic16_stripe` mutexes with high-bit pointer mixing `((v >> 4) ^ (v >> 12) ^ (v >> 18)) & 1023`, eliminating both cache-line false sharing and SPU LS stride collisions while preserving exact `SEQ_CST` serialization.

### 2.2 `cellGcmCallback` Raw `busy_wait()` Ring Spin — **MITIGATED**
- **Locations**: `rpcs3/Emu/Cell/Modules/cellGcmSys.cpp:1571–1596`.
- **Issue**: When the default 32 KB GCM ring filled, PPU spun indefinitely in `busy_wait()` burning 100% CPU instead of yielding to the RSX worker.
- **Invariant Proven**: `RSXFIFO.cpp` updates `m_ctrl->get.release(...)` without `.notify_all()`, so an untimed `thread_ctrl::wait_on(ctrl.get, ...)` would deadlock.
- **Mitigation**: Replaced raw `busy_wait()` with a 32-iteration `busy_wait()` spin followed by timed `thread_ctrl::wait_on(ctrl.get, rawGet, 250)` (`250 µs` bounded futex wait).

### 2.3 Direct C-ABI PPU HLE `cmd_queue` Unwind Invariant & Log Spam — **MITIGATED**
- **Locations**: `rpcs3/Emu/Cell/PPUThread.cpp:2330–2356, 2683–2728`.
- **Invariant Proven**: HLE functions such as `cellSysmoduleLoadModule` (`fnid=0x744680a2`) enqueue PRX/callback commands onto `ppu.cmd_list` (`cmd_push`) and set non-stop flags on `ppu.state` specifically so `exec_task_slice()` unwinds back to `ppu_thread::cpu_task()` to drain `cmd_queue` *before* resuming `expected_ret`. Draining `ppu.check_state()` inside `ppu_web_direct_hle_fnid` skipped `cmd_queue` and caused null OPD (`0x00000000`) jumps.
- **Mitigation**: Preserved exact `if (!target_pc || state)` and `if (!final_state)` unwind semantics while suppressing noisy `stderr` logs on expected terminal/callback unwinds (`fnid == 0xaff080a4u`, `is_stopped`, `cpu_flag::ret`).

### 2.4 Remaining Wave-3 Targets (Future Work)
- **RSX Stencil Operations & Vertex Texture Fetch (`TXL`)**: Wire `WebGPUCommand.h:91–106` stencil state into `WGPUDepthStencilState` (`Depth24PlusStencil8` when stencil enabled) and add `TXL` vertex texture sampling (`WebGPUDirectGSRender.cpp:2573, 2737, 2821`).
- **Static Monolithic SPU Misses (PIC Relocation & Archive Extractors)**: Add content-hash / PIC-relocatable SPU job lookup and Criterion `.bndl` / Namco `.arc` extractors in `web/scripts/scan-disc-spu.mjs`.
- **RSX Pipeline Pre-Warm & Dynamic Texture Pooling**: Pool transient dynamic textures by `(size, format, dims)` to avoid same-frame retire/recreate churn (`WebGPUDirectGSRender.cpp:2885–2931`).

---

## 3. Verified Honest Active-3D Results (Wave-1 + Wave-2)

All FPS figures below are honest compositor `rAF` + presented-frame intervals (`compositorActive3d`, `dpf >= 100`) paired with passive `queue.onSubmittedWorkDone()` GPU completion metrics (`gpuFps`), `strictAot=1`, `wasm64 + JSPI + WebGPU`:

| Game | Platform | Active-3D FPS (`compositorActive3d`) | Steady FPS / `1% low` | `p50` / `p95` ms | `gpuFps` | `dpfMean` | PPU / SPU Interp | 60 FPS HUD MP4 Evidence |
|---|---|---:|---|---:|---:|---:|---|---|
| **Tekken 6 (EU)** | Chrome WebGPU | **`49.6 FPS`** (`5,471` samples; was `41.1`) | **`58.1 FPS`** / `20.0 (30.0 steady)` | `16.7 / 33.3` | `58.4` | `523–699` | `0` / `3.98M` (**274×** drop from `1.09B`) | `videos/tekken6-3d-fight-v2-fps.mp4` |
| **Tekken 6 (EU)** | **M4 iPad Pro** | **`37.9 FPS`** (`642` samples, zero Jetsam) | `29.8–60.0 FPS` / `12.0–19.8` | `16.7 / 50.0` | `26.9–59.5` | `419.4` | `0` / `7.65M` | `ipad/ipad-tekken6-gameplay-v2.mp4` |
| **Burnout Paradise (EU)** | Chrome WebGPU | **`16.4 FPS`** (`1,543` samples; **+25.2%** vs `13.1`) | `16.3–25.3 FPS` / `6.0–8.6` | `50.0 / 66.7` | `16.2` | `3,529.1` | `0` / `141.1M` (**2.9×** drop from `406M`) | `videos/burnout-3d-drive-v2-fps.mp4` |
| **3D Dot Game Heroes** | Chrome WebGPU | **`29.8 FPS`** (`1,269` samples, `0` stalls ≥250ms) | **`30.0 FPS`** / **`30.0`** | `33.3 / 33.3` | `30.0` | `142.5` | `0` / `101k` | `videos/3ddot-active-play-v2-fps.mp4` |
| **3D Dot Game Heroes** | **M4 iPad Pro** | **`29.9 FPS`** (`1,060` samples, **`0` stalls ≥100ms**) | **`30.0 FPS`** / `20.0` | `33.3 / 33.8` | `29.5` | `648.5` | `0` / `125k` | `ipad/ipad-3ddot-overworld-v3.mp4` |
| **Ridge Racer 7 (Asia)** | Chrome WebGPU | **`48.9 FPS`** (`5,762` samples; **`60.0 FPS`** steady) | **`60.0 FPS`** / **`60.0`** | `16.7 / 16.7` | `60.0` | `397.8` | `0` / **`12`** | `videos/rr7-3d-race-v2-fps.mp4` |
| **LittleBigPlanet 2** | **M4 iPad Pro** | Boots (`1,538` frames, zero Jetsam), stalls at intro `dpf=2` | `p50 33.3ms` pre-stall | `33.3 / 50.0` | `20.1` | `2` | `0` / `1.24M` | `ipad/ipad-lbp2-v2.summary.json` |

---

## 4. Game Suite & Trace Matrix

| Title | ISO (`/home/administrator/Downloads/ps3-roms/`) | Static `wasm64` Core | Traces Ready |
|---|---|---|---|
| **Tekken 6** | `Tekken 6 (Europe)...iso` (12 GB) | `static-tekken6-m64` | `tekken6-3d-fight.json`, `tekken6-3d-gameplay.json`, `tekken6-practice.json` |
| **3D Dot Game Heroes** | `3D Dot Game Heroes (Europe).iso` (3.4 GB) | `static-3ddot-m64` | `3ddot-active-play.json`, `3ddot-3d-world.json`, `3ddot-gameplay.json` |
| **Ridge Racer 7** | `Ridge Racer 7 (Asia)...iso` (7.0 GB) | `static-rr7-m64` | `rr7-3d-race.json` |
| **Burnout Paradise** | `Burnout Paradise (Europe).iso` (3.2 GB) | `static-burnout-m64` | `burnout-3d-drive.json` |
| **LittleBigPlanet 2** | In library + iPad OPFS | `static-lbp2-m64` | `lbp2-gameplay.json`, `lbp2-intro.json` |
| **Shadow of the Colossus** | `Ico & SotC Collection...iso` (12 GB) | `static-sotc-m64` | `sotc-3d-gameplay.json` |
| **Virtua Fighter 5** | `Virtua Fighter 5 (Europe)...iso` (4.0 GB) | `static-vf5-m64` | *(trace pending)* |
| **5 New PS3 Exclusives** | Downloaded `.7z` in `/home/administrator/Downloads/`: Demon's Souls, Puppeteer, Folklore, inFamous, Gran Turismo 5 | *(extraction/build queued)* | *(pending)* |

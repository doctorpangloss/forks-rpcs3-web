# Ridge Racer 7 (Asia, En/Ja) — Profile & Optimization Dossier

- **Core**: `web/public/core/static-rr7-m64/rpcs3-rr7-m64.mjs` (`wasm64` + JSPI)
- **ISO**: `/opfs/games/Ridge Racer 7 (Asia) (En,Ja).iso` (`7.0 GB`, 42 static `EM_SPU` ELFs = `914 KB`)
- **Reusable Trace**: `web/public/traces/rr7-3d-race.json` (boot → title → course/car select → Rave City Riverfront 3D race)
- **Video Evidence**: `test-results/workstream-evidence/videos/rr7-3d-gameplay-fps.mp4`
- **Profile Artifacts**: `test-results/workstream-evidence/profiles/rr7/desktop-profile*.json`

---

## 1. HLE / LLE & RSX Fixes That Unblocked Playable 60 FPS Racing
1. **Firmware PRX LLE alignment (`b8098e425`)**: Switched `libfontFT.sprx`, `libfreetype.sprx`, and `libfreetypeTT.sprx` to LLE (`0`) in `sys_prx.cpp` matching `libfont.sprx`, fixing the NULL `CellFontLibrary` vtable jump (`PC 0x00000000`).
2. **Cancelable notice dialog auto-dismiss (`92a98ff43`)**: Auto-dismissed `BUTTON_TYPE_NONE | DISABLE_CANCEL_OFF` HDD notice in `web_msg_dialog::Create` with `CELL_MSGDIALOG_BUTTON_ESCAPE`.
3. **Partial `Depth24Plus` copy -> depth-blit pass (`92a98ff43`)**: Fixed 100% invalid command buffers after the Dolby logo when copying `1280×720` out of a `1408×768` depth surface.
4. **5 RSX Direct Renderer fixes (`031fbe047`)**: `m_transient_ring` double-allocation guard, depth-only clear WGSL, `rtt_config_valid` scissor check, self-blit scratch copy, clamped `pow()` — eliminated black car spikes on Rave City Riverfront.

---

## 2. Apples-to-Apples Before/After Profile (Desktop Dawn Wasm, 6,500 frames, `1.47M` draws)

| Phase (Mean µs/frame) | Before (`desktop-profile.json`) | After Pass 1 (`desktop-profile-after.json`) | Speedup |
|---|---:|---:|---:|
| **`drawSetup`** | `1,275.6 µs` | **`183.7 µs`** | **6.94× faster (-85.6%)** |
| **`drawTextures`** | `291.4 µs` | **`220.4 µs`** | **-24.3%** |
| **`drawEncode`** | `1,186.3 µs` | **`953.2 µs`** | **-19.6%** |
| **`submit`** | `268.3 µs` | **`179.3 µs`** | **-33.2%** |
| **`present`** | `61.3 µs` | **`38.8 µs`** | **-36.8%** |
| **Total Active RSX CPU/frame** | `3,689.1 µs` | **`2,076.1 µs`** | **1.78× faster (-43.7%)** |
| **Gameplay FPS** | `59.01 FPS` | **`59.60 FPS`** (60 FPS cap!) | **Locked 60 FPS** |
| **PPU / SPU Interpreted** | `0` / `0` | **`0` / `0`** | **100% AOT (`1` hot block)** |

---

## 3. Wave-1 + Wave-2 Honest Chrome WebGPU Active-3D Benchmark (`wave2-rebench/rr7`)
- **Steady-State**: **Locked `60.0 FPS`** (`1% low 60.0`, `p50/p95/p99/max 16.7ms`, `gpuFps 60.0`, `dpf 504`, `9,193` frames, `2.54M` draws, `0` skipped draws, `0` `unsupported`, `0` `translationFailures`, `0` PPU interpreted, **`12`** SPU interpreted). Full `compositorActive3d` (`5,762` samples, `dpfMean 397.8`, including the one-time loading transition): `48.9 FPS`, `1% low 30.0`, `p50/p95 16.7ms`.
- **60 FPS HUD MP4 Evidence**: `test-results/workstream-evidence/videos/rr7-3d-race-v2-fps.mp4` (`1280×720 @ 60 FPS`, `1,202` unique frames / `20.05s` = **`60.0` unique FPS**).

## 4. Next Optimization & Visual Targets
- **Stencil buffer (`Depth24PlusStencil8`)**: Upgrade `host_format_d24s8` from `Depth24Plus` to `Depth24PlusStencil8` + stencil ops to resolve any remaining HUD/post-FX cutout ghosting during multi-car races.
- **Zero SPU WGSL needed**: All 42 `EM_SPU` ELFs compile statically to Tier 1 Wasm SIMD128 with `0` PPU interpreted and only `12` SPU instructions interpreted (`1` hot block).

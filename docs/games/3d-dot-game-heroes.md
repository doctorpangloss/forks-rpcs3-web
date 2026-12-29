# 3D Dot Game Heroes (Europe) — Profile & Optimization Dossier

- **Core**: `web/public/core/static-3ddot-m64/rpcs3-3ddot-m64.mjs` (`wasm64` + JSPI)
- **ISO**: `/opfs/games/3ddot.iso/3D Dot Game Heroes (Europe).iso` (`3.4 GB`, 26 static `EM_SPU` ELFs = `501 KB`)
- **Reusable Traces**:
  - `web/public/traces/3ddot-3d-world.json` (boot → title → castle narration)
  - `web/public/traces/3ddot-active-play.json` (122 entries: boot → character select → skip narration → live 3D Dotnia overworld movement, castle stairs dialogue, giant sword swings, enemy encounter)
- **Video Evidence**: `test-results/workstream-evidence/videos/3ddot-active-play-fps.mp4` (`9,409` frames, `3.78M` draws)

---

## 1. Honest Active-3D Benchmarks (Desktop Dawn Wasm, `6,200` frames, `4,098` active 3D frames, `dpfMean=455`)

| Metric | Before Pass 3 (`active-3d-baseline.json`) | After Pass 3 + Index Cache (`active-3d-pass3.json`) | Improvement |
|---|---:|---:|---:|
| **`indexUploadBytes`** | `8.70 GB` (`8,699,292,676`) | **`1.11 MB` (`1,111,592`)** | **7,826× reduction (-99.987%)** |
| **`ringUploadBytes`** | `16.49 GB` | **`7.47 GB`** | **-54.7%** |
| **`submitUploads`** | `1,108.4 µs/frame` | **`252.5 µs/frame`** | **4.39× faster (-77.2%)** |
| **`submitQueue`** | `1,122.7 µs/frame` | **`515.9 µs/frame`** | **2.18× faster (-54.1%)** |
| **Active 3D `p95Ms` / `p99Ms`** | `62.60 ms` / `82.25 ms` | **`55.66 ms` / `69.66 ms`** | **-11.1% p95 / -15.3% p99** |
| **Active 3D `fps` (`p50Ms`)** | `23.94 FPS` (`37.62 ms`) | **`25.14 FPS` (`37.41 ms`)** | **+5.0%** (79% PPU/VBlank-bound) |
| **`unsupported` RSX count** | `0` (fixed by Depth-RTT sampling; was `1,025,813`!) | **`0`** (`surfaceHits: 649,825`, `strictAotVerified: true`) | **100% resolved** |

- **M4 iPad Pro Mobile Safari (`iPadOS 27.3.1`, `wasm64 + JSPI + WebGPU`)**: Title screen locked **`30.05 FPS`** (`0` PPU/SPU interpreted, `0` errors), full-color overworld/desert/lava dungeon gameplay (`ipad-3ddot-live-1.png`, `ipad-3ddot-gameplay.mp4`). Note: attract-mode `DEMO PLAY` is a 1-dpf `cellVdec` software-decoded FMV (`5.5–13.2 FPS`), not 3D rendering.

---

## 2. Wave-1 + Wave-2 Honest Active-3D Benchmarks (Chrome WebGPU & M4 iPad Pro)
- **Desktop Chrome WebGPU (`wave2-rebench/3ddot`, `1,269` active-3D samples)**: **`29.8 FPS`**, **`1% low 30.0`**, **`p50/p95/p99 33.3ms`**, **`0` stalls ≥250ms**, `dpfMean 142.5`, `0` PPU interpreted, `101k` SPU interpreted, `0` `unsupported`, `0` `translationFailures`.
- **M4 iPad Pro Mobile Safari (`ipad-3ddot-overworld-v3.summary.json`, `1,060` active-3D samples in 3D Dotnia Castle overworld at `648.5 dpf` mean / `666 dpf` peak)**: **Locked `29.9–30.0 FPS`**, `1% low 20.0`, `p50 33.3ms`, `p95 33.8ms`, `max 93ms`, **`0` stalls ≥100ms**, `gpuFps 29.5`, `jetsamReloaded: false`, `0` PPU interpreted.
- **Visual Fix Verified**: Fixing inverted WebGPU `frontFace` winding (`CW`/`CCW`) resolved the black horizontal ground/grass/water surfaces in the 3D Dotnia Castle overworld (verified visually in `ipad-3ddot-overworld-v3.mp4`!).
- **60 FPS HUD MP4 Evidence**: `test-results/workstream-evidence/videos/3ddot-active-play-v2-fps.mp4` (`1280×720 @ 60 FPS`, `604` unique frames / `20.03s`) and `test-results/workstream-evidence/ipad/ipad-3ddot-overworld-v3.mp4` (`1280×720 @ 60 FPS`, `832` unique frames / `26.91s`).

# Per-Game Compatibility, Profiling & Optimization Dossiers

Each PS3 title has its own dossier below following a standard workflow so we can scale profiling, SPU AOT / WGSL lifting, and HLE/RSX bug fixing across many games:

1. **Static SPU Discovery** (`node web/scripts/scan-disc-spu.mjs` + `build-title-aot.mjs --scan-spu`)
2. **Interactive Playthrough & Trace Capture** (`record-gameplay-video.mjs --drive` -> `web/public/traces/<game>.json`)
3. **Detailed Frame-Timing & SPU Profiling** (`run-desktop-wasm.mjs --jspi --direct-webgpu --frame-timing detailed --spu-fallback-hist`) -> `test-results/workstream-evidence/profiles/<game>/`
4. **Root-Cause Attribution** (separate cross-game RSX/PPU/SPU wins from game-specific HLE or SPU→WGSL candidates)
5. **Before/After Verification** (Desktop Dawn Wasm + Chrome WebGPU parity + native `rpcs3` build)

## Title Index (Honest Compositor Active-3D `dpf >= 100` + `gpuFps`, Wave-2)

| Game | Core Bundle | Status | Active-3D FPS (Chrome / M4 iPad Pro) | PPU / SPU Interp | Dossier |
|---|---|---|---:|---|---|
| **Tekken 6 (EU)** | `static-tekken6-m64` | **Playable Live 3D Fight (Chrome & M4 iPad Pro)** | **`49.6` (`58.1` steady) / `37.9` iPad** | `0` PPU / `3.98M` SPU (**274×** drop) | [tekken-6.md](./tekken-6.md) |
| **3D Dot Game Heroes (EU)** | `static-3ddot-m64` | **Locked 30 FPS 3D Overworld (Chrome & M4 iPad Pro)** | **`29.8` (`30.0` 1% low) / `29.9` iPad (`0` stalls ≥100ms)** | `0` PPU / `101k` SPU | [3d-dot-game-heroes.md](./3d-dot-game-heroes.md) |
| **Ridge Racer 7 (Asia)** | `static-rr7-m64` | **Locked 60 FPS 3D Racing (Chrome)** | **`60.0` steady (`48.9` full window)** | `0` PPU / **`12`** SPU | [ridge-racer-7.md](./ridge-racer-7.md) |
| **Burnout Paradise (EU)** | `static-burnout-m64` | **Playable 3D Open-World Driving (`3,529 dpf`)** | **`16.4` (+25.2% vs `13.1` baseline)** | `0` PPU / `141.1M` SPU (**2.9×** drop) | [burnout-paradise.md](./burnout-paradise.md) |

See also the master architecture & cross-game playbook: [../COMPATIBILITY_AND_SPU_AOT.md](../COMPATIBILITY_AND_SPU_AOT.md) and [../ARCHITECTURAL_AUDIT.md](../ARCHITECTURAL_AUDIT.md).

# Per-Game Compatibility, Profiling & Optimization Dossiers

Each PS3 title has its own dossier below following a standard workflow so we can scale profiling, SPU AOT / WGSL lifting, and HLE/RSX bug fixing across many games:

1. **Static SPU Discovery** (`node web/scripts/scan-disc-spu.mjs` + `build-title-aot.mjs --scan-spu`)
2. **Interactive Playthrough & Trace Capture** (`record-gameplay-video.mjs --drive` -> `web/public/traces/<game>.json`)
3. **Detailed Frame-Timing & SPU Profiling** (`run-desktop-wasm.mjs --jspi --direct-webgpu --frame-timing detailed --spu-fallback-hist`) -> `test-results/workstream-evidence/profiles/<game>/`
4. **Root-Cause Attribution** (separate cross-game RSX/PPU/SPU wins from game-specific HLE or SPU→WGSL candidates)
5. **Before/After Verification** (Desktop Dawn Wasm + Chrome WebGPU parity + native `rpcs3` build)

## Title Index

| Game | Core Bundle | Status | Active FPS | PPU / SPU Interp | Dossier |
|---|---|---|---:|---|---|
| **Burnout Paradise (EU)** | `static-burnout-m64` | Playable 3D Open-World Driving | **15.8–33.8 FPS** | `0` PPU / `SPUWasmRecompiler` | [burnout-paradise.md](./burnout-paradise.md) |
| **Ridge Racer 7 (Asia)** | `static-rr7-m64` | Playable 3D Racing | **59.6 FPS** (locked 60) | `0` PPU / `0` SPU | [ridge-racer-7.md](./ridge-racer-7.md) |
| **3D Dot Game Heroes (EU)** | `static-3ddot-m64` | **Playable 3D (Desktop Chrome & M4 iPad Pro Mobile Safari!)** | **30.0 FPS (M4 iPad Pro)** / **18–30.5 FPS (Chrome)** | `0` PPU / `0` SPU | [3d-dot-game-heroes.md](./3d-dot-game-heroes.md) |
| **Tekken 6 (EU)** | `static-tekken6-m64` | **Playable Live 3D Fight (Arcade Stage 1)** | **25–34.4 FPS** fight / **60 FPS** menus | `0` PPU / `SPUWasmRecompiler` | [tekken-6.md](./tekken-6.md) |

See also the master architecture & cross-game playbook: [../COMPATIBILITY_AND_SPU_AOT.md](../COMPATIBILITY_AND_SPU_AOT.md).

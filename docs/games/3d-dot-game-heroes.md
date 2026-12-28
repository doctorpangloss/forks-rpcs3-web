# 3D Dot Game Heroes (Europe) — Profile & Optimization Dossier

- **Core**: `web/public/core/static-3ddot-m64/rpcs3-3ddot-m64.mjs` (`wasm64` + JSPI)
- **ISO**: `/opfs/games/3ddot.iso/3D Dot Game Heroes (Europe).iso` (`3.4 GB`, 26 static `EM_SPU` ELFs = `501 KB`)
- **Reusable Traces**:
  - `web/public/traces/3ddot-3d-world.json` (boot → title → castle narration)
  - `web/public/traces/3ddot-active-play.json` (122 entries: boot → character select → skip narration → live 3D Dotnia overworld movement, castle stairs dialogue, giant sword swings, enemy encounter)
- **Video Evidence**: `test-results/workstream-evidence/videos/3ddot-active-play-fps.mp4` (`9,409` frames, `3.78M` draws)

---

## 1. Current Verified Metrics (Chrome WebGPU)
- **FPS**: **`24.8–30.5 FPS`** (locked 30 FPS target) across `9,409` frames (`600` draws/flip in active 3D overworld)
- **PPU / SPU Interpretation**: **`0` PPU / `0` SPU** (`strictAotVerified: true`, `0` `workerErrors`)
- **RSX Backend Stats**: `programs: 57`, `pipelines: 66`, `textureUploads: 6,015`, `textureHits: 3,199,367`, `surfaceHits: 390,965`, `translationFailures: 0`, **`unsupported: 1,025,813`**.

---

## 2. Visual & Compatibility Diagnosis
- **Title Screen**: Reference quality — bright voxel terrain, blue sky, water reflections, crisp gold castle doors, smooth tilt-shift depth-of-field.
- **Active 3D Overworld**: Full player control, smooth camera pan, giant sword swings, and enemy encounters work at ~28–30 FPS, **but** horizontal ground/grass/water surfaces and HUD hearts/MP bar render pitch black while white dialogue text is `#FFFFFF`.
- **Root Cause Lead**: Strongly correlates with **`unsupported: 1,025,813`** appearing specifically when gameplay 3D shaders load (depth-texture sampling for tilt-shift DoF/shadows or stencil/logic-op mask). Next step: add depth-to-filterable-color scratch aliasing in `alias_surface_texture` and `Depth24PlusStencil8` support.

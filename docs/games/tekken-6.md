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

## 2. Open Blocker: `ARCADE BATTLE` & `PRACTICE` Stall at `dpf = 10`
- **Symptom**: Selecting either `ARCADE BATTLE` or `PRACTICE` transitions to a black screen locked at `59.8 FPS` and **exactly `10` draws/flip** (`programs: 21`, `pipelines: 25`, `textureUploads` frozen, `workerErrors: []`). `NOW LOADING` also remains visible in the corner during `OFFLINE MODE` menu navigation.
- **Console Signature**:
  - `RPCS3 Web PPU direct HLE unwind: fnid=0xe9a1bd84 (sys_lwcond_signal_all)` / `fnid=0x21ac3697` / `fnid=0xf31731bb` / `fnid=0x373523d4`
  - `RPCS3 Web PPU direct HLE state abort: fnid=0x6d2d9339` / `0x7de6dced` / `0xa703a51d` (`state=0x20`)
- **Next Investigation**: Trace Tekken 6's background loader thread (`NOW LOADING` never clears even on the main menu — likely waiting on `cellGameData` / `cellSysCache` / `cellFs` async I/O or a `sys_lwcond` wakeup).

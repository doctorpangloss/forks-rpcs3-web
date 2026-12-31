import { readGamepad, samePadState } from "./rpcs3-gamepad.mjs";
import { createFpsMeter, formatHudStatus } from "./rpcs3-fps-meter.mjs";
import { checkpointInputs, createDisplayPacer, createFramePipeline, runtimeOptions, playbackFailure, playbackPlan, playbackSize, preferGpuCompletion, presentationCanvas, requestRuntime, frameCount as guestFrames } from "./rpcs3-runtime-session.mjs";
import { parsePpuLoadSample, parseSpuAtomicPcs } from "./rpcs3-atomic-trace.mjs";
import { existsInOPFS, importFromLibrary, listOPFS } from "./rpcs3-storage.mjs";

const Digital1 = Object.freeze({ select: 0x01, l3: 0x02, r3: 0x04, start: 0x08, up: 0x10, right: 0x20, down: 0x40, left: 0x80 });
const Digital2 = Object.freeze({ l2: 0x01, r2: 0x02, l1: 0x04, r1: 0x08, triangle: 0x10, circle: 0x20, cross: 0x40, square: 0x80 });
// RPCS3's own keyboard pad defaults (keyboard_pad_handler::init_config), so a session played here
// uses the same keys as the desktop emulator.
const keyControls = new Map([
  ["ArrowUp", "up"], ["ArrowRight", "right"], ["ArrowDown", "down"], ["ArrowLeft", "left"],
  ["Enter", "start"], ["Space", "select"], ["KeyZ", "square"], ["KeyX", "cross"],
  ["KeyC", "circle"], ["KeyV", "triangle"],
  ["KeyQ", "l1"], ["KeyR", "l2"], ["KeyF", "l3"], ["KeyE", "r1"], ["KeyT", "r2"], ["KeyG", "r3"],
]);
// The same defaults' stick keys. A title that walks on the left stick cannot be played from the
// d-pad, so without these no keyboard session is a gameplay session.
const keySticks = new Map([
  ["KeyW", ["leftY", 0]], ["KeyS", ["leftY", 255]], ["KeyA", ["leftX", 0]], ["KeyD", ["leftX", 255]],
  ["Home", ["rightY", 0]], ["End", ["rightY", 255]], ["Delete", ["rightX", 0]], ["PageDown", ["rightX", 255]],
]);

const canvas = document.querySelector("#gpu-output");
const statusElement = document.querySelector("#status");
const detailElement = document.querySelector("#detail");
const search = new URLSearchParams(location.search);
const pageEpochMs = performance.timeOrigin;
const presentationYield = search.get("presentationYield") ?? undefined;
let displayPacer, displayClock;
const surfaceSamples = [];
const bootPath = search.get("boot");
const keys = new Set();
const touches = new Map();
let directView;
let scratch;
let suspending = false;
let lastPadState;
let worker;
let spuFault;
let stopped = false;
let replayOwnsPad = search.has("trace");
const traceUntil = Number(search.get("traceUntil") ?? 0);
let frameCount = 0;
let presentedFrames = 0;
let lastTotalDraws = 0, lastDrawFlip = 0;
let lastHudUpdate = -Infinity, lastDetailUpdate = -Infinity;
const fpsMeter = createFpsMeter({ windowSize: 120 });
let rafLoopId = 0;
let currentStatus = { state: "booting", frames: 0, fps: 0, onePercentLowFps: 0, guestFps: 0, dpf: 0, msPerFrame: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
// Monotonic session timer: performance.now() is not affected by wall-clock adjustments, so it is
// the stable reference for "how long has the session been running" (movie streaming included).
const sessionStart = performance.now();
const benchmarkFrames = [];
const timingOnly = search.get("telemetry") === "timing";
let latestFrame;
const notificationSamples = [];
const flipSamples = [];
let presentationMode, lastSurfaceFrame = 0;
let lastNotificationRafTs = null;
let lastNotificationCount = 0;
const flipTimings = [];
let pipeline;
const workerErrors = [];
let timingDrops = 0;
let observationDrops = 0;
let retainedTimingDrops = 0;
const benchmarkLimit = 120_000;
// Intro-skip: boot at a high guest clocks_scale so a commercial title's long movie/menu idle
// passes many guest frames per wall-second, then snap back to real time once the interactive
// 3D gameplay begins (sustained per-frame draws) so benchmarking only measures real rendering.
// Enabled by ?introSkip=1&introSkipScale=<percent>&introDrawsThreshold=<draws/frame>&introDrawsRun=<n>.
const introSkip = search.get("introSkip") === "1";
const introSkipScale = Number(search.get("introSkipScale")) || 600;
const introDrawsThreshold = Number(search.get("introDrawsThreshold")) || 900;
const introDrawsRun = Number(search.get("introDrawsRun")) || 30;
let introSkipDone = !introSkip;
let introSkipDraws = 0;
let introSkipHighCount = 0;
let gameplayAnchor = 0;

let swapCircleR3 = false;
const swapButton = document.querySelector("#swap-circle");
swapButton?.addEventListener("click", () => {
  swapCircleR3 = !swapCircleR3;
  swapButton.setAttribute("aria-pressed", String(swapCircleR3));
  swapButton.textContent = swapCircleR3 ? "Circle on R3 · undo" : "Swap Circle / R3";
  sendPad();
});

function controlState(gamepad = readGamepad(undefined, swapCircleR3)) {
  const controls = new Set([...keys].map((code) => keyControls.get(code)).filter(Boolean));
  touches.forEach((control) => controls.add(control));
  let digital1 = 0;
  let digital2 = 0;
  controls.forEach((control) => {
    digital1 |= Digital1[control] ?? 0;
    digital2 |= Digital2[control] ?? 0;
  });
  // A connected controller adds to the keys and touch buttons rather than replacing them, and it is
  // the only thing here that can move a stick. A controller that has gone to sleep simply stops
  // being reported, which lands here as the neutral state rather than as a stuck button or stick.
  const sticks = { leftX: 128, leftY: 128, rightX: 128, rightY: 128 };
  keys.forEach((code) => {
    const deflection = keySticks.get(code);
    if (deflection) sticks[deflection[0]] = deflection[1];
  });
  if (!gamepad) return { digital1, digital2, ...sticks };
  // A stick the keyboard is not deflecting stays at the controller's value, and the other way
  // round, so neither input source pins the other to centre.
  const axis = (name) => (sticks[name] === 128 ? gamepad[name] : sticks[name]);
  return {
    digital1: digital1 | gamepad.digital1,
    digital2: digital2 | gamepad.digital2,
    leftX: axis("leftX"), leftY: axis("leftY"), rightX: axis("rightX"), rightY: axis("rightY"),
  };
}

function sendPad(state = controlState()) {
  if (replayOwnsPad || stopped) return;
  lastPadState = state;
  worker?.postMessage({ type: "pad", state });
  document.querySelectorAll("[data-control]").forEach((button) => {
    const pressed = [...touches.values()].includes(button.dataset.control) ||
      [...keys].some((code) => keyControls.get(code) === button.dataset.control);
    button.classList.toggle("pressed", pressed);
  });
}

function renderHud(nowTs = performance.now()) {
  const snap = fpsMeter.snapshot(nowTs);
  currentStatus.fps = snap.fps;
  currentStatus.surfaceHz = snap.surfaceHz;
  currentStatus.onePercentLowFps = snap.onePercentLowFps;
  currentStatus.guestFps = snap.guestFps;
  currentStatus.msPerFrame = snap.p50Ms;
  currentStatus.p95Ms = snap.p95Ms;
  currentStatus.p99Ms = snap.p99Ms;
  currentStatus.maxMs = snap.maxMs;
  currentStatus.frameMetrics = snap;
  statusElement.toggleAttribute("data-gap", snap.recentGapMs >= 80);
  statusElement.textContent = formatHudStatus(currentStatus.state, snap, currentStatus.dpf ?? 0, presentationMode);
  lastHudUpdate = nowTs;
}

function startRafMeter() {
  if (rafLoopId) return;
  const tick = (rafTs) => {
    if (stopped) { rafLoopId = 0; return; }
    if (displayClock) {
      if (displayPacer) Atomics.store(displayClock, 1, displayPacer(rafTs, presentedFrames, displayClock));
      Atomics.add(displayClock, 0, 1);
      Atomics.notify(displayClock, 0, 1);
    }
    const deltaPresented = presentedFrames - lastNotificationCount;
    if (deltaPresented > 0) {
      if (lastNotificationRafTs !== null && search.has("benchmark") && notificationSamples.length < benchmarkLimit) {
        notificationSamples.push({
          t: Number(rafTs.toFixed(2)),
          dt: Number((rafTs - lastNotificationRafTs).toFixed(2)),
          presented: presentedFrames,
          dropped: deltaPresented - 1,
          flipId: lastSurfaceFrame,
          dpf: currentStatus.dpf ?? 0,
        });
      }
      lastNotificationRafTs = rafTs;
      lastNotificationCount = presentedFrames;
    }
    fpsMeter.onRaf(rafTs);
    if (currentStatus.state === "running" && rafTs - lastHudUpdate >= 200) {
      renderHud(rafTs);
    }
    rafLoopId = requestAnimationFrame(tick);
  };
  rafLoopId = requestAnimationFrame(tick);
}

function updateStatus(frame) {
  const count = guestFrames(frame);
  frameCount = count;
  if (replayOwnsPad && traceUntil && count >= traceUntil) {
    replayOwnsPad = false;
    sendPad();
    startGamepadPolling();
  }
  const now = performance.now();
  // Count emulated RSX flips, never the number of worker messages or paints.
  const flipId = frame.emuFlipId;
  const t = frame.hostTimeMs - pageEpochMs;
  fpsMeter.onGuestFlip(flipId, t);
  if (search.has("benchmark") && Number.isFinite(t) && flipId > (flipSamples.at(-1)?.flipId ?? 0)) {
    if (flipSamples.length < benchmarkLimit) flipSamples.push({ flipId, t });
    else observationDrops++;
  }
  if (!introSkipDone) {
    const drew = frame.directStats?.draws ?? 0;
    const pd = drew - introSkipDraws;
    introSkipDraws = drew;
    if (pd > introDrawsThreshold) {
      introSkipHighCount += 1;
      if (introSkipHighCount >= introDrawsRun) {
        introSkipDone = true;
        gameplayAnchor = count;
        detailElement.textContent = `gameplay at guest-frame ${count} (dpf=${Math.round(pd)}/${introDrawsRun}); snapping clocks_scale to 100`;
        worker.postMessage({ type: "set-clock-scale", percent: 100 });
        // Restart the FPS window at the gameplay anchor so the movie is excluded from timing.
        fpsMeter.reset();
      }
    } else if (pd > 0) {
      introSkipHighCount = 0;
    }
  }
  if (search.has("benchmark")) {
    latestFrame = {
      emuFlipId: count, sampleSequence: frame.frameSequence,
      hostTimeMs: frame.hostTimeMs, elapsedMs: frame.elapsedMs,
      bindGroupCache: frame.directGpu?.bindGroupCache,
      presentationYield: frame.directGpu?.presentationYield,
      presented: presentedFrames, directStats: frame.directStats, dispatchProfile: frame.dispatchProfile,
      debugWords: frame.debugWords,
      // Preserve execution-tier counts already supplied by the worker. Program
      // compilation counts alone do not show which tier actually runs the game.
      spuDispatches: frame.spuAotTable?.dispatches,
      spuHotDispatches: frame.spuHotReport?.dispatches,
      spuLlvmDispatches: frame.spuHotReport?.llvm?.dispatches,
      // Retain cumulative compilation counters at the same guest-frame boundary as
      // execution counters: final totals cannot distinguish startup from hot play.
      compilation: frame.spuLlvm && {
        compileMs: frame.spuLlvm.compileMs,
        ppuInlineReads: frame.spuLlvm.policy?.ppuInlineReads,
        ppuInlineWrites: frame.spuLlvm.policy?.ppuInlineWrites,
        compilerUrl: frame.spuLlvm.policy?.moduleUrl,
        queued: frame.spuLlvm.queued,
        spuRequested: frame.spuLlvm.spu?.requested,
        spuCompiled: frame.spuLlvm.spu?.compiled,
        ppuRequested: frame.spuLlvm.ppu?.requested,
        ppuCompiled: frame.spuLlvm.ppu?.compiled,
      },
      ppuRegistered: frame.ppuJitReport?.registered,
      ppuPending: frame.ppuJitReport?.pending,
    };
    // Retain only the bounded surface timeline on timing runs. Profiling
    // callers can still request per-frame counters and dispatch profiles.
    if (!timingOnly) {
      if (benchmarkFrames.length < benchmarkLimit) benchmarkFrames.push(latestFrame);
      else observationDrops++;
    }
  }
  const draws = frame.directStats?.draws ?? 0;
  const dpf = Math.max(0, draws - lastTotalDraws) / Math.max(1, count - lastDrawFlip);
  lastDrawFlip = count;
  lastTotalDraws = draws;
  // Keep raw counters at full rate. Reduce the rolling distributions and
  // format DOM text at HUD cadence, not twice per flip on the main thread.
  const snap = currentStatus.frameMetrics ?? fpsMeter.snapshot(now);
  currentStatus = {
    state: draws > 0 ? "running" : "starting",
    frames: frameCount,
    presentationMode,
    presentationYield: frame.directGpu?.presentationYield,
    surfaceWidth: frame.directGpu?.width,
    surfaceHeight: frame.directGpu?.height,
    sparseVmProbe: frame.sparseVmProbe,
    workingSet: frame.workingSet,
    presented: presentedFrames,
    fps: snap.fps,
    surfaceHz: snap.surfaceHz,
    onePercentLowFps: snap.onePercentLowFps,
    guestFps: snap.guestFps,
    dpf: Math.round(dpf),
    msPerFrame: snap.p50Ms,
    p95Ms: snap.p95Ms,
    p99Ms: snap.p99Ms,
    maxMs: snap.maxMs,
    frameMetrics: snap,
    draws,
    ppuInstructions: frame.ppuInstructions,
    spuInstructions: frame.spuInstructions,
    ppuLastPc: frame.ppuLastPc,
    ppuLastFunction: frame.ppuLastFunction,
    spuHot: frame.spuHotReport,
    traceHits: frame.traceHits,
    threads: frame.threads,
    droppedPackets: frame.droppedPackets,
    padScheduleApplied: frame.padScheduleApplied,
    introStart: frame.introStart,
    // Whether a title's compiled blocks are in play, which is the difference between a title
    // running and a title crawling through the interpreter
    ppuAotBlocks: frame.ppuAotTable?.blocks,
    ppuAotDispatches: frame.ppuAotDispatches ?? frame.ppuAotTable?.dispatches,
    ppuDirectHleCalls: frame.ppuDirectHleCalls,
    ppuFirmwareHleCalls: frame.ppuFirmwareHleCalls,
    spursHleInitializations: frame.spursHleInitializations,
    spursJobChainHleCreations: frame.spursJobChainHleCreations,
    spursTasksetHleCreations: frame.spursTasksetHleCreations,
    spursHandlerHleEntries: frame.spursHandlerHleEntries,
    spuAotDispatches: frame.spuAotTable?.dispatches,
    spuAotPrograms: frame.spuAotTable?.programs,
    spuMlaaMode: frame.spuAotTable?.mlaaMode,
    spuMlaaService: frame.spuAotTable?.mlaaService,
    spursSelector: frame.spuAotTable?.spursSelector,
    spuMlaaVerified: frame.spuAotTable?.mlaaVerified,
    spuMlaaVerifiedByStage: frame.spuAotTable?.mlaaVerifiedByStage,
    spuMlaaPairFallbacks: frame.spuAotTable?.mlaaPairFallbacks,
    spuMlaaPairDispatches: frame.spuAotTable?.mlaaPairDispatches,
    spuMlaaThresholdDispatches: frame.spuAotTable?.mlaaThresholdDispatches,
    spuMlaaThresholdFallbacks: frame.spuAotTable?.mlaaThresholdFallbacks,
    spuMlaaBlendDispatches: frame.spuAotTable?.mlaaBlendDispatches,
    spuMlaaBlendFallbacks: frame.spuAotTable?.mlaaBlendFallbacks,
    spuMlaaMismatches: frame.spuAotTable?.mlaaMismatches,
    spuMlaaDispatches: frame.spuAotTable?.mlaaDispatches,
    gpuMlaaDispatches: frame.spuAotTable?.gpuMlaaDispatches,
    gpuMlaaSkippedReadbacks: frame.spuAotTable?.gpuMlaaSkippedReadbacks,
    gpuMlaaSkippedUploads: frame.spuAotTable?.gpuMlaaSkippedUploads,
    // What the backend did with the draws it was given: a draw it skipped or could not translate is
    // geometry that is simply absent from the frame
    backend: frame.directStats,
    // Table entries the runtime tiers have taken, and what a compiler worker's heap reached
    ppuJit: frame.ppuJitReport && {
      backend: frame.ppuJitReport.backend,
      failClosed: frame.ppuJitReport.failClosed,
      semanticsVersion: frame.ppuJitReport.semanticsVersion,
      registered: frame.ppuJitReport.registered,
      pending: frame.ppuJitReport.pending,
      refused: frame.ppuJitReport.refused,
      dispatches: frame.ppuJitReport.dispatches,
      bytes: frame.ppuJitReport.bytes,
    },
    spuLlvm: frame.spuLlvm && {
      compiled: frame.spuLlvm.compiled,
      peakHeapBytes: frame.spuLlvm.peakHeapBytes,
      workers: frame.spuLlvm.workers,
      queued: frame.spuLlvm.queued,
      ppu: frame.spuLlvm.ppu,
    },
  };
  if (now - lastDetailUpdate < 250) return;
  lastDetailUpdate = now;
  const elapsedSec = Math.max(0, performance.now() - sessionStart) / 1000;
  const elapsedMin = Math.floor(elapsedSec / 60);
  detailElement.textContent = `${draws.toLocaleString()} draws · ${(frame.ppuInstructions ?? 0).toLocaleString()} PPU`
    + (currentStatus.ppuAotDispatches ? ` · ${currentStatus.ppuAotDispatches.toLocaleString()} AOT dispatches` : "")
    + ` · t+${String(elapsedMin).padStart(2, "0")}:${(elapsedSec % 60).toFixed(1).padStart(4, "0")}`;
}

function fail(detail) {
  currentStatus = { ...currentStatus, state: "failed", detail };
  statusElement.textContent = "failed";
  detailElement.textContent = detail;
}

async function prepareStorage() {
  if (await existsInOPFS("rpcs3/dev_flash/sys/external/liblv2.sprx")) return;
  if (!(await existsInOPFS("firmware/PS3UPDAT.PUP"))) {
    statusElement.textContent = "fetching firmware";
    await importFromLibrary("PS3UPDAT.PUP", "firmware", {
      onProgress: ({ offset, total }) => {
        const percent = total ? Math.round((offset / total) * 100) : 0;
        detailElement.textContent = `firmware ${percent}% (${(offset / 1e6).toFixed(0)} of ${(total / 1e6).toFixed(0)} MB)`;
      },
    });
  }
  statusElement.textContent = "installing firmware";
  const installer = new Worker("./firmware-install-worker.mjs", { type: "module" });
  try {
    await new Promise((resolve, reject) => {
      installer.addEventListener("message", (event) => {
        if (event.data?.type !== "firmware-result") return;
        if (event.data.ok) resolve();
        else reject(new Error(event.data.detail ?? `firmware installation failed (${event.data.result})`));
      });
      installer.addEventListener("error", (event) => reject(new Error(event.message)));
      installer.postMessage({ type: "install-firmware", path: "/opfs/firmware/PS3UPDAT.PUP" });
    });
  } finally {
    installer.terminate();
  }
}

async function start() {
  if (worker) return;
  stopped = false;
  replayOwnsPad = search.has("trace");
  if (!Number.isSafeInteger(traceUntil) || traceUntil < 0 || (traceUntil && !replayOwnsPad)) {
    throw new Error("traceUntil requires an input trace and a nonnegative guest flip");
  }
  currentStatus = { state: "booting", frames: 0 };
  statusElement.textContent = "booting";
  startGamepadPolling();
  presentedFrames = 0;
  lastSurfaceFrame = 0;
  latestFrame = undefined;
  lastNotificationCount = 0;
  lastNotificationRafTs = null;
  lastTotalDraws = lastDrawFlip = 0;
  lastHudUpdate = lastDetailUpdate = -Infinity;
  benchmarkFrames.length = flipTimings.length = 0;
  timingDrops = retainedTimingDrops = observationDrops = 0;
  notificationSamples.length = 0;
  flipSamples.length = 0;
  scratch = undefined;
  fpsMeter.reset();
  startRafMeter();
  await prepareStorage();
  const localAotDisabled = search.get("localAot") === "0";
  const gpuMlaa = search.get("gpuMlaa") === "1" ? 1 : 0;
  // With a suspending core the RSX thread yields between flips, so it can render into the displayed
  // canvas itself and the frame never crosses back to this page. Without one it renders into a
  // canvas of its own and hands each frame over as an ImageBitmap, which this page displays.
  const options = await runtimeOptions(bootPath, {
    directRenderer: true, ppuJit: true, spuDecoder: search.get("spuDecoder") ?? undefined,
    ppuBackend: search.get("ppuBackend") ?? undefined,
    ppuFailClosed: search.has("ppuFailClosed") ? search.get("ppuFailClosed") !== "0" : undefined,
    spuLlvmWorkers: Number(search.get("spuLlvmWorkers")) || undefined,
    ppuAotBundle: localAotDisabled ? null : search.get("ppuAot") ?? undefined,
    ppuInlineWrites: search.has("ppuInlineWrites") ? search.get("ppuInlineWrites") === "1" : undefined,
    accurateSpuDma: search.has("accurateSpuDma") ? search.get("accurateSpuDma") === "1" : undefined,
    strictAot: search.has("strictAot") ? search.get("strictAot") === "1" : undefined,
    prxAotIndex: localAotDisabled ? null : search.get("prxAotIndex") ?? undefined,
    ppuExecInventory: localAotDisabled ? null : search.get("ppuExecInventory") ?? undefined,
    ppuBatchedDiagnostics: search.get("ppuBatchedDiagnostics") !== "0",
    spuAotBundle: localAotDisabled ? null : search.get("spuAot") ?? undefined,
    spuMlaaMode: search.get("spuMlaaMode") ?? (gpuMlaa ? "hle" : undefined),
    gpuMlaa,
    spursSelector: search.get("spursSelector") ?? undefined,
    directSubmitDraws: search.has("directSubmitDraws") ? Number(search.get("directSubmitDraws")) : undefined,
    clockScale: Number(search.get("clockScale")) || (introSkip ? introSkipScale : 100),
    spuInterpFallback: search.has("spuInterpFallback") ? search.get("spuInterpFallback") === "1" : undefined,
    suspending: search.has("suspending") ? search.get("suspending") !== "0" : (search.get("core") === "release" || search.get("core") === "profile" ? false : undefined),
    coreUrl: search.get("coreUrl") ?? (search.has("core") ? `./core/${search.get("core") === "release" ? "" : search.get("core") + "/"}rpcs3-web.mjs` : undefined),
  });
  suspending = options.suspending;
  // Render at the size the canvas is actually displayed at. A backing store smaller than the display
  // is upscaled, and a thin outline that falls between samples disappears rather than blurring.
  Object.assign(canvas, playbackSize(search, canvas.getBoundingClientRect(), devicePixelRatio));
  // Keep diagnostic bitmap capture explicit. Transferring the surface to the
  // renderer is what makes every frame eligible for display during timing.
  const plan = playbackPlan(search, suspending);
  pipeline = plan.frameTiming === "pipeline" ? createFramePipeline(
    Number(search.get("pipelineStart") ?? 1), Number(search.get("pipelineEnd") ?? 120), undefined, undefined, 160_000) : undefined;
  const preferCompletion = preferGpuCompletion(navigator, plan.transfer);
  // Older worker cores accept the RAF clock but don't understand adaptive
  // pacing. Leave the mode unset for automatic selection by the loaded core.
  const adaptive = presentationYield === "adaptive" || (!presentationYield && preferCompletion);
  displayPacer = adaptive ? createDisplayPacer() : undefined;
  displayClock = (adaptive || presentationYield === "raf") && typeof SharedArrayBuffer === "function"
    ? new Int32Array(new SharedArrayBuffer(adaptive ? 16 : 4)) : undefined;
  const presentation = presentationCanvas(canvas, plan.transfer);
  presentationMode = plan.transfer ? "direct" : plan.capture ? "capture" : "bitmap";
  const directCanvas = presentation.gpuCanvas;
  directView = presentation.view;
  if (plan.capture) {
    scratch = document.createElement("canvas");
    scratch.width = canvas.width;
    scratch.height = canvas.height;
  }
  workerErrors.length = 0;
  spuFault = undefined;
  worker = new Worker("./runtime-smoke-worker.mjs", { type: "module" });
  worker.addEventListener("message", (event) => {
    if (stopped || currentStatus.state === "failed") return;
    if (event.data?.type === "worker-error") {
      workerErrors.push(event.data.error);
      console.error(`[rpcs3 worker error] ${event.data.error}`);
      return;
    }
    if (event.data?.frameTimings) {
      pipeline?.batch(event.data.frameTimings);
      const batch = event.data.frameTimings.frames;
      const available = Math.max(0, benchmarkLimit - flipTimings.length);
      flipTimings.push(...batch.slice(0, available));
      retainedTimingDrops += Math.max(0, batch.length - available);
      timingDrops = event.data.frameTimings.dropped;
    }
    if (event.data?.type === "runtime-progress") {
      currentStatus = {
        ...currentStatus,
        frames: event.data.emuFlipId ?? currentStatus.frames,
        ppuLastPc: event.data.ppuLastPc ?? currentStatus.ppuLastPc,
        ppuLastFunction: event.data.ppuLastFunction ?? currentStatus.ppuLastFunction,
        traceHits: event.data.traceHits ?? currentStatus.traceHits,
        threads: event.data.threads || currentStatus.threads,
      };
      return;
    }
    const { type, bitmap, frame: surfaceFrame } = event.data ?? {};
    if (type === "runtime-capture" || type === "runtime-present" || type === "runtime-presented") {
      // The direct renderer sends a submit notification even when its canvas
      // is detached for capture. Only the bitmap updates the DOM in that case.
      if (type === "runtime-presented" && !plan.transfer) return;
      if (bitmap) {
        if (scratch) scratch.getContext("2d").drawImage(bitmap, 0, 0);
        directView.transferFromImageBitmap(bitmap);
      }
      lastSurfaceFrame = surfaceFrame + 1;
      presentedFrames += 1;
      fpsMeter.onPresent();
      return;
    }
    if (event.data?.type === "runtime-gpu-done") {
      pipeline?.completion(event.data);
      if (search.has("surfaceTiming") && Number.isFinite(event.data.origin) && surfaceSamples.length < benchmarkLimit) {
        const { frame, submitMs, doneMs, origin, waitMs } = event.data;
        surfaceSamples.push({ flipId: frame + 1, submit: origin - pageEpochMs + submitMs,
          done: origin - pageEpochMs + doneMs, waitMs });
      }
      const arrivalTs = performance.now();
      fpsMeter.onGpuDone(event.data.doneMs ?? arrivalTs, event.data.submitMs, arrivalTs);
      return;
    }
    const failure = playbackFailure(event.data);
    if (failure) {
      if (!spuFault && event.data.spuDmaCapture && search.has("captureSpuFault")) {
        spuFault = { ...event.data.spuDmaCapture, recent: event.data.logs?.filter(line => line.includes("SPU recent DMA:")),
          descriptorLogs: event.data.descriptorLogs, descriptorTimeline: event.data.descriptorTimeline };
      }
      if (failure.runtimeLog) console.error(`[rpcs3 runtime stopped]\n${failure.runtimeLog}`);
      currentStatus = { ...currentStatus, runtimeLog: failure.runtimeLog };
      fail(failure.detail);
      return;
    }
    if (event.data?.type !== "runtime-result" && event.data?.type !== "runtime-frame") return;
    updateStatus(event.data);
    worker.postMessage({ type: "next-frame", discardPackets: true });
  });
  worker.addEventListener("error", (event) => fail(event.message));
  // ?trace=<url> replays a recorded input trace; inputs are always recorded
  // so a session can be exported with __rpcs3Playable.exportInputTrace().
  const traceUrl = search.get("trace");
  const trace = traceUrl ? await (async () => {
    const response = await fetch(traceUrl);
    if (!response.ok) throw new Error(`input trace fetch returned ${response.status}`);
    return response.json();
  })() : null;
  worker.postMessage({
    type: "boot",
    ...(bootPath ? { path: bootPath } : { fixture: search.get("fixture") ?? "fixtures/gs_gcm_tetris.elf" }),
    directRenderer: true,
    gpuCanvas: directCanvas,
    // The core has to match the canvas: only a suspending one lets the RSX thread yield, which is
    // what a transferred canvas needs before it will present.
    coreUrl: suspending ? "./core/jspi/rpcs3-web.mjs" : undefined,
    suspending,
    diagnostics: search.get("diagnostics") === "1",
    // The flip packet is what marks a frame; discardPackets drops the per-draw payloads with it
    returnPackets: true,
    discardPackets: true,
    presentLatestOnly: true,
    // A session is open-ended, so a frame waits as long as the runtime will allow
    packetTimeoutMs: 300_000,
    recordInputs: true,
    benchmark: plan.profile,
    frameTiming: plan.frameTiming,
    progressIntervalMs: pipeline ? 100 : undefined,
    pipelineStart: pipeline?.data.first,
    pipelineEnd: pipeline?.data.last,
    spuProfileStartFlip: plan.spuProfileStartFlip,
    spuProfileEndFlip: plan.spuProfileEndFlip,
    spuWaitSamples: plan.spuWaitSamples,
    spuDispatchCache: search.get("spuDispatchCache") !== "0",
    spuExecutionSlices: search.get("spuExecutionSlices") !== "0",
    spursJobChainHle: search.get("spursJobChainHle") !== "0",
    spursHandlerHle: search.get("spursHandlerHle") === "1",
    spursFirmwareAot: search.get("spursFirmwareAot") === "1",
    spuAotRegions: search.get("spuAotRegions") !== "0",
    spuWgsl: search.get("spuWgsl") === "1",
    spuMlaaMode: options.spuMlaaMode,
    gpuMlaa: options.gpuMlaa,
    spursSelector: options.spursSelector,
    captureSpuFault: search.has("captureSpuFault"),
    watchSpuFaultEas: search.get("watchSpuFaultEas")?.split(",").map(Number),
    watchSpuAtomics: parseSpuAtomicPcs(search.get("watchSpuAtomics")),
    watchPpuLoad: parsePpuLoadSample(search.get("watchPpuLoad"), search.get("watchSpuAtomics")),
    watchPpuDescriptorPublish: search.get("watchPpuDescriptorPublish")?.split(":").map(Number),
    compiledPublish: search.has("watchPpuDescriptorPublish"),
    descriptorWatchStartFlip: Number(search.get("descriptorWatchStartFlip")),
    directSubmitDraws: options.directSubmitDraws,
    accurateSpuDma: options.accurateSpuDma,
    spuWgslMinPrefix: search.has("spuWgslMinPrefix") ? Number(search.get("spuWgslMinPrefix")) : undefined,
    ppuReturnDispatch: search.get("ppuReturnDispatch") === "1",
    ppuInlineReads: search.get("ppuInlineReads") === "1",
    ppuInlineWrites: options.ppuInlineWrites === true,
    ppuLinkReserve: search.has("ppuLinkReserve") ? Number(search.get("ppuLinkReserve")) : undefined,
    bindGroupCache: search.get("bindGroupCache") !== "0",
    presentationYield,
    displayClock: displayPacer ? undefined : displayClock,
    adaptiveClock: displayPacer ? displayClock : undefined,
    preferGpuCompletion: preferCompletion,
    capture: plan.capture,
    llvmCompilerUrl: search.get("llvmCompiler") || undefined,
    spuBlockSize: ["safe", "mega", "giga"].includes(search.get("spuBlockSize")) ? search.get("spuBlockSize") : undefined,
    spuFallbackHistogram: search.get("spuFallbackHistogram") === "1",
    spuHotThreshold: Number(search.get("spuHotThreshold")) || 0,
    pthreadPoolSize: Number(search.get("pthreadPoolSize")) || undefined,
    ppuJit: search.has("ppuJit") ? search.get("ppuJit") === "1" : undefined,
    ppuJitThreshold: Number(search.get("ppuJitThreshold")) || 0,
    autoRecomp: search.has("autoRecomp") ? search.get("autoRecomp") === "1" : undefined,
    // The schedule is applied before guest threads start. Updating it through a
    // separate worker message can race asynchronous boot and corrupt execution.
    inputTrace: trace && checkpointInputs(trace.entries, Number(search.get("traceOffset") ?? 0))
      .filter(({ frame }) => !traceUntil || frame < traceUntil),
    pad: controlState(),
    introProfile: trace || search.get("skipMovie") === "0" || introSkip ? undefined : options.introProfile,
    confirmSetup: search.get("skipMovie") === "1",
    autoStartSec: Number(search.get("autoStartSec")) || 0,
    autoStartUntilFrame: Number(search.get("autoStartUntilFrame")) || undefined,
    autoStartIntervalFrames: Number(search.get("autoStartIntervalFrames")) || undefined,
    debugAddresses: (search.get("debugAddresses") || "").split(",").filter(Boolean).map((value) => Number(value)),
    tracePc: Number(search.get("tracePc")) || 0,
    traceDelayPc: Number(search.get("traceDelayPc")) || 0,
    traceDelayMs: Number(search.get("traceDelayMs")) || 0,
    watchAddress: Number(search.get("watchAddress")) || 0,
    spuLlvmWorkers: Number(search.get("spuLlvmWorkers")) || 2,
    ...options,
  }, [directCanvas]);
}

async function stop(options = {}) {
  stopped = true;
  if (rafLoopId) { cancelAnimationFrame(rafLoopId); rafLoopId = 0; }
  clearInterval(padPoll);
  padPoll = undefined;
  const active = worker;
  const saveState = Boolean(options?.saveState || search.get("saveState") === "1");
  currentStatus = { ...currentStatus, state: active ? "stopping" : "stopped", dpf: 0 };
  fpsMeter.reset();
  renderHud();
  detailElement.textContent = active ? (saveState ? "Saving game state…" : "Closing game…") : "Game closed";
  if (!active) return;
  const saveStatePath = options?.saveStatePath || search.get("saveStatePath") || "";
  const stages = [];
  const progress = ({ data }) => {
    if (data?.type === "runtime-stopping") stages.push([data.stage, data.ms]);
  };
  active.addEventListener("message", progress);
  let report;
  try {
    report = await requestRuntime(
      active,
      { type: "shutdown", saveState, saveStatePath, reportProgress: true },
      "runtime-shutdown",
      saveState ? 60_000 : 8_000,
    );
  }
  catch (error) { report = { ok: false, timedOut: true, detail: error instanceof Error ? error.message : String(error) }; }
  finally {
    active.removeEventListener("message", progress);
    active.terminate();
  }
  worker = undefined;
  currentStatus = { ...currentStatus, state: "stopped" };
  renderHud();
  detailElement.textContent = !report?.ok || report.stoppedCleanly === false ? "Game did not close cleanly" :
    saveState ? (report.savestateBytes ? "Game state saved" : "Game closed without a save") : "Game closed";
  return { ...report, stages };
}

for (const type of ["keydown", "keyup"]) {
  addEventListener(type, (event) => {
    if (!keyControls.has(event.code) && !keySticks.has(event.code)) return;
    event.preventDefault();
    if (type === "keydown") keys.add(event.code);
    else keys.delete(event.code);
    sendPad();
  });
}
addEventListener("blur", () => { keys.clear(); touches.clear(); sendPad(); });

// The Gamepad API has no events for button or stick state and cannot be reached from a worker, so
// the page has to read the controller. RPCS3 keeps its own cadence -- pad_thread calls
// web_pad_handler::process() every g_cfg.io.pad_sleep microseconds and reads the last state set --
// so this only has to keep that snapshot fresh. It is deliberately not tied to the frame: a title
// running at 30 fps would otherwise sample the stick 30 times a second. Posting only on a change
// keeps a held button or a resting stick off the worker's queue.
const padPollIntervalMs = 8;
let padPoll;
function startGamepadPolling() {
  if (padPoll || replayOwnsPad || stopped) return;
  padPoll = setInterval(() => {
    const gamepad = readGamepad(undefined, swapCircleR3);
    if (swapButton) {
      const hidden = gamepad?.mapping !== "standard";
      if (swapButton.hidden !== hidden) swapButton.hidden = hidden;
    }
    // A real controller is the better input, so the on-screen pad gets out of the picture. A pad that
    // has gone to sleep brings it back, and waking the pad takes it away again.
    document.body.classList.toggle("has-gamepad", Boolean(gamepad));
    const state = controlState(gamepad);
    if (!samePadState(state, lastPadState)) sendPad(state);
  }, padPollIntervalMs);
}

// Safari does not report a controller until a button on it has been pressed, so this is also how a
// player finds out the pad was seen at all
addEventListener("gamepadconnected", (event) => {
  detailElement.textContent = `controller: ${event.gamepad.id} · ${event.gamepad.mapping || "non-standard"} mapping`;
});

document.querySelectorAll("[data-control]").forEach((button) => {
  button.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
    touches.set(event.pointerId, button.dataset.control);
    sendPad();
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    button.addEventListener(type, (event) => { touches.delete(event.pointerId); sendPad(); });
  }
});

function exportInputTrace() {
  const active = worker;
  if (!active) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const onTrace = (event) => {
      if (event.data?.type !== "input-trace") return;
      active.removeEventListener("message", onTrace);
      resolve({ schema: 1, target: bootPath ?? "fixtures/gs_gcm_tetris.elf", entries: event.data.entries, flipCounter: event.data.flipCounter });
    };
    active.addEventListener("message", onTrace);
    active.postMessage({ type: "export-input-trace" });
  });
}

document.querySelector("#export-trace")?.addEventListener("click", async () => {
  const trace = await exportInputTrace();
  if (!trace) return;
  const json = JSON.stringify(trace);
  try { await navigator.clipboard.writeText(json); } catch {}
  detailElement.textContent = `input trace: ${trace.entries.length} entries through flip ${trace.flipCounter} (copied to clipboard)`;
});

window.__rpcs3Playable = {
  start,
  stop,
  status: () => ({ ...currentStatus, workerErrorCount: workerErrors.length }),
  pipeline: (offset = 0, count = 0) => pipeline && ({
    count: pipeline.data.events.length, dropped: pipeline.data.dropped,
    events: pipeline.data.events.slice(offset, offset + Math.min(512, count)),
  }),
  benchmark: () => ({ schemaVersion: 5, frames: benchmarkFrames.slice(), flipSamples: flipSamples.slice(), notificationSamples: notificationSamples.slice(), flipTimings: flipTimings.slice(), workerErrors: workerErrors.slice(0, 100), timingDrops: timingDrops + retainedTimingDrops, observationDrops, status: { ...currentStatus } }),
  benchmarkLatest: () => ({ lastFrame: latestFrame, workerErrorCount: workerErrors.length, status: { ...currentStatus } }),
  surfaceSamples: () => surfaceSamples.slice(),
  setPad: (state) => worker?.postMessage({ type: "pad", state }),
  setClockScale: (percent) => worker?.postMessage({ type: "set-clock-scale", percent }),
  exportInputTrace,
  exportSpuFault: () => spuFault,
  exportSpuProfile: async () => worker ? (await requestRuntime(worker, { type: "spu-dispatch-profile" }, "spu-dispatch-profile")).report : undefined,
  exportSpuChainEdges: () => worker ? requestRuntime(worker, { type: "spu-chain-edges" }, "spu-chain-edges") : Promise.resolve(undefined),
  exportSpuMisses: () => worker ? requestRuntime(worker, { type: "spu-misses" }, "spu-misses") : Promise.resolve(undefined),
  exportPpuProfile: () => worker ? requestRuntime(worker, { type: "ppu-profile" }, "ppu-profile") : Promise.resolve(undefined),
  threadSnapshot: (registers = false) => worker ? requestRuntime(worker, { type: "thread-snapshot", registers }, "thread-snapshot") : Promise.resolve(undefined),
  workerWaits: (start) => worker ? requestRuntime(worker, { type: "worker-waits", start }, "worker-waits") : Promise.resolve(undefined),
  stallSnapshot: () => worker ? requestRuntime(worker, { type: "stall-snapshot" }, "runtime-stall-snapshot", 3000) : Promise.resolve(undefined),
  // Read back only on an explicit request, outside the measurement window.
  capturePng: () => {
    if (scratch) return scratch.toDataURL("image/png");
    const snapshot = document.createElement("canvas");
    snapshot.width = canvas.width;
    snapshot.height = canvas.height;
    snapshot.getContext("2d").drawImage(canvas, 0, 0);
    return snapshot.toDataURL("image/png");
  },
};

void start().catch((error) => fail(error instanceof Error ? error.message : String(error)));

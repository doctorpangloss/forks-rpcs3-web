// Gameplay-sequence runner: boots LBP2 via the hardware-acceptance lane, replays a
// deterministic intro-skip trace, and reports the gameplay FPS from the first heavy draw interval.
// Capture with RPCS3_SAVE_STATE=1, then run with --resume <gameplay-summary.json>.
// --early-3d presses Start once at 1320 or after movie detection if later. Default
// window 2251..2850. Set RPCS3_FRAMES=8250 for a 6000-flip return route.
// Resume uses 50 warmup flips followed by 600 measured flips unless overridden.
// --quick <gameplay-summary.json> samples 30 flips after 12 warmup flips without PNG capture.
// Add --match-cold-window <gameplay-summary.json> to replay the same absolute gameplay window.
// The summary may come from either a new save or a previous checkpoint replay.
// Set RPCS3_QUICK_WARMUP and RPCS3_QUICK_FLIPS to change the sample.
// --probe <gameplay-summary.json> checks three 3D intervals after the initial
// flip. This includes renderer startup, so it intentionally has no FPS verdict.
// RPCS3_TITLE_AOT_DIR selects an inventory under web/public. An explicit
// RPCS3_SPU_AOT_BUNDLE overrides its SPU selection for compiler comparisons.
// RPCS3_GAMEPLAY_MIN_DRAW_COVERAGE requires this fraction of measured flips
// to have an individually observed interval at or above the draw threshold.
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { mlaaWindow, replayTiming } from "./performance-metrics.mjs";
import { descriptorTimeline } from "./descriptor-timeline.mjs";
import { earlyLbp2Delivery, earlyLbp2Inputs, lbp2Inputs, readLbp2Sync } from "./write-lbp2-trace.mjs";
import { createLbp2IntroReplay } from "../public/rpcs3-runtime-session.mjs";
import { pipelineCaptureStatus } from "./frame-pipeline.mjs";
import { fileURLToPath } from "node:url";
import { matchedCheckpointInputs, matchedCheckpointWindow, replayCheckpoint, replayTitleBundles } from "./replay-checkpoint.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const startedAt = performance.now();
const runId = `gameplay-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const out = path.resolve(process.env.RPCS3_OUT || path.join(root, "test-results", "gameplay-sequence", runId));
const replayKeys = [
  "WEB_URL", "CHROME_PROFILE", "CORE", "CORE_URL", "STRICT_AOT", "PPU_AOT_BUNDLE", "PRX_AOT_INDEX", "PPU_EXEC_INVENTORY",
  "PPU_RETURN_DISPATCH", "PPU_INLINE_WRITES", "PPU_LINK_RESERVE",
  "SPU_AOT_BUNDLE", "SPU_AOT_REGIONS", "SPU_DISPATCH_CACHE", "SPU_EXECUTION_SLICES", "SPU_WGSL", "SPU_WGSL_MIN_PREFIX",
  "SPU_SINGLE_BLOCK", "SPURS_SELECTOR", "DIRECT_RESERVATION_WAIT", "PPU_TIMER_DEADLINES", "PPU_ZERO_YIELD", "PPU_POLL_WAKES",
  "PPU_PER_PART_SPANS",
  "ACCURATE_SPU_DMA", "SPU_MLAA_MODE", "GPU_MLAA", "SPURS_JOB_CHAIN_HLE", "SPURS_HANDLER_HLE", "SPURS_FIRMWARE_AOT", "FIBER_CONTEXT_HLE", "LINK_FIRMWARE_CALLS", "DIRECT_RENDERER",
  "DIRECT_BIND_CACHE", "DIRECT_SUBMIT_DRAWS", "READ_COLOR_BUFFERS", "PRESENTATION_YIELD", "CLOCK_SCALE", "RESOLUTION_SCALE",
].map((key) => `RPCS3_${key}`);
const probe = process.argv.includes("--probe");
const quick = process.argv.includes("--quick");
const matchIndex = process.argv.indexOf("--match-cold-window");
if (matchIndex >= 0 && (!quick || probe || !process.argv[matchIndex + 1]))
  throw new Error("--match-cold-window requires a cold gameplay summary and --quick");
const resumeIndex = process.argv.indexOf(probe ? "--probe" : quick ? "--quick" : "--resume");
// --sync-3d native-flips.json keeps the measurement and capture endpoints
// in native coordinates. RPCS3_FRAMES is still the absolute safety limit.
const syncArg = process.argv.indexOf("--sync-3d");
const syncPath = syncArg < 0 ? undefined : process.argv[syncArg + 1];
if (syncArg >= 0 && (!syncPath || syncPath.startsWith("--"))) throw new Error("--sync-3d needs native-flips.json");
const early3d = process.argv.includes("--early-3d") || Boolean(syncPath);
if (early3d) {
  if (resumeIndex >= 0 || process.env.RPCS3_INPUT_TRACE || process.env.RPCS3_GAMEPLAY_MENU_RETRY_UNTIL) {
    throw new Error("--early-3d supplies a cold LBP2 input trace and cannot override another replay");
  }
  if (syncPath) {
    process.env.RPCS3_GAMEPLAY_END_FLIP ??= "2850";
    process.env.RPCS3_FRAMES ??= String(Number(process.env.RPCS3_GAMEPLAY_END_FLIP) + 3000);
  }
  process.env.RPCS3_FRAMES ??= process.env.RPCS3_GAMEPLAY_END_FLIP ?? "2850";
  process.env.RPCS3_GAMEPLAY_START_FLIP ??= "2251";
  process.env.RPCS3_GAMEPLAY_END_FLIP ??= process.env.RPCS3_FRAMES;
  process.env.RPCS3_GAMEPLAY_MIN_FLIPS ??= String(Number(process.env.RPCS3_GAMEPLAY_END_FLIP) - Number(process.env.RPCS3_GAMEPLAY_START_FLIP) + 1);
  process.env.RPCS3_GAMEPLAY_MIN_DRAW_COVERAGE ??= "0.99";
  process.env.RPCS3_CAPTURE_RGBA ??= "0";
  process.env.RPCS3_TRACE_PAD_DELIVERY = "1";
  process.env.RPCS3_LBP2_INTRO_REPLAY = "1";
}
let checkpointFlip;
let checkpointInput;
let matchedColdInputs;
if (resumeIndex >= 0) {
  const filename = process.argv[resumeIndex + 1];
  if (!filename) throw new Error("Expected a gameplay-summary.json after --resume, --quick or --probe");
  const saved = JSON.parse(await readFile(filename, "utf8"));
  const checkpoint = await replayCheckpoint(saved, process.env.RPCS3_INPUT_TRACE);
  for (const key of replayKeys) {
    if (typeof saved.replayOptions?.[key] === "string") process.env[key] ??= saved.replayOptions[key];
  }
  if (typeof checkpoint.coreUrl === "string") process.env.RPCS3_CORE_URL ??= checkpoint.coreUrl;
  process.env.RPCS3_GAME = checkpoint.game;
  checkpointFlip = checkpoint.flip;
  checkpointInput = checkpoint.entries;
  if (probe) {
    if (Number(process.env.RPCS3_GAMEPLAY_MIN_FPS) > 0) {
      throw new Error("Use --quick or --resume to measure an FPS target");
    }
    Object.assign(process.env, {
      RPCS3_FRAMES: "4", RPCS3_GAMEPLAY_START_FLIP: "2", RPCS3_GAMEPLAY_END_FLIP: "4",
      RPCS3_GAMEPLAY_MIN_FLIPS: "3", RPCS3_STRICT_AOT: "1",
    });
    process.env.RPCS3_CAPTURE_RGBA ??= "0";
  } else if (quick) {
    if (matchIndex >= 0) {
      const cold = JSON.parse(await readFile(process.argv[matchIndex + 1], "utf8"));
      if (!saved.inputTrace || !cold.inputTrace) {
        throw new Error("A matched checkpoint needs both boot input traces");
      }
      const [savedTrace, coldTrace] = await Promise.all([
        readFile(saved.inputTrace, "utf8"), readFile(cold.inputTrace, "utf8"),
      ]);
      if (process.env.RPCS3_INPUT_TRACE && path.resolve(process.env.RPCS3_INPUT_TRACE) !== path.resolve(cold.inputTrace)) {
        throw new Error("A matched checkpoint uses the cold run's input trace");
      }
      matchedColdInputs = matchedCheckpointInputs(JSON.parse(savedTrace).entries, JSON.parse(coldTrace).entries, checkpointFlip);
      const { firstFlip, endFlip, flips } = matchedCheckpointWindow(cold, checkpointFlip);
      Object.assign(process.env, {
        RPCS3_FRAMES: String(endFlip), RPCS3_GAMEPLAY_START_FLIP: String(firstFlip),
        RPCS3_GAMEPLAY_END_FLIP: String(endFlip), RPCS3_GAMEPLAY_MIN_FLIPS: String(flips),
      });
      if (cold.presentationHash?.frame === cold.lastGameplayFlip) {
        process.env.RPCS3_PRESENTATION_HASH_FRAME = String(endFlip);
        if (process.env.RPCS3_CAPTURE_RGBA === "1")
          process.env.RPCS3_CAPTURE_EVERY ??= String(endFlip);
      }
    }
    const warmup = Number(process.env.RPCS3_QUICK_WARMUP ?? 12);
    const sample = Number(process.env.RPCS3_QUICK_FLIPS ?? 30);
    if (!Number.isSafeInteger(warmup) || warmup < 1 || !Number.isSafeInteger(sample) || sample < 1) {
      throw new Error("Quick replay needs positive warmup and sample flip counts");
    }
    process.env.RPCS3_GAMEPLAY_START_FLIP ??= String(warmup + 1);
    const start = Number(process.env.RPCS3_GAMEPLAY_START_FLIP);
    process.env.RPCS3_FRAMES ??= process.env.RPCS3_GAMEPLAY_END_FLIP ?? String(start + sample - 1);
    const end = Number(process.env.RPCS3_GAMEPLAY_END_FLIP ?? process.env.RPCS3_FRAMES);
    if (start < 2 || end < start || !Number.isSafeInteger(end) || end > 20_000) {
      throw new Error("Quick replay needs a warmup flip and a nonempty window within the 20,000 flip capture limit");
    }
    process.env.RPCS3_GAMEPLAY_MIN_FLIPS ??= String(end - start + 1);
    process.env.RPCS3_CAPTURE_RGBA ??= "0";
    process.env.RPCS3_STRICT_AOT ??= "1";
  } else if (process.env.RPCS3_FRAMES === undefined && process.env.RPCS3_GAMEPLAY_START_FLIP === undefined &&
      process.env.RPCS3_GAMEPLAY_END_FLIP === undefined) {
    process.env.RPCS3_GAMEPLAY_START_FLIP ??= "51";
    process.env.RPCS3_GAMEPLAY_END_FLIP ??= "650";
    process.env.RPCS3_GAMEPLAY_MIN_FLIPS ??= "600";
  }
}
const game = process.env.RPCS3_GAME
  || "/opfs/games/LittleBigPlanet 2 - Special Edition (USA) (En,Fr,Es,Pt).iso/LittleBigPlanet 2 - Special Edition (USA) (En,Fr,Es,Pt).iso";
const restoring = /\.SAVESTAT(?:\.zst)?$/i.test(game);
const frames = Number(process.env.RPCS3_FRAMES || (restoring ? 650 : 5300));
const anchorDpf = Number(process.env.RPCS3_GAMEPLAY_ANCHOR_DPF); // defaults below
const gameplayStartFlip = Number(process.env.RPCS3_GAMEPLAY_START_FLIP ?? 0);
const gameplayEndFlip = process.env.RPCS3_GAMEPLAY_END_FLIP === undefined ? Infinity : Number(process.env.RPCS3_GAMEPLAY_END_FLIP);
const menuRetryUntil = Number(process.env.RPCS3_GAMEPLAY_MENU_RETRY_UNTIL ?? 3340);
const minimumFps = Number(process.env.RPCS3_GAMEPLAY_MIN_FPS ?? 0);
const minimumDrawCoverage = Number(process.env.RPCS3_GAMEPLAY_MIN_DRAW_COVERAGE ?? 0);
if (!Number.isFinite(minimumDrawCoverage) || minimumDrawCoverage < 0 || minimumDrawCoverage > 1) {
  throw new Error("RPCS3_GAMEPLAY_MIN_DRAW_COVERAGE must be between 0 and 1");
}
const minimumGameplayFlips = Number(process.env.RPCS3_GAMEPLAY_MIN_FLIPS ?? 1);
if (!Number.isSafeInteger(gameplayStartFlip) || gameplayStartFlip < 0) {
  throw new Error("Expected a nonnegative gameplay start flip");
}
if (gameplayEndFlip !== Infinity && (!Number.isSafeInteger(gameplayEndFlip) || gameplayEndFlip <= gameplayStartFlip || gameplayEndFlip > frames)) {
  throw new Error("Expected the gameplay end flip to follow the start flip and fit in the replay");
}
if (!Number.isSafeInteger(menuRetryUntil) || menuRetryUntil < 3340 || menuRetryUntil > Math.max(frames, 3340)) {
  throw new Error("Expected menu retries to end between flip 3340 and the end of the replay");
}
if (!Number.isFinite(minimumFps) || minimumFps < 0 ||
    !Number.isSafeInteger(minimumGameplayFlips) || minimumGameplayFlips < 1) {
  throw new Error("Expected a nonnegative minimum FPS and a positive integer minimum gameplay flip count");
}
const diagnosticFlags = [
  "RPCS3_CPU_PROFILE", "RPCS3_TRACE", "RPCS3_FRAME_TIMING", "RPCS3_SPU_PROFILE_START_FLIP",
  "RPCS3_SPU_WAIT_SAMPLES", "RPCS3_CAPTURE_SPU_DMA", "RPCS3_MLAA_VERIFY_BUNDLE",
  "RPCS3_PRESENTATION_IMAGE", "RPCS3_PRESENTATION_HASH_FRAME",
  "RPCS3_CAPTURE_SEQUENCE_FROM", "RPCS3_CAPTURE_EVERY", "RPCS3_CAPTURE_RGBA", "RPCS3_READBACK",
].filter(key => process.env[key] && process.env[key] !== "0");
if (minimumFps > 0 && diagnosticFlags.length) {
  throw new Error(`FPS acceptance requires a timing run without ${diagnosticFlags.join(", ")}`);
}
// GPU readback and PNG capture perturb the frame time measured by the FPS gate.
const captureRgba = process.env.RPCS3_CAPTURE_RGBA ?? (minimumFps > 0 ? "0" : "1");
const captureEvery = Number(process.env.RPCS3_CAPTURE_EVERY ?? (captureRgba === "1" ? 60 : 0));
const url = process.env.RPCS3_WEB_URL || "http://127.0.0.1:4175";
const profile = process.env.RPCS3_CHROME_PROFILE || path.join(homedir(), ".cache", "rpcs3-web-chrome-profile");
// Default lane: the monolithic static LBP2 build in strict JSPI mode against
// the local vite server. Env vars still override every piece of this.
if (!process.env.RPCS3_TITLE_AOT_DIR && !process.env.RPCS3_CORE_URL) {
  process.env.RPCS3_CORE_URL ??= "./core/static-lbp2-m64/rpcs3-lbp2-m64.mjs";
  process.env.RPCS3_PRX_AOT_INDEX ??= "firmware-wasm-m64/index.json";
}
process.env.RPCS3_STRICT_AOT ??= "1";

const entries = early3d ? earlyLbp2Inputs(frames)
  : lbp2Inputs({ activeUntil: Number(process.env.RPCS3_TRACE_ACTIVE_UNTIL ?? 0), menuRetryUntil });
const lbp2Sync = syncPath ? await readLbp2Sync(syncPath, entries) : undefined;

const tracePath = path.join(out, "trace.json");
const explicitTrace = process.env.RPCS3_INPUT_TRACE;
const trace = explicitTrace ? JSON.parse(await readFile(explicitTrace, "utf8")) : undefined;
// A matched window replays the cold run's entire input schedule after the
// checkpoint, including the held pad state at frame zero.
let replayInputs = matchedColdInputs ?? (trace ? trace.entries
  : restoring ? (checkpointInput ?? []) : entries);
if (!Array.isArray(replayInputs)) throw new Error("Expected an input trace with an entries array");
await mkdir(out, { recursive: true });
await writeFile(tracePath, JSON.stringify({ schema: 1, target: trace?.target ?? game, entries: replayInputs }) + "\n");

const env = {
  ...process.env,
  RPCS3_REPLAY_MODE: probe ? "probe" : quick ? "quick" : restoring ? "restore" : "full",
  RPCS3_WEB_URL: url,
  RPCS3_CHROME_PROFILE: profile,
  RPCS3_FRAMES: String(frames),
  RPCS3_LBP2_SYNC: lbp2Sync ? JSON.stringify(lbp2Sync) : undefined,
  RPCS3_CAPTURE_RGBA: captureRgba,
  RPCS3_CAPTURE_EVERY: String(captureEvery),
  RPCS3_CORE: process.env.RPCS3_CORE || "jspi",
  ...(process.env.RPCS3_SPU_EXECUTION_SLICES ? { RPCS3_SPU_EXECUTION_SLICES: process.env.RPCS3_SPU_EXECUTION_SLICES } : {}),
  RPCS3_CLOCK_SCALE: process.env.RPCS3_CLOCK_SCALE || "100",
  RPCS3_READBACK: process.env.RPCS3_READBACK || "0",
  RPCS3_INPUT_TRACE: tracePath,
  ...(process.env.RPCS3_CPU_PROFILE ? { RPCS3_CPU_PROFILE: process.env.RPCS3_CPU_PROFILE } : {}),
  RPCS3_TIMEOUT_MS: String(process.env.RPCS3_TIMEOUT_MS || 1_500_000),
  RPCS3_PACKET_TIMEOUT_MS: String(process.env.RPCS3_PACKET_TIMEOUT_MS || (restoring ? 10_000 : 25_000)),
  RPCS3_STALL_TIMEOUT_MS: process.env.RPCS3_STALL_TIMEOUT_MS ?? "40000",
  RPCS3_PROGRESS_EVERY: process.env.RPCS3_PROGRESS_EVERY || (probe || quick ? "2" : "30"),
};

const reportPath = path.join(out, "report.json");
if (process.env.RPCS3_TITLE_AOT_DIR) {
  if (env.RPCS3_SPU_AOT_BUNDLE) console.error(`[replay] Using explicit SPU bundle ${env.RPCS3_SPU_AOT_BUNDLE} with title ${process.env.RPCS3_TITLE_AOT_DIR}`);
  Object.assign(env, await replayTitleBundles(path.join(root, "public"), process.env.RPCS3_TITLE_AOT_DIR, env.RPCS3_SPU_AOT_BUNDLE));
}
const runner = path.join(here, "run-hardware-acceptance.mjs");
console.log(`booting ${game} (${frames} frames, trace ${env.RPCS3_INPUT_TRACE}) -> ${reportPath}`);
const child = spawn(process.execPath, [runner, game, reportPath], { env, stdio: "inherit" });
const { code, signal } = await new Promise((resolve, reject) => {
  child.once("exit", (code, signal) => resolve({ code, signal }));
  child.once("error", reject);
});

// Use draw density to locate gameplay, then count every elapsed interval through the end.
const gameplayAnchor = Number.isFinite(anchorDpf) && anchorDpf > 0 ? anchorDpf : 300;
const report = await readFile(reportPath, "utf8").then(JSON.parse, (error) => {
  if (error.code !== "ENOENT" || code === 0) throw error;
  return { result: { detail: `Hardware runner ${signal ? `stopped by ${signal}` : `exited with code ${code}`} before writing a report` } };
});
const list = [...(report?.result?.frames ?? report?.frames ?? [])]
  .filter((f) => Number.isFinite(f?.emuFlipId) && Number.isFinite(f?.hostTimeMs))
  .sort((a, b) => a.emuFlipId - b.emuFlipId);

const introReplayMatch = list.at(-1)?.introReplayMatch;
const replayOffset = introReplayMatch?.offset ?? 0;
const syncOk = !lbp2Sync || (Number.isSafeInteger(introReplayMatch?.offset) &&
  list.at(-1)?.emuFlipId >= gameplayEndFlip + replayOffset);
const gameplay = [];
let gameplayDraws = 0;
let drawActiveIntervals = 0;
const intervals = [];
let beforeGameplay;
let firstDraw;
let maxDpf = 0;
for (let i = 1; i < list.length; i++) {
  const a = list[i - 1];
  const b = list[i];
  if (b.emuFlipId > gameplayEndFlip + replayOffset) break;
  const de = b.emuFlipId - a.emuFlipId;
  const dt = b.hostTimeMs - a.hostTimeMs;
  if (de <= 0 || dt <= 0) continue;
  const dpf = ((b.directStats?.draws ?? 0) - (a.directStats?.draws ?? 0)) / de;
  if (dpf >= gameplayAnchor) firstDraw ??= b;
  if (dpf > maxDpf) maxDpf = dpf;
  // A sparse sample straddling the start also contains warmup flips and time.
  if (!syncOk || a.emuFlipId < gameplayStartFlip + replayOffset - 1) continue;
  if (gameplay.length || (b.emuFlipId >= gameplayStartFlip + replayOffset && dpf >= gameplayAnchor)) {
    beforeGameplay ??= a;
    gameplayDraws += dpf * de;
    gameplay.push({ emuFlipId: b.emuFlipId, hostTimeMs: b.hostTimeMs, spuAotTable: b.spuAotTable, dpf });
    if (de === 1) {
      intervals.push(dt);
      if (dpf >= gameplayAnchor) drawActiveIntervals++;
    }
  }
}

const lastGameplay = gameplay.at(-1);
const gameplayFlips = lastGameplay ? lastGameplay.emuFlipId - beforeGameplay.emuFlipId : 0;
const gameplayElapsedMs = lastGameplay ? lastGameplay.hostTimeMs - beforeGameplay.hostTimeMs : 0;
const timing = replayTiming(beforeGameplay, lastGameplay, list,
  report?.result?.flipTimings ?? report?.flipTimings, report?.result?.chromeFrames ?? report?.chromeFrames,
  report?.result?.gpuCompletions ?? report?.gpuCompletions);
const mean = gameplayFlips ? gameplayElapsedMs / gameplayFlips : null;
const fps = probe || mean === null ? null : 1000 / mean;
const drawCoverage = gameplayFlips ? drawActiveIntervals / gameplayFlips : 0;
const meetsGameplayTarget = gameplayFlips >= minimumGameplayFlips && drawCoverage >= minimumDrawCoverage && (probe
  ? beforeGameplay?.emuFlipId === 1 && gameplay.length === 3 &&
    gameplay.every(({ emuFlipId, dpf }, index) => emuFlipId === index + 2 && dpf >= gameplayAnchor)
  : fps !== null && fps >= minimumFps);
const ppuInstructions = report.summary?.lastPpuInstructions ?? null;
const ppuUnregisteredHleCalls = report.summary?.ppuUnregisteredHleCalls ?? null;
const spuInstructions = report.summary?.lastSpuInstructions ?? null;
const droppedPackets = report.summary?.droppedPackets ?? null;
const stoppedCleanly = report.summary?.shutdown?.stoppedCleanly === true;
const strictAotVerified = ppuInstructions === 0 && spuInstructions === 0 && ppuUnregisteredHleCalls === 0 &&
  droppedPackets === 0 && stoppedCleanly;
const saved = typeof report.result?.shutdown?.savestatePath === "string" &&
  report.result.shutdown.savestatePath.length > 0 && report.result.shutdown.savestateBytes > 0;
const lastProgress = report.result?.events?.findLast((event) => event.type === "runtime-progress");
const spursJobChainHleCreations = list.at(-1)?.spursJobChainHleCreations ?? null;
const spursHandlerHleEntries = list.at(-1)?.spursHandlerHleEntries ?? null;
const spursHleInitializations = list.at(-1)?.spursHleInitializations ?? null;
const spursTasksetHleCreations = list.at(-1)?.spursTasksetHleCreations ?? null;
const spursTasksetAttributeHleCreations = list.at(-1)?.spursTasksetAttributeHleCreations ?? null;
const spursHleFinalizations = list.at(-1)?.spursHleFinalizations ?? null;
const finalReplayFlip = list.at(-1)?.emuFlipId ?? 0;
const padDelivery = report.result?.shutdown?.padDelivery;
const introStartFlip = early3d ? padDelivery?.find(row => row.requested.digital1 & 8)?.requested.frame : undefined;
let introSetupFlip;
if (early3d && Number.isSafeInteger(introStartFlip) && (!lbp2Sync || introReplayMatch)) {
  const template = createLbp2IntroReplay(replayInputs, lbp2Sync);
  const setup = padDelivery.find(({ requested }) => requested.frame > (template.initial.at(-1)?.frame ?? 0)
    && requested.frame < introStartFlip && (requested.digital2 & 64));
  introSetupFlip = setup?.requested.frame;
  replayInputs = template.schedule(introStartFlip, introSetupFlip, introReplayMatch?.offset);
  // Save the concrete schedule so a control run can replay identical inputs.
  await writeFile(tracePath, JSON.stringify({ schema: 1, target: game, entries: replayInputs }) + "\n");
}
const inputEntriesDue = replayInputs?.filter(({ frame }) => frame < finalReplayFlip).length ?? 0;
const inputEntriesApplied = list.at(-1)?.padScheduleApplied ?? null;
const earlyDelivery = early3d ? earlyLbp2Delivery(replayInputs, padDelivery, finalReplayFlip) : undefined;
const replayInputVerified = (inputEntriesDue === 0 || inputEntriesApplied >= inputEntriesDue) &&
  (!early3d || earlyDelivery.verified);
const verifiedSpursControl = env.RPCS3_SPURS_JOB_CHAIN_HLE !== "0" || spursJobChainHleCreations === 0;
const verifiedSpursFirmwareControl = env.RPCS3_SPURS_FIRMWARE_AOT !== "1" || [
  spursHleInitializations, spursTasksetHleCreations, spursTasksetAttributeHleCreations,
  spursJobChainHleCreations, spursHandlerHleEntries, spursHleFinalizations,
].every(count => count === 0);
const fiberContextHle = list.at(-1)?.fiberContextHle ?? null;
const verifiedFiberControl = env.RPCS3_FIBER_CONTEXT_HLE !== "0" || fiberContextHle === 0;
const linkFirmwareCalls = list.at(-1)?.linkFirmwareCalls ?? null;
const verifiedLinkControl = env.RPCS3_LINK_FIRMWARE_CALLS === undefined ||
  (["0", "1"].includes(env.RPCS3_LINK_FIRMWARE_CALLS) && linkFirmwareCalls === Number(env.RPCS3_LINK_FIRMWARE_CALLS));
const spuProfile = report.result?.spuDispatchProfile;
const verifiedSpuProfile = (env.RPCS3_SPU_WAIT_SAMPLES !== "1" || spuProfile?.waitSamples?.polls > 0) &&
  (env.RPCS3_SPU_PROFILE_END_FLIP === undefined || (spuProfile?.startFlip ===
    (Number(env.RPCS3_SPU_PROFILE_START_FLIP) ? Number(env.RPCS3_SPU_PROFILE_START_FLIP) + replayOffset : 0) &&
    spuProfile?.endFlip === Number(env.RPCS3_SPU_PROFILE_END_FLIP) + replayOffset));
const pipelineCapture = env.RPCS3_FRAME_TIMING === "pipeline" ? pipelineCaptureStatus(report.result) : undefined;
const runtimeOk = code === 0 && syncOk && (!pipelineCapture || pipelineCapture.complete) &&
  verifiedSpuProfile && verifiedSpursControl && verifiedSpursFirmwareControl && verifiedFiberControl && verifiedLinkControl && replayInputVerified &&
  (env.RPCS3_STRICT_AOT !== "1" || strictAotVerified) && (env.RPCS3_SAVE_STATE !== "1" || saved);
const wallMs = Math.round(performance.now() - startedAt);
const sampleReadyMs = lastGameplay ? Math.round(lastGameplay.hostTimeMs - performance.timeOrigin - startedAt) : undefined;
const summary = {
  ok: runtimeOk && meetsGameplayTarget,
  runtimeOk,
  pipelineCapture,
  ...(env.RPCS3_SPURS_SELECTOR === "verify" ? { diagnostic: true } : {}),
  spursJobChainHleCreations,
  spursHandlerHleEntries,
  spursHleInitializations,
  spursTasksetHleCreations,
  spursTasksetAttributeHleCreations,
  spursHleFinalizations,
  verifiedSpursFirmwareControl,
  verifiedSpuProfile,
  runId,
  out,
  report: reportPath,
  wallMs,
  mode: env.RPCS3_REPLAY_MODE,
  checkpointDiagnostic: restoring,
  checkpointPath: restoring ? game : undefined,
  checkpointFlip,
  startup: report.acceptance?.startup,
  firstFlipMs: list.length ? Math.round(list[0].hostTimeMs - performance.timeOrigin - startedAt) : undefined,
  firstHeavyDrawMs: firstDraw ? Math.round(firstDraw.hostTimeMs - performance.timeOrigin - startedAt) : undefined,
  firstHeavyDrawFlip: firstDraw?.emuFlipId,
  firstEstimateMs: report.acceptance?.firstEstimateTimeMs === undefined ? undefined
    : Math.round(report.acceptance.firstEstimateTimeMs - performance.timeOrigin - startedAt),
  warmupMs: beforeGameplay ? Math.round(beforeGameplay.hostTimeMs - list[0].hostTimeMs) : undefined,
  sampleReadyMs,
  afterSampleMs: sampleReadyMs === undefined ? undefined : wallMs - sampleReadyMs,
  finalFlip: list.at(-1)?.emuFlipId,
  elapsedMs: report.acceptance?.elapsedMs,
  stopMs: report.summary?.shutdown?.stopMs,
  detail: report.result?.detail?.split("; events=", 1)[0].slice(0, 320),
  stall: report.result?.stall,
  lastProgress: code !== 0 && lastProgress ? {
    flip: lastProgress.workingSet?.flipCounter,
    ppuAot: lastProgress.ppuAotDispatches,
    threads: lastProgress.threads?.split("\n").filter((line) => /^(RSX |PPU .*name=main_thread )/.test(line))
      .map((line) => line.slice(0, 190)),
  } : undefined,
  traceEntries: replayInputs?.length,
  inputTrace: tracePath,
  inputEntriesDue,
  inputEntriesApplied,
  replayInputVerified,
  padDelivery,
  earlyDelivery,
  introStartFlip,
  introSetupFlip,
  ...(lbp2Sync && { syncOk, introReplayMatch, nativeFirstDraw: lbp2Sync.nativeFirstDraw }),
  gameplayFrames: gameplay.length,
  gameplayFlips,
  gameplayDraws: Math.round(gameplayDraws),
  captureErrors: report.summary?.captureErrors,
  mlaaVerification: report.summary?.mlaaVerification,
  presentationHash: report.summary?.presentationHash,
  probeFrames: probe ? gameplay.map(({ emuFlipId, dpf }) => ({ emuFlipId, drawsPerFlip: dpf })) : undefined,
  drawsPerFlip: gameplayFlips ? gameplayDraws / gameplayFlips : null,
  drawActivity: {
    thresholdPerFlip: gameplayAnchor,
    observedIntervals: intervals.length,
    intervalsAtOrAboveThreshold: drawActiveIntervals,
    coverage: drawCoverage,
  },
  gameplayElapsedMs,
  hostCpuPressure: report.acceptance?.hostCpuPressure,
  hostCpuAffinity: report.acceptance?.hostCpuAffinity,
  gpuMlaaMode: report.acceptance?.gpuMlaaMode ?? 0,
  approximateFramebuffer: report.acceptance?.approximateFramebuffer === true,
  stretchFrames: intervals.length,
  anchorFlip: gameplay[0]?.emuFlipId ?? null,
  lastGameplayFlip: lastGameplay?.emuFlipId ?? null,
  dpfMax: Math.round(maxDpf * 10) / 10,
  drawsTotal: list.at(-1)?.directStats?.draws ?? report.summary?.lastGpu?.draws ?? 0,
  ppuInstructions,
  ppuUnregisteredHleCalls,
  spuInstructions,
  sparseVmProbe: list.at(-1)?.sparseVmProbe,
  strictAotVerified,
  droppedPackets,
  stoppedCleanly,
  spuDispatchProfile: report.result?.spuDispatchProfile
    ? Object.fromEntries(Object.entries(report.result.spuDispatchProfile).filter(([key]) => key !== "descriptorTimeline" && key !== "waitSamples")) : null,
  fiberContextHle,
  linkFirmwareCalls,
  descriptorRecords: descriptorTimeline(report).length,
  accurateSpuDma: env.RPCS3_ACCURATE_SPU_DMA === undefined ? null : env.RPCS3_ACCURATE_SPU_DMA === "1",
  spuAotRegions: env.RPCS3_SPU_AOT_REGIONS !== "0",
  requestedResolutionScale: env.RPCS3_RESOLUTION_SCALE ? Number(env.RPCS3_RESOLUTION_SCALE) : null,
  recomp: report.result?.spuLlvm?.recomp ?? null,
  spuWgsl: report.result?.spuLlvm?.spuWgsl ?? null,
  spuWgslDispatches: list.at(-1)?.spuAotTable?.wgslDispatches ?? null,
  spuMlaaMode: list.at(-1)?.spuAotTable?.mlaaMode ?? null,
  spuMlaaService: list.at(-1)?.spuAotTable?.mlaaService,
  spursSelector: list.at(-1)?.spuAotTable?.spursSelector ?? null,
  spuMlaaVerified: list.at(-1)?.spuAotTable?.mlaaVerified ?? null,
  spuMlaaVerifiedByStage: list.at(-1)?.spuAotTable?.mlaaVerifiedByStage ?? null,
  spuMlaaPairFallbacks: list.at(-1)?.spuAotTable?.mlaaPairFallbacks ?? null,
  spuMlaaPairDispatches: list.at(-1)?.spuAotTable?.mlaaPairDispatches ?? null,
  spuMlaaThresholdDispatches: list.at(-1)?.spuAotTable?.mlaaThresholdDispatches ?? null,
  spuMlaaThresholdFallbacks: list.at(-1)?.spuAotTable?.mlaaThresholdFallbacks ?? null,
  spuMlaaBlendDispatches: list.at(-1)?.spuAotTable?.mlaaBlendDispatches ?? null,
  spuMlaaBlendFallbacks: list.at(-1)?.spuAotTable?.mlaaBlendFallbacks ?? null,
  spuMlaaMismatches: list.at(-1)?.spuAotTable?.mlaaMismatches ?? null,
  spuMlaaDispatches: list.at(-1)?.spuAotTable?.mlaaDispatches ?? null,
  gpuMlaaDispatches: list.at(-1)?.spuAotTable?.gpuMlaaDispatches ?? null,
  gpuMlaaSkippedReadbacks: list.at(-1)?.spuAotTable?.gpuMlaaSkippedReadbacks ?? null,
  gpuMlaaSkippedUploads: list.at(-1)?.spuAotTable?.gpuMlaaSkippedUploads ?? null,
  spuWgslRegions: list.at(-1)?.spuAotTable?.wgslRegions ?? null,
  spuWgslInstructions: list.at(-1)?.spuAotTable?.wgslInstructions ?? null,
  lastGpu: report.summary?.lastGpu ?? null,
  presentationYield: report.result?.directGpu?.presentationYield ?? null,
  bindGroupCache: report.result?.directGpu?.bindGroupCache ?? null,
  framePng: captureRgba === "1" ? reportPath.replace(/\.json$/, "") + ".frame.png" : undefined,
  workerErrors: report.workerErrors ?? [],
  savestatePath: report.result?.shutdown?.savestatePath,
  savestateBytes: report.result?.shutdown?.savestateBytes,
  savestateFlip: report.result?.shutdown?.savestateFlip,
  replayOptions: Object.fromEntries(replayKeys.map((key) => [key, env[key]])),
  mlaaWindow: mlaaWindow(beforeGameplay, lastGameplay),
  ...(!probe && timing),
  fps,
  target: { minimumFps: probe ? undefined : minimumFps, minimumGameplayFlips,
    minimumDrawCoverage,
    minimumDrawsPerFlip: probe ? gameplayAnchor : undefined, met: meetsGameplayTarget },
};
await writeFile(path.join(out, "gameplay-summary.json"), JSON.stringify(summary, null, 2) + "\n");
process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
if (quick || probe) {
  const result = summary.ok ? "PASS" : "FAIL";
  const rate = !probe && fps !== null ? `, ${fps.toFixed(2)} FPS` : "";
  console.error(`[checkpoint diagnostic] ${result} ${gameplayFlips} flips, ${summary.gameplayDraws} draws${rate}, ${wallMs} ms total. ${out}/gameplay-summary.json`);
}
process.exit(summary.ok ? 0 : 1);

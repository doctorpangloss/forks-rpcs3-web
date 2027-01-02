import { supportsSuspending } from "./rpcs3-suspending.mjs";

export const spursSelectorModes = new Map([["off", 0], ["verify", 1], ["hle", 2], ["chain", 3]]);

// The first pad poll after a restore must see the last held buttons/sticks,
// even if the next change is hundreds of frames away.
export function checkpointInputs(entries, advance) {
  if (!Number.isSafeInteger(advance) || advance < 0) throw new Error("Invalid input trace offset");
  if (!advance) return entries;
  const held = entries.findLast(({ frame }) => frame <= advance);
  const remaining = entries.filter(({ frame }) => frame > advance)
    .map((entry) => ({ ...entry, frame: entry.frame - advance }));
  if (held) remaining.unshift({ ...held, frame: 0 });
  return remaining;
}

export function readSpursSelector(mode, counter) {
  if (!counter || mode === "off") return;
  // Workers publish calls before continuations, and checks before returns.
  // Sample dependents first. A verification attempt can be in flight while
  // we read the two totals. Retry a moving snapshot without relaxing equality.
  const continuations = counter(6) >>> 0;
  const verified = counter(1) >>> 0;
  let guestStores, proposals;
  for (let i = 0; i < 8; ++i) {
    proposals = counter(7) >>> 0;
    guestStores = counter(5) >>> 0;
    if (mode !== "verify" || guestStores === proposals) break;
  }
  return { mode, calls: counter(0) >>> 0, verified, mismatches: counter(2) >>> 0,
    retries: counter(3) >>> 0, fallbacks: counter(4) >>> 0, guestStores, continuations, proposals };
}

export function spursSelectorError(requested, stats) {
  if (stats?.mismatches) return `SPURS selector differed on ${stats.mismatches} proposals or returns`;
  if (!requested || requested === "off") return;
  if (!spursSelectorModes.has(requested) || requested !== stats?.mode) {
    return `Requested SPURS selector ${requested}, got ${stats?.mode ?? "no telemetry"}`;
  }
  if (requested === "verify" && (!(stats.verified > 0) || !(stats.guestStores >= stats.verified) || stats.calls)) {
    return "SPURS verification requires matching guest reservations and no host dispatches";
  }
  if (requested === "verify" && stats.proposals !== undefined && stats.proposals !== stats.guestStores) {
    return "SPURS verification missed a guest scheduling proposal";
  }
  if ((requested === "hle" || requested === "chain") && !(stats.calls > 0)) return "No SPURS selector calls were replaced";
  if (requested === "chain" && !(stats.continuations > 0 && stats.continuations <= stats.calls)) {
    return "No verified SPURS selector continuation in the AOT chain";
  }
}

// Numeric modes must match spu_web_mlaa_mode. Keep the same selection and
// verification rules in the live player, headful Chrome and desktop Dawn.
export const spuMlaaModes = new Map([
  ["off", 0], ["verify", 1], ["hle", 2], ["edges", 3], ["runs", 4],
  ["compact", 5], ["verify-compact", 6], ["verify-transpose", 7],
  ["transpose", 8], ["hle-no-transpose", 9],
  ["verify-pairs", 10],
  ["hle-pairs", 11],
  ["verify-threshold", 12],
  ["hle-threshold", 13],
  ["verify-blend", 14],
  ["hle-blend", 15],
  ["service", 16],
]);

// Keep diagnostic windows bounded on a live device. The worker owns native
// timestamps. Only the callback duration is measured in the GPU realm.
export function createFramePipeline(first, last, start, end, limit = 500_000) {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last > 0xffffffff) {
    throw new Error("Invalid pipeline window");
  }
  const data = { events: [], dropped: 0, first, last, start, end };
  let overflow = 0, nativeDrops = 0, aligned = false;
  const add = event => {
    if (data.events.length < limit) data.events.push(event);
    else data.dropped = nativeDrops + ++overflow;
  };
  return {
    data,
    align(match) {
      if (aligned || !match) return;
      for (const key of ["first", "last", "start", "end"]) {
        if (data[key] !== undefined) data[key] += match.offset;
      }
      aligned = true;
    },
    batch(batch) {
      if (!batch.pipeline) return;
      nativeDrops = batch.pipelineDrops ?? 0;
      for (const event of batch.pipeline) add(event);
      data.dropped = overflow + nativeDrops;
      delete batch.pipeline;
    },
    completion({ frame, submitUs, submitMs, doneMs }) {
      if (submitUs > 0) add(["WebGPU queue", 0, submitUs, submitUs + (doneMs - submitMs) * 1000, frame + 1, 0, 0]);
    },
  };
}

export function mlaaVerificationError(requested, stats, gpuMlaaMode = 0) {
  if (requested === "service" && (!gpuMlaaMode || !stats?.mlaaService?.rows || !stats?.mlaaService?.tiles)) {
    return "MLAA service requires GPU ownership and observed row and tile dispatches";
  }
  const skippedReadbacks = stats?.gpuMlaaSkippedReadbacks ?? 0;
  const skippedUploads = stats?.gpuMlaaSkippedUploads ?? 0;
  if (gpuMlaaMode) {
    if (!skippedReadbacks || skippedReadbacks !== skippedUploads) {
      return "Approximate MLAA did not complete matching framebuffer bypasses";
    }
    if (!(stats?.gpuMlaaDispatches > 0)) {
      return "Fast GPU MLAA did not run a GPU pass";
    }
  } else if (skippedReadbacks || skippedUploads) {
    return "Unverified GPU MLAA bypassed a guest framebuffer transfer";
  }
  if (stats?.mlaaMismatches) return `MLAA output differed on ${stats.mlaaMismatches} calls`;
  if (!requested) return;
  if (!spuMlaaModes.has(requested) || requested !== stats?.mlaaMode) {
    return `Requested SPU MLAA mode ${requested}, got ${stats?.mlaaMode ?? "no telemetry"}`;
  }
  const blend = requested === "verify-blend" || requested === "hle-blend";
  if ((blend || ["hle-pairs", "verify-threshold", "hle-threshold"].includes(requested)) && !(stats.mlaaPairDispatches > 0)) {
    return `No SPU MLAA pair replacements executed in ${requested} mode`;
  }
  if ((blend || requested === "hle-threshold") && !(stats.mlaaThresholdDispatches > 0)) {
    return `No SPU MLAA threshold replacements executed in ${requested} mode`;
  }
  if (requested === "verify-threshold" && stats.mlaaThresholdDispatches) {
    return "A verification run replaced the guest threshold operation";
  }
  if (requested === "hle-blend" && !(stats.mlaaBlendDispatches > 0)) {
    return "No SPU MLAA primary blend replacements executed in hle-blend mode";
  }
  if (requested === "verify-blend" && stats.mlaaBlendDispatches) {
    return "A verification run replaced the guest primary blend operation";
  }
  if (requested.startsWith("verify")) {
    const stage = requested.split("-")[1];
    const verified = stage ? stats.mlaaVerifiedByStage?.[stage] : stats.mlaaVerified;
    if (!(verified > 0)) return `No SPU MLAA comparisons completed in ${requested} mode`;
  }
}

// The executable and the relocatable firmware are compiled independently.
// They share the runtime's semantics version and memory layout. Inlining and
// region formation are local to each build, including the inline store ABI.
export function ppuCodegenPolicies(request, { strictAot, autoRecomp, semanticsVersion, firmware }) {
  const executable = {
    semanticsVersion,
    ...(strictAot || request.ppuReturnDispatch === true ? { returnDispatch: true } : {}),
    inlineReads: strictAot || (autoRecomp ? request.ppuInlineReads !== false : request.ppuInlineReads === true),
    inlineWrites: request.ppuInlineWrites === true,
    ...(request.ppuInlineWrites === true ? { inlineStoreAbi: 1 } : {}),
    wasmRegions: (strictAot || autoRecomp) ? request.wasmRegions !== false : request.wasmRegions === true,
  };
  return { executable, firmware: firmware ? {
    semanticsVersion,
    returnDispatch: firmware.returnDispatch === true,
    inlineReads: firmware.inlineReads === true,
    inlineWrites: firmware.inlineWrites === true,
    ...(firmware.inlineWrites === true ? { inlineStoreAbi: firmware.inlineStoreAbi ?? 1 } : {}),
    wasmRegions: firmware.wasmRegions === true,
  } : executable };
}

export async function runtimeOptions(target, overrides = {}, assetBase = import.meta.url) {
  const checkpoint = /\.SAVESTAT(?:\.zst)?$/i.test(target ?? "");
  const checkpointSerial = checkpoint && target.match(/\/([a-z]{4}\d{5})(?=[_/.])/i)?.[1].toUpperCase();
  const commercial = Boolean(
    target?.startsWith("/opfs/games/") ||
    (target?.startsWith("/opfs/") && (checkpointSerial || /lbp|littlebigplanet|BCUS98245|BCUS98372/i.test(target) || /\.iso(?:\/|$)/i.test(target)))
  );
  let bundles = {};
  let titleSerial;
  if (commercial) {
    try {
      const response = await fetch(new URL("./local-aot/index.json", assetBase));
      const contentType = response.headers?.get("content-type") || "";
      if (response.ok && (!contentType || contentType.includes("json"))) {
        const titles = (await response.json()).titles ?? [];
        const entry = titles.find((title) => title.disc === target)
          ?? titles.find((title) => title.serial && (checkpointSerial
            ? title.serial.toUpperCase() === checkpointSerial : target.includes(title.serial)))
          ?? (checkpoint && !checkpointSerial && titles.length === 1 ? titles[0] : undefined);
        if (entry) {
          titleSerial = entry.serial;
          bundles = { ppuAotBundle: entry.ppu, spuAotBundle: entry.spu, prxAotIndex: entry.prx, strictAot: entry.strictAot === true };
          if (entry.ppuInlineWrites === true && (overrides.ppuAotBundle === undefined || overrides.ppuAotBundle === entry.ppu)) {
            bundles.ppuInlineWrites = true;
          }
        }
      }
    } catch {}
  }
  const options = {
    // A commercial title always starts on the fail-closed AOT path. Its live
    // EBOOT/PRX code is compiled to Wasm before execution, and the worker's
    // persistent cache supplies the same modules on later boots. Block-JIT is
    // disabled by default; fail-closed misses still compile synchronously
    // through the same AOT worker rather than executing PPU instructions.
    ...(commercial ? {
      directRenderer: true,
      bindGroupCache: true,
      ppuBackend: "aot",
      ppuFailClosed: true,
      ppuJit: false,
      autoRecomp: true,
      spuDecoder: "llvm",
      clockScale: 100,
    } : {}),
    ...bundles,
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
  };
  if (options.strictAot) {
    // Also cover explicitly supplied bundles and arbitrarily named save
    // files. Otherwise a restore silently falls back to the test clock.
    if (checkpoint) options.clockScale ??= 100;
    Object.assign(options, {
      autoRecomp: false,
      ppuBackend: "aot",
      ppuFailClosed: true,
      ppuJit: false,
      spuDecoder: overrides.spuDecoder === "llvm" ? "llvm" : overrides.spuDecoder === "asmjit" ? "asmjit" : "static",
    });
  }
  if (options.ppuJit) {
    // Tiered mode links the relocatable prebuilt firmware index, whose
    // codegen policy is inline reads/writes with wasm regions.
    options.ppuInlineReads ??= true;
    options.ppuInlineWrites ??= true;
    options.wasmRegions ??= true;
  }
  if (options.suspending === undefined) options.suspending = options.directRenderer && await supportsSuspending();
  if (options.suspending && !await supportsSuspending()) throw new Error("this core requires JSPI");
  if (options.spuMlaaMode !== undefined && !spuMlaaModes.has(options.spuMlaaMode)) {
    throw new Error(`Unknown SPU MLAA mode ${options.spuMlaaMode}`);
  }
  if (options.spursSelector !== undefined && !spursSelectorModes.has(options.spursSelector)) {
    throw new Error(`Unknown SPURS selector mode ${options.spursSelector}`);
  }
  const lbp2 = titleSerial === "BCUS98372" || /(?:^|\/)(?:BCUS98372|LittleBigPlanet\s*2|lbp2)/i.test(target ?? "");
  if (lbp2 && options.strictAot && options.suspending && options.directRenderer) {
    options.directSubmitDraws ??= 512;
    options.accurateSpuDma ??= true;
    if (!checkpoint) options.introProfile = "lbp2";
  }
  options.coreUrl ??= options.suspending ? "./core/jspi/rpcs3-web.mjs" : "./core/rpcs3-web.mjs";
  return options;
}

// A cold launch can spend an arbitrary number of guest flips loading. Watch
// for the transition from the loading screen to sustained movie playback.
// This is a controller action only. It neither alters emulated time nor
// declares the subsequent frames to be gameplay.
export function createIntroStart(profile, scheduled = false, confirmSetup = false, setupAfter = 0) {
  if (profile !== "lbp2" || scheduled) return undefined;
  let previousFlip = 0, previousDraws = 0, loading = 0, movie = 0;
  let armed = false, setup = 0;
  const state = { phase: "loading", press: null, release: null };
  return {
    state,
    cancel() {
      state.phase = "cancelled";
    },
    update(flip, draws) {
      if (state.phase === "done" || state.phase === "cancelled" ||
          !Number.isFinite(draws) || flip <= previousFlip) return;
      const elapsed = flip - previousFlip;
      const rate = (draws - previousDraws) / elapsed;
      previousFlip = flip;
      previousDraws = draws;
      if (state.phase === "held") {
        if (flip - state.press < 40) return;
        state.phase = "done";
        state.release = flip;
        return false;
      }
      if (state.phase === "setup") {
        if (flip - state.setup < 8) return;
        state.phase = "waiting";
        return false;
      }
      if (rate >= 200) {
        state.phase = "cancelled";
        return;
      }
      if (elapsed > 12) {
        loading = movie = setup = 0;
        return;
      }
      if (!armed) {
        if (rate >= 8 && rate <= 32) loading += elapsed;
        else loading = 0;
        if (loading >= 90) {
          armed = true;
          state.phase = "waiting";
        }
        return;
      }
      // A fresh test profile can stop at screen calibration indefinitely.
      // Only scripted runs that request the default size confirm that prompt.
      if (confirmSetup && flip > setupAfter && state.setup === undefined) {
        setup = rate === 18 ? setup + elapsed : 0;
        if (setup >= 30) {
          state.setup = flip;
          state.phase = "setup";
          return true;
        }
      }
      if (rate >= 0.5 && rate < 1.5) movie += elapsed;
      else movie = 0;
      if (movie < 90) return;
      state.phase = "held";
      state.press = flip;
      return true;
    },
  };
}

// Hold back the scripted Start until the same movie transition used by live
// playback. Keep the original timing on ready profiles and move all later
// inputs together when loading ran long. Ordinary input replays stay exact.
export function createLbp2IntroReplay(entries, sync) {
  const starts = entries.filter(entry => entry.digital1 & 8);
  if (starts.length !== 1 || !Number.isSafeInteger(starts[0].frame)) {
    throw new Error("Expected a single scheduled Start for LBP2 intro playback");
  }
  const at = entries.indexOf(starts[0]);
  const initial = entries.slice(0, at);
  // A new profile can first show calibration after the last scripted
  // boot press. Don't consume the movie Start or queue over earlier inputs.
  const gate = createIntroStart("lbp2", false, true, initial.at(-1)?.frame ?? 0);
  const calibration = frame => [0, 8].map(offset => ({
    frame: frame + offset, digital1: 0, digital2: offset ? 0 : 64,
    leftX: 128, leftY: 128, rightX: 128, rightY: 128,
  }));
  // Keep the Start press and its release together. All later commands
  // follow the same individual guest flips relative to the matched scene.
  let sentStart, previous, match;
  const history = [];
  const remaining = (start, offset = start - starts[0].frame) => entries.slice(at).map((entry, index) => ({
    ...entry, frame: entry.frame + (index < 2 ? start - starts[0].frame : offset),
  }));
  return {
    initial, remaining, synchronized: Boolean(sync),
    get match() { return match; },
    schedule(start, setupFrame, offset) {
      if (sync && !Number.isSafeInteger(offset)) throw new Error("Missing native 3D match");
      return [...initial, ...(Number.isSafeInteger(setupFrame) ? calibration(setupFrame) : []), ...remaining(start, offset)];
    },
    update(flip, draws) {
      if (sentStart !== undefined) {
        if (!sync || match || flip < sentStart || !Number.isSafeInteger(draws) || flip <= previous.flip) return;
        if (previous.flip === flip - 1 && draws >= previous.draws) history.push(draws - previous.draws);
        else history.length = 0;
        previous = { flip, draws };
        if (history.length > sync.width) history.shift();
        if (history.length !== sync.width) return;
        const referenceFlip = sync.signals[history.join(",")];
        if (!Number.isSafeInteger(referenceFlip)) return;
        const offset = flip - referenceFlip;
        const delayed = remaining(sentStart, offset).slice(2);
        if (!delayed.length || delayed[0].frame <= Math.max(flip + 3, remaining(sentStart)[1].frame)) return;
        match = { flip, referenceFlip, offset, draws: [...history] };
        return delayed;
      }
      if (!gate.update(flip, draws)) return;
      if (gate.state.phase === "setup") return calibration(flip + 4);
      // Queue the press on the RSX thread before its target flip.
      const frame = Math.max(starts[0].frame, flip + 4);
      sentStart = frame;
      previous = { flip, draws };
      return sync ? remaining(frame).slice(0, 2) : remaining(frame);
    },
  };
}

// A standalone canvas publishes only the explicitly copied ImageBitmaps.
// Benchmarking must keep JSPI on the same transferred surface as normal play.
export function playbackPlan(search, suspending) {
  const capture = search.has("capture");
  const every = Number(search.get("captureEvery") ?? 1);
  const timing = search.get("frameTiming");
  const profile = search.has("benchmark") && search.get("telemetry") !== "timing";
  const window = {};
  if (search.has("spuProfileStartFlip") || search.has("spuProfileEndFlip")) {
    const start = search.get("spuProfileStartFlip");
    const end = search.get("spuProfileEndFlip");
    if (profile || !/^\d+$/.test(start) || !Number.isSafeInteger(Number(start)) ||
        (end !== null && (!/^\d+$/.test(end) || !Number.isSafeInteger(Number(end)) || Number(end) <= Number(start)))) {
      throw new Error("SPU profiling requires an increasing flip window and timing telemetry");
    }
    window.spuProfileStartFlip = Number(start);
    if (end !== null) window.spuProfileEndFlip = Number(end);
    if (search.get("spuWaitSamples") === "1") window.spuWaitSamples = true;
  } else if (search.get("spuWaitSamples") === "1") {
    throw new Error("SPU wait sampling requires a profile start flip");
  }
  if (capture && (!Number.isSafeInteger(every) || every < 1)) throw new Error("Invalid captureEvery");
  return {
    transfer: suspending && !capture,
    capture: capture ? { frame: 0, every } : undefined,
    profile,
    ...window,
    frameTiming: ["waits", "readback", "pipeline"].includes(timing) ? timing : timing === "1",
  };
}

export function presentationCanvas(canvas, suspending) {
  return {
    gpuCanvas: suspending ? canvas.transferControlToOffscreen() : new OffscreenCanvas(canvas.width, canvas.height),
    view: suspending ? undefined : canvas.getContext("bitmaprenderer"),
  };
}

// iPad Safari in desktop mode identifies as a Mac. Keep explicit overrides
// and bitmap capture independent of the displayed WebKit canvas.
export function preferGpuCompletion({ userAgent = "", maxTouchPoints = 0 }, transfer) {
  return transfer && /AppleWebKit/i.test(userAgent) &&
    (/iPhone|iPod|iPad/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1));
}

// Return the number of animation ticks per presentation, or zero to publish
// immediately. Observe the existing rate, never impose a target game rate.
// Count over a window so a 1/3/1/3 pattern is recognized as two ticks.
export function createDisplayPacer() {
  let start, last, base, ticks = 0, period = 0, tickUs = 0;
  return (timestamp, presented, clock) => {
    if (last === undefined || timestamp <= last || timestamp - last > 100 || presented < base) {
      start = last = timestamp;
      base = presented;
      ticks = period = 0;
      return 0;
    }
    last = timestamp;
    ticks++;
    const elapsed = timestamp - start;
    if (elapsed >= 499) {
      const frames = presented - base;
      const divisor = frames > 0 ? Math.round(ticks / frames) : 0;
      // Allow one frame of phase error at the window boundary. At low
      // throughput even one extra wait materially lengthens the critical path.
      period = divisor >= 2 && divisor * elapsed / ticks <= 1000 / 24 &&
        Math.abs(ticks - divisor * frames) <= divisor ? divisor : 0;
      tickUs = Math.round(1000 * elapsed / ticks);
      start = timestamp;
      base = presented;
      ticks = 0;
    }
    if (period && clock?.length >= 4) {
      // The GPU thread and page have different time origins. Publish the
      // current tick in tenths of a millisecond before notifying the worker.
      Atomics.store(clock, 2, Math.round((performance.timeOrigin + performance.now()) * 10));
      Atomics.store(clock, 3, tickUs);
    }
    return period;
  };
}

// Turning on telemetry must not change the resolution or the work that the
// browser's compositor has to do. 720p is an explicit cross-device control.
export function playbackSize(search, { width, height }, pixelRatio) {
  const preset = search.get("surface") ?? "display";
  if (preset === "720p") return { width: 1280, height: 720 };
  if (preset !== "display") throw new Error("Invalid playback surface");
  const scale = Math.min(pixelRatio || 1, 1920 / Math.max(1, width), 1080 / Math.max(1, height));
  return { width: Math.max(768, Math.round(width * scale)), height: Math.max(432, Math.round(height * scale)) };
}

// A worker can report a strict AOT fault before it can deliver another flip.
// A single timed-out frame during a load is recoverable while the guest runs.
export function playbackFailure(message) {
  if (!message) return;
  const frame = message.type === "runtime-frame" || message.type === "runtime-result";
  if (message.type !== "runtime-fatal" && !(frame && !message.ok && (message.bootResult !== 0 || message.status === 0))) return;
  const tail = message.rpcs3Log || message.logs?.slice(-30).join("\n");
  const setup = message.setup?.join("\n").slice(-3000);
  return {
    detail: message.detail || "The emulation worker stopped",
    runtimeLog: setup ? `${setup}\n${tail?.slice(setup.length - 15999) ?? ""}` : tail?.slice(-16000),
  };
}

export function requestRuntime(worker, request, response, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); worker.removeEventListener("message", listener); };
    const listener = ({ data }) => {
      if (data?.type !== response) return;
      cleanup();
      resolve(data);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`${request.type} timed out`)); }, timeoutMs);
    worker.addEventListener("message", listener);
    worker.postMessage(request);
  });
}

export function frameCount(frame) {
  return frame.emuFlipId ?? frame.workingSet?.flipCounter ?? frame.frameSequence ?? 0;
}

// The boot limit covers variable loading time. Once synchronized, finish at
// the last requested measurement. Fixed-frame captures still need their
// original final frame on the renderer worker.
export function replayFrameLimit(options, match) {
  if (!options.lbp2Sync || !match || options.captureRgba || options.captureEvery || options.readback ||
      options.saveState || options.saveStatePath || !options.pipelineWindowEnd) return options.frames;
  const end = Math.max(options.pipelineWindowEnd, options.presentationHashFrame ?? 0,
    options.frameTiming === "pipeline" ? options.pipelineEnd : 0, options.spuProfileEndFlip ?? 0);
  return Math.min(options.frames, end + match.offset);
}

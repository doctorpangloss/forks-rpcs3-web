#!/usr/bin/env node
// Mobile Safari CDP runner. The DOM canvas stays live on timing runs.
// --fromFlip 3000 --toFlip 3600 selects one contiguous RSX counter window.
// emulation.fps uses the worker's flip counter and elapsed time. cadence
// describes separate rAF observations of surface notifications. Use
// --telemetry profile separately for RSX phases. --probeSeconds 10 samples
// the current tab in place with GPU readback and never navigates.
// --recordOut is a canvas movie. For an iPadOS recording, use Screen Recording
// in Control Center and --attach --livePad for an active 3D input sequence.
// --touchProbeSeconds 8 observes one tap to calibrate USB device orientation.
// Connects to ios-safari-debug-cdp.service (default http://127.0.0.1:9333).
//
// Examples:
//   node web/scripts/run-ipad-cdp-benchmark.mjs --listOpfs
//   node web/scripts/run-ipad-cdp-benchmark.mjs --importState /local/checkpoint.SAVESTAT.zst
//   node web/scripts/run-ipad-cdp-benchmark.mjs \
//     --boot /opfs/games/tekken6.iso \
//     --coreUrl ./core/static-tekken6-m64/rpcs3-tekken6-m64.mjs \
//     --trace traces/tekken6-3d-fight.json \
//     --duration 150 --minDpf 100 --recordSeconds 25 \
//     --recordOut test-results/workstream-evidence/ipad/ipad-tekken6-gameplay-v2.mp4 \
//     --summaryOut test-results/workstream-evidence/ipad/ipad-tekken6-v2.summary.json

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { mlaaVerificationError, spuMlaaModes, spursSelectorError, spursSelectorModes } from "../public/rpcs3-runtime-session.mjs";
import { replayTitleBundles } from "./replay-checkpoint.mjs";
import { importCheckpoint } from "./ipad-checkpoint.mjs";
import { parseSpuFaultAddresses, parseDescriptorWatchStartFlip, parsePpuDescriptorPublish } from "./spu-capture-options.mjs";
import { parsePpuLoadSample, parseSpuAtomicPcs } from "../public/rpcs3-atomic-trace.mjs";
import { displayTiming, emulationRate, playbackCadence, playbackInterruption, probeCanvas, probeGuestThreads, probeWorkerClock, probeWorkerWaits, sampleTouch } from "./playback-cadence.mjs";
import { padFrameGaps, probeGamepad } from "./pad-frame-gaps.mjs";
import { livePageHud } from "./live-page-hud.mjs";

function parseArgs(argv) {
  const opts = {
    cdpUrl: process.env.IPAD_CDP_URL || "http://127.0.0.1:9333",
    origin: process.env.RPCS3_IPAD_ORIGIN || "https://rpcs3.appmana.com",
    boot: "",
    coreUrl: "",
    titleAotDir: "",
    prxAotIndex: "",
    ppuExecInventory: "",
    ppuAot: "",
    spuAot: "",
    spuMlaaMode: "",
    gpuMlaa: "",
    spursSelector: "",
    ppuInlineWrites: "",
    ppuLinkReserve: "",
    spursJobChainHle: "",
    spursHandlerHle: "",
    spursFirmwareAot: "",
    trace: "",
    traceOffset: 0,
    traceUntil: 0,
    skipMovie: "",
    traceOut: "",
    livePad: "",
    pageHud: "",
    spuDecoder: "static",
    spuInterpFallback: "0",
    strictAot: "1",
    duration: 150,
    stallSeconds: 0,
    minDpf: 100,
    recordDelaySec: 6,
    recordSeconds: 25,
    recordOut: "",
    summaryOut: "",
    autoDrive: "",
    listOpfs: false,
    importState: "",
    inspect: false,
    padTimingOut: "",
    gamepadProbeSeconds: 0,
    stop: false,
    detachStop: false,
    saveState: false,
    detachStartupMs: 0,
    pthreadPoolSize: "",
    attach: false,
    snapshotDir: "",
    touchProbeSeconds: 0,
    threadProbeSeconds: 0,
    workerWaitSeconds: 0,
    clockProbe: 0,
    probeSeconds: 0,
    telemetry: "timing",
    surface: "display",
    frameTiming: "",
    presentationYield: "",
    timingOut: "",
    phaseOut: "",
    spuProfileOut: "",
    spuWaitSamples: false,
    spuFaultOut: "",
    watchSpuFaultEas: "",
    watchSpuAtomics: "",
    watchPpuLoad: "",
    watchPpuDescriptorPublish: "",
    descriptorWatchStartFlip: "",
    captureEvery: 0,
    fromFlip: 0,
    toFlip: Infinity,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--listOpfs") { opts.listOpfs = true; continue; }
    if (a === "--inspect") { opts.inspect = true; continue; }
    if (a === "--stop") { opts.stop = true; continue; }
    if (a === "--saveState") { opts.saveState = true; continue; }
    if (a === "--detachStop") { opts.detachStop = true; continue; }
    if (a === "--attach") { opts.attach = true; continue; }
    if (a === "--spuWaitSamples") { opts.spuWaitSamples = true; continue; }
    if (!a.startsWith("--")) throw new Error(`Unexpected argument ${a}`);
    const key = a.slice(2);
    const val = argv[++i];
    if (!Object.hasOwn(opts, key) || val === undefined || val.startsWith("--")) throw new Error(`Invalid option ${a}`);
    opts[key] = typeof opts[key] === "number" ? Number(val) : val;
  }
  if (!Number.isSafeInteger(opts.fromFlip) || opts.fromFlip < 0 || opts.toFlip <= opts.fromFlip ||
      !(opts.toFlip === Infinity || Number.isSafeInteger(opts.toFlip))) throw new Error("Invalid flip window");
  if (!Number.isSafeInteger(opts.detachStartupMs) || opts.detachStartupMs < 0 || opts.detachStartupMs > 120000 ||
      (opts.detachStartupMs && (opts.attach || opts.stop || opts.inspect || opts.listOpfs))) {
    throw new Error("--detachStartupMs requires a fresh playback and 0..120000 ms");
  }
  if (!["timing", "profile"].includes(opts.telemetry)) throw new Error("Expected --telemetry timing or profile");
  if (opts.pthreadPoolSize && (!Number.isSafeInteger(+opts.pthreadPoolSize) || +opts.pthreadPoolSize < 2 || +opts.pthreadPoolSize > 96)) {
    throw new Error("Expected --pthreadPoolSize between 2 and 96");
  }
  if (!["display", "720p"].includes(opts.surface)) throw new Error("Expected --surface display or 720p");
  if (opts.ppuLinkReserve && (!Number.isInteger(+opts.ppuLinkReserve) || +opts.ppuLinkReserve < 0 || +opts.ppuLinkReserve > 585000)) {
    throw new Error("Invalid --ppuLinkReserve");
  }
  for (const key of ["spursJobChainHle", "spursHandlerHle", "spursFirmwareAot"]) {
    if (!["", "0", "1"].includes(opts[key])) throw new Error(`Expected --${key} 0 or 1`);
  }
  if (opts.spursHandlerHle === "1" && opts.spursFirmwareAot === "1") throw new Error("The SPURS host handler needs host initialization");
  if (!["", "timer", "message", "queue", "pipeline", "raf", "adaptive"].includes(opts.presentationYield)) throw new Error("Invalid presentation yield");
  if (!["", "0", "1"].includes(opts.gpuMlaa)) throw new Error("Invalid --gpuMlaa");
  if (opts.spuMlaaMode === "service" && opts.gpuMlaa !== "1") throw new Error("MLAA service requires --gpuMlaa 1");
  if (opts.spuMlaaMode && !spuMlaaModes.has(opts.spuMlaaMode)) throw new Error("Invalid --spuMlaaMode");
  if (opts.spursSelector && !spursSelectorModes.has(opts.spursSelector)) throw new Error("Invalid --spursSelector");
  opts.watchSpuFaultEas = parseSpuFaultAddresses(opts.watchSpuFaultEas || undefined, opts.spuFaultOut);
  opts.watchPpuDescriptorPublish = parsePpuDescriptorPublish(opts.watchPpuDescriptorPublish || undefined, opts.spuFaultOut, opts.watchSpuFaultEas);
  opts.descriptorWatchStartFlip = parseDescriptorWatchStartFlip(opts.descriptorWatchStartFlip || undefined, opts.watchSpuFaultEas);
  opts.watchSpuAtomics = parseSpuAtomicPcs(opts.watchSpuAtomics);
  opts.watchPpuLoad = parsePpuLoadSample(opts.watchPpuLoad, opts.watchSpuAtomics);
  if (opts.watchSpuAtomics && !opts.spuFaultOut) throw new Error("Use --spuFaultOut to save reservation history");
  if (opts.attach && (opts.watchSpuFaultEas || opts.watchSpuAtomics)) throw new Error("Configure watches when starting playback");
  if (["raf", "adaptive"].includes(opts.presentationYield) && opts.captureEvery) throw new Error("Frame alignment requires a displayed canvas");
  if (opts.spuProfileOut && opts.telemetry !== "timing") throw new Error("Use timing telemetry with --spuProfileOut");
  if (opts.spuWaitSamples && !opts.spuProfileOut) throw new Error("Use --spuWaitSamples with --spuProfileOut");
  if (!["", "1", "waits", "readback", "pipeline"].includes(opts.frameTiming)) throw new Error("Invalid frame timing mode");
  if (opts.frameTiming === "pipeline" && (!opts.timingOut || !Number.isFinite(opts.toFlip))) {
    throw new Error("Use --toFlip and --timingOut for a bounded device pipeline capture");
  }
  if (opts.timingOut && !opts.attach && !opts.frameTiming && opts.telemetry !== "profile") {
    throw new Error("Use --frameTiming 1 or --frameTiming waits to capture RSX timings");
  }
  if (!Number.isFinite(opts.stallSeconds) || opts.stallSeconds < 0) throw new Error("Invalid --stallSeconds");
  if (opts.padTimingOut && !opts.inspect) throw new Error("--padTimingOut requires --inspect");
  if (!Number.isFinite(opts.gamepadProbeSeconds) || opts.gamepadProbeSeconds < 0 || opts.gamepadProbeSeconds > 120) {
    throw new Error("--gamepadProbeSeconds must be between 0 and 120");
  }
  if (!Number.isFinite(opts.duration) || opts.duration <= 0 || !Number.isSafeInteger(opts.captureEvery) ||
      opts.captureEvery < 0 || !Number.isFinite(opts.probeSeconds) || opts.probeSeconds < 0 || opts.probeSeconds > 120) {
    throw new Error("Invalid duration, capture interval or probe length");
  }
  if (opts.trace && opts.autoDrive) throw new Error("Scheduled replay owns the pad. Choose --trace or --autoDrive.");
  if (opts.skipMovie && (!["0", "1"].includes(opts.skipMovie) || opts.attach ||
      (opts.skipMovie === "1" && (opts.trace || opts.autoDrive || /\.SAVESTAT(?:\.zst)?$/i.test(opts.boot))))) {
    throw new Error("--skipMovie 1 requires a cold boot without another source of scripted inputs");
  }
  if (!Number.isSafeInteger(opts.traceUntil) || opts.traceUntil < 0 || (opts.traceUntil && !opts.trace)) {
    throw new Error("--traceUntil requires a trace and a nonnegative guest flip");
  }
  if (!Number.isSafeInteger(opts.traceOffset) || opts.traceOffset < 0 ||
      (opts.traceOffset && (!opts.trace || !/\.SAVESTAT(\.zst)?$/i.test(opts.boot)))) {
    throw new Error("--traceOffset requires a checkpoint, --trace and a nonnegative integer offset");
  }
  if (opts.livePad && (!opts.attach || opts.autoDrive)) throw new Error("--livePad requires --attach without --autoDrive");
  if (opts.pageHud && (!opts.attach || !["on", "off"].includes(opts.pageHud) || opts.livePad || opts.stop || opts.inspect)) {
    throw new Error("Use --attach --pageHud on|off by itself");
  }
  if (!Number.isFinite(opts.touchProbeSeconds) || opts.touchProbeSeconds < 0 || opts.touchProbeSeconds > 30) {
    throw new Error("Touch calibration must be between 0 and 30 seconds");
  }
  if (!Number.isSafeInteger(opts.clockProbe) || opts.clockProbe < 0 || opts.clockProbe > 5_000_000) throw new Error("Invalid clock probe length");
  if (!Number.isFinite(opts.threadProbeSeconds) || opts.threadProbeSeconds < 0 || opts.threadProbeSeconds > 120 ||
      (opts.threadProbeSeconds && !opts.attach)) throw new Error("Use --attach --threadProbeSeconds 1..120");
  if (!Number.isFinite(opts.workerWaitSeconds) || opts.workerWaitSeconds < 0 || opts.workerWaitSeconds > 120 ||
      (opts.workerWaitSeconds && !opts.attach)) throw new Error("Use --attach --workerWaitSeconds 1..120");
  if ([opts.touchProbeSeconds, opts.probeSeconds, opts.clockProbe, opts.threadProbeSeconds, opts.gamepadProbeSeconds, opts.workerWaitSeconds].filter(Boolean).length > 1) throw new Error("Choose one probe at a time");
  if (opts.touchProbeSeconds && opts.livePad) throw new Error("Calibrate touch separately from pad replay");
  return opts;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.closed = false;
    this.onEvent = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (e) => reject(new Error(`CDP WS error: ${e.message ?? e}`)), { once: true });
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error("CDP WebSocket closed (possible Jetsam reload)"));
      this.pending.clear();
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method && this.onEvent) {
        this.onEvent(msg.method, msg.params);
      }
    });
  }

  send(method, params = {}, timeoutMs = 30_000) {
    if (this.closed) return Promise.reject(new Error("CDP WebSocket already closed"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression, awaitPromise = true, timeoutMs = 30_000) {
    if (!awaitPromise) {
      const res = await this.send("Runtime.evaluate", {
        expression: `JSON.stringify(${expression})`,
        returnByValue: true,
      }, timeoutMs);
      if (res.exceptionDetails) {
        throw new Error(`Page eval exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
      }
      const raw = res.result?.value;
      if (typeof raw !== "string") return raw;
      try { return JSON.parse(raw); } catch { return raw; }
    }
    const slot = `__rpcs3CdpAsync_${++this.id}_${Date.now()}`;
    await this.send("Runtime.evaluate", {
      expression: `(() => {
        window[${JSON.stringify(slot)}] = { done: false };
        Promise.resolve().then(() => (${expression})).then(
          (val) => { window[${JSON.stringify(slot)}] = { done: true, ok: true, json: JSON.stringify(val) }; },
          (err) => { window[${JSON.stringify(slot)}] = { done: true, ok: false, error: String(err && err.stack || err) }; }
        );
        return true;
      })()`,
      returnByValue: true,
    }, timeoutMs);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await delay(100);
      const poll = await this.send("Runtime.evaluate", {
        expression: `(() => {
          const r = window[${JSON.stringify(slot)}];
          if (!r || !r.done) return null;
          delete window[${JSON.stringify(slot)}];
          return JSON.stringify(r);
        })()`,
        returnByValue: true,
      }, 15_000);
      const raw = poll.result?.value;
      if (typeof raw === "string") {
        const parsed = JSON.parse(raw);
        if (!parsed.ok) throw new Error(`Page async eval error: ${parsed.error}`);
        return parsed.json === undefined ? undefined : JSON.parse(parsed.json);
      }
    }
    throw new Error(`Page async eval timed out after ${timeoutMs}ms`);
  }

  close() {
    try { this.ws?.close(); } catch (_) {}
  }
}

async function listTargets(cdpUrl) {
  const res = await fetch(`${cdpUrl}/json`);
  if (!res.ok) throw new Error(`CDP discovery ${cdpUrl}/json returned ${res.status}`);
  return res.json();
}

async function discoverTarget(cdpUrl, origin) {
  const targets = await listTargets(cdpUrl);
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl &&
    URL.canParse(t.url) && new URL(t.url).origin === new URL(origin).origin);
  if (pages.length !== 1) throw new Error(`Expected one Safari page for ${origin}, found ${pages.length}`);
  const [page] = pages;
  return page;
}

function inspectPlayback() {
  const api = window.__rpcs3Playable;
  const b = api?.benchmark();
  const s = api?.status();
  return {
    state: s?.state, frames: s?.frames, visible: document.visibilityState,
    runtimeDetail: s?.detail?.slice(-1024), padScheduleApplied: s?.padScheduleApplied,
    runtimeLog: s?.runtimeLog?.slice(-16000),
    detail: document.querySelector("#detail")?.textContent?.slice(-1024),
    status: document.querySelector("#status")?.textContent?.slice(-1024),
    errors: b?.workerErrors?.slice(-3), lastEvent: b?.notificationSamples?.at(-1),
    presentationMode: s?.presentationMode, spuInstructions: s?.spuInstructions, spuCompiled: s?.spuHot?.compiled,
    timing: b?.flipTimings?.at(-1), fields: Object.keys(s ?? {}),
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.importState && (opts.boot || opts.stop || opts.listOpfs || opts.inspect || opts.attach || opts.detachStartupMs)) {
    throw new Error("--importState is a standalone operation");
  }
  if (opts.saveState && !opts.stop) throw new Error("--saveState requires --stop on the running game");
  if (opts.titleAotDir) {
    if (opts.attach || opts.prxAotIndex || opts.ppuAot || opts.ppuExecInventory) {
      throw new Error("--titleAotDir selects the PPU and firmware for a new session");
    }
    const bundles = await replayTitleBundles(path.resolve(import.meta.dirname, "../public"), opts.titleAotDir, opts.spuAot);
    opts.ppuAot = bundles.RPCS3_PPU_AOT_BUNDLE;
    opts.prxAotIndex = bundles.RPCS3_PRX_AOT_INDEX;
    opts.ppuExecInventory = bundles.RPCS3_PPU_EXEC_INVENTORY ?? "";
    opts.spuAot = bundles.RPCS3_SPU_AOT_BUNDLE ?? "";
  }
  opts.prxAotIndex ||= "firmware-wasm-m64/index.json";
  for (const output of [opts.summaryOut, opts.traceOut, opts.timingOut, opts.spuProfileOut, opts.spuFaultOut]) {
    if (output) await mkdir(path.dirname(path.resolve(output)), { recursive: true });
  }
  const target = await discoverTarget(opts.cdpUrl, opts.origin);
  let cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  if (opts.pageHud) {
    try {
      const result = await cdp.evalJson(`(${livePageHud})(${JSON.stringify(opts.pageHud)})`, true);
      console.log(JSON.stringify(result));
    } finally {
      cdp.close();
    }
    return;
  }
  const stopExpression = `(async () => {
    const player = window.__rpcs3Playable;
    const before = player?.status?.().workingSet;
    const r = await player?.stop?.({ saveState: ${opts.saveState} });
    if (!r) return null;
    return { ok: r.ok && r.stoppedCleanly !== false, timedOut: r.timedOut, stopMs: r.stopMs, stages: r.stages,
      savestatePath: r.savestatePath, savestateBytes: r.savestateBytes, savestateFlip: r.savestateFlip,
      detail: r.detail, liveThreadNames: r.liveThreadNames, before, after: r.workingSet };
  })()`;
  async function stopPlayback() {
    const timeout = opts.saveState ? 70000 : 12000;
    if (!opts.detachStop) return cdp.evalJson(stopExpression, true, timeout).catch(error => ({ error: error.message }));
    // Some WebKit builds crash in InspectorInstrumentation when destroying
    // the worker's GPUDevice. Leave the Inspector session before teardown.
    const armed = await cdp.evalJson(`(() => {
      if (!window.__rpcs3Playable || window.__rpcs3Playable.status().state === "stopped") return false;
      window.__rpcs3Stop = { pending: true };
      setTimeout(() => {
        window.__rpcs3Stop = (${stopExpression}).catch(error => ({ error: String(error) }));
      }, 500);
      return true;
    })()`, false);
    if (!armed) return null;
    cdp.close();
    await delay(9500);
    const page = (await listTargets(opts.cdpUrl)).find(p => p.id === target.id);
    if (!page) throw new Error("Safari removed the tab during shutdown");
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    return cdp.evalJson('window.__rpcs3Stop ?? {error: "Safari replaced the page during shutdown"}', true, timeout);
  }
  if (opts.stop) {
    let result = await stopPlayback();
    if (opts.saveState && (!(result?.savestateBytes > 0) || !result?.savestatePath || !(result?.savestateFlip > 0))) {
      result = { ...result, ok: false, error: result?.error ?? "No usable gameplay checkpoint was saved" };
    }
    cdp.close();
    if (opts.summaryOut) await writeFile(opts.summaryOut, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result));
    if (result && !result.ok) process.exitCode = 1;
    return;
  }
  async function runProbe() {
    const probe = opts.workerWaitSeconds ? probeWorkerWaits : opts.gamepadProbeSeconds ? probeGamepad : opts.clockProbe ? probeWorkerClock : opts.touchProbeSeconds ? sampleTouch : opts.threadProbeSeconds ? probeGuestThreads : probeCanvas;
    const seconds = opts.workerWaitSeconds || opts.gamepadProbeSeconds || opts.touchProbeSeconds || opts.probeSeconds || opts.threadProbeSeconds;
    try {
      const result = await cdp.evalJson(`(${probe})(${opts.clockProbe || seconds})`, true, 15000 + seconds * 1000);
      const summary = JSON.stringify(result, null, 2);
      if (opts.summaryOut) await writeFile(opts.summaryOut, summary + "\n");
      console.log(summary);
    } finally {
      cdp.close();
    }
  }
  if (opts.gamepadProbeSeconds || opts.clockProbe || opts.touchProbeSeconds || ((opts.workerWaitSeconds || opts.probeSeconds || opts.threadProbeSeconds) && !opts.livePad)) return runProbe();
  if (opts.inspect) {
    if (opts.padTimingOut) {
      const result = await cdp.evalJson(`(async () => {
        const p = window.__rpcs3Playable;
        const trace = await p.exportInputTrace();
        return (${padFrameGaps})(trace, p.benchmark(), ${opts.fromFlip}, ${opts.toFlip}, p.surfaceSamples?.());
      })()`, true);
      await writeFile(opts.padTimingOut, JSON.stringify(result, null, 2) + "\n");
    }
    if (opts.traceOut) {
      const trace = await cdp.evalJson("window.__rpcs3Playable.exportInputTrace()");
      await writeFile(opts.traceOut, JSON.stringify(trace, null, 2) + "\n");
    }
    console.log(JSON.stringify(await cdp.evalJson(`(${inspectPlayback})()`, false), null, 2));
    cdp.close();
    return;
  }

  if (opts.listOpfs || opts.importState) {
    await cdp.send("Page.navigate", { url: `${opts.origin}/storage.html?headless=1` });
    await delay(2500);
    if (opts.importState) {
      try {
        let last = 0;
        const checkpoint = await importCheckpoint(cdp, opts.origin, opts.importState, (offset, size) => {
          if (offset >= last + 16 * 1024 * 1024 || offset === size) {
            console.error(`Verified ${offset}/${size} checkpoint bytes`);
            last = offset;
          }
        });
        console.log(JSON.stringify(checkpoint));
      } finally {
        cdp.close();
      }
      return;
    }
    const files = await cdp.evalJson(`(async () => {
      const root = await navigator.storage.getDirectory();
      const out = [];
      async function walk(dir, prefix) {
        for await (const [name, handle] of dir.entries()) {
          const p = prefix ? prefix + "/" + name : name;
          if (handle.kind === "directory") await walk(handle, p);
          else {
            const f = await handle.getFile();
            out.push({ path: "/opfs/" + p, bytes: f.size });
          }
        }
      }
      await walk(root, "");
      return out;
    })()`);
    console.log(JSON.stringify({ target: target.id, opfs: files }, null, 2));
    cdp.close();
    return;
  }

  if (opts.attach) {
    const params = new URL(target.url).searchParams;
    opts.telemetry = params.get("telemetry") ?? "profile";
    opts.surface = params.get("surface") ?? "display";
    opts.frameTiming = params.get("frameTiming") ?? "";
    opts.presentationYield = params.get("presentationYield") ?? "";
    opts.spuMlaaMode = params.get("spuMlaaMode") ?? "";
    opts.gpuMlaa = params.get("gpuMlaa") ?? "";
    opts.spursSelector = params.get("spursSelector") ?? "";
    opts.ppuExecInventory = params.get("ppuExecInventory") ?? "";
    opts.captureEvery = params.has("capture") ? Number(params.get("captureEvery") ?? 1) : 0;
    if (!opts.fromFlip) opts.fromFlip = await cdp.evalJson("window.__rpcs3Playable.status().frames", false);
    for (const key of ["boot", "coreUrl", "prxAotIndex", "ppuAot", "spuAot", "ppuInlineWrites", "ppuLinkReserve", "pthreadPoolSize", "spuDecoder", "spuInterpFallback", "strictAot", "trace", "spursJobChainHle", "spursHandlerHle", "spursFirmwareAot"]) {
      opts[key] = params.get(key) ?? "";
    }
  }
  if (!opts.boot || !opts.coreUrl) {
    throw new Error("Required: --boot <opfs-path> --coreUrl <relative-mjs> (or --listOpfs)");
  }

  const query = new URLSearchParams({
    boot: opts.boot,
    coreUrl: opts.coreUrl,
    prxAotIndex: opts.prxAotIndex,
    suspending: "1",
    strictAot: opts.strictAot,
    spuDecoder: opts.spuDecoder,
    spuInterpFallback: opts.spuInterpFallback,
    spuDispatchCache: "1",
    spuExecutionSlices: "1",
    benchmark: `ipad-${Date.now()}`,
    telemetry: opts.telemetry,
    surface: opts.surface,
  });
  if (opts.frameTiming) query.set("frameTiming", opts.frameTiming);
  if (opts.frameTiming === "pipeline") {
    query.set("pipelineStart", Math.max(1, opts.fromFlip));
    query.set("pipelineEnd", opts.toFlip + 1);
  }
  for (const key of ["ppuAot", "spuAot", "ppuInlineWrites", "ppuLinkReserve", "pthreadPoolSize", "spursJobChainHle", "spursHandlerHle", "spursFirmwareAot"]) {
    if (opts[key]) query.set(key, opts[key]);
  }
  if (opts.presentationYield) query.set("presentationYield", opts.presentationYield);
  if (opts.spuMlaaMode) query.set("spuMlaaMode", opts.spuMlaaMode);
  if (opts.gpuMlaa) query.set("gpuMlaa", opts.gpuMlaa);
  if (opts.spursSelector) query.set("spursSelector", opts.spursSelector);
  if (opts.ppuExecInventory) query.set("ppuExecInventory", opts.ppuExecInventory);
  if (opts.spuFaultOut) query.set("captureSpuFault", "1");
  if (opts.watchSpuFaultEas) query.set("watchSpuFaultEas", opts.watchSpuFaultEas.join(","));
  if (opts.watchSpuAtomics) query.set("watchSpuAtomics", opts.watchSpuAtomics.join(","));
  if (opts.watchPpuLoad) query.set("watchPpuLoad", opts.watchPpuLoad.join(":"));
  if (opts.watchPpuDescriptorPublish) query.set("watchPpuDescriptorPublish", opts.watchPpuDescriptorPublish.join(":"));
  if (opts.skipMovie) query.set("skipMovie", opts.skipMovie);
  if (opts.descriptorWatchStartFlip) query.set("descriptorWatchStartFlip", opts.descriptorWatchStartFlip);
  if (opts.phaseOut) query.set("surfaceTiming", "1");
  if (opts.spuProfileOut) {
    query.set("spuProfileStartFlip", opts.fromFlip);
    if (opts.spuWaitSamples) query.set("spuWaitSamples", "1");
    if (Number.isFinite(opts.toFlip)) query.set("spuProfileEndFlip", opts.toFlip);
  }
  if (opts.captureEvery) {
    query.set("capture", "1");
    query.set("captureEvery", String(opts.captureEvery));
  }
  if (opts.trace) {
    query.set("trace", opts.trace.startsWith("http") || opts.trace.startsWith("data:application/json")
      ? opts.trace : `${opts.origin}/${opts.trace.replace(/^\//, "")}`);
    if (opts.traceOffset) query.set("traceOffset", String(opts.traceOffset));
    if (opts.traceUntil) query.set("traceUntil", String(opts.traceUntil));
  }
  const playUrl = `${opts.origin}/play.html?${query}`;
  let startupReload = false;
  let priorStop;
  async function recoverStartup() {
    if (opts.attach || startupReload) return false;
    const current = (await listTargets(opts.cdpUrl)).find(t => t.id === target.id);
    if (current?.title !== "Webpage Crashed" || current.url !== "about:blank") return false;
    startupReload = true;
    console.error("[ipad-cdp] Reloading crashed tab before measurement");
    const listener = cdp.onEvent;
    cdp.close();
    await delay(1000);
    cdp = new CdpClient(current.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.reload", { ignoreCache: true });
    await delay(2500);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    if (listener) {
      await cdp.send("Console.enable").catch(() => {});
      cdp.onEvent = listener;
    }
    return true;
  }
  if (!opts.attach) {
    priorStop = await stopPlayback();
    await delay(1200);
    console.error(`[ipad-cdp] Navigating to ${playUrl}`);
    if (opts.detachStartupMs) {
      // Let Safari initialize its WebGPU and pthread workers without an
      // inspector. Reconnect only to the same tab with the same run options.
      await cdp.evalJson(`(() => {
        setTimeout(() => location.assign(${JSON.stringify(playUrl)}), 500);
        return true;
      })()`, false);
      cdp.close();
      await delay(500 + opts.detachStartupMs);
      const page = await discoverTarget(opts.cdpUrl, opts.origin);
      if (page.id !== target.id || new URL(page.url).href !== new URL(playUrl).href) {
        throw new Error("Safari changed the tab or URL during detached startup");
      }
      cdp = new CdpClient(page.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send("Runtime.enable");
      await cdp.send("Page.enable");
      startupReload = await cdp.evalJson("performance.getEntriesByType('navigation')[0]?.type === 'reload'", false);
    } else try {
      await cdp.send("Page.navigate", { url: playUrl });
    } catch (navErr) {
      console.error(`[ipad-cdp] Page.navigate warning: ${navErr.message}`);
      await delay(2500);
      // Safari can lose the WebContent process between two large Wasm boots.
      // Retry only the same crashed tab and only before starting a window.
      await recoverStartup();
    }
  }

  const startMs = Date.now();
  const deadlineMs = startMs + opts.duration * 1000;
  let recordThresholdMs = 0;
  let recordingArmed = false;
  let recordingStartedAt = 0;
  let recordingDone = false;
  let lastStatus = null;
  let sessionInterrupted = false;
  let lastAdvanceMs = startMs;
  let stall;
  let driveStep = 0;
  let tekkenMenuDownSent = false;
  let tekkenMenu3dPolls = 0;

  // Explore beyond the end of an existing replay. Record what the worker
  // actually received with --traceOut before making a cold input schedule.
  if (opts.livePad) {
    const { entries } = JSON.parse(await readFile(opts.livePad, "utf8"));
    if (!Array.isArray(entries) || !entries.length || entries.some((e, i) =>
      !Number.isSafeInteger(e.frame) || e.frame < (entries[i - 1]?.frame ?? 0))) throw new Error("Invalid relative pad trace");
    await cdp.evalJson(`(() => {
      const game = window.__rpcs3Playable;
      if (document.hidden || game?.status().state !== "running") throw new Error("Live input needs foreground gameplay");
      const initial = game.status().frames;
      const entries = ${JSON.stringify(entries)};
      let next = 0;
      function drive() {
        const elapsed = game.status().frames - initial;
        while (next < entries.length && entries[next].frame <= elapsed) game.setPad(entries[next++]);
        if (next < entries.length && game.status().state === "running") requestAnimationFrame(drive);
      }
      drive();
      return initial;
    })()`, false);
    if (opts.workerWaitSeconds || opts.probeSeconds || opts.threadProbeSeconds) return runProbe();
  }

  async function tapKey(code, holdMs = 140) {
    await cdp.evalJson(`(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: ${JSON.stringify(code)}, bubbles: true }));
      return true;
    })()`, false, 5000);
    await delay(holdMs);
    await cdp.evalJson(`(() => {
      window.dispatchEvent(new KeyboardEvent("keyup", { code: ${JSON.stringify(code)}, bubbles: true }));
      return true;
    })()`, false, 5000);
  }

  const diagnostics = [];
  await cdp.send("Console.enable").catch(() => {});
  cdp.onEvent = (method, params) => {
    const message = params?.message?.text ?? params?.args?.[0]?.value;
    if (typeof message === "string" && /fail-closed|fatal|AOT fail|exception|unreachable/i.test(message) && diagnostics.length < 12) {
      diagnostics.push(message.slice(0, 1024));
    }
    if (method === "Page.frameNavigated" && Date.now() - startMs > 8000) {
      sessionInterrupted = true;
    }
  };

  while (Date.now() < deadlineMs) {
    await delay(2000);
    if (cdp.closed) {
      if (!lastStatus && await recoverStartup()) continue;
      sessionInterrupted = true;
      break;
    }
    let st;
    try {
      st = await cdp.evalJson(`(() => {
        if (!window.__rpcs3Playable) return null;
        const origin = window.__rpcs3BenchmarkSession ??= crypto.randomUUID();
        return { ...window.__rpcs3Playable.status(), origin, deviceEpochMs: Date.now(),
          hidden: document.hidden, run: new URLSearchParams(location.search).get("benchmark") };
      })()`, false, 15_000);
    } catch (err) {
      console.error(`[ipad-cdp] status poll error: ${err.message}`);
      if (!lastStatus && await recoverStartup()) continue;
      diagnostics.push(err.message);
      const pages = await listTargets(opts.cdpUrl).catch(() => []);
      if (cdp.closed || !pages.some(page => page.id === target.id && page.url !== "about:blank")) {
        sessionInterrupted = true;
        break;
      }
      continue;
    }
    if (!st) continue;
    const interruption = playbackInterruption(lastStatus, st);
    if (interruption || sessionInterrupted) {
      diagnostics.push(interruption || "Safari navigated during playback");
      sessionInterrupted = true;
      break;
    }
    if (st.hidden || (!opts.attach && st.run !== query.get("benchmark"))) {
      diagnostics.push(st.hidden ? "Tab hidden during playback" : "Safari did not load the requested run");
      sessionInterrupted = true;
      break;
    }
    if (lastStatus?.frames !== st.frames || st.state !== "running") lastAdvanceMs = Date.now();
    lastStatus = st;
    if (opts.stallSeconds && st.state === "running" && st.frames > 0 && Date.now() - lastAdvanceMs >= opts.stallSeconds * 1000) {
      const seconds = (Date.now() - lastAdvanceMs) / 1000;
      console.error(`[ipad-cdp] No progress at flip ${st.frames} for ${seconds.toFixed(1)} seconds`);
      const snapshot = await cdp.evalJson(`(async () => {
        const report = await window.__rpcs3Playable.stallSnapshot();
        return { threads: report?.threads, jobQueues: report?.jobQueues, ppuLastPc: report?.ppuLastPc, detail: report?.detail,
          atomicTrace: report?.atomicTrace, descriptorTimeline: report?.descriptorTimeline?.slice(-128) };
      })()`, true, 15000).catch(error => ({ error: error.message }));
      if (opts.spuFaultOut && snapshot.atomicTrace?.length) {
        const tracePath = opts.spuFaultOut + ".atomics.json";
        await writeFile(tracePath, JSON.stringify(snapshot.atomicTrace) + "\n", { flag: "wx" });
        snapshot.atomicTrace = { path: tracePath, count: snapshot.atomicTrace.length };
      }
      stall = { flip: st.frames, seconds, ...snapshot };
      if (opts.spuFaultOut && snapshot.descriptorTimeline?.length) {
        const descriptorTimelinePath = opts.spuFaultOut + ".stall.json";
        await writeFile(descriptorTimelinePath, JSON.stringify({ descriptorTimeline: snapshot.descriptorTimeline }) + "\n", { flag: "wx" });
        stall.descriptorTimelinePath = descriptorTimelinePath;
      }
      delete stall.descriptorTimeline;
      break;
    }
    if (opts.snapshotDir && st.frames > 0) {
      const jpeg = await cdp.evalJson(`(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 480; canvas.height = 270;
        canvas.getContext("2d").drawImage(document.querySelector("#gpu-output"), 0, 0, 480, 270);
        return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
      })()`, false);
      await mkdir(opts.snapshotDir, { recursive: true });
      await writeFile(path.join(opts.snapshotDir, String(st.frames).padStart(6, "0") + ".jpg"), Buffer.from(jpeg, "base64"));
    }
    const fm = st.frameMetrics || {};
    console.error(`[ipad-cdp] t+${((Date.now() - startMs) / 1000).toFixed(0)}s state=${st.state} frames=${st.frames} dpf=${st.dpf} fps=${st.fps} surfaceHz=${fm.surfaceHz ?? 0} 1%low=${fm.onePercentLowFps ?? 0} p50=${fm.p50Ms ?? 0}ms p95=${fm.p95Ms ?? 0}ms max=${fm.maxMs ?? 0}ms gpuFps=${fm.gpuFps ?? 0} spuHot=${st.spuHot?.compiled ?? 0} spuInterp=${st.spuInstructions ?? 0} deviceEpochMs=${st.deviceEpochMs}`);
    if (st.state === "failed") {
      const detail = await cdp.evalJson(`document.querySelector("#detail")?.textContent || ""`, false, 5000).catch(() => "");
      console.error(`[ipad-cdp] FAILED detail: ${detail}`);
      break;
    }
    if (st.frames > opts.toFlip && !opts.recordOut) break;
    if ((st.dpf ?? 0) >= opts.minDpf && st.frames >= opts.fromFlip && !recordThresholdMs) {
      recordThresholdMs = Date.now();
    }

    if (opts.autoDrive && st.state === "running" && st.frames >= 120) {
      try {
        if (opts.autoDrive === "tekken6") {
          if ((st.dpf ?? 0) < opts.minDpf) {
            // Navigate intro (Start) -> Title Screen (dpf >= 180, poll 1: Enter) ->
            // Main Menu (dpf >= 180, poll 2: ArrowDown ONCE to Offline Mode) ->
            // Offline Mode / Arcade Battle / Character Select (Cross).
            if ((st.dpf ?? 0) >= 180) {
              tekkenMenu3dPolls++;
              if (tekkenMenu3dPolls === 1) {
                await tapKey("Enter", 150);
              } else if (tekkenMenu3dPolls === 2 && !tekkenMenuDownSent) {
                tekkenMenuDownSent = true;
                await tapKey("ArrowDown", 180);
              } else {
                await tapKey("KeyX", 150);
              }
            } else {
              const seq = ["Enter", "KeyX", "KeyX"];
              await tapKey(seq[driveStep++ % seq.length], 150);
            }
          } else {
            // Active 3D fight: alternate forward movement and attack combos
            const fightSeq = ["ArrowRight", "KeyZ", "KeyX", "KeyV", "KeyC", "ArrowRight", "KeyZ", "KeyV"];
            await tapKey(fightSeq[driveStep++ % fightSeq.length], 180);
          }
        } else if (opts.autoDrive === "3ddot") {
          if ((st.dpf ?? 0) < opts.minDpf) {
            const seq = ["Enter", "KeyX", "KeyX", "KeyX"];
            await tapKey(seq[driveStep++ % seq.length], 150);
          } else {
            const playSeq = ["KeyW", "KeyD", "KeyZ", "KeyX", "KeyA", "KeyS", "KeyZ"];
            await tapKey(playSeq[driveStep++ % playSeq.length], 220);
          }
        } else if (opts.autoDrive === "lbp2") {
          const seq = ["Enter", "KeyX", "KeyD", "KeyX"];
          await tapKey(seq[driveStep++ % seq.length], 180);
        }
      } catch (_) {}
    }

    // Draw density only arms recording. A dialogue can clear this threshold.
    const readyToRecord = recordThresholdMs > 0 && (Date.now() - recordThresholdMs) >= opts.recordDelaySec * 1000;
    if (opts.recordOut && !recordingArmed && readyToRecord && st.state === "running" && (st.dpf ?? 0) >= opts.minDpf) {
      recordingArmed = true;
      recordingStartedAt = Date.now();
      console.error(`[ipad-cdp] Arming 60 Hz HUD-composited MediaRecorder for ${opts.recordSeconds}s at frame ${st.frames} (dpf=${st.dpf})`);
      const started = await cdp.evalJson(`(() => {
        const src = document.querySelector("#gpu-output");
        if (!src) return { ok: false, reason: "no #gpu-output" };
        const comp = document.createElement("canvas");
        comp.width = Math.min(1280, src.width || 1280);
        comp.height = Math.min(720, src.height || 720);
        const ctx = comp.getContext("2d", { alpha: false });
        const chunks = [];
        let active = true;
        function drawLoop() {
          if (!active) return;
          ctx.drawImage(src, 0, 0, comp.width, comp.height);
          const statusText = document.querySelector("#status")?.textContent || "";
          const detailText = document.querySelector("#detail")?.textContent || "";
          ctx.fillStyle = "rgba(0, 0, 0, 0.72)";
          ctx.fillRect(0, 0, comp.width, 46);
          ctx.fillStyle = "#5ef2a5";
          ctx.font = "bold 16px -apple-system, BlinkMacSystemFont, monospace";
          ctx.fillText("RPCS3 · " + statusText, 12, 20);
          ctx.fillStyle = "#d8e6ff";
          ctx.font = "13px -apple-system, BlinkMacSystemFont, monospace";
          ctx.fillText(detailText, 12, 39);
          requestAnimationFrame(drawLoop);
        }
        requestAnimationFrame(drawLoop);
        const mime = ["video/mp4;codecs=avc1.42E01E", "video/mp4", "video/webm;codecs=vp8", "video/webm"]
          .find((m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) || "";
        const stream = comp.captureStream(60);
        const rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: 6_000_000 });
        rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
        const stopped = new Promise((resolve) => {
          rec.onstop = async () => {
            active = false;
            const blob = new Blob(chunks, { type: mime || "video/mp4" });
            const buf = new Uint8Array(await blob.arrayBuffer());
            window.__rpcs3IpadVideoBytes = buf;
            resolve({ bytes: buf.byteLength, mime: blob.type });
          };
        });
        window.__rpcs3IpadRecorder = { rec, stopped, stop: () => { if (rec.state !== "inactive") rec.stop(); return stopped; } };
        rec.start(500);
        return { ok: true, mime, width: comp.width, height: comp.height };
      })()`, false);
      console.error(`[ipad-cdp] Recorder started: ${JSON.stringify(started)}`);
    }

    if (recordingArmed && !recordingDone && (Date.now() - recordingStartedAt) >= opts.recordSeconds * 1000) {
      recordingDone = true;
      console.error(`[ipad-cdp] Stopping MediaRecorder and pulling MP4 over CDP...`);
      const info = await cdp.evalJson(`window.__rpcs3IpadRecorder.stop()`, true, 60_000);
      console.error(`[ipad-cdp] Video finalized: ${JSON.stringify(info)}`);
      const total = info.bytes;
      const chunkSize = 512 * 1024;
      const buffers = [];
      for (let offset = 0; offset < total; offset += chunkSize) {
        const b64 = await cdp.evalJson(`(() => {
          const u8 = window.__rpcs3IpadVideoBytes.subarray(${offset}, ${Math.min(total, offset + chunkSize)});
          let bin = "";
          for (let i = 0; i < u8.length; i += 0x8000) {
            bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
          }
          return btoa(bin);
        })()`, false, 30_000);
        buffers.push(Buffer.from(b64, "base64"));
      }
      await mkdir(path.dirname(path.resolve(opts.recordOut)), { recursive: true });
      await writeFile(opts.recordOut, Buffer.concat(buffers));
      console.error(`[ipad-cdp] Saved ${total} bytes to ${opts.recordOut}`);
      await cdp.evalJson(`(() => { delete window.__rpcs3IpadVideoBytes; delete window.__rpcs3IpadRecorder; return true; })()`, false);
      // Allow a brief extra window or finish right after video capture
      break;
    }
  }

  let cadence = null;
  let emulation = null;
  let spuFault;
  if (opts.spuFaultOut && lastStatus?.state === "failed" && !cdp.closed && !sessionInterrupted) {
    try {
      const capture = await cdp.evalJson(`(() => {
        const value = window.__rpcs3Playable.exportSpuFault?.();
        if (!value) return null;
        const encode = bytes => {
          let bin = "";
          for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
          return btoa(bin);
        };
        const { bytes, gprs, ...metadata } = value;
        return { ...metadata, localStore: encode(bytes), registers: gprs && encode(gprs) };
      })()`, false, 30_000);
      if (capture) {
        const { localStore, registers, descriptorLogs, descriptorTimeline, atomicTrace, ...metadata } = capture;
        if (atomicTrace?.length) {
          const tracePath = opts.spuFaultOut + ".atomics.json";
          await writeFile(tracePath, JSON.stringify(atomicTrace) + "\n", { flag: "wx" });
          metadata.atomicTrace = { path: tracePath, count: atomicTrace.length };
        }
        const bytes = Buffer.from(localStore, "base64");
        const gprs = registers && Buffer.from(registers, "base64");
        if (bytes.length !== 0x40000 || gprs?.length !== 2048) throw new Error("Incomplete SPU fault capture");
        await writeFile(opts.spuFaultOut, bytes, { flag: "wx" });
        await writeFile(opts.spuFaultOut + ".gpr", gprs, { flag: "wx" });
        if (descriptorTimeline?.length || descriptorLogs?.length) {
          await writeFile(opts.spuFaultOut + ".json", JSON.stringify({ descriptorTimeline, descriptorLogs }) + "\n", { flag: "wx" });
        }
        spuFault = { ...metadata, path: opts.spuFaultOut };
      }
    } catch (err) {
      diagnostics.push(err.message);
    }
  }
  let timings;
  let timingSaved = false;
  let pipelineDrops;
  let profileWindow;
  if (!cdp.closed && !sessionInterrupted) {
    try {
      if (opts.phaseOut) {
        const phases = await cdp.evalJson(`(${displayTiming})(window.__rpcs3Playable.benchmark(), ${opts.fromFlip}, ${opts.toFlip}, 300, window.__rpcs3Playable.surfaceSamples?.())`, false);
        await writeFile(opts.phaseOut, JSON.stringify(phases, null, 2) + "\n");
      }
      ({ emulation, cadence } = await cdp.evalJson(`(() => {
        const b = window.__rpcs3Playable.benchmark(), t = performance.now();
        return {
          emulation: (${emulationRate})(b.flipSamples, ${opts.fromFlip}, ${opts.toFlip}, t),
          cadence: (${playbackCadence})(b, ${opts.fromFlip}, ${opts.toFlip}, t),
        };
      })()`, false));
      if (opts.spuProfileOut) {
        // Query once and transfer in chunks. Full import and SPU profiles can
        // be larger than a single Web Inspector message on iOS.
        const length = await cdp.evalJson(`(async () => {
          const report = await window.__rpcs3Playable.exportSpuProfile();
          if (!report) return 0;
          window.__rpcs3IpadProfile = JSON.stringify(report);
          return window.__rpcs3IpadProfile.length;
        })()`);
        if (!length) throw new Error("The worker has no active SPU profile");
        let result = "";
        try {
          for (let pos = 0; pos < length; pos += 49152) {
            result += await cdp.evalJson(`window.__rpcs3IpadProfile.slice(${pos}, ${pos + 49152})`, false);
          }
        } finally {
          await cdp.evalJson("delete window.__rpcs3IpadProfile", false);
        }
        const spuDispatchProfile = JSON.parse(result);
        const { startFlip, endFlip } = spuDispatchProfile;
        if (!(endFlip > startFlip)) throw new Error("Empty SPU profiling window");
        if (opts.spuWaitSamples && !spuDispatchProfile.waitSamples?.polls) throw new Error("Missing SPU wait samples");
        await writeFile(opts.spuProfileOut, JSON.stringify({ spuDispatchProfile }) + "\n");
        profileWindow = { startFlip, endFlip };
      }
      if (opts.timingOut && emulation) {
        const { firstFlip, lastFlip } = emulation;
        // The worker drains RSX samples in batches. Keep the selected window
        // fixed while the last batch is in transit, including an open-ended run.
        for (let tries = 0; tries < 20; ++tries) {
          const through = await cdp.evalJson("window.__rpcs3Playable.benchmark().flipTimings.at(-1)?.emuFlipId", false);
          if (through >= lastFlip) break;
          await delay(50);
        }
        // The bridge has a much smaller per-message budget than Playwright.
        // Include the opening timestamp so the first delta is measurable.
        timings = [];
        for (let begin = firstFlip; begin <= lastFlip; begin += 96) {
          const chunk = await cdp.evalJson(`window.__rpcs3Playable.benchmark().flipTimings.filter(t =>
            t.emuFlipId >= ${begin} && t.emuFlipId <= ${Math.min(lastFlip, begin + 95)})`, false);
          timings.push(...chunk);
        }
        if (timings.length !== emulation.flips + 1 || timings.some((t, i) => t.emuFlipId !== firstFlip + i)) {
          throw new Error(`Incomplete RSX timing samples in ${firstFlip}..${lastFlip} (${timings.length} received)`);
        }
        let report = { firstFlip, lastFlip, timings, drops: cadence?.timingDrops };
        if (opts.frameTiming === "pipeline") {
          const { count, dropped } = await cdp.evalJson("window.__rpcs3Playable.pipeline()", false);
          const pipeline = { first: firstFlip + 1, last: lastFlip, events: [], dropped };
          for (let i = 0; i < count; i += 512) {
            const chunk = await cdp.evalJson(`window.__rpcs3Playable.pipeline(${i}, ${Math.min(512, count - i)}).events`, false);
            pipeline.events.push(...chunk);
          }
          if (!count || pipeline.events.length !== count) throw new Error("Incomplete pipeline transfer");
          const chromeFrames = await cdp.evalJson(`window.__rpcs3Playable.benchmark().notificationSamples
            .filter(f => f.flipId >= ${firstFlip} && f.flipId <= ${lastFlip + 1})
            .map(f => ({presented:f.presented,hostTimeMs:performance.timeOrigin + f.t}))`, false);
          report = { pipeline, flipTimings: timings, timingDrops: cadence?.timingDrops, chromeFrames };
          pipelineDrops = dropped;
          if (dropped) diagnostics.push(`Dropped ${dropped} pipeline events`);
        }
        await writeFile(opts.timingOut, JSON.stringify(report) + "\n");
        timingSaved = true;
      }
      if (opts.traceOut) {
        const trace = await cdp.evalJson("window.__rpcs3Playable.exportInputTrace()");
        await writeFile(opts.traceOut, JSON.stringify(trace, null, 2) + "\n");
      }
    } catch (err) {
      diagnostics.push(err.message);
    }
  }
  const staticOnly = opts.strictAot === "1" && opts.spuDecoder === "static" && opts.spuInterpFallback === "0";
  const zeroFallback = lastStatus?.ppuInstructions === 0 && lastStatus?.spuInstructions === 0 && lastStatus?.spuHot?.compiled === 0;
  const mlaaError = mlaaVerificationError(opts.spuMlaaMode, {
    mlaaMode: lastStatus?.spuMlaaMode, mlaaVerified: lastStatus?.spuMlaaVerified,
    mlaaService: lastStatus?.spuMlaaService,
    gpuMlaaDispatches: lastStatus?.gpuMlaaDispatches,
    mlaaVerifiedByStage: lastStatus?.spuMlaaVerifiedByStage, mlaaMismatches: lastStatus?.spuMlaaMismatches,
    mlaaPairDispatches: lastStatus?.spuMlaaPairDispatches,
    mlaaThresholdDispatches: lastStatus?.spuMlaaThresholdDispatches,
    mlaaBlendDispatches: lastStatus?.spuMlaaBlendDispatches,
    gpuMlaaSkippedReadbacks: lastStatus?.gpuMlaaSkippedReadbacks,
    gpuMlaaSkippedUploads: lastStatus?.gpuMlaaSkippedUploads,
  }, Number(opts.gpuMlaa));
  if (mlaaError) diagnostics.push(mlaaError);
  const selectorError = spursSelectorError(opts.spursSelector, lastStatus?.spursSelector);
  if (selectorError) diagnostics.push(selectorError);
  const verifiedHandler = opts.spursHandlerHle !== "1" || lastStatus?.spursHandlerHleEntries > 0;
  if (!verifiedHandler) diagnostics.push("SPURS host handler was requested but never entered");
  const completed = !sessionInterrupted && !stall && !mlaaError && !selectorError && verifiedHandler && lastStatus?.state === "running" && emulation?.flips > 0 &&
    (!opts.recordOut || recordingDone) && (opts.toFlip === Infinity || emulation.reachedEnd) &&
    !lastStatus.workerErrorCount && (!staticOnly || zeroFallback) && (!opts.timingOut || (timingSaved && timings?.length === emulation.flips + 1)) &&
    (opts.frameTiming !== "pipeline" || (pipelineDrops === 0 && !cadence?.timingDrops)) &&
    (!opts.spuProfileOut || Boolean(profileWindow)) && (!opts.presentationYield || opts.presentationYield === lastStatus.presentationYield);

  const summary = {
    device: target.id,
    boot: opts.boot,
    coreUrl: opts.coreUrl,
    prxAotIndex: opts.prxAotIndex,
    ppuAot: opts.ppuAot,
    ppuExecInventory: opts.ppuExecInventory,
    ppuLinkReserve: opts.ppuLinkReserve ? Number(opts.ppuLinkReserve) : undefined,
    spursFirmwareAot: opts.spursFirmwareAot === "1",
    spursJobChainHle: opts.spursJobChainHle !== "0",
    spursHandlerHle: opts.spursHandlerHle === "1",
    spuAot: opts.spuAot,
    pthreadPoolSize: opts.pthreadPoolSize,
    spuMlaaMode: opts.spuMlaaMode || "off",
    gpuMlaa: Number(opts.gpuMlaa),
    spursSelector: opts.spursSelector || "off",
    spuFault,
    trace: opts.trace,
    diagnostics,
    failure: lastStatus?.state === "failed" ? await cdp.evalJson(`(${inspectPlayback})()`, false).catch(() => null) : null,
    sessionInterrupted, startupReload, detachStartupMs: opts.detachStartupMs, priorStop, stall,
    completed, emulation, cadence, staticOnly, zeroFallback,
    surface: { mode: opts.surface, width: lastStatus?.surfaceWidth, height: lastStatus?.surfaceHeight },
    telemetry: opts.telemetry,
    frameTiming: opts.frameTiming, pipelineDrops, profileWindow, presentationYield: lastStatus?.presentationYield,
    diagnostic: Boolean(opts.frameTiming || opts.spuProfileOut || opts.spuFaultOut || opts.spursSelector === "verify" || opts.spuMlaaMode.startsWith("verify") ||
      opts.snapshotDir || opts.recordOut || opts.captureEvery || opts.livePad || opts.autoDrive || opts.telemetry === "profile"),
    videoPath: recordingDone ? opts.recordOut : null,
    lastStatus: lastStatus ? {
      state: lastStatus.state,
      presentationMode: lastStatus.presentationMode,
      workingSet: lastStatus.workingSet,
      sparseVmProbe: lastStatus.sparseVmProbe,
      padScheduleApplied: lastStatus.padScheduleApplied,
      frames: lastStatus.frames,
      presented: lastStatus.presented,
      dpf: lastStatus.dpf,
      draws: lastStatus.draws,
      ppuInstructions: lastStatus.ppuInstructions,
      ppuAotDispatches: lastStatus.ppuAotDispatches,
      ppuDirectHleCalls: lastStatus.ppuDirectHleCalls,
      ppuFirmwareHleCalls: lastStatus.ppuFirmwareHleCalls,
      spursHleInitializations: lastStatus.spursHleInitializations,
      spursJobChainHleCreations: lastStatus.spursJobChainHleCreations,
      spursTasksetHleCreations: lastStatus.spursTasksetHleCreations,
      spursHandlerHleEntries: lastStatus.spursHandlerHleEntries,
      spuAotDispatches: lastStatus.spuAotDispatches,
      spuMlaaMode: lastStatus.spuMlaaMode,
      spuMlaaService: lastStatus.spuMlaaService,
      spursSelector: lastStatus.spursSelector,
      spuMlaaVerified: lastStatus.spuMlaaVerified,
      spuMlaaVerifiedByStage: lastStatus.spuMlaaVerifiedByStage,
      spuMlaaPairDispatches: lastStatus.spuMlaaPairDispatches,
      spuMlaaThresholdDispatches: lastStatus.spuMlaaThresholdDispatches,
      spuMlaaThresholdFallbacks: lastStatus.spuMlaaThresholdFallbacks,
      spuMlaaBlendDispatches: lastStatus.spuMlaaBlendDispatches,
      spuMlaaBlendFallbacks: lastStatus.spuMlaaBlendFallbacks,
      spuMlaaPairFallbacks: lastStatus.spuMlaaPairFallbacks,
      spuMlaaMismatches: lastStatus.spuMlaaMismatches,
      spuMlaaDispatches: lastStatus.spuMlaaDispatches,
      gpuMlaaDispatches: lastStatus.gpuMlaaDispatches,
      gpuMlaaSkippedReadbacks: lastStatus.gpuMlaaSkippedReadbacks,
      gpuMlaaSkippedUploads: lastStatus.gpuMlaaSkippedUploads,
      spuInstructions: lastStatus.spuInstructions,
      frameMetrics: lastStatus.frameMetrics,
      spuHot: lastStatus.spuHot,
      backend: lastStatus.backend,
    } : null,
  };

  if (opts.summaryOut) {
    await writeFile(opts.summaryOut, JSON.stringify(summary, null, 2) + "\n");
  }
  console.log(JSON.stringify(summary, null, 2));
  cdp.close();
  if (!completed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

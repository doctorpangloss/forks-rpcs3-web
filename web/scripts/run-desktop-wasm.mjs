#!/usr/bin/env node
// Desktop Wasm + Native Dawn Vulkan WebGPU Host (Zero Browser!).
// Runs the exact same Wasm runtime (rpcs3-web.wasm), Wasm compiler worker pool
// (rpcs3-spu-llvm.wasm), runtime worker (runtime-smoke-worker.mjs), and WebGPU
// renderer (rpcs3-webgpu-renderer.mjs) directly on Linux desktop via Node.js
// worker_threads + Dawn WebGPU + native JSPI.

import fs from "node:fs";
import http from "node:http";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker as NodeWorker } from "node:worker_threads";
import { createFramePipeline, createLbp2IntroReplay, mlaaVerificationError, runtimeOptions, spursSelectorError } from "../public/rpcs3-runtime-session.mjs";
import { earlyLbp2Inputs, earlyLbp2Delivery, readLbp2Sync } from "./write-lbp2-trace.mjs";
import { descriptorTimeline } from "./descriptor-timeline.mjs";
import { GuestThreadSamples, threadSampleRange } from "./guest-thread-samples.mjs";
import { parsePpuLoadSample, parseSpuAtomicPcs } from "../public/rpcs3-atomic-trace.mjs";
import { encodePresentationPpm } from "./presentation-ppm.mjs";
import { percentile } from "./performance-metrics.mjs";
import { replayTitleBundles } from "./replay-checkpoint.mjs";
import { parseDescriptorWatchStartFlip, parsePpuDescriptorPublish, parsePpuStoreHistory, parseSpuCallLsFilter, parseSpuCallRegisterFilters,
  parseSpuCallReturnFilters, parseSpuFaultAddresses, parseSpuTransferTarget } from "./spu-capture-options.mjs";

if (typeof WebAssembly.Suspending !== "function") {
  const node26 = path.join(os.homedir(), ".nvm", "versions", "node", "v26.12.1", "bin", "node");
  if (fs.existsSync(node26) && process.execPath !== node26) {
    const res = spawnSync(node26, process.argv.slice(1), { stdio: "inherit" });
    process.exit(res.status ?? 1);
  }
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(scriptDir, "..");
const repoDir = path.resolve(webDir, "..");
const publicDir = path.join(webDir, "public");
const bootstrapPath = path.join(scriptDir, "desktop-worker-bootstrap.mjs");

function encodeRgbaPng(width, height, rgba) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    raw[rowStart] = 0; // filter None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, rowStart + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function parseArgs(argv) {
  const opts = {
    fixture: null,
    elfPath: null,
    bootPath: null,
    completion: "frame",
    expectedVerdict: "",
    frames: 1,
    renderEvery: 1,
    untilDraw: false,
    jspi: true,
    renderer: "webgpu",
    width: 1280,
    height: 720,
    pngPath: null,
    jsonPath: null,
    opfsDir: path.join(repoDir, ".cache", "desktop-opfs"),
    recompCacheDir: path.join(repoDir, ".cache", "rpcs3-recomp"),
    coldRecomp: false,
    autoRecomp: true,
    workers: Math.min(16, Math.max(2, os.cpus().length)),
    pthreadPoolSize: 72,
    spuDecoder: undefined,
    spuBlockSize: "mega",
    clockScale: undefined,
    accurateSpuDma: undefined,
    timeoutMs: 180_000,
    inputTracePath: null,
    gameplayTrace: false,
    tracePc: 0,
    watchAddress: 0,
    mounts: [],
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fixture" && argv[i + 1]) opts.fixture = argv[++i];
    else if (a === "--elf" && argv[i + 1]) opts.elfPath = path.resolve(argv[++i]);
    else if (a === "--path" && argv[i + 1]) opts.bootPath = argv[++i];
    else if (a === "--completion" && argv[i + 1]) opts.completion = argv[++i];
    else if (a === "--expected-verdict" && argv[i + 1]) opts.expectedVerdict = argv[++i];
    else if (a === "--frames" && argv[i + 1]) opts.frames = Math.max(1, Number(argv[++i]));
    else if (a === "--presentation-yield" && argv[i + 1]) {
      opts.presentationYield = argv[++i];
      if (!["timer", "message", "queue", "pipeline"].includes(opts.presentationYield)) throw new Error("Invalid presentation yield");
    }
    else if (a === "--presentation-hash-frame" && argv[i + 1]) opts.presentationHashFrame = Number(argv[++i]);
    else if (a === "--presentation-image" && argv[i + 1]) opts.presentationImage = path.resolve(argv[++i]);
    else if (a === "--render-every" && argv[i + 1]) opts.renderEvery = Math.max(1, Number(argv[++i]));
    else if (a === "--until-draw") opts.untilDraw = true;
    else if (a === "--jspi") opts.jspi = true;
    else if (a === "--no-jspi") opts.jspi = false;
    else if (a === "--null-renderer") opts.renderer = "null";
    else if (a === "--direct-webgpu") opts.directRenderer = true;
    else if (a === "--frame-timing" && argv[i + 1] !== undefined) {
      const mode = argv[++i];
      if (!["waits", "readback", "detailed", "pipeline"].includes(mode)) {
        throw new Error("--frame-timing requires waits, readback, detailed or pipeline");
      }
      opts.frameTiming = mode;
    }
    else if (a === "--direct-submit-draws" && argv[i + 1] !== undefined) {
      opts.directSubmitDraws = Number(argv[++i]);
      if (!Number.isInteger(opts.directSubmitDraws) || opts.directSubmitDraws < 0 || opts.directSubmitDraws > 0xffffffff) {
        throw new Error("--direct-submit-draws requires an unsigned draw count");
      }
    }
    else if (a === "--packet-webgpu") opts.directRenderer = false;
    else if (a === "--read-color-buffers") opts.readColorBuffers = true;
    else if (a === "--save-state") opts.saveState = true;
    else if (a === "--skip-movie") opts.skipMovie = true;
    else if (a === "--early-3d") opts.early3d = true;
    else if (a === "--sync-3d") {
      opts.syncPath = argv[++i];
      if (!opts.syncPath || opts.syncPath.startsWith("--")) throw new Error("--sync-3d needs native-flips.json");
      opts.early3d = true;
    }
    else if (a === "--png" && argv[i + 1]) opts.pngPath = path.resolve(argv[++i]);
    else if (a === "--json" && argv[i + 1]) opts.jsonPath = path.resolve(argv[++i]);
    else if (a === "--opfs" && argv[i + 1]) opts.opfsDir = path.resolve(argv[++i]);
    else if (a === "--recomp-cache" && argv[i + 1]) opts.recompCacheDir = path.resolve(argv[++i]);
    else if (a === "--cold-recomp") opts.coldRecomp = true;
    else if (a === "--no-auto-recomp") opts.autoRecomp = false;
    else if (a === "--strict-aot") opts.strictAot = true;
    else if (a === "--ppu-inline-writes") opts.ppuInlineWrites = true;
    else if (a === "--direct-reservation-wait") opts.directReservationWait = true;
    else if (a === "--ppu-timer-deadlines") opts.ppuTimerDeadlines = true;
    else if (a === "--ppu-zero-yield") opts.ppuZeroYield = true;
    else if (a === "--ppu-poll-wakes") opts.ppuPollWakes = true;
    else if (a === "--ppu-per-part-spans") opts.ppuPerPartSpans = true;
    else if (a === "--ppu-link-reserve" && argv[i + 1]) opts.ppuLinkReserve = Number(argv[++i]);
    else if (a === "--spu-wgsl") opts.spuWgsl = true;
    else if (a === "--no-spu-execution-slices") opts.spuExecutionSlices = false;
    else if (a === "--spu-mlaa-mode" && argv[i + 1]) opts.spuMlaaMode = argv[++i];
    else if (a === "--gpu-mlaa") opts.gpuMlaa = 1;
    else if (a === "--spurs-selector" && argv[i + 1]) opts.spursSelector = argv[++i];
    else if (a === "--verify-mlaa-bundle" && argv[i + 1]) opts.mlaaVerifyBundle = path.resolve(argv[++i]);
    else if (a === "--capture-mlaa-framebuffer" && argv[i + 1]) opts.mlaaFramebufferCapture = path.resolve(argv[++i]);
    else if (a === "--mlaa-capture-start" && argv[i + 1]) opts.mlaaCaptureStart = Number(argv[++i]);
    else if (a === "--mlaa-sync-spu-capture") opts.mlaaSyncSpuCapture = true;
    else if (a === "--no-spurs-job-chain-hle") opts.spursJobChainHle = false;
    else if (a === "--spurs-handler-hle") opts.spursHandlerHle = true;
    else if (a === "--spurs-firmware-aot") opts.spursFirmwareAot = true;
    else if (a === "--no-fiber-context-hle") opts.fiberContextHle = false;
    else if (a === "--link-firmware-calls" || a === "--no-link-firmware-calls") opts.linkFirmwareCalls = a === "--link-firmware-calls";
    else if (a === "--spu-single-block") opts.spuSingleBlock = true;
    else if (a === "--spu-wgsl-min-prefix" && argv[i + 1] !== undefined) opts.spuWgslMinPrefix = Number(argv[++i]);
    else if (a === "--spu-wait-samples") opts.spuWaitSamples = true;
    else if (a === "--spu-profile-end-flip" && argv[i + 1] !== undefined) opts.spuProfileEndFlip = Number(argv[++i]);
    else if (a === "--spu-profile-start-flip" && argv[i + 1] !== undefined) {
      const flip = Number(argv[++i]);
      if (!Number.isSafeInteger(flip) || flip < 0) throw new Error("--spu-profile-start-flip requires a nonnegative integer");
      opts.spuProfileStartFlip = flip;
    }
    else if (a === "--spu-reservation-trace-us" && argv[i + 1] !== undefined) opts.spuReservationTraceUs = Number(argv[++i]);
    else if (a === "--no-ppu-regions") opts.wasmRegions = false;
    else if (a === "--ppu-aot-bundle" && argv[i + 1]) opts.ppuAotBundle = argv[++i];
    else if (a === "--spu-aot-bundle" && argv[i + 1]) opts.spuAotBundle = argv[++i];
    else if (a === "--prx-aot-index" && argv[i + 1]) opts.prxAotIndex = argv[++i];
    else if (a === "--title-aot-dir" && argv[i + 1]) opts.titleAotDir = argv[++i];
    else if (a === "--workers" && argv[i + 1]) opts.workers = Number(argv[++i]);
    else if (a === "--pthreads" && argv[i + 1]) opts.pthreadPoolSize = Number(argv[++i]);
    else if (a === "--spu-decoder" && argv[i + 1]) opts.spuDecoder = argv[++i];
    else if (a === "--spu-interp-fallback") opts.spuInterpFallback = true;
    else if (a === "--spu-fallback-hist") opts.spuFallbackHistogram = true;
    else if (a === "--diagnostics") opts.diagnostics = true;
    else if (a === "--thread-samples" && argv[i + 1]) opts.threadSamples = threadSampleRange(argv[++i]);
    else if (a === "--debug-addresses" && argv[i + 1]) opts.debugAddresses = argv[++i].split(",").map((v) => Number(v) >>> 0);
    else if (a === "--spu-block-size" && argv[i + 1]) opts.spuBlockSize = argv[++i];
    else if (a === "--clock-scale" && argv[i + 1]) opts.clockScale = Number(argv[++i]);
    else if (a === "--accurate-spu-dma") opts.accurateSpuDma = true;
    else if (a === "--timeout-ms" && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a === "--input-trace" && argv[i + 1]) opts.inputTracePath = path.resolve(argv[++i]);
    else if (a === "--gameplay-trace") opts.gameplayTrace = true;
    else if (a === "--spu-chain-edges") opts.spuChainEdges = true;
    else if (a === "--worker-waits") opts.workerWaits = true;
    else if (a === "--gameplay-window" && argv[i + 1]) {
      const match = /^(\d+):(\d+)$/.exec(argv[++i]);
      const start = Number(match?.[1]);
      const end = Number(match?.[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 2 || end < start) {
        throw new Error("--gameplay-window requires START:END with 2 <= START <= END");
      }
      opts.gameplayWindow = { start, end };
    }
    else if (a === "--trace-pc" && argv[i + 1]) opts.tracePc = argv[++i];
    else if (a === "--ppu-store-history" && argv[i + 1]) opts.ppuStoreHistory = argv[++i];
    else if (a === "--watch-ppu-descriptor-publish" && argv[i + 1]) opts.watchPpuDescriptorPublish = argv[++i];
    else if (a === "--compiled-publish") opts.compiledPublish = true;
    else if (a === "--descriptor-watch-start-flip" && argv[i + 1]) opts.descriptorWatchStartFlip = argv[++i];
    else if (a === "--watch-address" && argv[i + 1]) opts.watchAddress = Number(argv[++i]) >>> 0;
    else if (a === "--watch-toc-thread" && argv[i + 1]) opts.watchTocThread = Number(argv[++i]) >>> 0;
    else if (a === "--watch-spu-dma-ea" && argv[i + 1]) opts.watchSpuDmaAddress = Number(argv[++i]);
    else if (a === "--watch-spu-dma-ls" && argv[i + 1]) opts.watchSpuDmaLs = Number(argv[++i]);
    else if (a === "--watch-start-flip" && argv[i + 1]) opts.watchStartFlip = Number(argv[++i]);
    else if (a === "--watch-spu-ls" && argv[i + 1]) opts.watchSpuLs = Number(argv[++i]);
    else if (a === "--watch-spu-dma-size" && argv[i + 1]) opts.watchSpuDmaSize = Number(argv[++i]) >>> 0;
    else if (a === "--capture-spu-dma" && argv[i + 1]) opts.captureSpuDmaPath = path.resolve(argv[++i]);
    else if (a === "--capture-spu-dma-opcode" && argv[i + 1]) opts.captureSpuDmaOpcode = Number(argv[++i]) >>> 0;
    else if ((a === "--capture-spu-put" || a === "--capture-spu-get") && argv[i + 1]) {
      if (opts.transferTarget) throw new Error("Choose only one SPU transfer capture");
      opts.transferTarget = { ...parseSpuTransferTarget(argv[++i]), get: a === "--capture-spu-get" };
      opts.captureSpuLive = true;
    }
    else if (a === "--capture-spu-live") opts.captureSpuLive = true;
    else if (a === "--capture-spu-entry") opts.captureSpuEntry = true;
    else if (a === "--capture-spu-event-wait") opts.captureSpuEventWait = true;
    else if (a === "--capture-spu-call") opts.captureSpuCall = true;
    else if (a === "--capture-spu-call-gpr" && argv[i + 1]) opts.captureSpuCallRegisters = parseSpuCallRegisterFilters(argv[++i]);
    else if (a === "--capture-spu-call-return" && argv[i + 1]) opts.captureSpuCallReturns = parseSpuCallReturnFilters(argv[++i]);
    else if (a === "--capture-spu-call-ls" && argv[i + 1]) opts.captureSpuCallLs = parseSpuCallLsFilter(argv[++i]);
    else if (a === "--capture-spu-call-skip" && argv[i + 1]) {
      opts.captureSpuCallSkip = Number(argv[++i]);
      if (!Number.isInteger(opts.captureSpuCallSkip) || opts.captureSpuCallSkip < 0 || opts.captureSpuCallSkip > 0xffffff) {
        throw new Error("--capture-spu-call-skip must be an integer from 0 through 16777215");
      }
    }
    else if (a === "--capture-spu-fault") opts.captureSpuFault = true;
    else if (a === "--capture-descriptor-history") opts.captureDescriptorHistory = true;
    else if (a === "--watch-spu-fault-ea" && argv[i + 1]) opts.watchSpuFaultEas = argv[++i];
    else if (a === "--watch-spu-atomics" && argv[i + 1]) opts.watchSpuAtomics = parseSpuAtomicPcs(argv[++i]);
    else if (a === "--watch-ppu-load" && argv[i + 1]) opts.watchPpuLoad = argv[++i];
    else if (a === "--mount" && argv[i + 1]) opts.mounts.push(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!opts.fixture && !opts.elfPath && !opts.bootPath) {
    throw new Error("Specify one of --fixture <rel>, --elf <file>, or --path </opfs/...>");
  }
  opts.directRenderer ??= opts.jspi && opts.strictAot && opts.completion === "frame" && opts.renderer === "webgpu" && !opts.pngPath;
  if (opts.readColorBuffers && !opts.directRenderer)
    throw new Error("--read-color-buffers requires direct WebGPU");
  if (opts.presentationImage && !opts.presentationHashFrame) throw new Error("--presentation-image requires --presentation-hash-frame");
  if (opts.presentationHashFrame !== undefined && (!opts.directRenderer || !Number.isInteger(opts.presentationHashFrame) ||
    opts.presentationHashFrame < 1 || opts.presentationHashFrame > opts.frames)) {
    throw new Error("--presentation-hash-frame requires a direct WebGPU frame within the replay window");
  }
  if (opts.directRenderer && (!opts.jspi || opts.renderer === "null" || opts.pngPath)) {
    throw new Error("--direct-webgpu requires JSPI and a WebGPU renderer without PNG capture");
  }
  if (opts.mlaaVerifyBundle || opts.mlaaFramebufferCapture || opts.mlaaCaptureStart !== undefined) {
    if (!opts.directRenderer || !(opts.mlaaVerifyBundle || opts.mlaaFramebufferCapture)) {
      throw new Error("MLAA capture requires direct WebGPU and a bundle to verify or a framebuffer capture path");
    }
    opts.mlaaCaptureStart ??= 0;
    if (!Number.isInteger(opts.mlaaCaptureStart) || opts.mlaaCaptureStart < 0 || opts.mlaaCaptureStart > 0xffffffff) {
      throw new Error("--mlaa-capture-start must be an unsigned frame number");
    }
  }
  if (opts.mlaaSyncSpuCapture && (!opts.mlaaFramebufferCapture || !opts.captureSpuDmaPath ||
      (!opts.captureSpuCall && (!opts.transferTarget || opts.transferTarget.get)))) {
    throw new Error("--mlaa-sync-spu-capture requires framebuffer capture and an SPU call or watched PUT selector");
  }
  if (opts.captureSpuCallLs && !opts.captureSpuCall) {
    throw new Error("--capture-spu-call-ls requires --capture-spu-call");
  }
  if (opts.captureSpuCallRegisters && !opts.captureSpuCall) {
    throw new Error("--capture-spu-call-gpr requires --capture-spu-call");
  }
  if (opts.captureSpuCallReturns && !opts.captureSpuCall) {
    throw new Error("--capture-spu-call-return requires --capture-spu-call");
  }
  const watchedDmaAddress = opts.watchSpuDmaAddress;
  if (watchedDmaAddress !== undefined && (!Number.isInteger(watchedDmaAddress) ||
      watchedDmaAddress <= 0 || watchedDmaAddress > 0xfffffffc || watchedDmaAddress % 4)) {
    throw new Error("--watch-spu-dma-ea requires an aligned guest address");
  }
  if (opts.watchSpuDmaLs !== undefined && (watchedDmaAddress !== undefined || !Number.isInteger(opts.watchSpuDmaLs) ||
      opts.watchSpuDmaLs < 0 || opts.watchSpuDmaLs >= 0x40000 || opts.watchSpuDmaLs % 4)) {
    throw new Error("--watch-spu-dma-ls requires an aligned local store offset without --watch-spu-dma-ea");
  }
  if (opts.watchStartFlip !== undefined && (!Number.isSafeInteger(opts.watchStartFlip) ||
      opts.watchStartFlip < 1 || opts.watchStartFlip > 0xffffffff ||
      (!opts.watchAddress && watchedDmaAddress === undefined && opts.watchSpuDmaLs === undefined &&
       !opts.captureSpuCall && !opts.captureSpuLsWrite))) {
    throw new Error("--watch-start-flip requires a positive flip and an address, DMA, SPU call or LS write watch");
  }
  if (opts.transferTarget && (!opts.captureSpuDmaPath || (watchedDmaAddress === undefined && opts.watchSpuDmaLs === undefined) ||
      opts.captureSpuCall || opts.captureSpuEntry || opts.captureSpuFault || opts.captureSpuEventWait ||
      opts.watchSpuLs !== undefined || opts.captureSpuDmaOpcode !== undefined)) {
    throw new Error("SPU GET or PUT capture requires --capture-spu-dma and --watch-spu-dma-ea or --watch-spu-dma-ls without another capture selector");
  }
  if (opts.gameplayWindow && opts.completion !== "frame") throw new Error("--gameplay-window requires frame completion");
  if (opts.frameTiming === "pipeline" && (!opts.jsonPath || !opts.gameplayWindow || opts.gameplayWindow.start < 2)) {
    throw new Error("Pipeline capture needs --json and --gameplay-window START:END starting after the opening flip");
  }
  if (opts.threadSamples && (opts.completion !== "frame" || opts.threadSamples.last > opts.frames)) {
    throw new Error("--thread-samples needs frame completion and a range within --frames");
  }
  if (opts.spuWaitSamples && opts.spuProfileStartFlip === undefined) throw new Error("--spu-wait-samples requires --spu-profile-start-flip");
  if (opts.spuProfileEndFlip !== undefined && (!Number.isSafeInteger(opts.spuProfileEndFlip) ||
      opts.spuProfileStartFlip === undefined || opts.spuProfileEndFlip <= opts.spuProfileStartFlip)) {
    throw new Error("--spu-profile-end-flip requires an increasing profiling window");
  }
  if (opts.spuChainEdges && !opts.gameplayWindow) throw new Error("--spu-chain-edges requires --gameplay-window START:END");
  if (opts.workerWaits && !opts.gameplayWindow) throw new Error("--worker-waits requires --gameplay-window START:END");
  const descriptorTrace = opts.captureSpuFault || opts.captureDescriptorHistory;
  if (opts.watchSpuAtomics && !opts.captureSpuDmaPath) throw new Error("Use --capture-spu-dma to save reservation history");
  opts.watchPpuLoad = parsePpuLoadSample(opts.watchPpuLoad, opts.watchSpuAtomics);
  const watchedFaultAddresses = parseSpuFaultAddresses(opts.watchSpuFaultEas, descriptorTrace);
  opts.watchSpuFaultEas = watchedFaultAddresses;
  opts.ppuStoreHistory = parsePpuStoreHistory(opts.ppuStoreHistory, opts.tracePc);
  opts.watchPpuDescriptorPublish = parsePpuDescriptorPublish(opts.watchPpuDescriptorPublish, descriptorTrace, watchedFaultAddresses);
  if (opts.compiledPublish && !opts.watchPpuDescriptorPublish) throw new Error("--compiled-publish requires --watch-ppu-descriptor-publish");
  opts.descriptorWatchStartFlip = parseDescriptorWatchStartFlip(opts.descriptorWatchStartFlip, watchedFaultAddresses);
  if ((opts.captureSpuEntry || opts.captureSpuCall) && (!opts.captureSpuDmaPath || opts.watchSpuLs === undefined || opts.captureSpuDmaOpcode === undefined)) {
    throw new Error("SPU entry and call capture require --capture-spu-dma, --watch-spu-ls and --capture-spu-dma-opcode");
  }
  if (opts.captureSpuEventWait && (!opts.captureSpuDmaPath || !Number.isInteger(opts.watchSpuLs) ||
      opts.watchSpuLs < 0 || opts.watchSpuLs >= 0x40000 || opts.watchSpuLs % 4 || opts.captureSpuLive || opts.captureSpuFault ||
      opts.captureSpuEntry || opts.captureSpuCall || opts.captureSpuLsWrite)) {
    throw new Error("SPU event wait capture requires --capture-spu-dma, an aligned --watch-spu-ls PC and no other capture mode");
  }
  if (opts.captureSpuDmaPath && !opts.captureSpuLive && !opts.captureSpuFault && !opts.captureSpuEventWait &&
      (opts.watchSpuLs === undefined || opts.captureSpuDmaOpcode === undefined)) {
    throw new Error("--capture-spu-dma requires --capture-spu-live, --capture-spu-fault, or both --watch-spu-ls and --capture-spu-dma-opcode");
  }
  return opts;
}

function prepareDesktopOpfs(opfsDir, mounts, restoreSavestate) {
  // Restored objects can refer to these virtual HDD files.
  if (!restoreSavestate) {
    fs.rmSync(path.join(opfsDir, "rpcs3", "dev_hdd1", "caches"), { recursive: true, force: true });
    fs.rmSync(path.join(opfsDir, "rpcs3", "dev_hdd0", "home", "00000001", "trophy"), { recursive: true, force: true });
    const gameDir = path.join(opfsDir, "rpcs3", "dev_hdd0", "game");
    if (fs.existsSync(gameDir)) {
      for (const entry of fs.readdirSync(gameDir)) {
        if (entry.startsWith("_GDATA_") || entry.includes("temp") || entry === "BCUS98245_USER1") {
          fs.rmSync(path.join(gameDir, entry), { recursive: true, force: true });
        }
      }
    }
  }
  fs.mkdirSync(path.join(opfsDir, "rpcs3"), { recursive: true });
  fs.mkdirSync(path.join(opfsDir, "cache", "rpcs3"), { recursive: true });
  fs.mkdirSync(path.join(opfsDir, "games"), { recursive: true });

  const hostDevFlash = path.join(os.homedir(), ".config", "rpcs3", "dev_flash");
  const targetDevFlash = path.join(opfsDir, "rpcs3", "dev_flash");
  if (fs.existsSync(hostDevFlash) && !fs.existsSync(targetDevFlash)) {
    fs.symlinkSync(hostDevFlash, targetDevFlash, "dir");
  }

  for (const spec of mounts) {
    const sep = spec.indexOf(":");
    if (sep <= 0) throw new Error(`Invalid --mount '${spec}' (expected <hostPath>:<opfsRelPath>)`);
    const src = path.resolve(spec.slice(0, sep));
    const dstRel = spec.slice(sep + 1).replace(/^\/+/, "").replace(/^opfs\/+/, "");
    const dst = path.join(opfsDir, dstRel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (!fs.existsSync(dst)) {
      fs.symlinkSync(src, dst);
    }
  }
}

function startStaticServer(extraFiles = new Map(), artifacts) {
  const mime = {
    ".wasm": "application/wasm",
    ".mjs": "text/javascript; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
  };
  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    if (extraFiles.has(reqPath)) {
      const f = extraFiles.get(reqPath);
      const stat = fs.statSync(f);
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": stat.size });
      fs.createReadStream(f).pipe(res);
      return;
    }
    const localFile = path.join(publicDir, reqPath.replace(/^\/+/, ""));
    if (!localFile.startsWith(publicDir) || !fs.existsSync(localFile) || fs.statSync(localFile).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(localFile);
    const stat = fs.statSync(localFile);
    res.writeHead(200, {
      "Content-Type": mime[ext] || "application/octet-stream",
      "Content-Length": stat.size,
    });
    const body = fs.createReadStream(localFile);
    if (artifacts && (ext === ".wasm" || reqPath.endsWith("/manifest.json"))) {
      // Match the browser edge profiler. Hash the actual response so a new
      // bundle on disk cannot silently relabel indices in an old sample.
      const url = new URL(req.url, `http://127.0.0.1:${server.address().port}/`).href;
      const hash = createHash("sha256");
      body.on("data", chunk => hash.update(chunk));
      body.once("end", () => { artifacts[url] = hash.digest("hex"); });
    }
    body.pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, originUrl: `http://127.0.0.1:${port}/` });
    });
  });
}

async function initDesktopWebGpu(width, height) {
  const webgpuMod = await import(pathToFileURL(path.join(webDir, "node_modules", "webgpu", "index.js")).href).catch(
    () => import("webgpu"),
  );
  const { create, globals } = webgpuMod;
  Object.assign(globalThis, globals);
  const gpu = create([]);
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { gpu, userAgent: "NodeDawnWebGPU/22", hardwareConcurrency: os.cpus().length },
  });
  const { prepareWebGPU, renderPacketsToWebGPU, releaseWebGPU } = await import(
    pathToFileURL(path.join(publicDir, "rpcs3-webgpu-renderer.mjs")).href
  );
  const { decodeDrawPacket } = await import(
    pathToFileURL(path.join(publicDir, "rpcs3-webgpu-packet.mjs")).href
  );
  const headlessCanvas = { width, height, getContext: () => null };
  const prepared = await prepareWebGPU(headlessCanvas, { presentation: false, format: "rgba8unorm" });
  return { prepared, renderPacketsToWebGPU, releaseWebGPU, decodeDrawPacket };
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.titleAotDir) {
    if (opts.ppuAotBundle || opts.prxAotIndex)
      throw new Error("--title-aot-dir already supplies the PPU bundle and PRX index");
    const bundles = await replayTitleBundles(publicDir, opts.titleAotDir, opts.spuAotBundle);
    if (opts.spuAotBundle) console.error(`[desktop-wasm] Using explicit SPU bundle ${bundles.RPCS3_SPU_AOT_BUNDLE} with title ${opts.titleAotDir}`);
    opts.ppuAotBundle = bundles.RPCS3_PPU_AOT_BUNDLE;
    opts.prxAotIndex = bundles.RPCS3_PRX_AOT_INDEX;
    opts.spuAotBundle = bundles.RPCS3_SPU_AOT_BUNDLE;
  }
  prepareDesktopOpfs(opts.opfsDir, opts.mounts, /\.SAVESTAT(?:\.zst)?$/i.test(opts.bootPath ?? ""));

  const recompCacheDir = opts.coldRecomp
    ? fs.mkdtempSync(path.join(os.tmpdir(), "rpcs3-cold-recomp-"))
    : opts.recompCacheDir;

  const extraFiles = new Map();
  const mlaaBundleUrl = opts.mlaaVerifyBundle ? "/__mounted_mlaa.json" : undefined;
  if (mlaaBundleUrl) extraFiles.set(mlaaBundleUrl, opts.mlaaVerifyBundle);
  let fixtureUrl;
  if (opts.elfPath) {
    const ext = opts.elfPath.match(/\.rrc(?:\.gz|\.zst)?$/i)?.[0].toLowerCase() ?? (path.extname(opts.elfPath) || ".elf");
    const virt = `/__mounted_input${ext}`;
    extraFiles.set(virt, opts.elfPath);
    fixtureUrl = virt;
  }

  const artifacts = opts.spuChainEdges ? {} : undefined;
  const { server, originUrl } = await startStaticServer(extraFiles, artifacts);
  let gpuHost = null;
  if (opts.completion === "frame" && opts.renderer === "webgpu" && !opts.directRenderer) {
    gpuHost = await initDesktopWebGpu(opts.width, opts.height);
    console.error(`[desktop-wasm] Dawn Vulkan WebGPU initialized (${opts.width}x${opts.height})`);
  }

  let inputTrace = [], lbp2Sync;
  if (opts.early3d) {
    if (opts.inputTracePath || opts.gameplayTrace || opts.skipMovie)
      throw new Error("--early-3d supplies its own LBP2 controller schedule");
    inputTrace = earlyLbp2Inputs(opts.frames);
    if (opts.syncPath) lbp2Sync = await readLbp2Sync(opts.syncPath, inputTrace);
  } else if (opts.inputTracePath) {
    const rawTrace = JSON.parse(fs.readFileSync(opts.inputTracePath, "utf8"));
    inputTrace = Array.isArray(rawTrace) ? rawTrace : (rawTrace.entries ?? []);
  } else if (opts.gameplayTrace) {
    const movementFrame = Math.max(100, opts.frames - 80);
    for (let f = 60; f <= opts.frames && f < movementFrame; f += 30) {
      inputTrace.push({ frame: f, digital1: (1 << 3) | (1 << 2), digital2: 1 << 6 });
      if (f + 8 <= opts.frames && f + 8 < movementFrame) {
        inputTrace.push({ frame: f + 8, digital1: 0, digital2: 0 });
      }
    }
    if (movementFrame <= opts.frames) {
      inputTrace.push({ frame: movementFrame, digital1: 0, digital2: 0, leftX: 255, leftY: 128 });
    }
  }

  const runtimeWorkerPath = path.join(publicDir, "runtime-smoke-worker.mjs");
  const worker = new NodeWorker(bootstrapPath, {
    name: "rpcs3-runtime-main",
    resourceLimits: { maxOldGenerationSizeMb: 8192, maxYoungGenerationSizeMb: 512 },
    workerData: {
      scriptUrl: pathToFileURL(runtimeWorkerPath).href,
      name: "rpcs3-runtime-main",
      originUrl,
      publicDir,
      opfsDir: opts.opfsDir,
      recompCacheDir,
    },
  });

  const startedAt = performance.now();
  let lastProgress = null;
  let gpuError;
  let pendingResolve = null;
  let pendingReject = null;
  let shutdownRequested = false;
  let fatalError;
  let faultCaptureError;
  let faultCapture;
  let faultTrace;
  let faultTimeline;
  let lastCompletedFrame;
  let framesCaptured = 0;
  let reportWritten = false;

  const waitNextResult = (expectedType, timeoutMs) => new Promise((resolve, reject) => {
    if (fatalError && expectedType !== "runtime-shutdown") {
      reject(fatalError);
      return;
    }
    const timer = setTimeout(() => {
      pendingResolve = null;
      pendingReject = null;
      reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${expectedType}; lastProgress=${JSON.stringify(lastProgress)}`));
    }, timeoutMs);
    pendingResolve = (msg) => {
      if (msg.type !== expectedType) return false;
      clearTimeout(timer);
      pendingResolve = null;
      pendingReject = null;
      resolve(msg);
      return true;
    };
    pendingReject = (err) => {
      clearTimeout(timer);
      pendingResolve = null;
      pendingReject = null;
      reject(err);
    };
  });

  let lastLogAt = 0;
  let presentationHash;
  const frameTiming = { mode: opts.frameTiming, frames: 0, dropped: 0, phasesUs: {} };
  const recorder = opts.frameTiming === "pipeline" ? createFramePipeline(
    opts.gameplayWindow.start - 1, opts.gameplayWindow.end + 1, opts.gameplayWindow.start, opts.gameplayWindow.end) : undefined;
  const flipTimings = [];
  let introReplayMatch;
  worker.on("message", (msg) => {
    if (!msg) return;
    if (lbp2Sync && !introReplayMatch && msg.introReplayMatch) {
      introReplayMatch = msg.introReplayMatch;
      const { offset } = introReplayMatch;
      recorder?.align(introReplayMatch);
      if (opts.spuProfileStartFlip > 0) opts.spuProfileStartFlip += offset;
      if (opts.spuProfileEndFlip !== undefined) opts.spuProfileEndFlip += offset;
      if (opts.presentationHashFrame) opts.presentationHashFrame += offset;
      if (opts.gameplayWindow) {
        opts.gameplayWindow.start += offset;
        opts.gameplayWindow.end += offset;
      }
    }
    if (msg.type === "runtime-gpu-done") recorder?.completion(msg);
    if (msg.frameTimings) {
      recorder?.batch(msg.frameTimings);
      frameTiming.dropped = msg.frameTimings.dropped;
      for (const frame of msg.frameTimings.frames) {
        if (recorder && frame.emuFlipId >= recorder.data.first && frame.emuFlipId <= recorder.data.end) flipTimings.push(frame);
        if (opts.gameplayWindow && (frame.emuFlipId < opts.gameplayWindow.start || frame.emuFlipId > opts.gameplayWindow.end)) continue;
        frameTiming.frames++;
        for (const [phase, elapsedUs] of Object.entries(frame.phasesUs ?? {})) {
          frameTiming.phasesUs[phase] = (frameTiming.phasesUs[phase] ?? 0) + elapsedUs;
        }
        const stall = frame.longestSemaphore;
        if (stall && stall.durationUs > (frameTiming.longestSemaphore?.durationUs ?? 0)) {
          frameTiming.longestSemaphore = { flip: frame.emuFlipId, ...stall };
        }
      }
    }
    if (msg.type === "runtime-frame-hash") {
      presentationHash = msg.hash;
      if (opts.presentationImage && presentationHash?.frame === opts.presentationHashFrame) {
        // Keep the matched frame even when a later guest job stalls or faults.
        try {
          fs.writeFileSync(opts.presentationImage, encodePresentationPpm(presentationHash));
          presentationHash.path = opts.presentationImage;
        } catch (error) {
          fatalError ??= error;
          pendingReject?.(fatalError);
        } finally {
          delete presentationHash.pixels;
        }
      }
      return;
    }
    if (msg.type === "runtime-progress") {
      lastProgress = {
        ppuInstructions: msg.ppuInstructions,
        ppuAotDispatches: msg.ppuAotDispatches,
        ppuLastPc: msg.ppuLastPc,
        ppuLastFunction: msg.ppuLastFunction,
        ppuHleHooks: msg.ppuHleHooks,
        ppuDirectHleCalls: msg.ppuDirectHleCalls,
        ppuFirmwareHleCalls: msg.ppuFirmwareHleCalls,
        spuInstructions: msg.spuInstructions,
        spuAotDispatches: msg.spuAotTable?.dispatches,
        spuWgslDispatches: msg.spuAotTable?.wgslDispatches,
        spuLastPcs: msg.spuLastPcs,
        flipCounter: msg.workingSet?.flipCounter,
        recomp: msg.spuLlvm?.recomp,
      };
      const now = performance.now();
      if (now - lastLogAt >= 5000) {
        lastLogAt = now;
        const r = lastProgress.recomp;
        console.error(`[desktop-wasm +${Math.round((now - startedAt) / 1000)}s] flip=${lastProgress.flipCounter ?? 0} ppuInsn=${lastProgress.ppuInstructions} spuInsn=${lastProgress.spuInstructions} wgsl=${lastProgress.spuWgslDispatches ?? 0} ppuAot=${lastProgress.ppuAotDispatches} ppuPc=0x${(lastProgress.ppuLastPc ?? 0).toString(16)} recomp=${r ? `${r.modulesCompiled}/${r.modulesRequested} (fw=${r.firmwareLinked}, shards=${r.shardsCompiled}, blocks=${r.blocksRegistered})` : "-"}`);
      }
      return;
    }
    if (msg.type === "worker-error") {
      gpuError ??= msg.error;
      return;
    }
    if (msg.type === "runtime-fatal") {
      if (fatalError) return;
      fatalError = new Error(`runtime-fatal: ${msg.detail}\n${(msg.logs || []).slice(-30).join("\n")}`);
      faultTrace = msg.descriptorLogs;
      faultTimeline = msg.descriptorTimeline;
      try {
        writeSpuDmaCapture(msg.spuDmaCapture);
        if (opts.captureSpuDmaPath && msg.spuDmaCapture) {
          const { threadId, lsa, ea, watchedPc, bytes } = msg.spuDmaCapture;
          faultCapture = { threadId, lsa, ea, watchedPc, bytes: bytes.length, path: opts.captureSpuDmaPath };
        }
      } catch (error) {
        faultCaptureError = String(error);
      }
      pendingReject?.(fatalError);
      return;
    }
    pendingResolve?.(msg);
  });
  worker.on("error", (err) => {
    fatalError ??= err;
    pendingReject?.(fatalError);
  });

  try {
    const bundleOptions = await runtimeOptions(opts.bootPath, {
      suspending: opts.jspi,
      strictAot: opts.strictAot,
      directRenderer: opts.directRenderer,
      directSubmitDraws: opts.directSubmitDraws,
      spuMlaaMode: opts.spuMlaaMode,
      spursSelector: opts.spursSelector,
      clockScale: opts.clockScale,
      accurateSpuDma: opts.accurateSpuDma,
      ppuAotBundle: opts.ppuAotBundle,
      ppuInlineWrites: opts.ppuInlineWrites,
      spuAotBundle: opts.spuAotBundle,
      prxAotIndex: opts.prxAotIndex,
    }, originUrl);
    const firstResultPromise = waitNextResult("runtime-result", opts.timeoutMs);
    worker.postMessage({
      type: "boot",
      coreUrl: process.env.RPCS3_CORE_URL || (opts.jspi ? "./core/jspi/rpcs3-web.mjs" : "./core/rpcs3-web.mjs"),
      suspending: opts.jspi,
      fixture: opts.fixture ?? undefined,
      fixtureUrl: fixtureUrl ? new URL(fixtureUrl, originUrl).href : undefined,
      path: opts.bootPath ?? undefined,
      strictAot: bundleOptions.strictAot,
      presentationYield: opts.presentationYield,
      directReservationWait: opts.directReservationWait,
      ppuTimerDeadlines: opts.ppuTimerDeadlines,
      ppuZeroYield: opts.ppuZeroYield,
      ppuPollWakes: opts.ppuPollWakes,
      ppuPerPartSpans: opts.ppuPerPartSpans,
      ppuInlineWrites: bundleOptions.ppuInlineWrites === true,
      spuWgsl: opts.spuWgsl,
      spuExecutionSlices: opts.spuExecutionSlices,
      spuMlaaMode: bundleOptions.spuMlaaMode,
      gpuMlaa: opts.gpuMlaa,
      spursSelector: bundleOptions.spursSelector,
      mlaaVerifyBundle: mlaaBundleUrl ? new URL(mlaaBundleUrl, originUrl).href : undefined,
      mlaaCaptureStart: opts.mlaaCaptureStart,
      mlaaSyncSpuCapture: opts.mlaaSyncSpuCapture,
      spursJobChainHle: opts.spursJobChainHle,
      spursHandlerHle: opts.spursHandlerHle,
      spursFirmwareAot: opts.spursFirmwareAot,
      fiberContextHle: opts.fiberContextHle,
      linkFirmwareCalls: opts.linkFirmwareCalls,
      spuSingleBlock: opts.spuSingleBlock,
      spuWgslMinPrefix: opts.spuWgslMinPrefix,
      spuProfileStartFlip: opts.spuProfileStartFlip,
      spuProfileEndFlip: opts.spuProfileEndFlip,
      spuWaitSamples: opts.spuWaitSamples,
      spuReservationTraceUs: opts.spuReservationTraceUs,
      wasmRegions: opts.wasmRegions,
      ppuAotBundle: bundleOptions.strictAot ? bundleOptions.ppuAotBundle : undefined,
      spuAotBundle: bundleOptions.strictAot ? bundleOptions.spuAotBundle : undefined,
      prxAotIndex: bundleOptions.prxAotIndex,
      completion: opts.completion,
      expectedVerdict: opts.expectedVerdict,
      dispatchTimeoutMs: opts.timeoutMs,
      packetTimeoutMs: opts.timeoutMs,
      untilDraw: opts.untilDraw,
      renderer: opts.renderer === "null" ? "null" : "webgpu",
      directRenderer: opts.directRenderer,
      directSubmitDraws: bundleOptions.directSubmitDraws,
      frameTiming: opts.frameTiming === "detailed" ? true : opts.frameTiming,
      pipelineStart: recorder?.data.first,
      pipelineEnd: recorder?.data.last,
      capture: opts.presentationHashFrame ? { hashFrame: opts.presentationHashFrame, image: !!opts.presentationImage } : undefined,
      gpuCanvas: opts.directRenderer ? { width: opts.width, height: opts.height, headless: true } : undefined,
      readColorBuffers: opts.readColorBuffers,
      saveState: opts.saveState,
      autoRecomp: opts.autoRecomp,
      spuLlvmWorkers: opts.workers,
      pthreadPoolSize: opts.pthreadPoolSize,
      spuDecoder: opts.spuDecoder ?? (bundleOptions.strictAot ? "static" : "asmjit"),
      spuInterpFallback: opts.spuInterpFallback === true,
      spuFallbackHistogram: opts.spuFallbackHistogram === true,
      diagnostics: false,
      debugAddresses: opts.debugAddresses,
      spuBlockSize: opts.spuBlockSize,
      clockScale: bundleOptions.clockScale,
      accurateSpuDma: bundleOptions.accurateSpuDma,
      introProfile: opts.skipMovie ? bundleOptions.introProfile : undefined,
      confirmSetup: opts.skipMovie,
      lbp2IntroReplay: opts.early3d,
      lbp2Sync,
      inputTrace,
      tracePadDelivery: opts.early3d || process.env.RPCS3_TRACE_PAD_DELIVERY === "1",
      tracePc: opts.tracePc,
      watchAddress: opts.watchAddress,
      ppuStoreHistory: opts.ppuStoreHistory,
      ppuLinkReserve: opts.ppuLinkReserve,
      watchTocThread: opts.watchTocThread,
      watchSpuDmaAddress: opts.watchSpuDmaAddress,
      watchSpuDmaLs: opts.watchSpuDmaLs,
      watchStartFlip: opts.watchStartFlip,
      watchSpuLs: opts.watchSpuLs,
      watchSpuDmaSize: opts.watchSpuDmaSize,
      captureSpuDmaOpcode: opts.captureSpuDmaPath ? opts.captureSpuDmaOpcode : undefined,
      captureSpuLive: opts.captureSpuLive,
      captureSpuGetPc: opts.transferTarget?.get ? opts.transferTarget.pc : undefined,
      captureSpuPutPc: opts.transferTarget?.get ? undefined : opts.transferTarget?.pc,
      captureSpuTransferWord: opts.transferTarget?.word,
      captureSpuEntry: opts.captureSpuEntry,
      captureSpuEventWait: opts.captureSpuEventWait,
      captureSpuCall: opts.captureSpuCall,
      captureSpuCallRegister: opts.captureSpuCallRegisters?.[0],
      captureSpuCallRegister2: opts.captureSpuCallRegisters?.[1],
      captureSpuCallReturn: opts.captureSpuCallReturns?.[0],
      captureSpuCallReturn2: opts.captureSpuCallReturns?.[1],
      captureSpuCallLs: opts.captureSpuCallLs,
      captureSpuCallSkip: opts.captureSpuCallSkip,
      captureSpuFault: opts.captureSpuFault,
      captureDescriptorHistory: opts.captureDescriptorHistory,
      watchSpuFaultEas: opts.watchSpuFaultEas,
      watchSpuAtomics: opts.watchSpuAtomics,
      watchPpuLoad: opts.watchPpuLoad,
      watchPpuDescriptorPublish: opts.watchPpuDescriptorPublish,
      compiledPublish: opts.compiledPublish,
      descriptorWatchStartFlip: opts.descriptorWatchStartFlip,
      // The browser's full benchmark mode also enables SPU dispatch profiling
      // from boot and serializes its report every flip. Desktop uses the
      // explicit frameTiming and spuProfileStartFlip controls above.
      benchmark: false,
      progressIntervalMs: recorder ? 100 : 1_000,
    });

    let lastFrameResult = await firstResultPromise;
    if (!lastFrameResult.ok) {
      throw new Error(`Runtime failed: ${lastFrameResult.detail}\n${lastFrameResult.rpcs3Log ?? ""}\n${(lastFrameResult.logs ?? []).slice(-40).join("\n")}`);
    }

    if (opts.presentationYield && lastFrameResult.directGpu?.presentationYield !== opts.presentationYield) {
      throw new Error(`Requested presentation yield ${opts.presentationYield}, got ${lastFrameResult.directGpu?.presentationYield ?? "no direct renderer"}`);
    }
    let lastRenderSummary = null;
    const renderFrame = async (frameMsg, wantRgba) => {
      if (!gpuHost) return null;
      const decodedPackets = (frameMsg.packetBuffers ?? []).map((ab) => gpuHost.decodeDrawPacket(new Uint8Array(ab)));
      return gpuHost.renderPacketsToWebGPU(gpuHost.prepared, decodedPackets, {
        carriedSurfaceOps: frameMsg.carriedSurfaceOps,
        readback: wantRgba,
        captureRgba: wantRgba,
        replayPresentation: false,
      });
    };

    const frameTimesMs = [];
    const gameplaySamples = [];
    const guestSamples = opts.threadSamples && new GuestThreadSamples(opts.threadSamples);
    let workerWaitStart, workerWaits;
    const captureWorkerWaits = async flip => {
      if (workerWaits || flip < opts.gameplayWindow.start - 1) return;
      if (workerWaitStart && flip < opts.gameplayWindow.end) return;
      const result = waitNextResult("worker-waits", opts.timeoutMs);
      worker.postMessage({ type: "worker-waits", start: !workerWaitStart });
      const snapshot = await result;
      if (snapshot.error) throw new Error(snapshot.error);
      if (!workerWaitStart) workerWaitStart = snapshot.mark;
      else workerWaits = snapshot.report;
    };
    const sampleThreads = async (flip) => {
      const pending = waitNextResult("thread-snapshot", opts.timeoutMs);
      worker.postMessage({ type: "thread-snapshot" });
      guestSamples.add(flip, (await pending).threads ?? "");
    };
    const edgeWindow = opts.spuChainEdges && {
      requestedFrom: opts.gameplayWindow.start - 1, requestedTo: opts.gameplayWindow.end,
    };
    const captureChainEdges = async (key) => {
      const result = waitNextResult("spu-chain-edges", opts.timeoutMs);
      worker.postMessage({ type: "spu-chain-edges" });
      const snapshot = await result;
      if (snapshot.error || !snapshot.report?.spans?.length) {
        throw new Error(snapshot.error || "Missing SPU ownership spans for --spu-chain-edges");
      }
      edgeWindow[key] = snapshot;
    };
    let steadyStartInstructions = null;
    let steadyStartSpuInstructions = null;
    let steadyStartDispatches = null;
    let steadyWallStart = performance.now();

    if (opts.completion === "frame") {
      lastCompletedFrame = lastFrameResult;
      framesCaptured = 1;
      lastRenderSummary = await renderFrame(lastFrameResult, opts.frames === 1 && Boolean(opts.pngPath));
      steadyStartInstructions = lastFrameResult.ppuInstructions;
      steadyStartSpuInstructions = lastFrameResult.spuInstructions;
      steadyStartDispatches = lastFrameResult.ppuAotDispatches;
      steadyWallStart = performance.now();
      gameplaySamples.push({
        emuFlipId: lastFrameResult.emuFlipId ?? 1,
        cumulativeDraws: lbp2Sync && lastFrameResult.directStats?.draws,
        hostTimeMs: performance.now() - startedAt,
        draws: lastRenderSummary?.draws ?? lastFrameResult.drawPacketCount ?? 0,
        wgslDispatches: lastFrameResult.spuAotTable?.wgslDispatches,
      });

      if (edgeWindow && gameplaySamples[0].emuFlipId === edgeWindow.requestedFrom) await captureChainEdges("begin");
      if (guestSamples?.due(gameplaySamples[0].emuFlipId)) await sampleThreads(gameplaySamples[0].emuFlipId);
      if (opts.workerWaits) await captureWorkerWaits(gameplaySamples[0].emuFlipId);
      for (let f = 2; f <= opts.frames; f++) {
        const t0 = performance.now();
        const isLast = f === opts.frames;
        const shouldRender = isLast || (f % opts.renderEvery === 0);
        const nextPromise = waitNextResult("runtime-frame", opts.timeoutMs);
        worker.postMessage({ type: "next-frame", untilDraw: opts.untilDraw, discardPackets: !shouldRender });
        lastFrameResult = await nextPromise;
        if (!lastFrameResult.ok) {
          throw new Error(`Frame ${f} failed (status=${lastFrameResult.status}): ${lastFrameResult.detail}\n${lastFrameResult.rpcs3Log ?? ""}`);
        }
        lastCompletedFrame = lastFrameResult;
        framesCaptured++;
        const r = shouldRender ? await renderFrame(lastFrameResult, isLast && Boolean(opts.pngPath)) : null;
        if (r) lastRenderSummary = r;
        const now = performance.now();
        frameTimesMs.push(now - t0);
        gameplaySamples.push({
          emuFlipId: lastFrameResult.emuFlipId ?? f,
          cumulativeDraws: lbp2Sync && lastFrameResult.directStats?.draws,
          hostTimeMs: now - startedAt,
          draws: r?.draws ?? lastFrameResult.drawPacketCount ?? 0,
          wgslDispatches: lastFrameResult.spuAotTable?.wgslDispatches,
        });
        if (guestSamples?.due(gameplaySamples.at(-1).emuFlipId)) await sampleThreads(gameplaySamples.at(-1).emuFlipId);
        if (opts.workerWaits) await captureWorkerWaits(gameplaySamples.at(-1).emuFlipId);
        if (edgeWindow) {
          const current = gameplaySamples.at(-1).emuFlipId;
          if (!edgeWindow.begin && current === edgeWindow.requestedFrom) await captureChainEdges("begin");
          if (!edgeWindow.end && current === edgeWindow.requestedTo) await captureChainEdges("end");
        }
        if (now - lastLogAt >= 5000) {
          lastLogAt = now;
          console.error(`[desktop-wasm +${Math.round((now - startedAt) / 1000)}s] frame=${f}/${opts.frames} emuFlip=${lastFrameResult.emuFlipId} draws=${r?.draws ?? lastFrameResult.drawPacketCount} ppuInsn=${lastProgress?.ppuInstructions ?? lastFrameResult.ppuInstructions} spuInsn=${lastProgress?.spuInstructions ?? lastFrameResult.spuInstructions}`);
        }
      }

      const samples = snapshot => snapshot.report.edges.reduce((sum, [, , count]) => sum + count, 0);
      if (opts.workerWaits && !workerWaits) throw new Error("Incomplete worker wait interval");
      if (edgeWindow && (!edgeWindow.begin || !edgeWindow.end ||
          !(samples(edgeWindow.end) > samples(edgeWindow.begin)))) {
        throw new Error("Missing edge samples in gameplay window. Build with --spu-profile-edges.");
      }
      if (opts.pngPath && lastRenderSummary?.rgbaBase64) {
        const rgba = Buffer.from(lastRenderSummary.rgbaBase64, "base64");
        const png = encodeRgbaPng(lastRenderSummary.width, lastRenderSummary.height, rgba);
        fs.mkdirSync(path.dirname(opts.pngPath), { recursive: true });
        fs.writeFileSync(opts.pngPath, png);
        console.error(`[desktop-wasm] Saved WebGPU rendered frame PNG -> ${opts.pngPath} (${png.length} bytes, changedPixels=${lastRenderSummary.changedPixels})`);
      }
    }

    const steadyWallSec = Math.max(0.001, (performance.now() - steadyWallStart) / 1000);
    const steadyFrames = Math.max(0, opts.frames - 1);
    const heavyIntervals = [];
    const heavyDpfs = [];
    let dpfMax = 0;
    let anchorFlip = null;
    for (let i = 1; i < gameplaySamples.length; i++) {
      const a = gameplaySamples[i - 1];
      const b = gameplaySamples[i];
      const de = b.emuFlipId - a.emuFlipId;
      const dt = b.hostTimeMs - a.hostTimeMs;
      if (de <= 0 || dt <= 0) continue;
      const dpf = b.draws;
      if (dpf > dpfMax) dpfMax = dpf;
      if (dpf >= 100) {
        if (anchorFlip === null) anchorFlip = b.emuFlipId;
        heavyIntervals.push(dt / de);
        heavyDpfs.push(dpf);
      }
    }
    const heavyMeanMs = heavyIntervals.length
      ? heavyIntervals.reduce((acc, v) => acc + v, 0) / heavyIntervals.length
      : null;
    const heavyDpfMean = heavyDpfs.length
      ? heavyDpfs.reduce((acc, v) => acc + v, 0) / heavyDpfs.length
      : 0;
    if (lbp2Sync && !introReplayMatch) throw new Error("Missing native 3D draw sequence");
    let gameplayWindow;
    if (opts.gameplayWindow) {
      const { start, end } = opts.gameplayWindow;
      const openingIndex = gameplaySamples.findLastIndex(frame => frame.emuFlipId === start - 1);
      const closingIndex = gameplaySamples.findLastIndex(frame => frame.emuFlipId === end);
      if (openingIndex < 0 || closingIndex <= openingIndex) throw new Error(`Missing desktop counter samples for flips ${start - 1} through ${end}`);
      const opening = gameplaySamples[openingIndex];
      const closing = gameplaySamples[closingIndex];
      const elapsedMs = closing.hostTimeMs - opening.hostTimeMs;
      if (!(elapsedMs > 0)) throw new Error("Desktop gameplay window has no elapsed time");
      const flips = end - start + 1;
      const intervals = [];
      let drawActiveIntervals = 0;
      let draws = 0;
      for (let i = openingIndex + 1; i <= closingIndex; i++) {
        const previous = gameplaySamples[i - 1];
        const frame = gameplaySamples[i];
        draws += frame.draws;
        const duration = frame.hostTimeMs - previous.hostTimeMs;
        if (frame.emuFlipId === previous.emuFlipId + 1 && duration > 0) {
          intervals.push(duration);
          if (frame.draws >= 300) drawActiveIntervals++;
        }
      }
      gameplayWindow = {
        start, end, flips, elapsedMs, fps: flips * 1000 / elapsedMs,
        draws,
        msPerFrame: {
          samples: intervals.length, unobserved: flips - intervals.length,
          p50: percentile(intervals, 0.5), p95: percentile(intervals, 0.95), p99: percentile(intervals, 0.99),
          mean: elapsedMs / flips,
        },
        drawActivity: {
          thresholdPerFlip: 300, observedIntervals: intervals.length,
          intervalsAtOrAboveThreshold: drawActiveIntervals, coverage: drawActiveIntervals / flips,
        },
        spuWgslDispatches: Number.isFinite(opening.wgslDispatches) && Number.isFinite(closing.wgslDispatches)
          ? closing.wgslDispatches - opening.wgslDispatches : undefined,
      };
    }
    if (opts.presentationHashFrame && (presentationHash?.frame !== opts.presentationHashFrame || !/^[0-9a-f]{64}$/.test(presentationHash.sha256))) {
      throw new Error(`No presentation hash for frame ${opts.presentationHashFrame}`);
    }
    const introStartFlip = lastFrameResult.introReplayStart;
    if (opts.early3d && Number.isSafeInteger(introStartFlip)) {
      const template = createLbp2IntroReplay(inputTrace, lbp2Sync);
      inputTrace = template.schedule(introStartFlip, lastFrameResult.introReplaySetup, introReplayMatch?.offset);
    }
    const inputEntriesDue = inputTrace.filter(({ frame }) => frame < lastFrameResult.emuFlipId).length;
    const inputEntriesApplied = lastFrameResult.padScheduleApplied;
    const replayInputVerified = inputEntriesDue === 0 || inputEntriesApplied >= inputEntriesDue;
    const report = {
      host: "desktop-node-wasm-dawn-webgpu",
      nodeVersion: process.version,
      ok: lastFrameResult.ok && replayInputVerified,
      completion: opts.completion,
      verdict: lastFrameResult.verdict,
      framesCaptured,
      gameplayWindow,
      // Use the same cumulative counter as Chrome. A missing observation
      // must leave a gap instead of shifting every subsequent comparison.
      replaySamples: lbp2Sync && gameplaySamples.map(({ emuFlipId, hostTimeMs, cumulativeDraws }) =>
        ({ emuFlipId, hostTimeMs, directStats: { draws: cumulativeDraws } })),
      ...(edgeWindow ? { diagnostic: true, edgeWindow, artifacts } : {}),
      ...(guestSamples ? { diagnostic: true, threadSamples: guestSamples.report() } : {}),
      ...(workerWaits ? { diagnostic: true, workerWaits } : {}),
      ...(opts.spursSelector === "verify" ? { diagnostic: true } : {}),
      runtimeOptions: {
        jspi: opts.jspi,
        strictAot: bundleOptions.strictAot,
        clockScale: bundleOptions.clockScale ?? null,
        directRenderer: opts.directRenderer,
        readColorBuffers: opts.readColorBuffers,
        directSubmitDraws: bundleOptions.directSubmitDraws ?? 0,
        accurateSpuDma: bundleOptions.accurateSpuDma ?? null,
        spuMlaaMode: lastFrameResult.spuAotTable?.mlaaMode ?? null,
        spursSelector: opts.spursSelector ?? "off",
        spuExecutionSlices: opts.spuExecutionSlices !== false,
        ppuInlineWrites: bundleOptions.ppuInlineWrites === true,
        ppuAotBundle: bundleOptions.ppuAotBundle,
        prxAotIndex: bundleOptions.prxAotIndex,
        spuAotBundle: bundleOptions.spuAotBundle,
      },
      presentationHash,
      emuFlipId: lastFrameResult.emuFlipId,
      padScheduleApplied: inputEntriesApplied,
      introStart: lastFrameResult.introStart,
      introStartFlip,
      introReplayMatch,
      sparseVmProbe: lastFrameResult.sparseVmProbe,
      introSetupFlip: lastFrameResult.introReplaySetup,
      inputEntriesDue,
      inputEntriesApplied,
      replayInputVerified,
      descriptorWatchActualFlip: lastFrameResult.descriptorWatchActualFlip,
      steadyStateFps: steadyFrames > 0 ? Number((steadyFrames / steadyWallSec).toFixed(2)) : undefined,
      gameplay: heavyIntervals.length ? {
        stretchFrames: heavyIntervals.length,
        anchorFlip,
        dpfMean: Number(heavyDpfMean.toFixed(1)),
        dpfMax,
        meanMsPerFrame: Number(heavyMeanMs.toFixed(2)),
        p50Ms: Number(percentile(heavyIntervals, 0.5).toFixed(2)),
        p95Ms: Number(percentile(heavyIntervals, 0.95).toFixed(2)),
        p99Ms: Number(percentile(heavyIntervals, 0.99).toFixed(2)),
        fps: Number((1000 / heavyMeanMs).toFixed(2)),
        p95Fps: Number((1000 / Math.max(0.001, percentile(heavyIntervals, 0.95))).toFixed(2)),
      } : undefined,
      totalElapsedMs: Math.round(performance.now() - startedAt),
      ppuInstructionsTotal: lastFrameResult.ppuInstructions,
      ppuUnregisteredHleCalls: lastFrameResult.ppuUnregisteredHleCalls,
      ppuInstructionsSteadyDelta: steadyStartInstructions !== null ? (lastFrameResult.ppuInstructions - steadyStartInstructions) : undefined,
      ppuAotDispatchesTotal: lastFrameResult.ppuAotDispatches,
      ppuDirectHleCallsTotal: lastFrameResult.ppuDirectHleCalls,
      ppuFirmwareHleCallsTotal: lastFrameResult.ppuFirmwareHleCalls,
      spursTasksetHleCreations: lastFrameResult.spursTasksetHleCreations,
      spursTasksetAttributeHleCreations: lastFrameResult.spursTasksetAttributeHleCreations,
      spursJobChainHleCreations: lastFrameResult.spursJobChainHleCreations,
      spursHandlerHleEntries: lastFrameResult.spursHandlerHleEntries,
      fiberContextHle: lastFrameResult.fiberContextHle,
      linkFirmwareCalls: lastFrameResult.linkFirmwareCalls,
      spursHleInitializations: lastFrameResult.spursHleInitializations,
      spursHleFinalizations: lastFrameResult.spursHleFinalizations,
      spuAotDispatchesTotal: lastFrameResult.spuAotTable?.dispatches,
      spuAotOverlaysLinked: lastFrameResult.spuAotTable?.overlaysLinked,
      spuWgslDispatches: lastFrameResult.spuAotTable?.wgslDispatches,
      spuMlaaVerified: lastFrameResult.spuAotTable?.mlaaVerified,
      spuMlaaVerifiedByStage: lastFrameResult.spuAotTable?.mlaaVerifiedByStage,
      spuMlaaPairFallbacks: lastFrameResult.spuAotTable?.mlaaPairFallbacks,
      spuMlaaPairDispatches: lastFrameResult.spuAotTable?.mlaaPairDispatches,
      spuMlaaThresholdDispatches: lastFrameResult.spuAotTable?.mlaaThresholdDispatches,
      spuMlaaThresholdFallbacks: lastFrameResult.spuAotTable?.mlaaThresholdFallbacks,
      spuMlaaBlendDispatches: lastFrameResult.spuAotTable?.mlaaBlendDispatches,
      spursSelector: lastFrameResult.spuAotTable?.spursSelector,
      spuMlaaBlendFallbacks: lastFrameResult.spuAotTable?.mlaaBlendFallbacks,
      spuMlaaMismatches: lastFrameResult.spuAotTable?.mlaaMismatches,
      spuMlaaDispatches: lastFrameResult.spuAotTable?.mlaaDispatches,
      spuMlaaService: lastFrameResult.spuAotTable?.mlaaService,
      gpuMlaaDispatches: lastFrameResult.spuAotTable?.gpuMlaaDispatches,
      gpuMlaaSkippedReadbacks: lastFrameResult.spuAotTable?.gpuMlaaSkippedReadbacks,
      gpuMlaaSkippedUploads: lastFrameResult.spuAotTable?.gpuMlaaSkippedUploads,
      spuWgslRegions: lastFrameResult.spuAotTable?.wgslRegions,
      spuWgslInstructions: lastFrameResult.spuAotTable?.wgslInstructions,
      droppedPackets: lastFrameResult.droppedPackets,
      ppuAotDispatchesSteadyDelta: steadyStartDispatches !== null ? (lastFrameResult.ppuAotDispatches - steadyStartDispatches) : undefined,
      ppuHleHooksTotal: lastFrameResult.ppuHleHooks ?? 0,
      spuInstructionsTotal: lastFrameResult.spuInstructions,
      spuInstructionsSteadyDelta: steadyStartSpuInstructions !== null ? (lastFrameResult.spuInstructions - steadyStartSpuInstructions) : undefined,
      recomp: lastFrameResult.spuLlvm?.recomp,
      spuWgsl: lastFrameResult.spuLlvm?.spuWgsl,
      ppuJit: lastFrameResult.ppuJitReport,
      spuHot: lastFrameResult.spuHotReport ? {
        compiled: lastFrameResult.spuHotReport.compiled,
        registered: lastFrameResult.spuHotReport.registered,
        llvmRegistered: lastFrameResult.spuHotReport.llvmRegistered,
        dispatches: lastFrameResult.spuHotReport.dispatches,
        misses: lastFrameResult.spuHotReport.misses,
      } : undefined,
      spuFallbackReport: opts.spuFallbackHistogram ? lastFrameResult.spuFallbackReport : undefined,
      threads: opts.diagnostics ? lastFrameResult.threads : undefined,
      debugWords: opts.debugAddresses?.length ? lastFrameResult.debugWords : undefined,
      webgpu: opts.directRenderer ? {
        mode: "direct",
        adapter: lastFrameResult.directGpu,
        drawsTotal: lastFrameResult.directStats?.draws,
        stats: lastFrameResult.directStats,
      } : lastRenderSummary ? {
        width: lastRenderSummary.width,
        height: lastRenderSummary.height,
        draws: lastRenderSummary.draws,
        drawsTotal: gameplaySamples.reduce((total, frame) => total + frame.draws, 0),
        vertices: lastRenderSummary.vertices,
        changedPixels: lastRenderSummary.changedPixels,
        frameHash: lastRenderSummary.frameHash,
        validationError: lastRenderSummary.validationError ?? null,
        timings: lastRenderSummary.timings,
      } : undefined,
    };

    if (opts.spuProfileStartFlip !== undefined) {
      const profile = waitNextResult("spu-dispatch-profile", opts.timeoutMs);
      worker.postMessage({ type: "spu-dispatch-profile" });
      report.spuDispatchProfile = (await profile).report;
      if (opts.spuWaitSamples && !report.spuDispatchProfile?.waitSamples?.polls) throw new Error("Missing SPU wait samples");
      if (opts.spuProfileEndFlip !== undefined && (report.spuDispatchProfile?.startFlip !== opts.spuProfileStartFlip ||
          report.spuDispatchProfile?.endFlip !== opts.spuProfileEndFlip)) throw new Error("Incomplete SPU profiling window");
    }
    if (opts.diagnostics) {
      const snap = waitNextResult("thread-snapshot", opts.timeoutMs);
      worker.postMessage({ type: "thread-snapshot" });
      const snapMsg = await snap;
      report.threads = snapMsg?.threads;
      if (opts.spuFallbackHistogram && snapMsg?.spuFallbackReport) report.spuFallbackReport = snapMsg.spuFallbackReport;
    }
    const shutdownPromise = stopRuntime(opts.saveState);
    const shutdown = await shutdownPromise;
    if (opts.early3d) {
      report.earlyDelivery = earlyLbp2Delivery(inputTrace, shutdown?.padDelivery, lastFrameResult.emuFlipId);
      if (!report.earlyDelivery.verified) report.ok = report.replayInputVerified = false;
    }
    if (opts.frameTiming) {
      report.rsxFrameTiming = {
        ...frameTiming,
        phasesMeanUs: Object.fromEntries(Object.entries(frameTiming.phasesUs).map(([phase, totalUs]) =>
          [phase, totalUs / frameTiming.frames])),
      };
    }
    const spuCapture = shutdown?.spuDmaCapture;
    writeSpuDmaCapture(spuCapture);
    let captureError;
    if (recorder) {
      report.pipeline = recorder.data;
      report.flipTimings = flipTimings;
      report.timingDrops = frameTiming.dropped;
      if (!recorder.data.events.length || recorder.data.dropped || frameTiming.dropped ||
          flipTimings.length !== recorder.data.end - recorder.data.first + 1 ||
          flipTimings.some((f, i) => f.emuFlipId !== recorder.data.first + i)) {
        captureError = "Incomplete desktop pipeline capture";
      }
    }
    if (opts.captureSpuEventWait && (spuCapture?.watchedPc !== opts.watchSpuLs || spuCapture?.bytes?.byteLength !== 0x40000)) {
      captureError = "No SPU event wait was captured";
    }
    if (opts.transferTarget && (spuCapture?.watchedPc !== opts.transferTarget.pc ||
        spuCapture?.bytes?.byteLength !== 0x40000)) {
      captureError = `No watched SPU DMA ${opts.transferTarget.get ? "GET" : "PUT"} captured at PC 0x${opts.transferTarget.pc.toString(16)}`;
    }
    if (captureError) {
      report.captureError = captureError;
      report.ok = false;
    }
    report.shutdown = {
      stoppedCleanly: shutdown?.stoppedCleanly === true,
      detail: shutdown?.detail,
      stopMs: shutdown?.stopMs,
      padDelivery: shutdown?.padDelivery,
      descriptorTimeline: shutdown?.descriptorTimeline,
      savestatePath: shutdown?.savestatePath,
      savestateBytes: shutdown?.savestateBytes,
      savestateFlip: shutdown?.savestateFlip,
    };
    const saveError = opts.saveState && (!shutdown?.savestatePath || !(shutdown.savestateBytes > 0))
      ? "Desktop replay did not produce a savestate" : undefined;
    if (saveError) {
      report.saveError = saveError;
      report.ok = false;
    }
    let strictAotError;
    if (bundleOptions.strictAot) {
      const failedChecks = [
        ["interpreted PPU instructions", report.ppuInstructionsTotal],
        ["interpreted SPU instructions", report.spuInstructionsTotal],
        ["runtime SPU blocks", report.spuHot?.compiled],
        ["unregistered PPU HLE calls", report.ppuUnregisteredHleCalls],
        ["dropped packets", report.droppedPackets ?? 0],
      ].filter(([, count]) => count !== 0);
      report.strictAotVerified = failedChecks.length === 0 && report.shutdown.stoppedCleanly;
      if (!report.strictAotVerified) {
        const errors = failedChecks.map(([label, count]) => `${label}=${count ?? "unavailable"}`);
        if (!report.shutdown.stoppedCleanly) errors.push("shutdown did not complete cleanly");
        strictAotError = `Strict AOT verification failed (${errors.join(", ")})`;
        report.ok = false;
      }
    }
    if (opts.fiberContextHle === false && report.fiberContextHle !== 0) {
      strictAotError = [strictAotError, "The core did not disable Cell Fiber context HLE"].filter(Boolean).join(". ");
      report.ok = false;
    }
    if (opts.linkFirmwareCalls !== undefined && report.linkFirmwareCalls !== Number(opts.linkFirmwareCalls)) {
      strictAotError = [strictAotError, "Firmware continuation mode mismatch"].filter(Boolean).join(". ");
      report.ok = false;
    }
    if (opts.directRenderer) {
      report.webgpu.validationError = gpuError ?? null;
      if (gpuError) report.ok = false;
    }
    const mlaaCapture = shutdown?.mlaaFramebufferCapture;
    let mlaaError = mlaaVerificationError(opts.spuMlaaMode, lastFrameResult.spuAotTable, opts.gpuMlaa);
    const selectorError = spursSelectorError(opts.spursSelector, lastFrameResult.spuAotTable?.spursSelector);
    if (selectorError) {
      report.spursSelectorError = selectorError;
      report.ok = false;
    }
    if (opts.mlaaFramebufferCapture) {
      if (mlaaCapture?.byteLength === 2 * 1280 * 720 * 4) {
        fs.writeFileSync(opts.mlaaFramebufferCapture, mlaaCapture, { flag: "wx" });
        report.mlaaFramebufferGuestAddress = shutdown.mlaaFramebufferGuestAddress;
      } else {
        mlaaError = "No paired MLAA framebuffer transfers were captured";
      }
    }
    const captureBytes = opts.transferTarget ? 0x40000 : 2 * 0x40000;
    if (opts.mlaaSyncSpuCapture && spuCapture?.bytes?.byteLength !== captureBytes) {
      mlaaError ??= "No SPU capture was completed with the MLAA framebuffer";
    }
    if (opts.mlaaVerifyBundle) {
      report.mlaaVerification = shutdown?.mlaaVerification ?? null;
      if (!report.mlaaVerification) mlaaError ??= "No live WebGPU MLAA comparison completed";
      else if (report.mlaaVerification.rgbMismatches) mlaaError ??= "WebGPU MLAA output differs from the guest framebuffer";
    }
    if (mlaaError) {
      report.mlaaError = mlaaError;
      report.ok = false;
    }

    writeReport(report);
    if (recorder) {
      delete report.flipTimings;
      report.pipeline = { ...recorder.data, events: recorder.data.events.length };
    }
    console.log(JSON.stringify(report, null, 2));

    if (gpuError) throw new Error(gpuError);
    if (strictAotError) throw new Error(strictAotError);
    if (report.earlyDelivery && !report.earlyDelivery.verified)
      throw new Error("LBP2 did not read the expected Start, resume and movement sequence");
    if (!replayInputVerified) {
      throw new Error(`Desktop replay applied ${inputEntriesApplied ?? "an unknown number of"} inputs, expected at least ${inputEntriesDue}`);
    }
    if (captureError) throw new Error(captureError);
    if (saveError) throw new Error(saveError);
    if (mlaaError) throw new Error(mlaaError);
    if (selectorError) throw new Error(selectorError);
  } catch (error) {
    if (!reportWritten) {
      let stall;
      if (!fatalError && !shutdownRequested && worker.threadId !== -1 && error.message.startsWith("Timed out after ")) {
        const snapshot = waitNextResult("runtime-stall-snapshot", 3000).catch(() => null);
        worker.postMessage({ type: "stall-snapshot" });
        stall = await snapshot;
        faultTimeline ??= stall?.descriptorTimeline;
        if (stall?.atomicTrace?.length && opts.captureSpuDmaPath) {
          fs.writeFileSync(opts.captureSpuDmaPath + ".atomics.json", JSON.stringify(stall.atomicTrace) + "\n", { flag: "wx" });
        }
      }
      writeReport({
        host: "desktop-node-wasm-dawn-webgpu",
        nodeVersion: process.version,
        ok: false,
        strictAotVerified: false,
        completion: opts.completion,
        framesCaptured,
        emuFlipId: lastCompletedFrame?.emuFlipId ?? lastProgress?.flipCounter,
        ppuInstructionsTotal: lastCompletedFrame?.ppuInstructions ?? lastProgress?.ppuInstructions,
        spuInstructionsTotal: lastCompletedFrame?.spuInstructions ?? lastProgress?.spuInstructions,
        padScheduleApplied: lastCompletedFrame?.padScheduleApplied,
        fiberContextHle: lastCompletedFrame?.fiberContextHle,
        linkFirmwareCalls: lastCompletedFrame?.linkFirmwareCalls,
        spursJobChainHleCreations: lastCompletedFrame?.spursJobChainHleCreations,
        spursHandlerHleEntries: lastCompletedFrame?.spursHandlerHleEntries,
        descriptorWatchActualFlip: lastCompletedFrame?.descriptorWatchActualFlip,
        presentationHash,
        threads: stall?.threads,
        jobQueues: stall?.jobQueues,
        workingSet: stall?.workingSet,
        detail: error.message.split("\n", 1)[0],
        lastProgress,
        faultCapture,
        faultCaptureError,
        descriptorTimeline: faultTrace || faultTimeline ? descriptorTimeline({
          descriptorTimeline: faultTimeline, descriptorLogs: faultTrace,
        }) : undefined,
      });
    }
    throw error;
  } finally {
    if (!shutdownRequested && worker.threadId !== -1) await stopRuntime();
    await worker.terminate().catch(() => {});
    gpuHost?.releaseWebGPU(gpuHost.prepared);
    gpuHost?.prepared?.device?.destroy?.();
    server.close();
    if (opts.coldRecomp && recompCacheDir.startsWith(os.tmpdir())) {
      fs.rmSync(recompCacheDir, { recursive: true, force: true });
    }
  }

  function writeReport(report) {
    if (!opts.jsonPath) return;
    fs.mkdirSync(path.dirname(opts.jsonPath), { recursive: true });
    fs.writeFileSync(opts.jsonPath, JSON.stringify(report, null, 2));
    reportWritten = true;
  }

  function writeSpuDmaCapture(capture) {
    if (!opts.captureSpuDmaPath || !capture) return;
    const { lsa, ea, watchedPc, bytes, gprs } = capture;
    fs.writeFileSync(opts.captureSpuDmaPath, bytes, { flag: "wx" });
    if (gprs) fs.writeFileSync(`${opts.captureSpuDmaPath}.gpr`, gprs, { flag: "wx" });
    if (capture.atomicTrace?.length) {
      fs.writeFileSync(opts.captureSpuDmaPath + ".atomics.json", JSON.stringify(capture.atomicTrace) + "\n", { flag: "wx" });
    }
    const origin = opts.captureSpuFault ? `local store at SPU fault${ea ? ` (DMA address 0x${ea.toString(16)})` : ""}` :
      ea ? `DMA source 0x${ea.toString(16)}` : "live local store";
    console.error(`[desktop-wasm] Captured ${bytes.length} SPU bytes from ${origin} at LS 0x${lsa.toString(16)} for PC 0x${watchedPc.toString(16)} in ${opts.captureSpuDmaPath}`);
  }

  function stopRuntime(saveState = false) {
    shutdownRequested = true;
    const result = waitNextResult("runtime-shutdown", saveState ? 90_000 : 10_000)
      .catch(error => ({ ok: false, detail: String(error?.message ?? error) }));
    worker.postMessage({ type: "shutdown", saveState });
    return result;
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`[desktop-wasm] ERROR: ${err?.stack ?? (typeof err === "object" && err ? JSON.stringify(err) : err)}`);
    process.exit(1);
  });

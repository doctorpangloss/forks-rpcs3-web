#!/usr/bin/env node
// Fast, compact (< 2 KB output) indexer & search tool for Chrome .cpuprofile bundles,
// Chrome traces, hardware-acceptance reports, and offline AOT link reports.
//
// Usage examples:
//   node web/scripts/query-profile.mjs <path/to/run.cpuprofile | report.json | trace.json>
//   node web/scripts/query-profile.mjs run.cpuprofile --category hle --top 20
//   node web/scripts/query-profile.mjs run.cpuprofile --callers rpcs3_spu_run_chain --depth 10 --spu-catalog spu-program-catalog.json
//   node web/scripts/query-profile.mjs run.cpuprofile --combine-workers --callers-regex . --depth 16 --spu-catalog spu-program-catalog.json --category spin_wait
//   node web/scripts/query-profile.mjs run.cpuprofile --callers-regex '^spu_web_copy_dma' --all-workers
//   node web/scripts/query-profile.mjs run.cpuprofile --combine-workers --window-sec 30 --top 5
//   --trailing-sec removes time from the end of that window, such as shutdown.
//   node web/scripts/query-profile.mjs run.cpuprofile --combine-workers --cpu-report report.json --gameplay-start-flip 4613 --gameplay-end-flip 4702
//   node web/scripts/query-profile.mjs run.cpuprofile --all-workers --cpu-report report.json --gameplay-start-flip 41 --gameplay-end-flip 160 --fifo-publisher 0x1000000
//   Use --before-signal-job for only the part of each RSX wait preceding its matched SPU job.
//   node web/scripts/query-profile.mjs run.cpuprofile --combine-workers --cpu-report report.json --gameplay-start-flip 4613 --gameplay-end-flip 4702 --semaphore-address 0x20300580 --semaphore-span
//   Add --min-flip-ms or --max-flip-ms to select frames by RSX flip interval.
//   node web/scripts/query-profile.mjs report.json --reservation-waits replay.log --semaphore-address 0x20300580
//   node web/scripts/query-profile.mjs report.json --rsx-budget --gameplay-start-flip 3851 --gameplay-end-flip 4450
//   node web/scripts/query-profile.mjs report.json --pipeline --pipeline-html timeline.html --pipeline-trace timeline.json
//   node web/scripts/query-profile.mjs run.cpuprofile --category spu --window-sec 15
//   node web/scripts/query-profile.mjs run.cpuprofile --search "cellGcm|sys_lwmutex|spu_"
//   node web/scripts/query-profile.mjs run.cpuprofile --callers "rpcs3_hle_call" --depth 3
//   node web/scripts/query-profile.mjs report.json --gameplay-anchor-dpf 300 --gameplay-start-flip 3340
//   Add --min-flip-ms or --max-flip-ms to compare RSX phases on selected intervals.
//   node web/scripts/query-profile.mjs report.json --thread-snapshot --search "RSX|SPU|sys_lwmutex"
//   node web/scripts/query-profile.mjs report.json --replay-options
//   node web/scripts/query-profile.mjs report.json --debug-words --gameplay-start-flip 4601 --top 3
//   node web/scripts/query-profile.mjs report.json --state-reference native-flips.json
//   node web/scripts/query-profile.mjs gameplay-summary.json --pad-reference native-flips.json --gameplay-start-flip 3851 --gameplay-end-flip 4450
//   node web/scripts/query-profile.mjs gameplay-summary.json --ppu-exits --top 5
//   Add --pipeline --fifo-publisher 0x1000000 --min-flip-ms 67 to a report.json query.
//   publisherWindow uses the same host timestamps and FIFO intervals as --cpu-report.
//   node web/scripts/query-profile.mjs report.json --descriptor-get-pc 0x08bd8 --descriptor-field-offset 0x98 --top 5
//   node web/scripts/query-profile.mjs report.json --replay-window --gameplay-start-flip 4613 --gameplay-end-flip 4702
//   node web/scripts/query-profile.mjs report.json --replay-window --gameplay-start-flip 3851 --gameplay-end-flip 9850 --window-flips 600
//   node web/scripts/query-profile.mjs native-flips.json --replay-window --gameplay-start-flip 2251 --gameplay-end-flip 8250 --window-flips 600
//   node web/scripts/query-profile.mjs report.json --frame-gaps --gameplay-start-flip 3001 --top 5
//   node web/scripts/query-profile.mjs native-flips.json --replay-window --gameplay-start-flip 4601 --gameplay-end-flip 10600
//   node web/scripts/query-profile.mjs link-report.json --search "cellSpurs|cellFiber" --top 8
//   node web/scripts/query-profile.mjs link-report.json --importer 'EBOOT' --link-policy guest-aot --top 8
//   node web/scripts/query-profile.mjs link-report.json --observed-imports gameplay-summary.json --search spurs --top 8
//   node web/scripts/query-profile.mjs link-report.json --spu-policies edge-comparison.summary.json
//   node web/scripts/query-profile.mjs spu-edge-profile.json --search '0x07820' --top 8
//   node web/scripts/query-profile.mjs cold-edge-profile.json --edge-baseline quick-edge-profile.json --top 8
//   Add --spu-catalog spu-program-catalog.json to compare transitions by source image.
//   With CPU profiles, attribute the sampled SPU program or the closest SPU caller of a helper.
//   node web/scripts/query-profile.mjs replay.log --watch-writers --search '0x20300580' --top 5
//   Add --flip-report report.json to align watched writes with measured RSX flip intervals.
//   node web/scripts/query-profile.mjs native.log --native-dma-timeline --state-reference native-flips.json --gameplay-start-flip 4601
//   node web/scripts/query-profile.mjs capture.ls --spu-call --registers 3,7,8,10
//   node web/scripts/query-profile.mjs capture.ls --spu-call --ls-diff --top 12
//   node web/scripts/query-profile.mjs fault.ls.atomics.json --atomic-trace --search 0x000025e8 --top 5
//   node web/scripts/query-profile.mjs fault.ls.atomics.json --atomic-trace --queue-progress --top 1
//   node web/scripts/query-profile.mjs active.spu.json --dma-sites --top 5
//   node web/scripts/query-profile.mjs active.spu.json --spu-wait-samples --top 5
//   node web/scripts/query-profile.mjs native.mfc --atomic-trace --search 0x00003160 --top 5
//   node web/scripts/query-profile.mjs fault.ls --spu-snapshot --ls-range 0x200:0x240 --registers 0,1,3 --vector-registers 3
import fs from "node:fs";
import { createHash } from "node:crypto";
import { descriptorTimeline, pairDescriptorReads, parseDescriptorFingerprint, parseDescriptorSpan } from "./descriptor-timeline.mjs";
import { snapshotJobQueues } from "../public/rpcs3-job-queue-snapshot.mjs";
import { decodeMfcTrace, summarizeQueueDrains, summarizeQueueProgress, summarizeReservationGaps } from "../public/rpcs3-atomic-trace.mjs";
import { summarizeDmaSites } from "./dma-sites.mjs";
import { summarizeSpuWaitSamples } from "./spu-wait-samples.mjs";
import { mfcOrder } from "./mfc-order.mjs";
import { firmwareOperation, rankImportCalls, summarizeSpuPolicies } from "./firmware-operations.mjs";
import { mlaaWindow, percentile, presentationGaps, replayTiming } from "./performance-metrics.mjs";
import { semaphoreStalls, summarizeRsxTimings } from "./rsx-frame-budget.mjs";
import { pipelineReport, pipelineSymbols, pipelineTrace } from "./frame-pipeline.mjs";
import { pipelineHtml } from "./frame-pipeline-viewer.mjs";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  activeWorkSampleCount,
  callersOf,
  classifyWorkerProfile,
  isSpinWaitFunction,
  selfTime,
  spuProfileFunctions,
  windowed,
  workSampleCount,
} from "./worker-profiler.mjs";

function parseArgs(argv) {
  const opts = {
    files: [],
    category: null,
    search: null,
    importer: null,
    linkPolicy: null,
    callers: null,
    depth: 3,
    top: 20,
    windowSec: 0,
    trailingSec: 0,
    gameplayAnchorDpf: 0,
    gameplayStartFlip: 0,
    gameplayEndFlip: Infinity,
    allWorkers: false,
    combineWorkers: false,
    json: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--category") opts.category = argv[++i];
    else if (a === "--descriptor-timeline") opts.descriptorTimeline = true;
    else if (a === "--descriptor-field-offset") {
      const offset = Number(argv[++i]);
      if (!Number.isInteger(offset) || offset < 0 || offset > 0x3ffc || (offset & 3)) {
        throw new Error("--descriptor-field-offset requires an aligned word offset in a 16 KiB DMA transfer");
      }
      opts.descriptorFieldOffset = offset;
    }
    else if (a === "--descriptor-get-pc") {
      const value = argv[++i];
      opts.descriptorGetPc = value === undefined ? NaN : Number(value);
      if (!Number.isInteger(opts.descriptorGetPc) || opts.descriptorGetPc < 0 ||
        opts.descriptorGetPc > 0x3fffc || (opts.descriptorGetPc & 3)) {
        throw new Error("--descriptor-get-pc requires an aligned SPU local-store PC");
      }
      opts.descriptorTimeline = true;
    }
    else if (a === "--ppu-exits") opts.ppuExits = true;
    else if (a === "--pad-reference") {
      opts.padReference = argv[++i];
      if (!opts.padReference || opts.padReference.startsWith("--")) throw new Error("--pad-reference requires a replay report");
    }
    else if (a === "--state-reference") {
      opts.stateReference = argv[++i];
      if (!opts.stateReference) throw new Error("--state-reference requires a native JSON report");
    }
    else if (a === "--search" || a === "--grep") opts.search = argv[++i];
    else if (a === "--importer") opts.importer = new RegExp(argv[++i], "i");
    else if (a === "--link-policy") opts.linkPolicy = argv[++i];
    else if (a === "--observed-imports") opts.observedImports = argv[++i];
    else if (a === "--spu-policies") opts.spuPolicies = argv[++i];
    else if (a === "--semaphore-address") {
      const address = argv[++i] === undefined ? NaN : Number(argv[i]);
      if (!Number.isInteger(address) || address < 0 || address > 0xffffffff) {
        throw new Error("--semaphore-address requires a 32-bit address");
      }
      opts.semaphoreAddress = address;
    }
    else if (a === "--semaphore-span") opts.semaphoreSpan = true;
    else if (a === "--before-signal-job") opts.beforeSignalJob = true;
    else if (a === "--fifo-publisher") {
      opts.fifoPublisher = Number(argv[++i]);
      if (!Number.isInteger(opts.fifoPublisher) || opts.fifoPublisher < 1 || opts.fifoPublisher > 0xffffffff)
        throw new Error("--fifo-publisher requires a guest PPU thread ID");
    }
    else if (a === "--reservation-waits") {
      const log = argv[++i];
      if (!log || log.startsWith("--")) throw new Error("--reservation-waits requires a replay log");
      opts.reservationWaits = log;
    }
    else if (a === "--callers") opts.callers = argv[++i];
    else if (a === "--callers-regex") {
      const pattern = argv[++i];
      if (!pattern) throw new Error("--callers-regex requires a pattern");
      opts.callers = new RegExp(pattern);
    }
    else if (a === "--spu-catalog") {
      opts.spuCatalog = argv[++i];
      opts.allWorkers = true;
    }
    else if (a === "--depth") opts.depth = Number(argv[++i]) || 3;
    else if (a === "--top") opts.top = Number(argv[++i]) || 20;
    else if (a === "--window-sec") opts.windowSec = Number(argv[++i]) || 0;
    else if (a === "--trailing-sec") opts.trailingSec = Number(argv[++i]) || 0;
    else if (a === "--cpu-report") opts.cpuReport = argv[++i];
    else if (a === "--flip-report") opts.flipReport = argv[++i];
    else if (a === "--min-flip-ms" || a === "--max-flip-ms") {
      const threshold = Number(argv[++i]);
      if (!Number.isFinite(threshold) || threshold <= 0) throw new Error(`Expected a positive interval for ${a}`);
      if (a === "--min-flip-ms") opts.minFlipMs = threshold;
      else opts.maxFlipMs = threshold;
    }
    else if (a === "--edge-baseline") opts.edgeBaseline = argv[++i];
    else if (a === "--gameplay-anchor-dpf") opts.gameplayAnchorDpf = Number(argv[++i]) || 0;
    else if (a === "--gameplay-start-flip") opts.gameplayStartFlip = Number(argv[++i]) || 0;
    else if (a === "--gameplay-end-flip") {
      const end = Number(argv[++i]);
      if (!Number.isSafeInteger(end) || end < 1) throw new Error("Expected a positive gameplay end flip");
      opts.gameplayEndFlip = end;
    }
    else if (a === "--all-workers") opts.allWorkers = true;
    else if (a === "--thread-snapshot") opts.threadSnapshot = true;
    else if (a === "--debug-words") opts.debugWords = true;
    else if (a === "--replay-options") opts.replayOptions = true;
    else if (a === "--replay-window") opts.replayWindow = true;
    else if (a === "--window-flips") {
      opts.windowFlips = Number(argv[++i]);
      if (!Number.isSafeInteger(opts.windowFlips) || opts.windowFlips < 1) throw new Error("Expected a positive window size in flips");
    }
    else if (a === "--frame-gaps") opts.frameGaps = true;
    else if (a === "--rsx-budget") opts.rsxBudget = true;
    else if (a === "--pipeline") opts.pipeline = true;
    else if (a === "--pipeline-symbols") { opts.pipeline = true; opts.pipelineSymbols = argv[++i]; }
    else if (a === "--pipeline-html") { opts.pipeline = true; opts.pipelineHtml = argv[++i]; }
    else if (a === "--pipeline-image") { opts.pipeline = true; opts.pipelineImage = argv[++i]; }
    else if (a === "--pipeline-trace") { opts.pipeline = true; opts.pipelineTrace = argv[++i]; }
    else if (a === "--watch-writers") opts.watchWriters = true;
    else if (a === "--native-dma-timeline") opts.nativeDmaTimeline = true;
    else if (a === "--spu-call") opts.spuCall = true;
    else if (a === "--atomic-trace") opts.atomicTrace = true;
    else if (a === "--mfc-order") {
      opts.atomicTrace = true;
      opts.mfcOrder = argv[++i] ?? "";
    }
    else if (a === "--dma-sites") opts.dmaSites = true;
    else if (a === "--spu-wait-samples") opts.spuWaitSamples = true;
    else if (a === "--queue-progress") opts.queueProgress = true;
    else if (a === "--ls-hash-ranges") opts.lsHashRanges = argv[++i];
    else if (a === "--spu-snapshot") opts.spuSnapshot = true;
    else if (a === "--ls-range") opts.lsRange = argv[++i];
    else if (a === "--registers") opts.registers = argv[++i];
    else if (a === "--vector-registers") opts.vectorRegisters = argv[++i];
    else if (a === "--ls-diff") opts.lsDiff = true;
    else if (a === "--combine-workers") opts.combineWorkers = opts.allWorkers = true;
    else if (a === "--json") opts.json = true;
    else if (!a.startsWith("--")) opts.files.push(a);
  }
  if (opts.descriptorFieldOffset !== undefined && opts.descriptorGetPc === undefined) {
    throw new Error("--descriptor-field-offset requires --descriptor-get-pc");
  }
  if (opts.windowFlips && !opts.replayWindow) throw new Error("--window-flips requires --replay-window");
  // A catalog asks for source attribution across the sampled SPU stack.
  // Without a caller target the old query silently reported zero programs.
  if (opts.spuCatalog && !opts.callers) opts.callers = /./;
  return opts;
}

const CATEGORY_PATTERNS = {
  hle: /rpcs3_hle_call|cell[A-Z]|sceNp|sys_fs|sys_net|sys_prx|sys_lwmutex|sys_lwcond|sys_spu|sys_event|sys_semaphore|sys_rwlock|sys_mutex|sys_cond|sys_timer|sys_memory|sys_mmapper|sys_vm|ppu_function_manager/i,
  spu: spuProfileFunctions,
  ppu: /ppu_thread|ppu_interpreter|rpcs3_web_ppu_|^__0x|^__fn_0x|ppu_acall|rpcs3_ppu_/i,
  rsx: /WebGPU|RSXThread|wgpu|rpcs3_web_direct_|translateRsxProgram|GSRender|cellGcm/i,
  compiler: /SelectionDAG|MachineFunction|SPULLVMRecompiler|CompilePpu|CompileSpu|ps3recomp/i,
};

function categorizeFunction(fn = "", url = "") {
  if (!fn) return "other";
  if (isSpinWaitFunction(fn)) return "spin_wait";
  if (CATEGORY_PATTERNS.hle.test(fn)) return "hle";
  if (CATEGORY_PATTERNS.rsx.test(fn) || url.includes("rpcs3-webgpu-renderer")) return "rsx";
  if (CATEGORY_PATTERNS.spu.test(fn)) return "spu";
  if (CATEGORY_PATTERNS.ppu.test(fn)) return "ppu";
  if (CATEGORY_PATTERNS.compiler.test(fn)) return "compiler";
  return "other";
}

function summarizeDescriptorTimeline(data, result, opts) {
  const timeline = descriptorTimeline(data, result);
  const hex = value => `0x${value.toString(16).padStart(8, "0")}`;
  const filter = opts.search ? new RegExp(opts.search, "i") : null;
  const format = ({ seq, kind, thread, pc, ea, word, sourceEa, sourceWord, code, transferEa, lsa, size, fingerprint, span, completedFlip }) => ({
    seq, kind, thread: hex(thread), pc: hex(pc), ea: hex(ea), word: hex(word),
    ...(code ? { code } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(span ? { span } : {}),
    ...(Number.isSafeInteger(completedFlip) ? { completedFlip } : {}),
    ...(sourceEa ? { sourceEa: hex(sourceEa), sourceWord: hex(sourceWord) } : {}),
    ...(transferEa !== undefined ? { transferEa: hex(transferEa), lsa: hex(lsa), size, offset: ea - transferEa } : {}),
  });
  if (opts.descriptorGetPc !== undefined) {
    const filterByFlip = opts.gameplayStartFlip > 0 || Number.isFinite(opts.gameplayEndFlip);
    if (filterByFlip && timeline.length && !timeline.some(event => Number.isSafeInteger(event.completedFlip))) {
      throw new Error("Filtering the Web descriptor timeline by flip requires flip-aware capture");
    }
    const sorted = [...timeline].sort((a, b) => a.seq - b.seq);
    const gaps = sorted.slice(1).reduce((count, event, index) => count + Math.max(0, event.seq - sorted[index].seq - 1), 0);
    return { descriptorSequence: { first: sorted[0]?.seq ?? null, last: sorted.at(-1)?.seq ?? null, gaps },
      ...pairDescriptorReads(sorted, opts, format, event => !filterByFlip ||
        (event.completedFlip + 1 >= opts.gameplayStartFlip && event.completedFlip + 1 <= opts.gameplayEndFlip)) };
  }
  const matches = timeline.map(format).filter(event => !filter || filter.test(JSON.stringify(event)));
  return { records: timeline.length, matches: matches.length, events: matches.slice(-Math.max(1, opts.top)) };
}

// compiled_entry() also charges nested calls into a firmware instance.
// Only record_chain_exit(..., false) observes a return to the dispatcher.
// Count those directly instead of subtracting unrelated batched counters.
function summarizePpuExits(report, top) {
  const profile = report.spuDispatchProfile ?? report.result?.spuDispatchProfile ?? report;
  const imports = profile.importProfile;
  if (!Array.isArray(imports?.chainExits)) {
    throw new Error("No PPU exit counters. Use a current JSPI core and set RPCS3_SPU_PROFILE_START_FLIP");
  }
  const kinds = ["state", "hook", "local", "external", "missing", "bridge"];
  const hex = n => "0x" + n.toString(16).padStart(8, "0");
  const totals = rows => {
    const counts = Object.fromEntries(kinds.map(k => [k, rows.reduce((sum, row) => sum + row[k], 0)]));
    const { bridge, ...exits } = counts;
    return { returns: Object.values(exits).reduce((a, b) => a + b, 0), ...counts };
  };
  const rows = imports.chainExits;
  const exits = totals(rows);
  const flips = profile.endFlip - profile.startFlip;
  const perFlip = n => Number((n / flips).toFixed(3));
  const validWindow = Number.isSafeInteger(profile.startFlip) && Number.isSafeInteger(profile.endFlip) && flips > 0;
  const calls = imports.calls;
  const sum = key => calls.reduce((total, c) => total + (c[key] ?? 0), 0);
  const firmware = Array.isArray(calls) && {
    transfers: sum("transfers"), linked: sum("linked"), resumed: sum("resumed"), dropped: imports.dropped,
    ...(validWindow && imports.dropped === 0 && {
      linkedPerFlip: perFlip(sum("linked")), resumedPerFlip: perFlip(sum("resumed")),
    }),
  };
  const threads = new Map();
  for (const row of rows) {
    if (!threads.has(row.thread)) threads.set(row.thread, []);
    threads.get(row.thread).push(row);
  }
  return {
    startFlip: profile.startFlip, endFlip: profile.endFlip, dropped: imports.droppedExits,
    ...exits,
    ...(validWindow && imports.droppedExits === 0 && { returnsPerFlip: perFlip(exits.returns) }),
    ...(firmware && { firmware }),
    threads: Array.from(threads, ([thread, entries]) => ({ thread: hex(thread), ...totals(entries) }))
      .sort((a, b) => b.returns - a.returns).slice(0, top),
    targets: Object.fromEntries(kinds.map(kind => [kind, rows.filter(row => row[kind])
      .sort((a, b) => b[kind] - a[kind]).slice(0, top).map(row => ({
        thread: hex(row.thread), pc: hex(row.pc), count: row[kind],
        ...(kind === "state" ? { combinedFlags: hex(row.flags) } : {}),
      }))])),
  };
}

// A scheduled pad change and the guest's first cellPadGetData report are
// separate observations. Match by input frame and occurrence so missing
// entries do not shift all subsequent comparisons.
function comparePadDelivery(report, reference, { gameplayStartFlip: start, gameplayEndFlip: end }) {
  const fields = ["digital1", "digital2", "leftX", "leftY", "rightX", "rightY"];
  const same = (a, b) => fields.every(key => Number.isInteger(a[key]) && a[key] === b[key]);
  function samples(data) {
    const rows = data.padDelivery ?? data.flips?.padDelivery ?? data.result?.shutdown?.padDelivery ?? data.shutdown?.padDelivery;
    if (!Array.isArray(rows)) throw new Error("Pad delivery missing. Enable RPCS3_TRACE_PAD_DELIVERY=1 on both replays.");
    const match = data.introReplayMatch ?? data.result?.introReplayMatch ?? data.result?.frames?.at(-1)?.introReplayMatch;
    if (match && (!Number.isSafeInteger(match.offset) || match.flip - match.referenceFlip !== match.offset ||
        !(start > match.referenceFlip))) {
      throw new Error("Compare synchronized pad delivery after the native 3D match");
    }
    const offset = match?.offset ?? 0;
    const records = new Map(), occurrences = new Map();
    for (const row of rows) {
      if (!Number.isSafeInteger(row.requested?.frame)) throw new Error("Invalid pad change frame");
      const frame = row.requested.frame - offset;
      if (!Number.isSafeInteger(frame)) throw new Error("Invalid shifted pad change frame");
      if (frame < start || frame >= end) continue;
      const index = occurrences.get(frame) ?? 0;
      occurrences.set(frame, index + 1);
      records.set(`${frame}.${index}`, offset ? {
        ...row, requested: { ...row.requested, frame },
        appliedFrame: Number.isSafeInteger(row.appliedFrame) ? row.appliedFrame - offset : row.appliedFrame,
        firstReport: Number.isSafeInteger(row.firstReport?.frame) ?
          { ...row.firstReport, frame: row.firstReport.frame - offset } : row.firstReport,
      } : row);
    }
    return records;
  }
  const actual = samples(report), expected = samples(reference);
  const result = { actual: actual.size, reference: expected.size, scheduledMatches: 0, appliedAtSameFlip: 0,
    matchingReports: 0, matchingReportTimes: 0, differentReports: 0, missingReports: 0, differentSchedule: 0 };
  const delivered = row => Number.isSafeInteger(row.firstReport?.frame) && row.firstReport.frame <= end;
  for (const key of new Set([...expected.keys(), ...actual.keys()])) {
    const a = actual.get(key), b = expected.get(key);
    if (!a || !b || !same(a.requested, b.requested)) result.differentSchedule++;
    else {
      result.scheduledMatches++;
      if (Number.isSafeInteger(a.appliedFrame) && a.appliedFrame <= end && a.appliedFrame === b.appliedFrame)
        result.appliedAtSameFlip++;
      if (!delivered(a) || !delivered(b)) result.missingReports++;
      else if (!same(a.firstReport, b.firstReport)) result.differentReports++;
      else {
        result.matchingReports++;
        if (a.firstReport.frame === b.firstReport.frame) result.matchingReportTimes++;
        else if (report.introReplayMatch || report.result?.introReplayMatch)
          result.firstReportDelayDifference ??= { frame: a.requested.frame, actual: a.firstReport.frame, reference: b.firstReport.frame };
        continue;
      }
    }
    result.firstDifference ??= { actual: a, reference: b };
  }
  return result;
}

function summarizeNativeReplayWindow(report, opts) {
  const frames = report.frames;
  const openingFlip = opts.gameplayStartFlip > 0 ? opts.gameplayStartFlip - 1 : frames[0].emuFlipId;
  const closingFlip = Number.isFinite(opts.gameplayEndFlip) ? opts.gameplayEndFlip : frames.at(-1).emuFlipId;
  const open = frames.findIndex(frame => frame.emuFlipId === openingFlip);
  const close = frames.findIndex(frame => frame.emuFlipId === closingFlip);
  if (open < 0 || close <= open) throw new Error(`Missing native flip samples for ${openingFlip} through ${closingFlip}`);

  const summary = measureNativeRange(frames, open, close, opts);
  summary.inputEntriesApplied = report.inputEntriesApplied;
  summary.droppedSamples = report.dropped;
  if (opts.windowFlips) {
    // The full range has already been checked for gaps and duplicates.
    // Share the boundary timestamp, counting its draws only in the first window.
    summary.windows = [];
    for (let start = open; start < close; start += opts.windowFlips) {
      summary.windows.push(measureNativeRange(frames, start, Math.min(start + opts.windowFlips, close), opts));
    }
  }
  return summary;
}

function measureNativeRange(frames, open, close, opts) {
  const openingFlip = frames[open].emuFlipId;
  const closingFlip = frames[close].emuFlipId;
  const intervals = [];
  for (let index = open + 1; index <= close; index++) {
    const previous = frames[index - 1];
    const current = frames[index];
    const elapsed = (current.monotonicUs - previous.monotonicUs) / 1000;
    if (current.emuFlipId !== previous.emuFlipId + 1 || !Number.isFinite(elapsed) || elapsed <= 0) {
      throw new Error(`Invalid native flip interval ending at ${current.emuFlipId}`);
    }
    intervals.push(elapsed);
  }
  const flips = closingFlip - openingFlip;
  const elapsedMs = (frames[close].monotonicUs - frames[open].monotonicUs) / 1000;
  // Native RSX snapshots its per-flip draw count before resetting frame
  // statistics. The opening flip supplies a timestamp only. Keep the same
  // endpoints even if the selected window includes loading or a movie.
  const thresholdPerFlip = Number.isFinite(opts.gameplayAnchorDpf) && opts.gameplayAnchorDpf > 0
    ? opts.gameplayAnchorDpf : 300;
  const measured = frames.slice(open + 1, close + 1);
  const observed = measured.filter(s => Number.isSafeInteger(s.drawCalls) && s.drawCalls >= 0);
  const heavy = observed.filter(s => s.drawCalls >= thresholdPerFlip);
  const drawCount = observed.length === flips ? observed.reduce((sum, s) => sum + s.drawCalls, 0) : undefined;
  return {
    host: "native", openingFlip, closingFlip, flips, elapsedMs, fps: flips * 1000 / elapsedMs,
    ...(observed.length && {
      drawCount, drawsPerFlip: drawCount === undefined ? undefined : drawCount / flips,
      firstHeavyDrawFlip: heavy[0]?.emuFlipId ?? null,
      drawActivity: { thresholdPerFlip, observedIntervals: observed.length,
        intervalsAtOrAboveThreshold: heavy.length, coverage: heavy.length / flips },
    }),
    msPerFrame: { samples: intervals.length, p50: percentile(intervals, 0.5), p95: percentile(intervals, 0.95),
      p99: percentile(intervals, 0.99), mean: elapsedMs / flips },
  };
}

// Each closing sample is also the next opening sample. Group by flip ID,
// not record count, so a missing notification never shifts every later window.
function splitReplayWindows(open, close, frames, timings, callbacks, completions, width, measure) {
  const first = open.emuFlipId, last = close.emuFlipId;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) throw new Error("Missing browser flip IDs");
  const anchors = new Map(frames.map(frame => [frame.emuFlipId, frame]));
  const windows = [];
  for (let begin = open; begin.emuFlipId < last;) {
    const id = Math.min(begin.emuFlipId + width, last);
    const end = anchors.get(id);
    if (!end) throw new Error(`Missing window counter sample at flip ${id}`);
    if (!(end.hostTimeMs > begin.hostTimeMs)) throw new Error(`Invalid window timestamps through flip ${id}`);
    windows.push({ begin, end, records: [], timings: [], callbacks: [], completions: [] });
    begin = end;
  }
  function partition(records, key) {
    for (const sample of records) {
      const id = sample.emuFlipId;
      if (!Number.isSafeInteger(id) || id < first || id > last) continue;
      const offset = id - first;
      const index = Math.floor(offset / width);
      windows[index]?.[key].push(sample);
      if (index && offset % width === 0) windows[index - 1][key].push(sample);
    }
  }
  partition(frames, "records");
  partition(timings, "timings");
  // Each callback stream has its own ID sequence and an ordered host clock.
  for (const [stream, key] of [[callbacks, "callbacks"], [completions, "completions"]]) {
    let index = 0;
    for (const sample of stream) {
      while (index + 1 < windows.length && sample.hostTimeMs > windows[index].end.hostTimeMs) ++index;
      windows[index][key].push(sample);
      if (sample.hostTimeMs === windows[index].end.hostTimeMs) windows[index + 1]?.[key].push(sample);
    }
  }
  return windows.map(w => measure(w.begin, w.end, w.records, w.timings, w.callbacks, w.completions));
}

function summarizeReportJson(data, opts) {
  if (opts.replayOptions) {
    const options = Object.fromEntries(Object.entries(data.options ?? {})
      .filter(([, value]) => ["number", "boolean", "string"].includes(typeof value) && String(value).length < 256));
    if (Array.isArray(data.options?.watchPpuDescriptorPublish) && data.options.watchPpuDescriptorPublish.length <= 4 &&
      data.options.watchPpuDescriptorPublish.every(Number.isInteger)) {
      options.watchPpuDescriptorPublish = data.options.watchPpuDescriptorPublish;
    }
    return { target: data.target, coreVariant: data.coreVariant, options,
      cpuProfileStartFlip: data.acceptance?.cpuProfileStartFlip,
      cpuProfileActualStartFlip: data.acceptance?.cpuProfileActualStartFlip,
    };
  }
  const result = data.result ?? data;
  if (opts.descriptorTimeline) return summarizeDescriptorTimeline(data, result, opts);
  if (opts.threadSnapshot) {
    const snapshot = result.events?.findLast(event => event.threads &&
      (event.type === "runtime-stall-snapshot" || event.type === "runtime-progress")) ??
      (result.stall?.threads ? result.stall : result);
    const filter = opts.search ? new RegExp(opts.search, "i") : /^(LV2|RSX|PPU|SPU) /;
    const matches = (snapshot.threads ?? "").split(/\r?\n/).filter(line => filter.test(line));
    const selected = matches.slice(0, Math.max(0, Math.min(opts.top, 8)));
    const lineLimit = Math.floor(1500 / Math.max(1, selected.length));
    const jobQueues = snapshot.jobQueues ?? snapshotJobQueues(snapshot.threads ?? "", () => undefined);
    return {
      type: "rpcs3-thread-snapshot",
      ...(jobQueues.length ? { jobQueues } : {}),
      flip: snapshot.workingSet?.flipCounter ?? snapshot.emuFlipId ?? snapshot.flip,
      matchingThreads: matches.length,
      threads: selected.map(line => line.slice(0, lineLimit)),
    };
  }
  const frames = result.frames ?? data.frames ?? (opts.windowFlips ? data.replaySamples : undefined) ?? [];
  if ((data.emulation || data.cadence) && !frames.length) {
    // A timing-only report intentionally has no draw-by-draw history.
    // Avoid inventing zero frame times or selecting "gameplay" by draw density.
    const s = data.status ?? data.lastStatus;
    return {
      type: "rpcs3-playback-cadence", ok: Boolean(data.completed && !data.failures?.length),
      telemetry: data.telemetry, diagnostic: data.diagnostic, emulation: data.emulation,
      presentationMode: s?.presentationMode, totalFrames: s?.frames, cadence: data.cadence,
      padScheduleApplied: s?.padScheduleApplied, ppuInstructions: s?.ppuInstructions,
      spuInstructions: s?.spuInstructions, runtimeSpuBlocks: s?.spuHot?.compiled,
      ppuAotDispatches: s?.ppuAotDispatches, spuAotDispatches: s?.spuAotDispatches,
      ppuDirectHleCalls: s?.ppuDirectHleCalls, ppuFirmwareHleCalls: s?.ppuFirmwareHleCalls,
      spursTasksetHleCreations: s?.spursTasksetHleCreations, spursHandlerHleEntries: s?.spursHandlerHleEntries,
    };
  }
  if (opts.stateReference) {
    const nativeReport = JSON.parse(fs.readFileSync(opts.stateReference, "utf8"));
    const probe = nativeReport.stateProbe ?? nativeReport.flips?.stateProbe;
    const expected = Object.entries(probe?.debugWords ?? {});
    if (!Number.isSafeInteger(probe?.emuFlipId) || !expected.length) throw new Error("Native reference has no state probe");
    const browserSample = Object.hasOwn(result.shutdown ?? {}, "stateProbe") ? result.shutdown.stateProbe
      : (frames.length ? frames : [result]).find(({ emuFlipId }) => emuFlipId === probe.emuFlipId);
    const browser = browserSample?.emuFlipId === probe.emuFlipId ? browserSample.debugWords ?? {} : {};
    const differences = [];
    const unavailable = [];
    for (const [address, native] of expected) {
      const observed = browser[address];
      const word = { address, native: native ?? null, browser: observed ?? null };
      if (!Number.isInteger(native) || !Number.isInteger(observed)) unavailable.push(word);
      else if (observed !== native) differences.push(word);
    }
    if (differences.length || unavailable.length) process.exitCode = 1;
    return {
      flip: probe.emuFlipId,
      compared: expected.length - unavailable.length,
      differences: differences.length,
      words: differences.slice(0, opts.top),
      unavailable: unavailable.length,
      unavailableWords: unavailable.slice(0, opts.top),
    };
  }
  if (opts.frameGaps) {
    if (!frames.length) throw new Error("--frame-gaps requires captured presentation records");
    return presentationGaps({ frames, hostSamples: data.hostSamples, processSamples: data.processSamples },
      opts.gameplayStartFlip, opts.gameplayEndFlip, opts.top);
  }
  if (opts.debugWords) {
    return frames.filter(({ emuFlipId, debugWords }) => debugWords && Object.keys(debugWords).length &&
      emuFlipId >= opts.gameplayStartFlip && emuFlipId <= opts.gameplayEndFlip)
      .slice(-opts.top).map(({ emuFlipId, debugWords }) => ({ flip: emuFlipId, words: debugWords }));
  }
  const gameplaySummary = !frames.length && typeof data.gameplayFlips === "number" ? data : undefined;
  // Desktop reports carry both an automatically selected stretch and an
  // explicit counter window. Only the latter has the requested endpoints.
  const desktopWindow = !frames.length && data.gameplayWindow?.flips > 0 &&
    data.gameplayWindow.elapsedMs > 0 ? data.gameplayWindow : undefined;
  // The runner's gameplay-summary.json is the acceptance FPS: it divides by the
  // full gameplayElapsedMs including unobserved flips. A report.json's own
  // gameplay.fps uses only observed frame intervals and reads higher; expose
  // both, labelled, instead of silently disagreeing.
  const siblingSummary = (() => {
    if (desktopWindow) return;
    try {
      const candidate = path.join(path.dirname(targetFile), "gameplay-summary.json");
      if (path.resolve(candidate) !== path.resolve(targetFile) && fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
        return typeof parsed?.fps === "number" ? parsed : undefined;
      }
    } catch { /* sibling is optional */ }
    return undefined;
  })();
  const replayMode = data.acceptance?.replayMode ?? gameplaySummary?.mode;
  const probe = replayMode === "probe";
  const checkpointDiagnostic = data.acceptance?.checkpointDiagnostic ?? gameplaySummary?.checkpointDiagnostic
    ?? (["probe", "restore", "quick"].includes(replayMode) || /\.SAVESTAT(?:\.zst)?$/i.test(data.target));
  const lastFrame = frames.at(-1) ?? result;
  const directStats = lastFrame?.directStats ?? data.webgpu?.stats;
  const flip = (frame) => frame.emuFlipId ?? frame.flipId;
  const firstJobChainHle = frames.find((frame) => frame.spursJobChainHleCreations > 0);
  const time = (frame) => frame.hostTimeMs ?? frame.elapsedMs;
  const draws = (frame) => frame.directStats?.draws ?? frame.gpu?.stats?.draws;
  if (opts.replayWindow) {
    const native = data.flips ?? data;
    if (native.schemaVersion === 2 && native.frames?.length && Number.isFinite(native.frames[0].monotonicUs)) {
      return summarizeNativeReplayWindow(native, opts);
    }
    if (opts.windowFlips && (probe || !frames.length || Number.isFinite(native.frames?.[0]?.monotonicUs))) {
      throw new Error("--window-flips requires timed native, browser or desktop frame records");
    }
    if (!frames.length && data.gameplayWindow) {
      const { start, end, flips, draws: drawCount, fps, elapsedMs, spuWgslDispatches } = data.gameplayWindow;
      if ((opts.gameplayStartFlip && opts.gameplayStartFlip !== start)
        || (Number.isFinite(opts.gameplayEndFlip) && opts.gameplayEndFlip !== end)) {
        throw new Error(`Desktop report contains only the measured window ${start} through ${end}`);
      }
      return {
        host: data.host, openingFlip: start - 1, closingFlip: end, flips, drawCount, fps, elapsedMs,
        drawsPerFlip: drawCount / flips, spuWgslDispatches,
        msPerFrame: data.gameplayWindow.msPerFrame, drawActivity: data.gameplayWindow.drawActivity,
        ppuInstructions: data.ppuInstructionsTotal, spuInstructions: data.spuInstructionsTotal,
        droppedPackets: data.droppedPackets ?? data.webgpu?.stats?.droppedPackets ?? data.shutdown?.workingSet?.droppedPackets,
        stoppedCleanly: data.shutdown?.stoppedCleanly,
      };
    }
    const first = frames.find((frame) => flip(frame) > 0);
    const open = frames.findLast((frame) => flip(frame) < opts.gameplayStartFlip) ?? first;
    const close = frames.findLast((frame) => flip(frame) <= opts.gameplayEndFlip);
    if (!open || !close || flip(close) <= flip(open)) throw new Error("No captured frames in the requested interval");
    if (opts.gameplayStartFlip > 0 && flip(open) !== opts.gameplayStartFlip - 1) {
      throw new Error(`Missing opening counter sample at flip ${opts.gameplayStartFlip - 1}`);
    }
    if (Number.isFinite(opts.gameplayEndFlip) && flip(close) !== opts.gameplayEndFlip) {
      throw new Error(`Missing closing counter sample at flip ${opts.gameplayEndFlip}`);
    }
    const timings = result.flipTimings ?? data.flipTimings ?? [];
    const callbacks = result.chromeFrames ?? data.chromeFrames ?? [];
    const completions = result.gpuCompletions ?? data.gpuCompletions ?? [];
    function measure(begin, end, records, engineTimings, notifications, fences) {
      const flips = flip(end) - flip(begin);
      const seconds = (time(end) - time(begin)) / 1000;
      const counterDelta = (read) => {
        const before = read(begin);
        const after = read(end);
        return Number.isFinite(before) && Number.isFinite(after) && after >= before ? after - before : undefined;
      };
      const drawCount = counterDelta(draws);
      const ppuAotDispatches = counterDelta(frame => frame.ppuAotDispatches ?? frame.ppuAotTable?.dispatches);
      const spuAotDispatches = counterDelta(frame => frame.spuAotTable?.dispatches);
      const selector = end.spuAotTable?.spursSelector;
      const spursSelector = selector?.mode && selector.mode === begin.spuAotTable?.spursSelector?.mode
        ? { mode: selector.mode, ...Object.fromEntries(
            ["calls", "verified", "mismatches", "retries", "fallbacks", "guestStores", "continuations", "proposals"]
              .map(key => [key, counterDelta(frame => frame.spuAotTable.spursSelector[key])])) }
        : undefined;
      const perFlip = count => count === undefined ? undefined : Math.round(count / flips);
      const perSecond = count => !probe && seconds > 0 && count !== undefined ? Math.round(count / seconds) : undefined;
      return {
        openingFlip: flip(begin), closingFlip: flip(end), flips, drawCount,
        drawsPerFlip: drawCount === undefined ? undefined : drawCount / flips,
        ringUploadBytes: counterDelta(frame => frame.directStats?.ringUploadBytes),
        streamUploadBytes: counterDelta(frame => frame.directStats?.streamUploadBytes),
        streamReuseHits: counterDelta(frame => frame.directStats?.streamReuseHits),
        indexUploadBytes: counterDelta(frame => frame.directStats?.indexUploadBytes),
        ppuAotDispatches, ppuAotDispatchesPerFlip: perFlip(ppuAotDispatches),
        ppuAotDispatchesPerSecond: perSecond(ppuAotDispatches),
        ppuHleHooks: counterDelta(frame => frame.ppuHleHooks),
        ppuDirectHleCalls: counterDelta(frame => frame.ppuDirectHleCalls),
        ppuFirmwareHleCalls: counterDelta(frame => frame.ppuFirmwareHleCalls),
        ppuUnregisteredHleCalls: counterDelta(frame => frame.ppuUnregisteredHleCalls),
        spuAotDispatches, spuAotDispatchesPerFlip: perFlip(spuAotDispatches),
        spursSelector,
        spuAotDispatchesPerSecond: perSecond(spuAotDispatches),
        ...mlaaWindow(begin, end),
        ...(!probe && replayTiming(begin, end, records, engineTimings, notifications, fences)),
        spuWgslDispatches: counterDelta(frame => frame.spuAotTable?.wgslDispatches),
        spuWgslRegions: counterDelta(frame => frame.spuAotTable?.wgslRegions),
        spuWgslInstructions: counterDelta(frame => frame.spuAotTable?.wgslInstructions),
        fps: !probe && seconds > 0 ? flips / seconds : null,
      };
    }
    const windows = opts.windowFlips && splitReplayWindows(open, close, frames, timings, callbacks, completions, opts.windowFlips, measure);
    const summaryPath = path.join(path.dirname(targetFile), "gameplay-summary.json");
    const summary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, "utf8")) : {};
    const start = Date.parse(summary.runId?.replace(/^gameplay-(.*T)(\d+)-(\d+)-(\d+)-(\d+)Z$/, "$1$2:$3:$4.$5Z"));
    return {
      mode: replayMode ?? (checkpointDiagnostic ? "restore" : "full"), checkpointDiagnostic,
      firstFlip: flip(first), firstFlipMs: Math.round(first.hostTimeMs - start),
      startup: data.acceptance?.startup,
      compilation: data.browserConsole?.filter((line) => /(?:PPU|SPU) AOT bundle: .*\bms\b/.test(line))
        .slice(0, 6).map((line) => line.slice(0, 160)),
      wgslCatalog: data.browserConsole?.filter((line) => /SPU AOT bundle: (?:(?:kept|registered) \d+ .*WGSL kernels|installed \d+ WGSL chain runners)/.test(line))
        .slice(0, 4).map((line) => line.slice(0, 180)),
      wasmRegionSelection: data.browserConsole?.find((line) => /SPU AOT bundle: selected \d+ of \d+ Wasm regions/.test(line)),
      ...measure(open, close, frames, timings, callbacks, completions), windows,
      sampleReadyMs: Math.round(close.hostTimeMs - start), wallMs: summary.wallMs,
      ppuInstructions: close.ppuInstructions, spuInstructions: close.spuInstructions,
      droppedPackets: close.droppedPackets, stoppedCleanly: result.shutdown?.stoppedCleanly,
    };
  }
  const samples = frames.map((frame, index) => {
    const previous = frames[index - 1];
    const delta = previous ? flip(frame) - flip(previous) : 1;
    const currentDraws = draws(frame);
    const previousDraws = previous ? draws(previous) : 0;
    const dpf = delta > 0 && currentDraws !== undefined && previousDraws !== undefined
      ? (currentDraws - previousDraws) / delta
      : frame.drawPacketCount ?? 0;
    return { frame, dpf };
  });
  let maxDpf = 0;
  for (const { dpf } of samples) maxDpf = Math.max(maxDpf, dpf);
  const threshold = opts.gameplayAnchorDpf || Math.max(100, Math.floor(maxDpf * 0.25));
  const anchor = samples.findIndex(({ frame, dpf }) => flip(frame) >= opts.gameplayStartFlip && flip(frame) <= opts.gameplayEndFlip && dpf >= threshold);
  const stretch = anchor < 0 ? [] : frames.slice(anchor).filter(frame => flip(frame) <= opts.gameplayEndFlip);
  const beforeGameplay = frames[Math.max(0, anchor - 1)];
  const lastGameplay = stretch.at(-1);
  const gameplayFlips = desktopWindow?.flips ?? gameplaySummary?.gameplayFlips ?? (lastGameplay ? flip(lastGameplay) - flip(beforeGameplay) : 0);
  const gameplayMs = desktopWindow?.elapsedMs ?? gameplaySummary?.gameplayElapsedMs ?? (lastGameplay ? time(lastGameplay) - time(beforeGameplay) : 0);
  const beforeGameplayDraws = beforeGameplay && draws(beforeGameplay);
  const lastGameplayDraws = lastGameplay && draws(lastGameplay);
  const gameplayDraws = desktopWindow?.draws ?? (Number.isFinite(beforeGameplayDraws) && Number.isFinite(lastGameplayDraws)
    ? lastGameplayDraws - beforeGameplayDraws : undefined);
  const gameplayDirectCounter = name => {
    const before = beforeGameplay?.directStats?.[name];
    const after = lastGameplay?.directStats?.[name];
    return Number.isFinite(before) && Number.isFinite(after) ? after - before : undefined;
  };
  const gameplayRingUploadBytes = gameplayDirectCounter("ringUploadBytes");
  const gameplayStreamUploadBytes = gameplayDirectCounter("streamUploadBytes");
  const gameplayIndexUploadBytes = gameplayDirectCounter("indexUploadBytes");
  const gameplayUniformUploadBytes = [gameplayRingUploadBytes, gameplayStreamUploadBytes, gameplayIndexUploadBytes].every(Number.isFinite)
    ? gameplayRingUploadBytes - gameplayStreamUploadBytes - gameplayIndexUploadBytes : undefined;
  const ppuBefore = beforeGameplay?.ppuAotDispatches ?? beforeGameplay?.ppuAotTable?.dispatches;
  const ppuAfter = lastGameplay?.ppuAotDispatches ?? lastGameplay?.ppuAotTable?.dispatches;
  const hleBefore = beforeGameplay?.ppuDirectHleCalls;
  const hleAfter = lastGameplay?.ppuDirectHleCalls;
  const gameplayPpuDirectHleCalls = Number.isFinite(hleBefore) && Number.isFinite(hleAfter) && hleAfter >= hleBefore
    ? hleAfter - hleBefore : undefined;
  const spuBefore = beforeGameplay?.spuAotTable?.dispatches;
  const spuAfter = lastGameplay?.spuAotTable?.dispatches;
  const gameplayPpuAotDispatches = Number.isFinite(ppuBefore) && Number.isFinite(ppuAfter) && ppuAfter >= ppuBefore
    ? ppuAfter - ppuBefore : undefined;
  const gameplaySpuAotDispatches = Number.isFinite(spuBefore) && Number.isFinite(spuAfter) && spuAfter >= spuBefore
    ? spuAfter - spuBefore : undefined;
  const meanMs = desktopWindow ? gameplayMs / gameplayFlips : data.gameplay?.meanMsPerFrame ?? gameplaySummary?.msPerFrame?.mean
    ?? (gameplayFlips > 0 && gameplayMs > 0 ? gameplayMs / gameplayFlips : 0);
  const rsxPhases = new Map();
  let timedFlips = 0;
  let previousTiming;
  let openingTime;
  let closingTime;
  let completeTiming = !result.timingDrops;
  const longestSemaphoreByAddress = new Map();
  const timedIntervals = [];
  const vblanksBetweenFlips = {};
  const filterIntervals = opts.minFlipMs !== undefined || opts.maxFlipMs !== undefined;
  for (const timing of result.flipTimings ?? []) {
    if (!lastGameplay || timing.emuFlipId < flip(beforeGameplay) || timing.emuFlipId > flip(lastGameplay)) continue;
    if (!Number.isFinite(timing.hostTimeMs) || (previousTiming &&
      (timing.emuFlipId !== previousTiming.emuFlipId + 1 || timing.hostTimeMs <= previousTiming.hostTimeMs))) {
      completeTiming = false;
    }
    const adjacent = previousTiming?.emuFlipId === timing.emuFlipId - 1;
    const durationMs = adjacent ? timing.hostTimeMs - previousTiming.hostTimeMs : NaN;
    const selected = durationMs > (opts.minFlipMs ?? 0) && durationMs <= (opts.maxFlipMs ?? Infinity);
    if (selected) {
      timedIntervals.push({ flip: timing.emuFlipId, durationMs,
        stall: timing.longestSemaphore, totalWaitUs: timing.phasesUs?.semaphoreWait });
    }
    if (adjacent && (!filterIntervals || selected) &&
        Number.isSafeInteger(previousTiming.vblankCount) && Number.isSafeInteger(timing.vblankCount) &&
        timing.vblankCount >= previousTiming.vblankCount) {
      const count = timing.vblankCount - previousTiming.vblankCount;
      vblanksBetweenFlips[count] = (vblanksBetweenFlips[count] ?? 0) + 1;
    }
    previousTiming = timing;
    if (timing.emuFlipId === flip(beforeGameplay)) {
      openingTime = timing.hostTimeMs;
      continue;
    }
    if (timing.emuFlipId === flip(lastGameplay)) closingTime = timing.hostTimeMs;
    if (!timing.phasesUs || (filterIntervals && !selected)) continue;
    timedFlips++;
    const stall = timing.longestSemaphore;
    if (Number.isInteger(stall?.address) && stall.durationUs > 0) {
      const stats = longestSemaphoreByAddress.get(stall.address) ?? { address: stall.address, flips: 0, durationUs: 0 };
      stats.flips++;
      stats.durationUs += stall.durationUs;
      if (stall.durationUs > (stats.maxUs ?? 0)) {
        stats.maxUs = stall.durationUs;
        stats.maxFlip = timing.emuFlipId;
      }
      longestSemaphoreByAddress.set(stall.address, stats);
    }
    for (const [phase, duration] of Object.entries(timing.phasesUs)) {
      rsxPhases.set(phase, (rsxPhases.get(phase) ?? 0) + duration);
    }
  }
  const measuredMs = completeTiming && Number.isFinite(openingTime) && closingTime > openingTime
    ? closingTime - openingTime : undefined;
  timedIntervals.sort((a, b) => b.durationMs - a.durationMs);
  const intervalPercentile = fraction =>
    Math.round(timedIntervals[timedIntervals.length - Math.ceil(timedIntervals.length * fraction)].durationMs * 100) / 100;
  const ok = data.acceptance?.completed ?? result.ok ?? (data.completed === true && !data.failures?.length);
  const progress = result.events?.findLast(event => event.type === "runtime-progress") ?? result.lastProgress;
  const wgslEligibility = (data.browserConsole ?? []).find(line =>
    typeof line === "string" && line.includes("SPU AOT bundle: kept "))?.match(
    /kept (\d+) of (\d+) WGSL kernels with at least (\d+) instructions/);
  return {
    type: "rpcs3-report",
    replayMode, checkpointDiagnostic,
    failure: ok ? undefined : (data.summary?.renderError ?? result.detail ?? data.failures?.[0]?.message)?.split("; events=", 1)[0]?.slice(0, 320),
    ok: Boolean(ok),
    ...(data.traceWindow ? { traceWindow: data.traceWindow } : {}),
    ...(result.flipTimings ? { recordedFlipTimings: result.flipTimings.length } : {}),
    totalFrames: data.framesCaptured ?? frames.length,
    ...(data.emulation || data.cadence ? { emulation: data.emulation, cadence: data.cadence, telemetry: data.telemetry,
      presentationMode: (data.status ?? data.lastStatus)?.presentationMode } : {}),
    padScheduleApplied: lastFrame.padScheduleApplied,
    spursSelector: lastFrame.spuAotTable?.spursSelector ?? data.spursSelector,
    ...(!ok && progress ? { lastProgress: {
      bootResult: progress.bootResult,
      emuFlipId: progress.workingSet?.flipCounter ?? progress.flipCounter,
      ppuAotDispatches: progress.ppuAotDispatches,
      spuAotDispatches: progress.spuAotTable?.dispatches ?? progress.spuAotDispatches,
      ppuLastPc: progress.ppuLastPc,
      ppuLastFunction: progress.ppuLastFunction,
      spuLastPcs: progress.spuLastPcs,
      rsx: progress.threads?.match(/^RSX [^\r\n]*/m)?.[0],
      scheduler: progress.threads?.match(/^LV2 [^\r\n]*/m)?.[0],
    } } : {}),
    ...(result.spuDispatchProfile ? { spuDispatchProfile: result.spuDispatchProfile } : {}),
    gameplayStretchFrames: desktopWindow?.flips ?? data.gameplay?.stretchFrames ?? gameplaySummary?.stretchFrames ?? stretch.length,
    ...(desktopWindow ? { gameplayWindow: desktopWindow, fpsSource: "gameplayWindow (desktop counter endpoints)",
      introStartFlip: data.introStartFlip, introSetupFlip: data.introSetupFlip, earlyDelivery: data.earlyDelivery,
      introReplayMatch: data.introReplayMatch,
      strictAotVerified: data.strictAotVerified, replayInputVerified: data.replayInputVerified } : {}),
    gameplayFlips,
    gameplayDraws,
    gameplayRingUploadBytes,
    gameplayStreamUploadBytes,
    gameplayIndexUploadBytes,
    gameplayUniformUploadBytes,
    gameplayStreamReuseHits: gameplayDirectCounter("streamReuseHits"),
    gameplayPpuAotDispatches,
    gameplayPpuDirectHleCalls,
    gameplaySpuAotDispatches,
    ...(timedFlips ? {
      rsxTiming: { mode: typeof data.options?.frameTiming === "string" ? data.options.frameTiming : "detailed",
        timedFlips, expectedFlips: gameplayFlips, dropped: result.timingDrops,
        ...(filterIntervals ? { minFlipMs: opts.minFlipMs, maxFlipMs: opts.maxFlipMs } : {}),
        ...(timedIntervals.length ? {
          intervalCount: timedIntervals.length,
          intervalMs: { p50: intervalPercentile(0.5), p95: intervalPercentile(0.95), p99: intervalPercentile(0.99) },
          slowestFlips: timedIntervals.slice(0, 5)
          .map(({ flip, durationMs, stall, totalWaitUs }) => ({ flip, durationMs: Math.round(durationMs * 100) / 100,
            ...(Number.isFinite(totalWaitUs) ? { totalSemaphoreMs: Math.round(totalWaitUs / 10) / 100 } : {}),
            ...(Number.isInteger(stall?.address) && stall.durationUs > 0 ? {
              semaphore: `0x${stall.address.toString(16)}`, waitMs: Math.round(stall.durationUs / 10) / 100,
            } : {}),
          })) } : {}),
        ...(Object.keys(vblanksBetweenFlips).length ? { vblanksBetweenFlips } : {}),
        ...(longestSemaphoreByAddress.size ? { longestSemaphores: [...longestSemaphoreByAddress.values()]
          .sort((a, b) => b.durationUs - a.durationUs).slice(0, 3)
          .map(({ address, flips, durationUs, maxUs, maxFlip }) => ({
            address: `0x${address.toString(16)}`, flips, durationUs: Math.round(durationUs), maxUs: Math.round(maxUs), maxFlip,
          })) } : {}),
        ...(!probe && !filterIntervals && measuredMs !== undefined ? { flipFps: Number((1000 * gameplayFlips / measuredMs).toFixed(2)) } : {}),
        meanUs: Object.fromEntries([...rsxPhases].map(([phase, duration]) => [phase, Math.round(duration / timedFlips)])) },
    } : {}),
    dpfMax: data.gameplay?.dpfMax ?? gameplaySummary?.dpfMax ?? maxDpf,
    gameplayFps: probe ? null : desktopWindow ? gameplayFlips * 1000 / gameplayMs : siblingSummary?.fps ?? data.gameplay?.fps ?? gameplaySummary?.fps ??
      (data.cadence ? null : meanMs > 0 ? Number((1000 / meanMs).toFixed(2)) : 0),
    ...(siblingSummary ? { fpsSource: "gameplay-summary.json (full elapsed, includes unobserved flips)",
      reportGameplayFps: data.gameplay?.fps ?? (meanMs > 0 ? Number((1000 / meanMs).toFixed(2)) : undefined), summaryGameplayFlips: siblingSummary.gameplayFlips,
      summaryUnobservedFlips: siblingSummary.msPerFrame?.unobserved } : {}),
    meanMsPerFrame: probe ? null : Number(meanMs.toFixed(2)),
    ppuInstructions: lastFrame?.ppuInstructions ?? data.ppuInstructionsTotal ?? data.workingSet?.ppuInstructions ?? data.status?.ppuInstructions,
    sparseVmProbe: lastFrame?.sparseVmProbe ?? data.sparseVmProbe,
    spuInstructions: lastFrame?.spuInstructions ?? data.spuInstructionsTotal ?? data.workingSet?.spuInstructions ?? data.status?.spuInstructions,
    ppuDirectHleCalls: lastFrame?.ppuDirectHleCalls ?? data.ppuDirectHleCallsTotal ?? data.status?.ppuDirectHleCalls,
    ppuFirmwareHleCalls: lastFrame?.ppuFirmwareHleCalls ?? data.ppuFirmwareHleCallsTotal ?? data.status?.ppuFirmwareHleCalls,
    linkFirmwareCalls: lastFrame?.linkFirmwareCalls ?? data.linkFirmwareCalls,
    spursTasksetHleCreations: lastFrame?.spursTasksetHleCreations ?? data.spursTasksetHleCreations,
    spursHandlerHleEntries: lastFrame?.spursHandlerHleEntries ?? data.spursHandlerHleEntries,
    spursTasksetAttributeHleCreations: lastFrame?.spursTasksetAttributeHleCreations ?? data.spursTasksetAttributeHleCreations,
    spursJobChainHleCreations: lastFrame?.spursJobChainHleCreations ?? data.spursJobChainHleCreations,
    spursHleInitializations: lastFrame?.spursHleInitializations ?? data.spursHleInitializations,
    spursHleFinalizations: lastFrame?.spursHleFinalizations ?? data.spursHleFinalizations,
    spursJobChainFirstHleFlip: firstJobChainHle ? flip(firstJobChainHle) : undefined,
    spuAotOverlaysLinked: lastFrame?.spuAotTable?.overlaysLinked ?? data.spuAotOverlaysLinked,
    spuWgslDispatches: lastFrame?.spuAotTable?.wgslDispatches ?? data.spuWgslDispatches,
    spuWgslRegions: lastFrame?.spuAotTable?.wgslRegions ?? data.spuWgslRegions,
    spuWgslInstructions: lastFrame?.spuAotTable?.wgslInstructions ?? data.spuWgslInstructions,
    ...(wgslEligibility ? { spuWgslEligibility: {
      kept: Number(wgslEligibility[1]), available: Number(wgslEligibility[2]), minimumPrefix: Number(wgslEligibility[3]),
    } } : {}),
    draws: data.webgpu?.drawsTotal ?? (lastFrame && draws(lastFrame)),
    drawAttempts: directStats?.drawAttempts,
    drawsSkipped: directStats?.drawsSkipped,
    bindGroupCreates: directStats?.bindGroupCreates,
    uniformRingGrows: directStats?.uniformRingGrows,
    bindGroupHits: directStats?.bindGroupHits,
    textureBindGroupCreates: directStats?.textureBindGroupCreates,
    textureBindGroupHits: directStats?.textureBindGroupHits,
    clears: directStats?.clears,
    droppedPackets: data.droppedPackets ?? data.summary?.droppedPackets ?? data.webgpu?.stats?.droppedPackets ?? data.shutdown?.workingSet?.droppedPackets,
    stoppedCleanly: result.shutdown?.stoppedCleanly ?? data.summary?.shutdown?.stoppedCleanly,
    recomp: data.recomp ?? lastFrame?.spuLlvm?.recomp ?? data.spuLlvm?.recomp ?? null,
    ppuJit: lastFrame?.ppuJitReport ?? data.ppuJit ?? null,
    spuHot: lastFrame?.spuHotReport ?? data.spuHot ?? null,
    spuMissCount: lastFrame?.spuMissCount ?? data.spuMissCount ?? undefined,
    spuFallbackReport: lastFrame?.spuFallbackReport ?? data.spuFallbackReport ?? undefined,
    spuWgsl: lastFrame?.spuLlvm?.spuWgsl ?? data.spuWgsl ?? null,
    workerErrors: (result.workerErrors ?? []).slice(0, 5),
    logTail: (data.logTail ?? []).slice(-10),
  };
}

function samplesInFlipIntervals(profile, intervals) {
  const selected = [];
  let time = profile.startTime;
  let interval = 0;
  for (const [index, id] of profile.samples.entries()) {
    time += profile.timeDeltas?.[index] ?? 0;
    while (interval < intervals.length && time > intervals[interval][1]) interval++;
    if (interval === intervals.length) break;
    if (time > intervals[interval][0]) selected.push(id);
  }
  return selected;
}

function analyzeCpuProfile(profile, label, opts, targetInfo) {
  const byId = new Map((profile.nodes || []).map((n) => [n.id, n]));
  const { startTimeUs, endTimeUs } = opts;
  const samples = opts.flipIntervals ? samplesInFlipIntervals(profile, opts.flipIntervals)
    : windowed(profile, opts.windowSec, opts.trailingSec, startTimeUs, endTimeUs);
  const catCounts = { hle: 0, spu: 0, ppu: 0, rsx: 0, compiler: 0, spin_wait: 0, other: 0 };
  let activeTotal = 0;

  for (const id of samples) {
    const node = byId.get(id);
    if (!node) continue;
    const fn = node.callFrame?.functionName || "(anonymous)";
    const url = node.callFrame?.url || "";
    if (fn === "(idle)" || fn === "(program)" || fn === "emscripten_futex_wait" || fn === "_do_futex_wait") continue;
    const cat = categorizeFunction(fn, url);
    catCounts[cat] = (catCounts[cat] || 0) + 1;
    if (cat !== "spin_wait") activeTotal++;
  }

  let rows = selfTime(profile, opts.combineWorkers ? Infinity : 500, {
    excludeSpinWaits: opts.category !== "spin_wait",
    sampleIds: samples,
  });

  if (opts.category === "spin_wait") {
    rows = rows.filter(row => isSpinWaitFunction(row.name));
  } else if (opts.category && CATEGORY_PATTERNS[opts.category]) {
    const re = CATEGORY_PATTERNS[opts.category];
    rows = rows.filter((r) => re.test(r.name) || (opts.category === "rsx" && r.where?.includes("webgpu")));
  }
  if (opts.search) {
    const re = new RegExp(opts.search, "i");
    rows = rows.filter((r) => re.test(r.name) || re.test(r.where || ""));
  }

  const topRows = (opts.combineWorkers ? rows : rows.slice(0, opts.top)).map((r) => ({
    name: r.name,
    category: categorizeFunction(r.name, r.where),
    samples: r.samples,
    pct: Number(r.percent.toFixed(2)),
  }));

  const result = {
    label,
    role: classifyWorkerProfile(profile, targetInfo),
    window: opts.profileWindow,
    totalSamples: samples.length,
    activeWorkSamples: activeTotal,
    categoryBreakdown: catCounts,
    topFunctions: topRows,
  };

  if (opts.callers) {
    result.callers = callersOf(profile, opts.callers, opts.spuCatalog ? Infinity : opts.top, {
      depth: opts.depth,
      samples,
      includeSample: Boolean(opts.spuCatalog),
      // Match the denominator used for program shares. A worker sleeping
      // in the SPURS system service does not charge CPU time to its caller.
      activity: opts.category === "spin_wait" ? "spin_wait" : opts.spuCatalog ? "active" : undefined,
    });
  }
  return result;
}

function attributeSpuCallers(summaries, opts) {
  const catalog = JSON.parse(fs.readFileSync(opts.spuCatalog, "utf8"));
  const sources = new Map(catalog.map(({ symbol, source }) => [symbol, source]));
  const samplesByProgram = new Map();
  const samplesBySource = new Map();
  let samples = 0;
  let programSamples = 0;
  let directProgramSamples = 0;
  let workerSamples = 0;
  let activeWorkerSamples = 0;
  let attributedSamples = 0;
  for (const summary of summaries) {
    if (summary.role !== "SPU") continue;
    workerSamples += summary.totalSamples;
    activeWorkerSamples += summary.activeWorkSamples;
    for (const { caller, samples: count } of summary.callers) {
      samples += count;
      const match = caller.match(/__spu-0x[\da-f]+-[\da-z]+/i);
      if (!match) continue;
      const symbol = match[0];
      const boundary = caller.indexOf(" <- ");
      if (boundary === -1 || match.index < boundary) directProgramSamples += count;
      programSamples += count;
      samplesByProgram.set(symbol, (samplesByProgram.get(symbol) ?? 0) + count);
      const source = sources.get(symbol);
      if (!source) continue;
      attributedSamples += count;
      samplesBySource.set(source, (samplesBySource.get(source) ?? 0) + count);
    }
  }
  const top = (entries) => [...entries].sort((a, b) => b[1] - a[1]).slice(0, opts.top);
  const unidentifiedPrograms = [...samplesByProgram].filter(([symbol]) => !sources.get(symbol));
  return { target: String(opts.callers), window: opts.profileWindow, samples, programSamples, attributedSamples,
    directProgramSamples, helperProgramSamples: programSamples - directProgramSamples, workerSamples, activeWorkerSamples,
    programs: top(samplesByProgram).map(([symbol, samples]) => ({ symbol, samples, source: sources.get(symbol) ?? null })),
    unidentifiedPrograms: top(unidentifiedPrograms).map(([symbol, samples]) => ({ symbol, samples })),
    sources: top(samplesBySource).map(([source, samples]) => ({ source, samples })),
  };
}

function combineWorkerProfiles(summaries, opts) {
  const byRole = new Map();
  for (const { role, activeWorkSamples, categoryBreakdown, topFunctions } of summaries) {
    const includedSamples = activeWorkSamples + (opts.category === "spin_wait" ? categoryBreakdown.spin_wait : 0);
    if (!includedSamples) continue;
    if (!byRole.has(role)) byRole.set(role, { workers: 0, activeWorkSamples: 0, includedSamples: 0, functions: new Map() });
    const group = byRole.get(role);
    group.workers++;
    group.activeWorkSamples += activeWorkSamples;
    group.includedSamples += includedSamples;
    for (const { name, category, samples } of topFunctions) {
      const key = JSON.stringify([name, category]);
      const entry = group.functions.get(key) ?? { name, category, samples: 0 };
      entry.samples += samples;
      group.functions.set(key, entry);
    }
  }
  return Array.from(byRole, ([role, { workers, activeWorkSamples, includedSamples, functions }]) => ({
    role,
    workers,
    activeWorkSamples,
    ...(opts.profileWindow ? {
      window: opts.profileWindow,
      activeSamplesPerFlip: Number((activeWorkSamples / opts.profileWindow.flips).toFixed(2)),
    } : {}),
    topFunctions: [...functions.values()].sort((a, b) => b.samples - a.samples).slice(0, opts.top)
      .map(row => ({ ...row, pct: Number((100 * row.samples / includedSamples).toFixed(2)) })),
  })).sort((a, b) => b.activeWorkSamples - a.activeWorkSamples);
}

function analyzeTraceJson(data, opts) {
  const events = Array.isArray(data) ? data : (data.traceEvents || []);
  const durByName = new Map();
  const re = opts.search ? new RegExp(opts.search, "i") : null;
  for (const ev of events) {
    if (!ev || !ev.name) continue;
    if (re && !re.test(ev.name) && !re.test(ev.cat || "")) continue;
    const dur = Number(ev.dur || 0);
    const prev = durByName.get(ev.name) || { name: ev.name, cat: ev.cat || "", count: 0, totalUs: 0 };
    prev.count += 1;
    prev.totalUs += dur;
    durByName.set(ev.name, prev);
  }
  const ranked = [...durByName.values()]
    .sort((a, b) => (b.totalUs - a.totalUs) || (b.count - a.count))
    .slice(0, opts.top)
    .map((e) => ({ name: e.name, cat: e.cat, count: e.count, totalMs: Number((e.totalUs / 1000).toFixed(2)) }));
  return {
    type: "chrome-trace",
    totalEvents: events.length,
    topEvents: ranked,
  };
}

function summarizeLinkReport(report, opts) {
  const search = opts.search && new RegExp(opts.search, "i");
  if (opts.spuPolicies) {
    const comparison = JSON.parse(fs.readFileSync(opts.spuPolicies, "utf8"));
    return summarizeSpuPolicies(report.modules, comparison);
  }
  if (opts.observedImports) {
    if (opts.importer || opts.linkPolicy) throw new Error("Observed import calls are process-wide, use --search to filter");
    const summary = JSON.parse(fs.readFileSync(opts.observedImports, "utf8"));
    return rankImportCalls(report.modules, summary.spuDispatchProfile?.importProfile, { search, top: opts.top });
  }
  const counts = { hle: 0, "hle-with-firmware-resources": 0, "guest-aot": 0, "runtime-binding": 0, unresolved: 0 };
  const coverage = {};
  const dependencies = {};
  let incompleteImplementations = 0;
  if (opts.linkPolicy && !Object.hasOwn(counts, opts.linkPolicy)) {
    throw new Error(`Unknown AOT link policy: ${opts.linkPolicy}`);
  }
  const remaining = new Map();
  const seen = new Set();
  const matches = [];
  for (const executable of report.modules) {
    const importer = `${executable.kind}/${executable.file}`;
    if (opts.importer && !opts.importer.test(importer)) continue;
    for (const { module, fnid, name, policy, providers, stubPc } of executable.imports) {
      const address = Number.isInteger(stubPc) ? `0x${stubPc.toString(16).padStart(8, "0")}` : undefined;
      if (search && !search.test(`${module} ${fnid} ${name ?? ""}`) && !(address && search.test(address))) continue;
      if (opts.linkPolicy && opts.linkPolicy !== policy) continue;
      const key = `${module}\t${fnid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!Object.hasOwn(counts, policy)) throw new Error(`Unknown AOT link policy for ${module}:${fnid}: ${policy}`);
      counts[policy]++;
      const audit = firmwareOperation({ module, fnid, name, policy, providers });
      coverage[audit.coverage] = (coverage[audit.coverage] ?? 0) + 1;
      if (audit.dependency) dependencies[audit.dependency] = (dependencies[audit.dependency] ?? 0) + 1;
      if (audit.incompleteImplementation) incompleteImplementations++;
      if ((search || opts.importer || opts.linkPolicy) && matches.length < opts.top) {
        matches.push({ module, fnid, name, policy, importer, ...(address && { stubPc: address }), audit, ...(providers?.length ? { providers } : {}) });
      }
      if (policy !== "hle" && policy !== "hle-with-firmware-resources") {
        const entry = remaining.get(module) ?? { module, guestAot: 0, runtimeBinding: 0, unresolved: 0 };
        if (policy === "guest-aot") entry.guestAot++;
        if (policy === "runtime-binding") entry.runtimeBinding++;
        if (policy === "unresolved") entry.unresolved++;
        remaining.set(module, entry);
      }
    }
  }
  const total = ({ guestAot, runtimeBinding, unresolved }) => guestAot + runtimeBinding + unresolved;
  return {
    type: "rpcs3-aot-link-report",
    coverage, dependencies, incompleteImplementations,
    distinctSymbols: seen.size,
    counts,
    ...(search || opts.importer || opts.linkPolicy ? { matches } : {}),
    remainingByModule: [...remaining.values()]
      .sort((left, right) => total(right) - total(left) || left.module.localeCompare(right.module))
      .slice(0, opts.top),
  };
}

function intervalUnionUs(intervals) {
  let total = 0;
  let coveredThrough = 0;
  for (const [begin, end] of intervals.sort(([left], [right]) => left - right)) {
    total += Math.max(0, end - Math.max(begin, coveredThrough));
    coveredThrough = Math.max(coveredThrough, end);
  }
  return total;
}

// The capture ranks waits by duration. Select the union in time order,
// clipping to the enclosing guest frame before converting to a host clock.
function clippedWaitIntervals(waits, startUs, endUs) {
  const intervals = [];
  let through = startUs;
  for (const stall of waits.sort((a, b) => a.startedUs - b.startedUs)) {
    if (![stall.startedUs, startUs, endUs].every(Number.isFinite)) {
      throw new Error("Semaphore spans require a capture with both wait and flip timestamps");
    }
    const left = Math.max(through, stall.startedUs);
    const right = Math.min(endUs, stall.startedUs + stall.durationUs);
    if (left >= right) continue;
    intervals.push([left, right]);
    through = right;
  }
  return intervals;
}

function summarizeReservationWaits(result, log, opts) {
  const events = [];
  const pattern = /reservation wait: event=(\d+) direction=(get|put) kind=(same-line|aliased-line|unknown) pc=(0x\w+) lr=(0x\w+) ea=(0x\w+) owner_pc=(0x\w+) owner_line=(0x\w+) start_us=(\d+) wait_us=(\d+) completed_flip=(\d+)/g;
  for (const [, event, direction, kind, pc, lr, ea, ownerPc, ownerLine, start, duration, completedFlip] of log.matchAll(pattern)) {
    events.push({ event: +event, direction, kind, pc, lr, ea, ownerPc, ownerLine, startUs: +start, waitUs: +duration, completedFlip: +completedFlip });
  }
  if (!(result.flipTimings?.length > 1)) throw new Error("Reservation waits require the same replay's RSX flip timings");
  const windows = [];
  for (let index = 1; index < result.flipTimings.length; index++) {
    const timing = result.flipTimings[index];
    const previous = result.flipTimings[index - 1];
    const durationMs = timing.hostTimeMs - previous.hostTimeMs;
    if (timing.emuFlipId !== previous.emuFlipId + 1 || timing.emuFlipId < opts.gameplayStartFlip ||
        timing.emuFlipId > opts.gameplayEndFlip || !(durationMs > (opts.minFlipMs ?? 0)) ||
        durationMs > (opts.maxFlipMs ?? Infinity)) continue;
    if (opts.semaphoreAddress === undefined) {
      windows.push([previous.monotonicUs, timing.monotonicUs]);
      continue;
    }
    const waits = semaphoreStalls(timing).filter(stall => stall.address === opts.semaphoreAddress);
    windows.push(...clippedWaitIntervals(waits, previous.monotonicUs, timing.monotonicUs));
  }
  if (!windows.length || windows.some(([begin, end]) => !Number.isFinite(begin) || !(end > begin))) {
    throw new Error("No matching RSX intervals with monotonic timestamps");
  }
  const byOwner = new Map();
  const byRequester = new Map();
  let selected = 0;
  for (const event of events) {
    const intersections = [];
    for (const [begin, end] of windows) {
      const start = Math.max(begin, event.startUs);
      const stop = Math.min(end, event.startUs + event.waitUs);
      if (stop > start) intersections.push([start, stop]);
    }
    const overlapUs = intersections.reduce((total, [begin, end]) => total + end - begin, 0);
    if (!overlapUs) continue;
    selected++;
    const owner = byOwner.get(event.kind) ?? { count: 0, overlapUs: 0, intersections: [] };
    owner.count++;
    owner.overlapUs += overlapUs;
    owner.intersections.push(...intersections);
    byOwner.set(event.kind, owner);
    const key = `${event.direction} ${event.pc}`;
    const requester = byRequester.get(key) ?? { direction: event.direction, pc: event.pc, count: 0, overlapUs: 0, longest: event };
    requester.count++;
    requester.overlapUs += overlapUs;
    if (event.waitUs > requester.longest.waitUs) requester.longest = event;
    byRequester.set(key, requester);
  }
  const ownerSummary = Object.fromEntries([...byOwner].map(([kind, { count, overlapUs, intersections }]) =>
    [kind, { count, overlapUs, wallOverlapUs: intervalUnionUs(intersections) }]));
  return { events: events.length, selected, timingDrops: result.timingDrops ?? 0,
    truncated: log.includes("reservation wait trace reached its 4096-event limit"),
    windows: windows.length, wallOverlapUs: intervalUnionUs([...byOwner.values()].flatMap(owner => owner.intersections)),
    byOwner: ownerSummary, top: [...byRequester.values()].sort((a, b) => b.overlapUs - a.overlapUs).slice(0, opts.top) };
}

const opts = parseArgs(process.argv);
if (!opts.files.length) {
  console.error("Usage: node web/scripts/query-profile.mjs <file.cpuprofile|report.json|trace.json|link-report.json> [--category hle|spu|ppu|rsx] [--descriptor-timeline] [--state-reference native-flips.json] [--search regex] [--callers fn] [--top 20]");
  process.exit(1);
}

const targetFile = path.resolve(opts.files[0]);
if (opts.atomicTrace) {
  const data = fs.readFileSync(targetFile);
  if (targetFile.endsWith(".mfc") && data.byteLength % 4) throw new Error("Truncated native MFC trace");
  const events = targetFile.endsWith(".mfc")
    ? decodeMfcTrace(new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4))
    : JSON.parse(data.toString("utf8"));
  const filter = opts.search && new RegExp(opts.search, "i");
  const hits = events.filter(row => (!filter || filter.test(JSON.stringify(row))) &&
    row.flip >= opts.gameplayStartFlip && row.flip <= opts.gameplayEndFlip);
  const byPc = {};
  const wraps = [];
  let discontinuities = 0;
  for (const [i, event] of events.entries()) {
    if (i && events[i - 1].seq + 1 !== event.seq) discontinuities++;
  }
  for (const row of hits) {
    byPc[row.pc] = (byPc[row.pc] ?? 0) + 1;
    if (row.changes?.some(([, before, after]) => (Number(before) >>> 16) === 0 &&
        (Number(after) >>> 16) === 65535 && (Number(before) & 65535) === (Number(after) & 65535))) wraps.push(row);
  }
  console.log(JSON.stringify({
    total: events.length, discontinuities, matches: hits.length, byPc,
    ...(opts.mfcOrder !== undefined ? { order: mfcOrder(events, opts.mfcOrder) } : {}),
    reservationGaps: summarizeReservationGaps(events),
    ...(opts.queueProgress ? { queueProgress: summarizeQueueProgress(hits), queueDrains: summarizeQueueDrains(hits) } : {}),
    firstFlip: hits[0]?.flip, lastFlip: hits.at(-1)?.flip,
    highHalfwordWraps: wraps.length, firstWrap: wraps[0], tail: hits.slice(-opts.top),
  }, null, 2));
  process.exit(0);
}
function summarizeSpuSnapshot(ls, gprs) {
  if (ls.length !== 0x40000 || gprs.length !== 128 * 16) throw new Error("Expected a single SPU local store and register file");
  const hex = value => value.toString(16).padStart(8, "0");
  const registerIndices = values => values.split(",").map(value => {
    const index = Number(value);
    if (!value.trim() || !Number.isInteger(index) || index < 0 || index >= 128) throw new Error("Expected SPU register indices 0 to 127");
    return index;
  });
  const registers = {};
  for (const index of registerIndices(opts.registers ?? "0,1,3,4,5,6")) {
    registers["r" + index] = hex(gprs.readUInt32LE(index * 16 + 12));
  }
  const vectorRegisters = {};
  for (const index of opts.vectorRegisters ? registerIndices(opts.vectorRegisters) : []) {
    vectorRegisters["r" + index] = Array.from({ length: 4 }, (_, lane) => hex(gprs.readUInt32LE(index * 16 + lane * 4)));
  }
  const lines = {};
  if (opts.lsRange) {
    const fields = opts.lsRange.split(":");
    const [begin, end] = fields.map(Number);
    if (fields.length !== 2 || fields.some(v => !v.trim() || !Number.isInteger(Number(v)) || Number(v) % 4) ||
        begin < 0 || end > ls.length || end <= begin || end - begin > 256) {
      throw new Error("Expected an aligned --ls-range BEGIN:END of at most 256 bytes");
    }
    for (let start = begin; start < end; start += 16) {
      const words = [];
      for (let i = start; i < Math.min(start + 16, end); i += 4) words.push(hex(ls.readUInt32BE(i)));
      lines[hex(start)] = words.join(" ");
    }
  }
  let identity;
  if (opts.lsHashRanges) {
    const hash = createHash("sha1");
    for (const range of opts.lsHashRanges.split(",")) {
      const [begin, end] = range.split(":").map(Number);
      if (range.split(":").length !== 2 || !Number.isInteger(begin) || !Number.isInteger(end) ||
          begin < 0 || end <= begin || end > ls.length) throw new Error("Invalid local store hash range");
      hash.update(ls.subarray(begin, end));
    }
    identity = hash.digest("hex");
  }
  return { registers, ...(opts.vectorRegisters ? { vectorRegisters } : {}), lines, identity };
}
if (opts.spuSnapshot) {
  console.log(JSON.stringify(summarizeSpuSnapshot(fs.readFileSync(targetFile), fs.readFileSync(targetFile + ".gpr")), null, 2));
  process.exit(0);
}
if (opts.spuCall) {
  const lsSize = 0x40000;
  const gprSize = 128 * 16;
  const store = fs.readFileSync(targetFile);
  const regs = fs.readFileSync(`${targetFile}.gpr`);
  if (store.length !== lsSize * 2 || regs.length !== gprSize * 2) {
    throw new Error("Expected paired SPU local-store and register captures");
  }
  const scalar = (reg, snapshot = 0) => regs.readUInt32LE(snapshot * gprSize + reg * 16 + 12);
  if (scalar(1) !== scalar(1, 1)) throw new Error("SPU stack pointer changed across the call");
  const hex = value => `0x${value.toString(16)}`;
  const changedBytesByLane = [0, 0, 0, 0];
  const changedBitsByLane = [0, 0, 0, 0];
  const changedBytesByPage = new Map();
  const changedWords = [];
  let changedWordCount = 0;
  for (let offset = 0; offset < lsSize; offset++) {
    const changedBits = store[offset] ^ store[lsSize + offset];
    if (!changedBits) continue;
    changedBytesByLane[offset % 4]++;
    changedBitsByLane[offset % 4] |= changedBits;
    const page = offset & ~0xfff;
    changedBytesByPage.set(page, (changedBytesByPage.get(page) ?? 0) + 1);
  }
  if (opts.lsDiff) {
    for (let offset = 0; offset < lsSize; offset += 4) {
      const before = store.readUInt32BE(offset);
      const after = store.readUInt32BE(lsSize + offset);
      if (before === after) continue;
      changedWordCount++;
      if (changedWords.length < opts.top) changedWords.push({ address: hex(offset), before: hex(before), after: hex(after) });
    }
  }
  console.log(JSON.stringify({
    type: "rpcs3-spu-call",
    ...(opts.lsRange || opts.registers || opts.vectorRegisters || opts.lsHashRanges ? {
      entry: summarizeSpuSnapshot(store.subarray(0, lsSize), regs.subarray(0, gprSize)),
      exit: summarizeSpuSnapshot(store.subarray(lsSize), regs.subarray(gprSize)),
    } : {}),
    returnPc: hex(scalar(0) & 0x3fffc),
    entryArguments: Array.from({ length: 6 }, (_, index) => hex(scalar(3 + index))),
    changedBytesByLane,
    changedBitsByLane: changedBitsByLane.map(hex),
    ...(opts.lsDiff ? { changedWordCount, changedWords } : {}),
    pages: [...changedBytesByPage].map(([base, bytes]) => ({ base: hex(base), bytes })),
  }, null, 2));
  process.exit(0);
}
if (opts.nativeDmaTimeline) {
  const reference = opts.stateReference ? JSON.parse(fs.readFileSync(opts.stateReference, "utf8")) : null;
  const flips = reference?.frames ?? reference?.flips?.frames ?? [];
  if (reference && (!flips.length || flips.some(({ monotonicUs }, index) =>
    !Number.isFinite(monotonicUs) || (index > 0 && monotonicUs < flips[index - 1].monotonicUs)))) {
    throw new Error("Native DMA timeline requires ordered monotonic flip timestamps");
  }
  if (!reference && (opts.gameplayStartFlip || Number.isFinite(opts.gameplayEndFlip))) {
    throw new Error("Filtering native DMA by flip requires --state-reference");
  }

  const records = [];
  const fields = /native SPU DMA probe: direction=(GET|PUT) thread=(0x[\da-f]+) pc=(0x[\da-f]+) ea=(0x[\da-f]+) ls=(0x[\da-f]+) size=(0x[\da-f]+) offset=(0x[\da-f]+) monotonicUs=([\d.]+) word=(0x[\da-f]+)(?: code=([\da-f]{24}))?/i;
  const publishFields = /native PPU publish probe: pc=(0x[\da-f]+) ea=(0x[\da-f]+) monotonicUs=([\d.]+) word=(0x[\da-f]+)/i;
  const lines = createInterface({ input: fs.createReadStream(targetFile), crlfDelay: Infinity });
  for await (const line of lines) {
    const fingerprint = parseDescriptorFingerprint(line);
    const span = parseDescriptorSpan(line);
    const match = fields.exec(line);
    if (match) {
      const [, direction, thread, pc, ea, ls, size, offset, timestamp, word, code] = match;
      records.push({ direction, thread, pc, ea, ls, size, offset, monotonicUs: Number(timestamp), word, code, fingerprint, span });
    } else {
      const publish = publishFields.exec(line);
      if (publish) {
        const [, pc, ea, timestamp, word] = publish;
        records.push({ direction: "PUBLISH", pc, ea, monotonicUs: Number(timestamp), word, fingerprint, span });
      }
    }
  }
  records.sort((a, b) => a.monotonicUs - b.monotonicUs);

  const search = opts.search ? new RegExp(opts.search, "i") : null;
  let flipIndex = 0;
  if (reference) {
    for (const record of records) {
      while (flipIndex < flips.length && flips[flipIndex].monotonicUs < record.monotonicUs) flipIndex++;
      record.endingFlip = flips[flipIndex]?.emuFlipId ?? null;
    }
  }
  const inWindow = record => !reference || (record.endingFlip !== null &&
    record.endingFlip >= opts.gameplayStartFlip && record.endingFlip <= opts.gameplayEndFlip);
  let output;
  if (opts.descriptorGetPc !== undefined) {
    const events = records.map(record => ({
      kind: record.direction.toLowerCase(), ea: Number(record.ea), pc: Number(record.pc), word: Number(record.word),
      lsa: Number(record.ls), offset: Number(record.offset),
      fingerprint: record.fingerprint, span: record.span,
      endingFlip: record.endingFlip, record,
    }));
    output = pairDescriptorReads(events, opts, ({ record }) => record, inWindow);
  } else {
    const matched = records.filter(record => inWindow(record) && (!search || search.test(JSON.stringify(record))));
    const words = {};
    for (const { word } of matched) words[word] = (words[word] ?? 0) + 1;
    output = { records: records.length, matches: matched.length, words, events: matched.slice(-opts.top) };
  }
  await new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(output, null, 2) + "\n", error => error ? reject(error) : resolve());
  });
  process.exit(0);
}

if (opts.watchWriters) {
  const writers = new Map();
  const timestampsByAddress = new Map();
  const publications = [];
  const search = opts.search ? new RegExp(opts.search, "i") : null;
  const lines = createInterface({ input: fs.createReadStream(targetFile), crlfDelay: Infinity });
  for await (const line of lines) {
    if (search && !search.test(line)) continue;
    const ppu = line.match(/PPU memory watch write: .*?address=(0x[\da-f]+) .*?thread=(0x[\da-f]+) pc=(0x[\da-f]+) instruction=(0x[\da-f]+)/i);
    const spu = ppu ? null : line.match(/SPU DMA memory watch: .*?direction=PUT thread=(0x[\da-f]+) pc=(0x[\da-f]+).*?watch=(0x[\da-f]+)/i);
    if (!ppu && !spu) continue;
    const core = ppu ? "PPU" : "SPU";
    const address = ppu?.[1] ?? spu[3];
    const thread = ppu?.[2] ?? spu[1];
    const pc = ppu && Number(ppu[4]) ? ppu[4] : ppu?.[3] ?? spu[2];
    const lr = spu ? line.match(/\blr=(0x[\da-f]+)/i)?.[1] : undefined;
    const key = `${address} ${core} ${thread} ${pc} ${lr ?? ""}`;
    const writer = writers.get(key) ?? { address, core, thread, pc, ...(lr ? { lr } : {}), writes: 0 };
    writer.writes++;
    writers.set(key, writer);
    const clock = opts.flipReport && spu && line.match(/\bmonotonicUs=([\d.]+)/);
    if (clock) publications.push(Number(clock[1]));
    const received = line.match(/ receivedMs=(\d+)$/);
    if (received) {
      const stamps = timestampsByAddress.get(address) ?? [];
      stamps.push(Number(received[1]));
      timestampsByAddress.set(address, stamps);
    }
  }
  const ranked = [...writers.values()].sort((a, b) => b.writes - a.writes);
  const publicationGaps = [...timestampsByAddress].flatMap(([address, stamps]) => {
    if (stamps.length < 2) return [];
    const gaps = stamps.slice(1).map((stamp, index) => stamp - stamps[index]).sort((a, b) => a - b);
    return [{ address, samples: gaps.length, p50Ms: gaps[Math.floor(gaps.length / 2)],
      p95Ms: gaps[Math.ceil(gaps.length * 0.95) - 1], maxMs: gaps.at(-1) }];
  }).sort((a, b) => b.samples - a.samples);
  let flipPublications;
  if (opts.flipReport) {
    const report = JSON.parse(fs.readFileSync(opts.flipReport, "utf8"));
    const flips = report.result?.flipTimings ?? [];
    if (flips.length < 2 || flips.some(({ monotonicUs }, index) =>
      !Number.isFinite(monotonicUs) || (index && monotonicUs <= flips[index - 1].monotonicUs))) {
      throw new Error("The report needs strictly increasing monotonic flip timings");
    }
    publications.sort((a, b) => a - b);
    let cursor = 0;
    const measured = [];
    for (let i = 1; i < flips.length; i++) {
      const start = flips[i - 1];
      const end = flips[i];
      while (publications[cursor] <= start.monotonicUs) cursor++;
      const first = cursor;
      while (publications[cursor] <= end.monotonicUs) cursor++;
      if (end.emuFlipId !== start.emuFlipId + 1 ||
          end.emuFlipId < opts.gameplayStartFlip || end.emuFlipId > opts.gameplayEndFlip) continue;
      const writes = cursor - first;
      const durationMs = (end.monotonicUs - start.monotonicUs) / 1000;
      const waitMs = (end.phasesUs?.semaphoreWait ?? 0) / 1000;
      measured.push({ flip: end.emuFlipId, durationMs, waitMs, writes,
        ...(writes ? { firstWriteMs: (publications[first] - start.monotonicUs) / 1000,
          lastWriteMs: (publications[cursor - 1] - start.monotonicUs) / 1000 } : {}) });
    }
    flipPublications = { measuredFlips: measured.length,
      flipsWithWrites: measured.filter(({ writes }) => writes).length,
      slowest: measured.sort((a, b) => b.durationMs - a.durationMs).slice(0, opts.top) };
  }
  console.log(JSON.stringify({ type: "rpcs3-memory-writers", writers: ranked.slice(0, opts.top),
    ...(publicationGaps.length ? { receivedGaps: publicationGaps.slice(0, opts.top) } : {}),
    ...(flipPublications ? { flipPublications } : {}) }, null, 2));
  process.exit(0);
}
let raw = JSON.parse(fs.readFileSync(targetFile, "utf8"));
if (opts.spuWaitSamples) {
  console.log(JSON.stringify(summarizeSpuWaitSamples(raw, opts), null, 2));
  process.exit(0);
}
if (opts.dmaSites) {
  console.log(JSON.stringify(summarizeDmaSites(raw, opts), null, 2));
  process.exit(0);
}
if (opts.descriptorTimeline && Number.isInteger(raw?.descriptorRecords) && typeof raw.report === "string") {
  const reportPath = path.resolve(path.dirname(targetFile), raw.report);
  const siblingReport = path.join(path.dirname(targetFile), path.basename(reportPath));
  raw = JSON.parse(fs.readFileSync(fs.existsSync(reportPath) ? reportPath : siblingReport, "utf8"));
}

if (opts.spuCatalog && !opts.callers && !Array.isArray(raw?.edges)) {
  throw new Error("--spu-catalog requires --callers, --callers-regex, or an SPU edge profile");
}
if (raw && Array.isArray(raw.nodes) && Array.isArray(raw.samples)) {
  if (opts.semaphoreSpan && opts.semaphoreAddress === undefined) {
    throw new Error("--semaphore-span requires --semaphore-address");
  }
  // Ranked worker profiles share their base capture's clock calibration.
  const targetsPath = `${targetFile.replace(/(\.cpuprofile)\.\d+$/, "$1")}.targets.json`;
  const meta = (opts.allWorkers || opts.cpuReport) && fs.existsSync(targetsPath)
    ? JSON.parse(fs.readFileSync(targetsPath, "utf8")) : undefined;
  if (opts.cpuReport) {
    const report = JSON.parse(fs.readFileSync(opts.cpuReport, "utf8"));
    // Older run-performance captures recorded the calibration only in the sibling report.
    const isPerformanceReport = report.profileWindow && path.basename(targetFile) === "run.cpuprofile"
      && path.resolve(opts.cpuReport) === path.resolve(path.dirname(targetFile), "report.json");
    const clock = meta?.clock ?? (isPerformanceReport ? report.clock : undefined);
    if (!Number.isFinite(clock?.offsetUs)) throw new Error("CPU profile has no calibrated clock");
    const result = report.result ?? report;
    const flip = (frame) => frame.emuFlipId ?? frame.flipId;
    const bounds = [result.flipTimings, result.frames ?? report.frames].flatMap(frames => {
      if (!frames) return [];
      const open = frames.find(frame => flip(frame) === opts.gameplayStartFlip - 1)?.hostTimeMs;
      const close = frames.find(frame => flip(frame) === opts.gameplayEndFlip)?.hostTimeMs;
      return Number.isFinite(open) && Number.isFinite(close) && close > open ? [{ open, close }] : [];
    })[0];
    if (!bounds) {
      throw new Error("CPU profile needs captured opening and closing flips with increasing timestamps");
    }
    const { open, close } = bounds;
    opts.startTimeUs = open * 1000 + clock.offsetUs;
    opts.endTimeUs = close * 1000 + clock.offsetUs;
    opts.profileWindow = {
      firstFlip: opts.gameplayStartFlip,
      lastFlip: opts.gameplayEndFlip,
      flips: opts.gameplayEndFlip - opts.gameplayStartFlip + 1,
      elapsedMs: Math.round(close - open),
      clockUncertaintyUs: Math.round(clock.uncertaintyUs),
    };
    // Keep each Chrome worker separate. A guest ID selects time windows
    // ending at its RSX publication, never a worker by CPU rank.
    let publications, nextPublication = 0;
    if (opts.fifoPublisher !== undefined || opts.beforeSignalJob) {
      if (opts.semaphoreAddress !== undefined || (opts.beforeSignalJob && opts.fifoPublisher !== undefined))
        throw new Error("Choose one of --before-signal-job, --fifo-publisher or --semaphore-address");
      const pipeline = pipelineReport(result, opts);
      if (!pipeline.summary.complete) throw new Error("CPU sample filtering requires a complete pipeline");
      const spans = opts.beforeSignalJob ? pipeline.beforeDispatch : pipeline.publishing.filter(e => e.thread === opts.fifoPublisher);
      publications = spans.sort((a, b) => a.begin - b.begin)
        .map(e => ({ startedUs: e.begin, durationUs: e.end - e.begin }));
    }
    if (opts.minFlipMs !== undefined || opts.maxFlipMs !== undefined || opts.semaphoreAddress !== undefined || publications) {
      const timings = new Map((result.flipTimings ?? []).map(timing => [flip(timing), timing]));
      const intervals = [];
      let elapsedMs = 0;
      let selectedFlips = 0;
      let omittedSemaphores = 0;
      for (let frame = opts.gameplayStartFlip; frame <= opts.gameplayEndFlip; frame++) {
        const timing = timings.get(frame);
        const start = timings.get(frame - 1)?.hostTimeMs;
        const end = timing?.hostTimeMs;
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
          throw new Error(`CPU profile flip filtering requires consecutive RSX timestamps through flip ${frame}`);
        }
        const duration = end - start;
        if (duration <= (opts.minFlipMs ?? 0) || duration > (opts.maxFlipMs ?? Infinity)) continue;
        const matched = opts.semaphoreAddress === undefined ? [] :
          semaphoreStalls(timing).filter(stall => stall.address === opts.semaphoreAddress);
        omittedSemaphores += timing.omittedSemaphores ?? 0;
        if (opts.semaphoreAddress !== undefined && !matched.length) continue;
        if (!opts.semaphoreSpan && !publications) {
          intervals.push([start * 1000 + clock.offsetUs, end * 1000 + clock.offsetUs]);
          elapsedMs += duration;
          selectedFlips++;
          continue;
        }
        const offset = end * 1000 - timing.monotonicUs + clock.offsetUs;
        const leftUs = timings.get(frame - 1).monotonicUs ?? timing.monotonicUs - duration * 1000;
        let candidates = matched;
        if (publications) {
          while (nextPublication < publications.length &&
            publications[nextPublication].startedUs + publications[nextPublication].durationUs <= leftUs) nextPublication++;
          let i = nextPublication;
          while (i < publications.length && publications[i].startedUs < timing.monotonicUs) i++;
          candidates = publications.slice(nextPublication, i);
        }
        const spans = clippedWaitIntervals(candidates, leftUs, timing.monotonicUs);
        for (const [left, right] of spans) {
          intervals.push([left + offset, right + offset]);
          elapsedMs += (right - left) / 1000;
        }
        if (spans.length) selectedFlips++;
      }
      if (!intervals.length) throw new Error("No measured flip intervals matched the duration, publisher or semaphore filters");
      opts.flipIntervals = intervals;
      Object.assign(opts.profileWindow, {
        flips: selectedFlips,
        elapsedMs: Math.round(elapsedMs),
        minFlipMs: opts.minFlipMs,
        maxFlipMs: opts.maxFlipMs,
        ...(opts.semaphoreAddress !== undefined && { semaphoreAddress: opts.semaphoreAddress, semaphoreSpan: !!opts.semaphoreSpan }),
        ...(opts.semaphoreSpan && { spans: intervals.length }),
        ...(publications && { fifoPublisher: opts.fifoPublisher, beforeSignalJob: opts.beforeSignalJob, spans: intervals.length }),
        ...(opts.semaphoreAddress !== undefined && omittedSemaphores > 0 && { omittedSemaphores }),
      });
    }
  } else if (opts.minFlipMs !== undefined || opts.maxFlipMs !== undefined || opts.semaphoreAddress !== undefined || opts.fifoPublisher !== undefined || opts.beforeSignalJob) {
    throw new Error("CPU profile flip filtering requires --cpu-report");
  }
  if (opts.allWorkers && meta) {
    const summaries = [];
    for (const t of meta.targets || []) {
      if (!t.profilePath || (t.activeWorkSamples || 0) === 0) continue;
      // Profile bundles remain queryable after the evidence directory moves.
      const profilePath = fs.existsSync(t.profilePath) ? t.profilePath
        : path.join(path.dirname(targetFile), path.basename(t.profilePath));
      if (!fs.existsSync(profilePath)) continue;
      const prof = JSON.parse(fs.readFileSync(profilePath, "utf8"));
      summaries.push(analyzeCpuProfile(prof, path.basename(profilePath), opts, t.targetInfo));
    }
    const output = opts.spuCatalog ? attributeSpuCallers(summaries, opts)
      : opts.combineWorkers ? combineWorkerProfiles(summaries, opts) : summaries;
    console.log(JSON.stringify(output, null, 2));
  } else {
    const summary = analyzeCpuProfile(raw, path.basename(targetFile), opts);
    const output = opts.spuCatalog ? attributeSpuCallers([summary], opts)
      : opts.combineWorkers ? combineWorkerProfiles([summary], opts) : summary;
    console.log(JSON.stringify(output, null, 2));
  }
} else if (Array.isArray(raw) && /^__spu-0x/i.test(raw[0]?.symbol) && Number.isSafeInteger(raw[0]?.instructions)) {
  const search = opts.search ? new RegExp(opts.search, "i") : null;
  const matches = search ? raw.filter(program => search.test(program.symbol) || search.test(program.source ?? "")) : raw;
  console.log(JSON.stringify({ type: "rpcs3-spu-program-catalog", programs: raw.length,
    matchingPrograms: matches.length, matches: matches.slice(0, opts.top) }, null, 2));
} else if (raw && (Array.isArray(raw.traceEvents) || Array.isArray(raw))) {
  console.log(JSON.stringify(analyzeTraceJson(raw, opts), null, 2));
} else if (raw?.schemaVersion === 1 && Array.isArray(raw.edges) && Array.isArray(raw.beginFrames) && Array.isArray(raw.endFrames)) {
  const search = opts.search ? new RegExp(opts.search, "i") : null;
  if (opts.edgeBaseline) {
    const baseline = JSON.parse(fs.readFileSync(opts.edgeBaseline, "utf8"));
    if (baseline?.schemaVersion !== 1 || !Array.isArray(baseline.edges) || !raw.sourceSha256
      || raw.sourceSha256 !== baseline.sourceSha256 || !(raw.samples > 0) || !(baseline.samples > 0)) {
      throw new Error("Edge comparison requires nonempty profiles of the same offline SPU inputs");
    }
    const edges = new Map();
    const images = opts.spuCatalog && new Map(JSON.parse(fs.readFileSync(opts.spuCatalog, "utf8"))
      .filter(({ source }) => source).map(({ symbol, source }) => [symbol, source]));
    const sourceCounts = new Map();
    for (const [profile, field] of [[baseline, "baselineShare"], [raw, "currentShare"]]) {
      for (const { from, to, samples } of profile.edges) {
        const source = images && (images.get(from.symbol) ?? "(unattributed)");
        if (search && !search.test(`${from.symbol} ${to.symbol} ${source || ""}`)) continue;
        if (source) {
          const row = sourceCounts.get(source) ?? { source, baselineSamples: 0, currentSamples: 0 };
          row[field === "baselineShare" ? "baselineSamples" : "currentSamples"] += samples;
          sourceCounts.set(source, row);
        }
        const key = `${from.symbol}:${to.symbol}`;
        const row = edges.get(key) ?? { from: from.symbol, to: to.symbol, baselineShare: 0, currentShare: 0 };
        row[field] += samples / profile.samples;
        edges.set(key, row);
      }
    }
    const changes = Array.from(edges.values(), row => ({ ...row, shareDelta: row.currentShare - row.baselineShare }))
      .sort((a, b) => Math.abs(b.shareDelta) - Math.abs(a.shareDelta)).slice(0, opts.top);
    const sources = Array.from(sourceCounts.values(), row => ({ ...row,
      shareDelta: row.currentSamples / raw.samples - row.baselineSamples / baseline.samples,
    })).sort((a, b) => Math.abs(b.shareDelta) - Math.abs(a.shareDelta)).slice(0, opts.top);
    console.log(JSON.stringify({ type: "rpcs3-spu-edge-comparison", baselineSamples: baseline.samples,
      currentSamples: raw.samples, baselineDropped: baseline.dropped, currentDropped: raw.dropped,
      baselineWindow: [baseline.beginFrames, baseline.endFrames], currentWindow: [raw.beginFrames, raw.endFrames], changes,
      ...(images ? { sources } : {}),
    }, null, 2));
  } else {
    const owners = opts.spuCatalog && new Map(JSON.parse(fs.readFileSync(opts.spuCatalog, "utf8"))
      .map(({ symbol, source }) => [symbol, source]));
    const matches = raw.edges.filter(({ from, to }) => !search || search.test(
      `${from.symbol} ${to.symbol} ${owners?.get(from.symbol) ?? ""} ${owners?.get(to.symbol) ?? ""}`));
    const sources = new Map();
    if (owners) {
      for (const { from, samples } of matches) {
        const source = owners.get(from.symbol) || "<unresolved>";
        sources.set(source, (sources.get(source) ?? 0) + samples);
      }
    }
    console.log(JSON.stringify({ type: "rpcs3-spu-edge-profile", samples: raw.samples, dropped: raw.dropped,
      beginFrames: raw.beginFrames, endFrames: raw.endFrames,
      matchingSamples: matches.reduce((total, edge) => total + edge.samples, 0),
      ...(owners && { sources: [...sources].sort((a, b) => b[1] - a[1]).slice(0, opts.top)
        .map(([source, samples]) => ({ source, samples, share: raw.samples ? samples / raw.samples : null })) }),
      matches: matches.slice(0, opts.top).map(({ from, to, samples, observedSourceShare }) => ({
        from: from.symbol, to: to.symbol, samples, observedSourceShare,
        ...(owners && { fromSource: owners.get(from.symbol) ?? null, toSource: owners.get(to.symbol) ?? null }),
      })),
    }, null, 2));
  }
} else if (raw?.version === 1 && Array.isArray(raw.modules) && raw.modules.every((module) => Array.isArray(module.imports))) {
  console.log(JSON.stringify(summarizeLinkReport(raw, opts), null, 2));
} else if (Array.isArray(raw?.timings) && raw.firstFlip != null && raw.lastFlip != null) {
  console.log(JSON.stringify(summarizeRsxTimings(raw, opts.top), null, 2));
} else if (opts.pipeline) {
  const symbols = opts.pipelineSymbols ? pipelineSymbols(JSON.parse(fs.readFileSync(opts.pipelineSymbols, "utf8"))) : undefined;
  const data = pipelineReport(raw.result ?? raw, opts, symbols);
  if (opts.pipelineHtml || opts.pipelineImage) {
    const html = pipelineHtml(data);
    if (opts.pipelineHtml) fs.writeFileSync(opts.pipelineHtml, html);
    if (opts.pipelineImage) {
      const { chromium } = await import("playwright");
      const browser = await chromium.launch({ channel: process.env.RPCS3_CHROME_CHANNEL || "chrome" });
      try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 1120 } });
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.setContent(html);
        if (errors.length) throw new Error(errors.join("\n"));
        await page.addStyleTag({ content: "#panel { max-height: none }" });
        await page.locator("main").screenshot({ path: opts.pipelineImage });
      } finally {
        await browser.close();
      }
    }
  }
  if (opts.pipelineTrace) fs.writeFileSync(opts.pipelineTrace, JSON.stringify(pipelineTrace(data)));
  console.log(JSON.stringify(data.summary, null, 2));
} else if (opts.rsxBudget) {
  const { flipTimings = [], timingDrops } = raw.result ?? raw;
  // As for CPU intervals, the requested first flip closes the first interval.
  const firstFlip = opts.gameplayStartFlip ? opts.gameplayStartFlip - 1 : flipTimings[0]?.emuFlipId;
  const lastFlip = Number.isFinite(opts.gameplayEndFlip) ? opts.gameplayEndFlip : flipTimings.at(-1)?.emuFlipId;
  const timings = flipTimings.filter(t => t.emuFlipId >= firstFlip && t.emuFlipId <= lastFlip);
  console.log(JSON.stringify(summarizeRsxTimings({ firstFlip, lastFlip, timings, drops: timingDrops }, opts.top), null, 2));
} else if (opts.ppuExits) {
  console.log(JSON.stringify(summarizePpuExits(raw, opts.top), null, 2));
} else if (opts.padReference) {
  const reference = JSON.parse(fs.readFileSync(opts.padReference, "utf8"));
  console.log(JSON.stringify(comparePadDelivery(raw, reference, opts), null, 2));
} else if (opts.reservationWaits) {
  const log = fs.readFileSync(opts.reservationWaits, "utf8");
  console.log(JSON.stringify(summarizeReservationWaits(raw.result ?? raw, log, opts), null, 2));
} else {
  console.log(JSON.stringify(summarizeReportJson(raw, opts), null, 2));
}

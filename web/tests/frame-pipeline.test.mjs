import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFramePipeline, mlaaVerificationError } from "../public/rpcs3-runtime-session.mjs";
import { pipelineCaptureStatus, pipelineReport, pipelineSymbols, pipelineTrace } from "../scripts/frame-pipeline.mjs";
import { pipelineHtml } from "../scripts/frame-pipeline-viewer.mjs";

const fixture = () => ({
  flipTimings: [0, 10000, 20000].map((monotonicUs, i) => ({ emuFlipId: i + 5, monotonicUs, hostTimeMs: 1200 + monotonicUs / 1000 })),
  chromeFrames: [{ presented: 6, hostTimeMs: 1212 }],
  pipeline: { first: 6, last: 7, dropped: 0, events: [
    ["SPU command", 2, 8200, 8200, 9, 0x5000, 42],
    ["MLAA rows", 2, 7000, 12000, 9, 0, 1],
    ["MLAA rows", 3, 8600, 11600, 8, 0, 1],
    ["SPU signal", 2, 8800, 8800, 0x5000, 41, 2],
    ["SPU signal", 2, 12500, 12500, 0x5000, 42, 2],
    ["semaphore", 0, 8000, 13000, 0x5000, 42, 0],
    ["present", 0, 13500, 15000, 0, 0, 0],
    ["WebGPU queue", 0, 6000, 14200, 6, 0, 0],
    ["WebGPU queue", 0, 13900, 16000, 7, 0, 0],
    ["SPU job", 2, 6000, 12900, 37, 7, 0x4030],
  ] },
});

test("time is clipped at flips and summed once across overlapping lanes", () => {
  const data = pipelineReport(fixture());
  assert.deepEqual(data.frames.map(f => f.mlaaInWait), [2000, 2000]);
  assert.deepEqual(data.frames.map(f => f.parallelMLAA), [3000, 2000]);
  assert.deepEqual(data.frames.map(f => f.queueOutstanding), [4000, 6000]);
  assert.deepEqual(data.frames.map(f => f.rsxOutsideWaits), [8000, 5500]);
  assert.equal(data.summary.maxQueueDepth, 2);
  assert.equal(data.summary.signalJobs[0].key, "0x25");
  assert.equal(data.summary.releases[0].afterSignalMs.mean, .5);
  assert.equal(data.summary.releases[0].beforeCommandMs.mean, .2);
  assert.equal(data.summary.releases[0].commandToSignalInWaitMs.mean, 4.3);
  assert.equal(data.events.find(e => e.name === "rAF observation").begin, 12000);
  assert.equal(pipelineTrace(data).traceEvents.filter(e => ["s", "f"].includes(e.ph)).length, 2);
});

test("queue callback tracks reflect concurrency independent of flip parity", () => {
  const result = fixture();
  result.pipeline.events.push(["WebGPU queue", 0, 14000, 14300, 8, 0, 0],
    ["WebGPU queue", 0, 14400, 14600, 9, 0, 0]);
  const data = pipelineReport(result);
  assert.equal(data.summary.maxQueueDepth, 3);
  assert.deepEqual(data.events.filter(e => e.name === "WebGPU queue").map(e => e.slot), [0, 1, 2, 0]);
});

test("ready notifications keep wake counts, including zero, separate by writer and workload", () => {
  const result = fixture();
  assert.deepEqual(pipelineReport(result).summary.readyNotifies, []);
  result.pipeline.events = result.pipeline.events.filter(e => e[0] !== "SPU job");
  result.pipeline.events.push(["SPU job", 2, 12000, 12800, 37, 7, 0x4030],
    ["PPU slice", 11, 7000, 13000, 0, 0, 0],
    ["PPU HLE", 11, 9400, 12600, 42, 0, 0],
    ["fifoEmpty", 0, 13000, 14900, 0, 0, 0],
    ["RSX notify", 11, 14800, 14800, 0, 0, 0],
    ["PPU ready notify", 11, 7500, 8500, 128, 0, 3],
    ["PPU ready notify", 11, 9200, 9200, 128, 3, 3],
    ["PPU ready notify", 11, 9500, 12500, 128, 2, 3],
    ["PPU ready notify", 11, 13000, 13500, 128, 1, 4],
    ["PPU ready notify", 12, 9500, 9900, 128, 1, 3],
    ["PPU ready notify", 11, 11000, 11300, 256, 2, 3],
    ["PPU ready notify", 11, 20000, 20001, 128, 8, 3]);
  const { readyNotifies, fifoNotifications } = pipelineReport(result).summary;
  assert.equal(fifoNotifications[0].duringSignalJobLeadMs.hle.mean, 3.1);
  assert.equal(fifoNotifications[0].duringSignalJobLeadMs.slice.mean, 0.9);
  assert.deepEqual(readyNotifies.map(r => [r.thread, r.address, r.workload, r.workersWoken]), [
    ["0xb", "0x80", 3, 5], ["0xb", "0x80", 4, 1], ["0xc", "0x80", 3, 1], ["0xb", "0x100", 3, 2],
  ]);
  const [first, second] = readyNotifies;
  assert.deepEqual(first.wakeCounts, { 0: 1, 2: 1, 3: 1 });
  assert.equal(first.durationMs.count, 3);
  assert.equal(first.msPerFrame, 2);
  assert.equal(first.beforeSignalJobMsPerFrame, 1.5);
  assert.equal(second.beforeSignalJobMsPerFrame, 0);
});

test("short HLE samples stay on their own worker, return site and half-open frame interval", () => {
  const result = fixture();
  result.pipeline.events.push(["PPU import sample", 1, 9999, 9999, 8, 64, 4],
    ["PPU import sample", 1, 10000, 10000, 8, 128, 4],
    ["PPU import sample", 1, 10001, 10001, 8, 192, 4],
    ["PPU import sample", 2, 11000, 11000, 8, 256, 4],
    ["PPU import sample", 1, 11000, 11000, 8, 320, 8],
    ["PPU import sample", 1, 20000, 20000, 8, 384, 4]);
  const { importBursts } = pipelineReport(result, {}, new Map([[8, "cellSpurs"]])).summary;
  assert.deepEqual(importBursts.map(f => [f.flip, f.ms, f.samples]), [[7, 10, 4], [6, 10, 1]]);
  assert.deepEqual(importBursts[0].sites[0], { thread: "0x1", fnid: "0x8", symbol: "cellSpurs", returnPC: "0x4", samples: 2 });
  assert.equal(importBursts[0].sites.length, 3);
  assert.equal(pipelineReport(fixture()).summary.importBursts, undefined);
});

test("signal job selection requires the worker, exact entry time and PC, and clips to the RSX wait", () => {
  const result = fixture();
  const events = result.pipeline.events;
  events.find(e => e[0] === "SPU job")[2] = 12000;
  const summary = () => pipelineReport(result).summary.signalJobSelections;
  events.push(["SPURS selection to job", 3, 11000, 12000, 128, 2, 0x4030],
    ["SPURS selection to job", 2, 11000, 12000, 128, 2, 0x5030],
    ["SPURS selection to job", 2, 9200, 11500, 128, 2, 0x4030]);
  assert.deepEqual(summary(), { eligible: 1, matched: 0, workloads: [] });
  const selected = ["SPURS selection to job", 2, 11000, 12000, 128, 2, 0x4030];
  events.push(selected);
  const { workloads: [group], matched } = summary();
  assert.equal(matched, 1);
  assert.equal(group.address, "0x80");
  assert.equal(group.workload, 2);
  assert.equal(group.waitToSelectionMs.mean, 3);
  assert.equal(group.selectionToJobInWaitMs.mean, 1);
  selected[2] = 2000;
  assert.equal(summary().workloads[0].alreadySelected, 1);
  assert.equal(summary().workloads[0].selectionToJobInWaitMs.mean, 4);
  events.push([...selected]);
  assert.equal(summary().matched, 0);
});

test("the signal worker's earlier activity excludes peers and nested waits", () => {
  const result = fixture();
  result.pipeline.events = result.pipeline.events.filter(e => e[0] !== "MLAA rows" && e[0] !== "SPU job");
  result.pipeline.events.push(["SPU job", 2, 12000, 12800, 37, 7, 0x4030],
    ["SPU job", 2, 7500, 10200, 35, 5, 0x4030],
    ["SPU event wait", 2, 9500, 11000, 128, 1024, 7],
    ["SPU event wait", 3, 7500, 12500, 128, 1024, 7],
    ["PPU ready count", 11, 9200, 9200, 256, 3, 1],
    ["PPU ready count", 11, 10000, 10000, 128, 3, 1],
    ["fifoEmpty", 0, 2000, 4000, 0, 0, 0], ["RSX notify", 11, 3400, 3400, 0x1000, 0, 0],
    ["PPU park", 11, 7500, 9300, 44, 32, 1], ["PPU park", 12, 8100, 11800, 50, 32, 2],
    ["PPU usleep", 11, 10000, 14000, 56, 10, 100]);
  const { summary, beforeDispatch } = pipelineReport(result);
  assert.deepEqual(beforeDispatch, [{ thread: 2, begin: 8000, end: 12000 }]);
  const before = summary.signalWorkerBeforeDispatchMs;
  assert.equal(before.interval.mean, 4);
  assert.equal(before.otherJob.mean, 1.5);
  assert.equal(before.eventWait.mean, 1.5);
  assert.equal(before.unclassified.mean, 1);
  const [line] = summary.reservationWaits;
  assert.equal(line.beforeDispatchTotalMs, 1.5);
  assert.equal(line.afterReadyWithinTotalMs, 1);
  assert.deepEqual(summary.readyCounts.find(e => e.address === "0x80").values, { 3: 1 });
  assert.deepEqual(summary.readyCounts.find(e => e.address === "0x80").writers, { "0xb": 1 });
  const [ppu] = summary.fifoNotifications;
  assert.equal(ppu.duringSignalJobLeadMs.park.mean, 1.3);
  assert.equal(ppu.duringSignalJobLeadMs.timer.mean, 2);
  assert.equal(ppu.duringSignalJobLeadMs.unclassified.mean, .7);
  assert.deepEqual(ppu.parksBeforeSignalJob.map(p => [p.key, p.overlapMsPerFrame]), [["0x2c", .65]]);
  assert.equal(line.firstReadyStoreToReturnMs.mean, 1.75);
});

test("publisher window matches CPU flip filters and keeps the producer time disjoint", () => {
  const result = fixture();
  result.pipeline.events.push(
    ["fifoEmpty", 0, 7000, 15200, 0, 0, 0], ["RSX notify", 11, 15000, 15000, 10, 0, 0],
    ["PPU slice", 11, 2000, 18400, 0, 0, 0], ["PPU usleep", 11, 9300, 13200, 1, 0, 0],
    ["PPU park", 11, 11800, 12300, 1, 0, 0]);
  // The monotonic boundaries are both 10 ms apart. The CPU profile uses
  // host timestamps to select, then clips the span at the monotonic flip.
  result.flipTimings[2].hostTimeMs += 30;
  const select = options => pipelineReport(result, {
    pipeline: true, fifoPublisher: 11, ...options,
  }).summary.publisherWindow;
  const slow = select({ minFlipMs: 10 });
  assert.equal(slow.selectedFlips, 1);
  assert.equal(slow.publishingFlips, 1);
  assert.deepEqual(slow.totalMs, { interval: 5, queueWait: 0, park: .5, timer: 2.7,
    hle: 0, slice: 1.8, unclassified: 0 });
  assert.equal(select({ maxFlipMs: 10 }).totalMs.interval, 3);
  assert.equal(select({ minFlipMs: 40 }).perPublishingFlipMs.interval, null);
  assert.throws(() => select({ fifoPublisher: 12 }), /No FIFO notifications/);
  result.pipeline.dropped = 1;
  assert.throws(() => select({}), /complete pipeline/);
});

test("a publisher's waits during presentation are clipped to outstanding fences and separated from FIFO", () => {
  const result = fixture();
  result.pipeline.events.push(
    ["fifoEmpty", 0, 1000, 3000, 0, 0, 0], ["RSX notify", 11, 2000, 2000, 10, 0, 0],
    ["present", 0, 5000, 12000, 0, 0, 0], ["WebGPU queue", 0, 7500, 8000, 9, 0, 0],
    ["PPU slice", 11, 0, 20000, 0, 0, 0], ["PPU usleep", 11, 8000, 11000, 55, 10, 10],
    ["PPU park", 11, 9500, 10500, 55, 0, 0], ["PPU park", 12, 0, 20000, 0, 0, 0]);
  const { frameMs, fifoNotifications: [ppu] } = pipelineReport(result).summary;
  const overlap = ppu.duringPresentQueuePerFrameMs;
  assert.deepEqual(overlap.interval, frameMs.queueInPresent);
  assert.equal(overlap.interval.mean, 3.75);
  assert.equal(overlap.timer.mean, 1);
  assert.equal(overlap.park.mean, .5);
  assert.equal(overlap.slice.mean, 2.25);
  assert.equal(ppu.beforeNotifyPerFrameMs.interval.mean, .5);
});

test("queue wakes use both the queue ID and the scheduled PPU", () => {
  const result = fixture();
  result.pipeline.events.push(["PPU queue wait", 19, 2000, 16000, 8, 19, 0],
    ["LV2 wake", 2, 12000, 12000, 8, 18, 0], ["LV2 wake", 3, 15000, 15000, 8, 19, 0]);
  const data = pipelineReport(result);
  assert.equal(data.wakes.length, 1);
  assert.equal(data.summary.queueWake.readyToReturnMs.mean, 1);
  assert.equal(data.wakes[0].signal.thread, 3);
});

test("per-frame FIFO attribution splits at flips, excludes overlapped sleeps and includes idle-free frames", () => {
  const result = fixture();
  result.flipTimings.push({ emuFlipId: 8, monotonicUs: 30000, hostTimeMs: 1230 });
  result.pipeline.last = 8;
  result.pipeline.events.push(
    ["fifoEmpty", 0, 1000, 3000, 0, 0, 0], ["RSX notify", 11, 2000, 2000, 10, 0, 0],
    ["fifoEmpty", 0, 9000, 12400, 0, 0, 0], ["RSX notify", 11, 12000, 12000, 10, 0, 0],
    ["PPU slice", 11, 0, 30000, 0, 0, 0], ["PPU HLE", 11, 8000, 11000, 6, 0, 0],
    ["PPU usleep", 11, 9700, 10400, 55, 10, 10], ["PPU park", 11, 10300, 10600, 55, 0, 0],
    ["PPU usleep", 11, 12000, 20000, 56, 10, 10], ["PPU park", 12, 0, 20000, 44, 0, 0]);
  const data = pipelineReport(result);
  const costs = data.frames.map(f => f.fifoPublishers["0xb"]);
  assert.deepEqual(costs.map(c => [c.interval, c.slice, c.hle, c.timer, c.park]),
    [[2000, 1000, 700, 300, 0], [2000, 1000, 400, 300, 300], [0, 0, 0, 0, 0]]);
  const { beforeNotifyPerFrameMs: stats } = data.summary.fifoNotifications[0];
  assert.equal(stats.interval.count, 3);
  assert.equal(stats.interval.mean, 1.333);
  assert.equal(stats.timer.mean, .2);
  assert.equal(stats.park.mean, .1);
  const flip = pipelineTrace(data).traceEvents.find(e => e.name === "Flip 7");
  assert.deepEqual(flip.args.fifoBeforeNotifyUs["0xb"], costs[1]);
  assert.match(pipelineHtml(data), /FIFO before PPU/);
});

test("only the notifying thread is counted in the FIFO publisher breakdown", () => {
  const result = fixture();
  result.pipeline.events.push(["fifoEmpty", 0, 2000, 4000, 0, 0, 0],
    ["PPU sample", 11, 3100, 3100, 44, 0, 16], ["PPU sample", 11, 3950, 3950, 66, 0, 16],
    ["PPU sample", 12, 3100, 3100, 88, 0, 16],
    ["PPU ready count", 11, 3400, 3400, 128, 8, 3], ["PPU ready count", 11, 3950, 3950, 128, 8, 3],
    ["PPU HLE", 11, 1500, 3000, 7, 0, 0], ["PPU HLE", 12, 1000, 3100, 8, 0, 0],
    ["PPU park", 11, 3500, 4200, 0x100, 0, 0], ["PPU park", 12, 2000, 3900, 0x200, 0, 0],
    ["RSX notify", 11, 3900, 3900, 0x1000, 0, 0]);
  const symbols = pipelineSymbols({ modules: [{ imports: [
    { fnid: 7, module: "cellSpurs", name: "ready" }, { fnid: 7, module: "test", name: "ready" },
  ] }] });
  const { summary } = pipelineReport(result, {}, symbols);
  const [source] = summary.fifoNotifications;
  assert.deepEqual(summary.ppuHleByThread.map(t => [t.thread, t.spans, t.calls[0].key]),
    [["0xc", 1, "0x8"], ["0xb", 1, "0x7"]]);
  assert.equal(source.hleInFifo.length, 1);
  assert.equal(source.hleInFifo[0].symbol, "cellSpurs.ready / test.ready");
  assert.equal(source.hleInFifo[0].overlapMsPerFrame, .5);
  assert.equal(source.afterNotifyMs.mean, .1);
  assert.equal(source.beforeNotifyMs.interval.mean, 1.9);
  assert.equal(source.beforeNotifyMs.hle.mean, 1);
  assert.equal(source.beforeNotifyMs.unclassified.mean, .5);
  assert.deepEqual(source.parksBeforeNotify.map(p => [p.key, p.overlapMsPerFrame]), [["0x100", .2]]);
  assert.equal(source.publisherSamples, 1);
  assert.deepEqual(source.readyStoresBeforeNotify, [{ address: "0x80", workload: 3, count: 1 }]);
  assert.deepEqual(source.publisherLocations, [{ pc: "0x2c", lr: "0x10", count: 1 }]);
});

test("PPU timer deadlines, contention and return from a unique LV2 wake stay separate", () => {
  const result = fixture();
  result.pipeline.events.push(["fifoEmpty", 0, 2000, 6000, 0, 0, 0],
    ["PPU usleep", 11, 2000, 2200, 44, 10, 100], ["PPU usleep", 12, 2000, 3200, 44, 10, 100],
    ["PPU poll advanced", 11, 2100, 2100, 128, 0, 44], ["PPU poll changed", 11, 2120, 2120, 128, 128, 44],
    ["PPU poll unchanged", 11, 2160, 2160, 128, 256, 44], ["PPU poll changed", 12, 2100, 2100, 128, 0, 44],
    ["PPU park", 11, 2200, 4100, 44, 32, 1], ["LV2 runnable", 8, 2300, 2300, 12, 0, 0],
    ["LV2 runnable", 3, 3800, 3800, 11, 0, 0], ["PPU park", 11, 4200, 4900, 44, 32, 1],
    ["LV2 runnable", 8, 4300, 4300, 11, 0, 0], ["LV2 runnable", 8, 4800, 4800, 11, 0, 0],
    ["RSX notify", 11, 5000, 5000, 0x1000, 0, 0]);
  const data = pipelineReport(result);
  const { scheduler, beforeNotifyMs } = data.summary.fifoNotifications[0];
  assert.deepEqual(scheduler.polls, [{ pc: "0x2c", line: "0x80", count: 3, advanced: 1, changed: 1, unchanged: 1 }]);
  assert.deepEqual(data.events.filter(e => e.name === "PPU park").map(e => e.runnableAt), [3800, undefined]);
  assert.equal(beforeNotifyMs.timer.mean, .2);
  assert.equal(scheduler.timers[0].requestedUs, 10);
  assert.equal(scheduler.timers[0].effectiveUs, 100);
  assert.equal(scheduler.timers[0].durationMs.count, 1);
  assert.equal(scheduler.timers[0].beforeNotifyMsPerFrame, .1);
  assert.equal(scheduler.parks[0].durationMs.count, 2);
  assert.equal(scheduler.parks[0].matched, 1);
  assert.equal(scheduler.parks[0].beforeRunnableMs.mean, 1.6);
  assert.equal(scheduler.parks[0].runnableToReturnMs.mean, .3);
  result.pipeline.events.push(["PPU usleep", 11, 4900, 5700, 44, 0, 0]);
  const timers = pipelineReport(result).summary.fifoNotifications[0].scheduler.timers;
  assert.equal(timers.find(e => e.requestedUs === 0).beforeNotifyMsPerFrame, .05);
  result.pipeline.dropped = 1;
  assert.equal(pipelineReport(result).summary.fifoNotifications[0].scheduler.parks[0].matched, 0);
});

test("an ambiguous or stale write never becomes a causal link", () => {
  const result = fixture();
  result.pipeline.events.push(["SPU signal", 3, 12100, 12100, 0x5000, 42, 2]);
  assert.equal(pipelineReport(result).links.length, 0);
  result.pipeline.events = result.pipeline.events.filter(e => e[0] !== "SPU signal");
  result.pipeline.events.push(["SPU signal", 2, 7990, 7990, 0x5000, 42, 2]);
  assert.equal(pipelineReport(result).links.length, 0);
  result.pipeline.dropped++;
  assert.equal(pipelineReport(result).summary.complete, false);
  result.flipTimings.splice(1, 1);
  assert.throws(() => pipelineReport(result), /boundaries/);
});

test("capture success requires events and uninterrupted timestamps throughout the matched interval", () => {
  const data = fixture();
  Object.assign(data.pipeline, { first: 5, start: 6, end: 7, last: 8 });
  const check = () => pipelineCaptureStatus(data);
  assert.deepEqual(check(), { first: 5, end: 7, events: 10, dropped: 0, complete: true });
  data.pipeline.dropped = 17;
  data.timingDrops = 2;
  assert.equal(check().dropped, 19);
  assert.equal(check().complete, false);
  data.pipeline.dropped = data.timingDrops = 0;
  data.flipTimings[1].monotonicUs = 0;
  assert.equal(check().complete, false);
  data.flipTimings[1].monotonicUs = 10000;
  data.pipeline.events = [];
  assert.equal(check().complete, false);
  data.pipeline.events = [["A"]];
  data.flipTimings.shift();
  assert.equal(check().complete, false);
  assert.equal(pipelineCaptureStatus({}).complete, false);
});

test("live collection is bounded and retains both native and page drops", () => {
  const recorder = createFramePipeline(1, 4, 2, 3, 2);
  const batch = { pipeline: [["A"]], pipelineDrops: 3 };
  recorder.batch(batch);
  assert.ok(!("pipeline" in batch));
  recorder.completion({ frame: 0, submitMs: 7, doneMs: 9 });
  recorder.completion({ frame: 1, submitUs: 700, submitMs: 7, doneMs: 9 });
  recorder.batch({ pipeline: [["B"]], pipelineDrops: 3 });
  assert.deepEqual(recorder.data.events, [["A"], ["WebGPU queue", 0, 700, 2700, 2, 0, 0]]);
  assert.equal(recorder.data.dropped, 4);
  assert.throws(() => createFramePipeline(10, 9));
});

test("the GPU service must actually replace both kinds of guest work", () => {
  const stats = { mlaaMode: "service", gpuMlaaDispatches: 1, gpuMlaaSkippedReadbacks: 2,
    gpuMlaaSkippedUploads: 2, mlaaService: { rows: 6, tiles: 4 } };
  assert.equal(mlaaVerificationError("service", stats, 1), undefined);
  assert.match(mlaaVerificationError("service", stats, 0), /ownership/);
  stats.mlaaService.tiles = 0;
  assert.match(mlaaVerificationError("service", stats, 1), /tile/);
});

test("native rings, overflow accounting and MLAA descriptor validation", t => {
  const dir = mkdtempSync(join(tmpdir(), "rpcs3-pipeline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const out = join(dir, "test");
  execFileSync("c++", ["-std=c++20", "-pthread", "-I", root, join(root, "web/tests/frame-pipeline.cpp"), "-o", out]);
  execFileSync(out);
});

test("standalone timeline supports frame selection and zoom", { skip: !process.env.RPCS3_TEST_CHROME }, async t => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ executablePath: process.env.RPCS3_TEST_CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const capture = fixture();
  capture.pipeline.events.push(["fifoEmpty", 0, 1000, 5700, 0, 0, 0],
    ["PPU ready notify", 11, 5200, 5300, 128, 2, 3],
    ["PPU park", 11, 2000, 5000, 44, 32, 1], ["LV2 runnable", 8, 4700, 4700, 11, 0, 0],
    ["RSX notify", 11, 5500, 5500, 0, 0, 0], ["PPU usleep", 12, 3000, 4500, 44, 10, 100]);
  await page.setContent(pipelineHtml(pipelineReport(capture)));
  assert.equal(await page.isVisible("#notifyPanel"), true);
  assert.deepEqual(await page.locator("#notifications td").allTextContents(), ["0xb", "0x80", "3", "1", "0", "2", "0.05", "0"]);
  await page.click("#prev");
  assert.match(await page.textContent("#sample"), /Frame 6 /);
  assert.match(await page.textContent("#producer"), /PPU 0xb.*Before LV2 wake 2.70 ms.*Runnable to resume 0.30 ms/);
  assert.match(await page.textContent("#fifoCost"), /PPU 0xb.*4.50 ms.*Sleep 0.00.*Park 3.00.*Unknown 1.40 ms/);
  const focused = await page.locator("#time").evaluate(canvas => canvas.height);
  await page.click("#focus");
  assert.ok(await page.locator("#time").evaluate(canvas => canvas.height) > focused);
  await page.click("#ppu");
  assert.equal(await page.textContent("#producer"), "");
  assert.equal(await page.textContent("#fifoCost"), "");
  await page.click("#plus");
  assert.match(await page.textContent("#sample"), /View 7.25 ms/);
  await page.click("#mean");
  await page.click("#jobs button");
  assert.equal(await page.getAttribute("#jobs button", "aria-pressed"), "true");
  assert.match(await page.textContent("#sample"), /Frame 6 /);
  capture.pipeline.events.find(e => e[0] === "SPU job")[2] = 12000;
  capture.pipeline.events.push(["SPURS selection to job", 2, 11000, 12000, 128, 2, 0x4030]);
  await page.setContent(pipelineHtml(pipelineReport(capture)));
  assert.match(await page.textContent("#info"), /workload 2 selected after 3.00 ms.*1.00 ms from there to entry/);
  assert.deepEqual(errors, []);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFramePipeline, mlaaVerificationError } from "../public/rpcs3-runtime-session.mjs";
import { pipelineReport, pipelineSymbols, pipelineTrace } from "../scripts/frame-pipeline.mjs";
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

test("the signal worker's earlier activity excludes peers and nested waits", () => {
  const result = fixture();
  result.pipeline.events = result.pipeline.events.filter(e => e[0] !== "MLAA rows" && e[0] !== "SPU job");
  result.pipeline.events.push(["SPU job", 2, 12000, 12800, 37, 7, 0x4030],
    ["SPU job", 2, 7500, 10200, 35, 5, 0x4030],
    ["SPU event wait", 2, 9500, 11000, 128, 1024, 7],
    ["SPU event wait", 3, 7500, 12500, 128, 1024, 7],
    ["PPU ready count", 11, 9200, 9200, 256, 3, 1],
    ["PPU ready count", 11, 10000, 10000, 128, 3, 1]);
  const { summary } = pipelineReport(result);
  const before = summary.signalWorkerBeforeDispatchMs;
  assert.equal(before.interval.mean, 4);
  assert.equal(before.otherJob.mean, 1.5);
  assert.equal(before.eventWait.mean, 1.5);
  assert.equal(before.unclassified.mean, 1);
  const [line] = summary.reservationWaits;
  assert.equal(line.beforeDispatchTotalMs, 1.5);
  assert.equal(line.afterReadyWithinTotalMs, 1);
  assert.deepEqual(summary.readyCounts.find(e => e.address === "0x80").values, { 3: 1 });
  assert.equal(line.firstReadyStoreToReturnMs.mean, 1.75);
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

test("only the notifying thread is counted in the FIFO publisher breakdown", () => {
  const result = fixture();
  result.pipeline.events.push(["fifoEmpty", 0, 2000, 4000, 0, 0, 0],
    ["PPU sample", 11, 3100, 3100, 44, 0, 16], ["PPU sample", 11, 3950, 3950, 66, 0, 16],
    ["PPU sample", 12, 3100, 3100, 88, 0, 16],
    ["PPU ready count", 11, 3400, 3400, 128, 8, 3], ["PPU ready count", 11, 3950, 3950, 128, 8, 3],
    ["PPU HLE", 11, 1500, 3000, 7, 0, 0], ["PPU HLE", 12, 1000, 3100, 8, 0, 0],
    ["RSX notify", 11, 3900, 3900, 0x1000, 0, 0]);
  const symbols = pipelineSymbols({ modules: [{ imports: [
    { fnid: 7, module: "cellSpurs", name: "ready" }, { fnid: 7, module: "test", name: "ready" },
  ] }] });
  const { summary } = pipelineReport(result, {}, symbols);
  const [source] = summary.fifoNotifications;
  assert.equal(source.hleInFifo.length, 1);
  assert.equal(source.hleInFifo[0].symbol, "cellSpurs.ready / test.ready");
  assert.equal(source.hleInFifo[0].overlapMsPerFrame, .5);
  assert.equal(source.afterNotifyMs.mean, .1);
  assert.equal(source.beforeNotifyMs.interval.mean, 1.9);
  assert.equal(source.beforeNotifyMs.hle.mean, 1);
  assert.equal(source.beforeNotifyMs.unclassified.mean, .9);
  assert.equal(source.publisherSamples, 1);
  assert.deepEqual(source.readyStoresBeforeNotify, [{ address: "0x80", workload: 3, count: 1 }]);
  assert.deepEqual(source.publisherLocations, [{ pc: "0x2c", lr: "0x10", count: 1 }]);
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
  await page.setContent(pipelineHtml(pipelineReport(fixture())));
  await page.click("#prev");
  assert.match(await page.textContent("#sample"), /Frame 6 /);
  await page.click("#plus");
  assert.match(await page.textContent("#sample"), /View 7.25 ms/);
  await page.click("#mean");
  await page.click("#jobs button");
  assert.equal(await page.getAttribute("#jobs button", "aria-pressed"), "true");
  assert.match(await page.textContent("#sample"), /Frame 6 /);
  assert.deepEqual(errors, []);
});

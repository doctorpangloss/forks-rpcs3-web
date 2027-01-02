import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("PPU exit counters distinguish state, hook, instance and bridge even at the same address", async t => {
  const dir = await mkdtemp(join(tmpdir(), "rpcs3-exits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "result.json");
  const row = { pc: 4, flags: 32, state: 3, local: 4, external: 2, hook: 1, missing: 0, bridge: 7 };
  const profile = { startFlip: 1, endFlip: 4, importProfile: { droppedExits: 9,
    chainExits: [{ ...row, thread: 2 }, { ...row, thread: 1, state: 4, bridge: 0 }] } };
  for (const report of [{ spuDispatchProfile: profile }, { result: { spuDispatchProfile: profile } }, profile]) {
    await writeFile(file, JSON.stringify(report));
    const result = JSON.parse(execFileSync(process.execPath, [new URL("./query-profile.mjs", import.meta.url).pathname,
      file, "--ppu-exits", "--top", "1"]));
    assert.equal(result.returns, 21);
    assert.equal(result.dropped, 9);
    assert.equal(result.returnsPerFlip, undefined);
    assert.equal(result.firmware, undefined);
    assert.equal(result.bridge, 7);
    assert.equal(result.threads[0].returns, 11);
    assert.deepEqual(result.targets.state, [{ thread: "0x00000001", pc: "0x00000004", combinedFlags: "0x00000020", count: 4 }]);
  }
});

test("a linked firmware call counts as an AOT entry without adding a dispatcher return", async t => {
  const dir = await mkdtemp(join(tmpdir(), "rpcs3-linked-exits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "result.json");
  const profile = { startFlip: 40, endFlip: 44, importProfile: {
    chainExits: [{ pc: 4, thread: 1, flags: 0, state: 0, local: 2, external: 2, hook: 1, missing: 0, bridge: 15 }],
    calls: [{ transfers: 20, linked: 19, resumed: 18 }, { transfers: 5, linked: 5, resumed: 5 }, { hle: 4 }],
    droppedExits: 0, dropped: 0,
  } };
  const query = async () => {
    await writeFile(file, JSON.stringify(profile));
    return JSON.parse(execFileSync(process.execPath, [new URL("./query-profile.mjs", import.meta.url).pathname,
      file, "--ppu-exits", "--top", "1"]));
  };
  const result = await query();
  assert.equal(result.returnsPerFlip, 1.25);
  assert.deepEqual(result.firmware, { transfers: 25, linked: 24, resumed: 23, dropped: 0,
    linkedPerFlip: 6, resumedPerFlip: 5.75 });
  profile.importProfile.dropped = 1;
  assert.equal((await query()).firmware.linkedPerFlip, undefined);
  profile.endFlip = 40;
  assert.equal((await query()).returnsPerFlip, undefined);
});

test("pad comparison separates applied changes, guest reports, missing samples and timing", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-pad-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const browser = join(directory, "gameplay-summary.json"), native = join(directory, "native-flips.json");
  function change(frame, leftX = 128, delay = 0) {
    const requested = { frame, leftX, leftY: 128, rightX: 128, rightY: 128, digital1: 0, digital2: 0 };
    return { requested, appliedFrame: frame, firstReport: { ...requested, frame: frame + delay } };
  }
  const actual = [change(4), change(5, 128, 1), change(7), change(7, 255), change(9, 128, 2), change(10)];
  actual[2].firstReport.leftY = 0;
  const reference = [change(5), change(6), change(7), change(7, 255), change(9)];
  await writeFile(native, JSON.stringify({ padDelivery: reference }));
  await writeFile(browser, JSON.stringify({ result: { shutdown: { padDelivery: actual } } }));
  const run = () => JSON.parse(execFileSync(process.execPath, [new URL("./query-profile.mjs", import.meta.url).pathname,
    browser, "--pad-reference", native, "--gameplay-start-flip", "5", "--gameplay-end-flip", "10"], { stdio: "pipe" }));
  assert.deepEqual(run(), { actual: 4, reference: 5, scheduledMatches: 4, appliedAtSameFlip: 4,
    matchingReports: 2, matchingReportTimes: 1, differentReports: 1, missingReports: 1, differentSchedule: 1,
    firstDifference: { reference: reference[1] } });
  const shifted = [change(15), change(16, 128, 1), change(17), change(17, 255), change(19)];
  await writeFile(browser, JSON.stringify({ shutdown: { padDelivery: shifted },
    introReplayMatch: { flip: 14, referenceFlip: 4, offset: 10 } }));
  assert.deepEqual(run(), { actual: 5, reference: 5, scheduledMatches: 5, appliedAtSameFlip: 5,
    matchingReports: 5, matchingReportTimes: 4, differentReports: 0, missingReports: 0, differentSchedule: 0,
    firstReportDelayDifference: { frame: 6, actual: 7, reference: 6 } });
  await writeFile(browser, JSON.stringify({ padDelivery: [change("5")] }));
  assert.throws(run, /Invalid pad change frame/);
  await writeFile(browser, JSON.stringify({ padDelivery: actual }));
  await writeFile(native, "{}");
  assert.throws(run, /Pad delivery missing/);
});

test("SPU source attribution starts at the sampled function and never bills its parent twice", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-spu-owners-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profile = join(directory, "sample.json");
  const catalog = join(directory, "catalog.json");
  const outer = "__spu-0x028e0-ABC", inner = "__spu-0x028e0-DEF", absent = "__spu-0x03000-Y";
  const nodes = ["(root)", outer, inner, "spu_web_copy_dma", absent].map((functionName, i) => ({
    id: i + 1, callFrame: { functionName, url: "" }, children: [[2, 5], [3], [4], [], []][i],
  }));
  await writeFile(profile, JSON.stringify({ nodes, samples: [2, 3, 3, 4, 5], timeDeltas: [0, 10, 10, 10, 10], startTime: 0, endTime: 40 }));
  await writeFile(catalog, JSON.stringify([{ symbol: outer, source: "outer.ls" }, { symbol: inner, source: "inner.ls" }]));
  const query = new URL("./query-profile.mjs", import.meta.url);
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [query.pathname, profile, ...args]));
  const result = run("--callers-regex", "^(__spu-|spu_web_)", "--spu-catalog", catalog, "--depth", "5");
  assert.equal(result.samples, 5);
  assert.equal(result.programSamples, 5);
  assert.equal(result.attributedSamples, 4);
  assert.equal(result.directProgramSamples, 4);
  assert.equal(result.helperProgramSamples, 1);
  assert.deepEqual(result.sources, [{ source: "inner.ls", samples: 3 }, { source: "outer.ls", samples: 1 }]);
  assert.deepEqual(result.unidentifiedPrograms, [{ symbol: absent, samples: 1 }]);
  const automatic = run("--spu-catalog", catalog, "--depth", "5");
  assert.equal(automatic.programSamples, result.programSamples);
  assert.deepEqual(automatic.sources, result.sources);
  // The ordinary --callers interface still means callers, excluding the leaf.
  assert.equal(run("--callers", inner, "--depth", "1").callers[0].caller, outer);
});

test("group SPU transitions by full source identity and retain the unfiltered denominator", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-edge-query-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profile = join(directory, "edges.json");
  const catalog = join(directory, "catalog.json");
  const a = { symbol: "__spu-0x00400-A" }, b = { symbol: "__spu-0x00400-B" }, c = { symbol: "unknown" };
  await writeFile(catalog, JSON.stringify([{ ...a, source: "first.ls" }, { ...b, source: "second.ls" }]));
  await writeFile(profile, JSON.stringify({
    schemaVersion: 1, samples: 10, dropped: 1, beginFrames: [10, 10], endFrames: [30, 30],
    edges: [{ from: a, to: b, samples: 6 }, { from: b, to: c, samples: 3 }, { from: c, to: b, samples: 1 }],
  }));
  const query = new URL("./query-profile.mjs", import.meta.url);
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [query.pathname, profile, "--spu-catalog", catalog, ...args]));
  const result = run("--search", "first.ls");
  assert.deepEqual(result.beginFrames, [10, 10]);
  assert.deepEqual(result.endFrames, [30, 30]);
  assert.equal(result.matchingSamples, 6);
  assert.equal(result.matches[0].toSource, "second.ls");
  assert.deepEqual(result.sources, [{ source: "first.ls", samples: 6, share: 0.6 }]);
  assert.deepEqual(run().sources.at(-1), { source: "<unresolved>", samples: 1, share: 0.1 });
});

test("report FPS prefers the runner summary and labels both windows", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-query-profile-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = join(directory, "report.json");
  const frames = Array.from({ length: 4 }, (_, i) => ({
    emuFlipId: i + 1, hostTimeMs: (i + 1) * 35.7, spuInstructions: 0, ppuInstructions: 0,
    directStats: { draws: (i + 1) * 1000 },
  }));
  await writeFile(report, JSON.stringify({ result: { ok: true, frames } }));
  await writeFile(join(directory, "gameplay-summary.json"), JSON.stringify({
    fps: 26.76, gameplayFlips: 1935, msPerFrame: { unobserved: 106 },
  }));
  const query = new URL("./query-profile.mjs", import.meta.url);
  const result = JSON.parse(execFileSync(process.execPath, [query.pathname, report], { encoding: "utf8" }));
  assert.equal(result.gameplayFps, 26.76);
  assert.equal(result.reportGameplayFps, 28.01);
  assert.equal(result.summaryUnobservedFlips, 106);
  assert.match(result.fpsSource, /gameplay-summary\.json/);
});

test("native subwindows match the selected flip range and reject missing intervals", async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-windows-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = join(directory, "native-flips.json");
  const query = new URL("./query-profile.mjs", import.meta.url);
  const frames = [0, 5, 15, 45, 95, 110].map((ms, i) => ({
    emuFlipId: 10 + i, monotonicUs: 1000 * ms, drawCalls: [0, 9999, 10, 300, 700, 20][i],
  }));
  async function split(samples) {
    await writeFile(report, JSON.stringify({ flips: { schemaVersion: 2, frames: samples, inputEntriesApplied: 13 } }));
    return JSON.parse(execFileSync(process.execPath, [query.pathname, report, "--replay-window",
      "--gameplay-start-flip", "12", "--gameplay-end-flip", "14", "--window-flips", "2"], { stdio: "pipe" }));
  }
  const result = await split(frames);
  assert.equal(result.inputEntriesApplied, 13);
  assert.equal(result.drawCount, 1010);
  assert.deepEqual(result.windows.map(w => [w.openingFlip, w.closingFlip, w.flips, w.elapsedMs, w.fps,
    w.drawCount, w.drawActivity.coverage, w.inputEntriesApplied]), [
    [11, 13, 2, 40, 50, 310, 0.5, undefined],
    [13, 14, 1, 50, 20, 700, 1, undefined],
  ]);
  await assert.rejects(split(frames.filter(f => f.emuFlipId !== 12)), /Invalid native flip interval ending at 13/);
  await assert.rejects(split(frames.with(3, frames[2])), /Invalid native flip interval ending at 12/);
});

test("native replay windows use per-flip draws without moving the timing endpoints", async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-draws-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = join(directory, "native-flips.json");
  const query = new URL("./query-profile.mjs", import.meta.url);
  async function read(draws, ...args) {
    const frames = draws.map((drawCalls, i) => ({ emuFlipId: i + 1, monotonicUs: (i + 1) * 40_000, drawCalls }));
    await writeFile(report, JSON.stringify({ schemaVersion: 2, frames }));
    return JSON.parse(execFileSync(process.execPath, [query.pathname, report, "--replay-window",
      "--gameplay-start-flip", "2", "--gameplay-end-flip", "4", ...args]));
  }
  const complete = await read([9999, 1, 300, 500, 777]);
  assert.equal(complete.fps, 25);
  assert.equal(complete.drawCount, 801);
  assert.equal(complete.drawsPerFlip, 267);
  assert.equal(complete.firstHeavyDrawFlip, 3);
  assert.deepEqual(complete.drawActivity, {
    thresholdPerFlip: 300, observedIntervals: 3, intervalsAtOrAboveThreshold: 2, coverage: 2 / 3,
  });
  const partial = await read([0, 300, null, 640], "--gameplay-anchor-dpf", "600");
  assert.equal(partial.firstHeavyDrawFlip, 4);
  assert.equal(partial.drawActivity.observedIntervals, 2);
  assert.equal(partial.drawActivity.coverage, 1 / 3);
  assert.equal(partial.drawCount, undefined);
  const empty = await read([0, 1, 0, 1]);
  assert.equal(empty.firstHeavyDrawFlip, null);
  assert.equal(empty.drawActivity.coverage, 0);
  const legacy = await read([undefined, undefined, undefined, undefined]);
  assert.equal(legacy.fps, complete.fps);
  assert.equal(legacy.drawActivity, undefined);
});

test("browser windows share counters, keep a partial tail and match single-window timings", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-browser-windows-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = join(directory, "report.json");
  const query = new URL("./query-profile.mjs", import.meta.url);
  const frames = [10, 11, 12, 13, 14, 15].map((emuFlipId, i) => ({
    emuFlipId, hostTimeMs: [0, 50, 100, 180, 300, 400][i], directStats: { draws: i * 500 },
    ppuAotDispatches: i * 5, spuAotTable: { dispatches: i < 3 ? i * 20 : i - 3,
      spursSelector: { mode: "chain", calls: 200 + i * 9, continuations: 50 + i * 7, retries: i < 3 ? 2 : 1 } },
  }));
  const result = { frames, flipTimings: frames.map(({ emuFlipId, hostTimeMs }) => ({ emuFlipId, hostTimeMs })),
    gpuCompletions: frames.map(({ emuFlipId, hostTimeMs }) => ({ frame: emuFlipId + 32, hostTimeMs })),
    chromeFrames: frames.map(({ emuFlipId, hostTimeMs }) => ({ presented: emuFlipId, hostTimeMs })) };
  const run = (start, end, ...args) => JSON.parse(execFileSync(process.execPath, [query.pathname, report,
    "--replay-window", "--gameplay-start-flip", String(start), "--gameplay-end-flip", String(end), ...args],
    { stdio: "pipe" }));
  await writeFile(report, JSON.stringify({ result }));
  const full = run(11, 15, "--window-flips", "2");
  assert.deepEqual(full.windows.map(w => [w.openingFlip, w.closingFlip, w.flips, w.fps, w.ppuAotDispatchesPerSecond]),
    [[10, 12, 2, 20, 100], [12, 14, 2, 10, 50], [14, 15, 1, 10, 50]]);
  assert.equal(full.windows[1].spuAotDispatches, undefined);
  assert.deepEqual(full.windows[1].spursSelector, { mode: "chain", calls: 18, continuations: 14 });
  assert.equal(full.spursSelector.calls, 45);
  assert.equal(full.windows.reduce((n, w) => n + w.drawCount, 0), full.drawCount);
  const single = run(13, 14);
  assert.deepEqual(full.windows[1].msPerFrame, single.msPerFrame);
  assert.deepEqual(full.windows[1].notificationGapsMs, single.notificationGapsMs);
  assert.deepEqual(full.windows[1].gpuCompletionGapsMs, single.gpuCompletionGapsMs);
  assert.equal(single.gpuCompletionGapsMs.max, 120);
  assert.equal(full.windows[1].notificationGapsMs.samples, 2);
  assert.equal(full.windows[1].msPerFrame.gapsOver100Ms, 1);
  assert.throws(() => run(11, 15, "--window-flips", "0"), /positive window size/);
  await writeFile(report, JSON.stringify({ frames: frames.filter(f => f.emuFlipId !== 12) }));
  assert.throws(() => run(11, 15, "--window-flips", "2"), /Missing window counter sample at flip 12/);
  const sparse = run(11, 15, "--window-flips", "3");
  assert.equal(sparse.windows[0].msPerFrame.unobserved, 2);
  assert.equal(sparse.windows[1].msPerFrame.unobserved, 0);
});

test("report without a sibling summary keeps its own FPS", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-query-profile-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = join(directory, "report.json");
  const frames = Array.from({ length: 4 }, (_, i) => ({
    emuFlipId: i + 1, hostTimeMs: (i + 1) * 40, spuInstructions: 0, ppuInstructions: 0,
    directStats: { draws: (i + 1) * 1000 },
  }));
  await writeFile(report, JSON.stringify({ result: { ok: true, frames } }));
  const query = new URL("./query-profile.mjs", import.meta.url);
  const result = JSON.parse(execFileSync(process.execPath, [query.pathname, report], { encoding: "utf8" }));
  assert.equal(result.fpsSource, undefined);
  assert.ok(result.gameplayFps > 0);
});

test("timing-only Safari reports retain the measured window without deriving gameplay from draw counts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-query-profile-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = join(directory, "ipad.summary.json");
  const cadence = { firstFlip: 3000, lastFlip: 3600, intervals: 600, rafWithNotificationPerSecond: 29.8 };
  await writeFile(report, JSON.stringify({
    completed: true, cadence, emulation: { flips: 600, elapsedMs: 20000, fps: 30 }, telemetry: "timing",
    lastStatus: { frames: 3612, ppuInstructions: 0, spuInstructions: 0, spuHot: { compiled: 0 } },
  }));
  const query = new URL("./query-profile.mjs", import.meta.url);
  const result = JSON.parse(execFileSync(process.execPath, [query.pathname, report], { encoding: "utf8" }));
  assert.deepEqual(result.cadence, cadence);
  assert.equal(result.emulation.fps, 30);
  assert.equal(result.totalFrames, 3612);
  assert.equal(result.runtimeSpuBlocks, 0);
  assert.equal(result.gameplayFps, undefined);
});

test("SPU call query reports changed big-endian words and full register lanes", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-spu-call-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const capture = join(directory, "call.ls");
  const lsSize = 0x40000;
  const ls = Buffer.alloc(lsSize * 2);
  const regs = Buffer.alloc(128 * 16 * 2);
  ls.writeUInt32BE(0x12345678, 0x3dc00);
  ls.writeUInt32BE(0x87654321, lsSize + 0x3dc00);
  for (const base of [0, 128 * 16]) {
    regs.writeUInt32LE(0x3fd50, base + 16 + 12);
    for (let lane = 0; lane < 4; lane++) regs.writeUInt32LE(lane + 1, base + 3 * 16 + lane * 4);
  }
  await Promise.all([writeFile(capture, ls), writeFile(`${capture}.gpr`, regs)]);
  const query = new URL("./query-profile.mjs", import.meta.url);
  const result = JSON.parse(execFileSync(process.execPath, [query.pathname, capture, "--spu-call", "--vector-registers", "3", "--ls-diff", "--top", "1"]));
  assert.equal(result.changedWordCount, 1);
  assert.deepEqual(result.changedWords, [{ address: "0x3dc00", before: "0x12345678", after: "0x87654321" }]);
  assert.deepEqual(result.entry.vectorRegisters.r3, ["00000001", "00000002", "00000003", "00000004"]);
});

test("desktop summary and replay-window use the same endpoints even with a faster automatic stretch", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-desktop-window-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = join(directory, "result.json");
  const gameplayWindow = {
    start: 3851, end: 4450, flips: 600, draws: 672000, elapsedMs: 37500, fps: 16,
    msPerFrame: { samples: 598, unobserved: 2, mean: 62.5 }, drawActivity: { coverage: 0.99 },
  };
  await writeFile(report, JSON.stringify({ ok: true, gameplayWindow, introStartFlip: 1790, introSetupFlip: 1300,
    spursSelector: { mode: "chain", calls: 200, continuations: 189 }, webgpu: { stats: { droppedPackets: 0 } },
    earlyDelivery: { expected: 50, matched: 50, verified: true }, strictAotVerified: true,
    gameplay: { fps: 29.99, meanMsPerFrame: 33.34, stretchFrames: 1400 } }));
  await writeFile(join(directory, "gameplay-summary.json"), JSON.stringify({ fps: 24, gameplayFlips: 20 }));
  const query = new URL("./query-profile.mjs", import.meta.url);
  const read = (...flags) => JSON.parse(execFileSync(process.execPath, [query.pathname, report, ...flags], { encoding: "utf8" }));
  const result = read();
  const replay = read("--replay-window");
  assert.equal(result.gameplayFlips, 600);
  assert.equal(result.gameplayFlips, replay.flips);
  assert.equal(result.gameplayFps, 16);
  assert.equal(result.gameplayFps, replay.fps);
  assert.equal(result.meanMsPerFrame, 62.5);
  assert.equal(result.gameplayDraws, 672000);
  assert.equal(result.gameplayWindow.msPerFrame.unobserved, 2);
  assert.equal(result.introStartFlip, 1790);
  assert.equal(result.introSetupFlip, 1300);
  assert.equal(result.earlyDelivery.matched, 50);
  assert.equal(result.spursSelector.continuations, 189);
  assert.equal(result.droppedPackets, 0);
  assert.equal(result.strictAotVerified, true);
  assert.match(result.fpsSource, /desktop/);
  const replaySamples = Array.from({ length: 601 }, (_, i) => ({
    emuFlipId: 3850 + i, hostTimeMs: i * 62.5, directStats: { draws: 777 + i * 1120 },
  }));
  await writeFile(report, JSON.stringify({ ok: true, gameplayWindow, replaySamples }));
  assert.equal(read("--replay-window").fps, replay.fps);
  const split = read("--replay-window", "--window-flips", "120", "--gameplay-start-flip", "3851", "--gameplay-end-flip", "4450");
  assert.deepEqual(split.windows.map(w => w.drawCount), Array(5).fill(134400));
});

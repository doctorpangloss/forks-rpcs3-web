import test from "node:test";
import assert from "node:assert/strict";
import { playbackPlan, playbackSize, presentationCanvas } from "../public/rpcs3-runtime-session.mjs";
import { createFpsMeter, formatHudStatus } from "../public/rpcs3-fps-meter.mjs";
import { displayTiming, emulationRate, playbackCadence, playbackInterruption, probeCanvas, probeGuestThreads, sampleTouch } from "../scripts/playback-cadence.mjs";
import { summarizeRsxTimings } from "../scripts/rsx-frame-budget.mjs";

test("an identical URL after a WebContent restart cannot finish an interrupted run", () => {
  const playing = { frames: 3508, origin: 1000, state: "running" };
  assert.equal(playbackInterruption(undefined, playing), undefined);
  assert.equal(playbackInterruption(playing, playing), undefined);
  assert.equal(playbackInterruption(playing, { ...playing, frames: 3509 }), undefined);
  assert.match(playbackInterruption(playing, { ...playing, origin: 2000 }), /replaced/);
  assert.match(playbackInterruption(playing, { ...playing, frames: 0 }), /3508/);
  assert.match(playbackInterruption(playing, { ...playing, state: "booting" }), /3508/);
});

test("display phase pairs matching flips and keeps early and late updates at 30 Hz", () => {
  const benchmark = {
    flipSamples: [{ flipId: 1, t: 98 }, { flipId: 2, t: 131 + 1/3 }, { flipId: 4, t: 198 }],
    notificationSamples: [{ flipId: 1, t: 100, dt: 33.33 }, { flipId: 2, t: 150, dt: 50 },
      { flipId: 3, t: 166.67, dt: 16.67 }, { flipId: 4, t: 200, dt: 33.33 }],
  };
  const [a, b] = displayTiming(benchmark, 1, 4, 2, [{ flipId: 2, submit: 125, done: 130, waitMs: 3 }]);
  assert.deepEqual([a.count, a.late, a.early, a.phase60Ms, a.concentration], [2, 1, 0, -2, 1]);
  assert.equal(a.submitToRafMs.p50, 25);
  assert.equal(a.submitToDoneMs.p50, 5);
  assert.equal(a.waitMs.p50, 3);
  assert.equal(b.count, 1);
  assert.equal(b.submitToDoneMs, undefined);
  assert.throws(() => displayTiming(benchmark, 0, 2, 0));
});

test("measuring mobile play uses the regular backing store unless explicitly overridden", () => {
  const size = params => playbackSize(new URLSearchParams(params), { width: 1376, height: 946 }, 2);
  assert.deepEqual(size("benchmark=ipad&telemetry=timing"), size(""));
  assert.deepEqual(size("benchmark=ipad"), { width: 1571, height: 1080 });
  assert.deepEqual(size("surface=720p"), { width: 1280, height: 720 });
  assert.throws(() => size("surface=nope"), /surface/);
});

test("thread sampling separates running guest work from sleeping service threads", async t => {
  const doc = globalThis.document;
  globalThis.document = { hidden: false };
  t.after(() => { if (!doc) delete globalThis.document; else globalThis.document = doc; });
  const api = {
    status: () => ({ state: "running", frames: 1234 }),
    threadSnapshot: async () => ({ threads: [
      "RSX running=1 dma-get=0x2000 dma-put=0x2000 wait-line=0x4000",
      "PPU id=0x00000001 name=Main thread pc=0x0040 lr=0x10 ctr=0x80 state=0x100 current= last=sys_timer_usleep",
      "SPU id=0x00000002 name=service pc=0x1234 state=0x24 current=wait reservation=0x4",
    ].join("\n") }),
  };
  const result = await probeGuestThreads(0, api);
  assert.equal(result.empty, 1);
  assert.equal(result.waitingForPut, 1);
  assert.deepEqual(result.threads[0].runningPc, { "0x0040": 1 });
  assert.deepEqual(result.threads[1].waitingCalls, { wait: 1 });
  assert.equal(result.threads[1].runnableWhileEmpty, 0);
  globalThis.document.hidden = true;
  await assert.rejects(probeGuestThreads(0, api), /Foreground/);
});

test("active SPU profile has one independent window without per-frame reports", () => {
  const plan = params => playbackPlan(new URLSearchParams(params), true);
  const opts = plan("benchmark=1&telemetry=timing&spuProfileStartFlip=3000&spuProfileEndFlip=3600");
  assert.equal(opts.spuProfileStartFlip, 3000);
  assert.equal(opts.spuProfileEndFlip, 3600);
  assert.equal(opts.profile, false);
  assert.equal(opts.transfer, true);
  assert.equal(plan("spuProfileStartFlip=0").spuProfileStartFlip, 0);
  assert.equal(plan("").spuProfileStartFlip, undefined);
  for (const invalid of ["spuProfileEndFlip=4", "spuProfileStartFlip=1&spuProfileEndFlip=1",
    "spuProfileStartFlip=1.2", "spuProfileStartFlip=-1", "benchmark=1&spuProfileStartFlip=2"]) {
    assert.throws(() => plan(invalid), /SPU profiling/);
  }
});

test("RSX wall times use the opening boundary, include long holds and report negative phases", () => {
  const timings = [
    { emuFlipId: 8, monotonicUs: 8000, vblankCount: 12 },
    { emuFlipId: 9, monotonicUs: 41000, vblankCount: 14, phasesUs: { submit: 1100, draw: -42 } },
    { emuFlipId: 10, monotonicUs: 141000, vblankCount: 20, phasesUs: { fifoIdle: 68000, fifoPutWait: 60000 } },
  ];
  const summarize = samples => summarizeRsxTimings({ firstFlip: 8, lastFlip: 10, timings: samples }, 1);
  const result = summarize(timings);
  assert.deepEqual(result.intervalMs, { mean: 66.5, p50: 33, p95: 100, p99: 100, max: 100 });
  assert.deepEqual(result.vblanks, { 2: 1, 6: 1 });
  assert.equal(result.phaseMs.submit.mean, 0.55);
  assert.equal(result.over40ms, 1);
  assert.equal(result.phaseMs.fifoIdle.over40msMean, 68);
  assert.deepEqual(result.clockRegressions, { draw: { samples: 1, minUs: -42, first: 9 } });
  assert.deepEqual(result.worst, [{ flip: 10, elapsedMs: 100, vblanks: 6, phasesMs: { fifoIdle: 68, fifoPutWait: 60 } }]);
  assert.throws(() => summarize(timings.slice(1)), /boundaries/);
  assert.throws(() => summarize([timings[0], timings[0], timings[2]]), /consecutive/);
  assert.throws(() => summarize([{ ...timings[0], monotonicUs: 41001 }, ...timings.slice(1)]), /clock/);
});

test("summarizes multiple waits on one address once per frame and discloses missing spans", () => {
  const stall = (address, durationUs) => ({ address, durationUs });
  const timings = [
    { emuFlipId: 1, monotonicUs: 1 },
    { emuFlipId: 2, monotonicUs: 45001, phasesUs: { semaphoreWait: 19600 },
      longestSemaphore: stall(0x30, 11000), otherSemaphores: [stall(0x40, 5000), stall(0x30, 3000)], omittedSemaphores: 4 },
    { emuFlipId: 3, monotonicUs: 80001, phasesUs: { semaphoreWait: 7800 }, longestSemaphore: stall(0x40, 7000) },
  ];
  const { semaphoreCoverage: coverage } = summarizeRsxTimings({ firstFlip: 1, lastFlip: 3, timings });
  assert.equal(coverage.omitted, 4);
  assert.equal(coverage.longestOnly, 1);
  assert.equal(coverage.retainedMs, 26);
  assert.equal(coverage.totalMs, 27.4);
  assert.deepEqual(coverage.addresses.map(a => [a.address, a.flips, a.spans, a.meanMsPerFrame, a.whenPresentMs.max]),
    [["0x00000030", 1, 2, 7, 14], ["0x00000040", 2, 2, 6, 7]]);
});

test("USB tap calibration reports the viewport and releases its listener on tap or timeout", async () => {
  let listener;
  const window = {
    __rpcs3Playable: {},
    addEventListener(type, cb, capture) {
      assert.equal(type, "pointerdown");
      assert.equal(capture, true);
      listener = cb;
    },
    removeEventListener(type, cb) { assert.equal(cb, listener); listener = undefined; },
  };
  const document = { hidden: false };
  const probe = Function("window", "document", "screen", "innerWidth", "innerHeight", "return (" + sampleTouch + ")")(
    window, document, { width: 1032, height: 1376 }, 1376, 946);
  const pending = probe(1);
  listener({ pointerType: "touch", screenX: 535, screenY: 662, clientX: 535, clientY: 662 });
  assert.deepEqual(await pending, {
    width: 1032, height: 1376, viewport: [1376, 946],
    point: { type: "touch", x: 535, y: 662, clientX: 535, clientY: 662 },
  });
  assert.equal(listener, undefined);
  assert.equal((await probe(0)).point, null);
  assert.equal(listener, undefined);
  document.hidden = true;
  assert.throws(() => probe(1), /foreground/);
});

test("RSX FPS uses the flip delta and elapsed worker time even without a paint", () => {
  const samples = [{ flipId: 3000, t: 50 }, { flipId: 3103, t: 6200 }, { flipId: 3600, t: 20050 }];
  assert.deepEqual(emulationRate(samples, 3000, 3600, 40050), {
    firstFlip: 3000, lastFlip: 3600, flips: 600, reachedEnd: true, exactWindow: true, elapsedMs: 20000, fps: 30,
  });
  assert.equal(emulationRate(samples, 3000, 3601, 40050).fps, 15);
  assert.equal(emulationRate(samples, 3100, 3600).exactWindow, false);
  assert.equal(emulationRate([], 3000, 3600), null);
});

test("JSPI benchmarks preserve the DOM canvas and never enable periodic capture implicitly", () => {
  for (const params of ["", "benchmark=test", "benchmark=test&telemetry=timing", "benchmark=test&captureEvery=20"]) {
    const plan = playbackPlan(new URLSearchParams(params), true);
    const surface = {};
    assert.equal(presentationCanvas({ transferControlToOffscreen: () => surface }, plan.transfer).gpuCanvas, surface);
    assert.equal(plan.capture, undefined);
    assert.equal(plan.profile, params.includes("benchmark") && !params.includes("timing"));
  }
  const explicit = playbackPlan(new URLSearchParams("capture=1&captureEvery=20"), true);
  assert.equal(explicit.transfer, false);
  assert.equal(explicit.capture.every, 20);
  assert.throws(() => playbackPlan(new URLSearchParams("capture=1&captureEvery=-1"), true));
});

const event = (t, flipId, dpf, dropped = 0) => ({ t, flipId, dpf, presented: flipId, dropped });
test("a contiguous interval includes low-draw stalls and counts a coalesced burst once", () => {
  const notificationSamples = [event(0, 1, 0), event(20, 2, 500), event(520, 3, 0), event(540, 5, 400, 1), event(580, 6, 1)];
  const c = playbackCadence({ notificationSamples, flipTimings: [
    { emuFlipId: 2, phasesUs: { draw: 9999 } }, { emuFlipId: 3, phasesUs: { draw: 10 } },
    { emuFlipId: 5, phasesUs: { draw: 20 } },
  ] }, 2, 5, 9999);
  assert.equal(c.elapsedMs, 520);
  assert.equal(c.p95Ms, 500);
  assert.equal(c.gaps250ms, 1);
  assert.equal(c.coalesced, 1);
  assert.equal(c.notificationsPerSecond, 5.77);
  assert.equal(c.rafWithNotificationPerSecond, 3.85);
  assert.equal(c.meanUs.draw, 15);
  assert.equal(c.reachedEnd, true);
  assert.equal(playbackCadence({ notificationSamples }, 7), null);
  assert.throws(() => playbackCadence({ notificationSamples: notificationSamples.reverse() }, 0, Infinity, 1000));
});

test("a terminal freeze contributes to throughput even with no subsequent frame", () => {
  const c = playbackCadence({ notificationSamples: [event(10, 3, 800)] }, 3, 20, 2010);
  assert.equal(c.reachedEnd, false);
  assert.equal(c.rafWithNotificationPerSecond, 0);
  assert.equal(c.maxGapMs, 2000);
  assert.equal(c.gaps250ms, 1);
  assert.equal(c.p99Ms, null);
});

test("one percent low uses the slowest intervals, independent of p99", () => {
  const meter = createFpsMeter();
  for (let i = 0; i <= 100; i++) {
    meter.onPresent();
    meter.onRaf(i === 100 ? 1990 : i * 10);
  }
  const snap = meter.snapshot();
  assert.equal(snap.p99Ms, 10);
  assert.equal(snap.onePercentLowFps, 1);
  assert.match(formatHudStatus("running", snap, 10), /GAP 1000ms · page 1\.0 Hz/);
  assert.match(formatHudStatus("running", snap, 10, "capture"), /GAP 1000ms · bitmap 1\.0 Hz/);
});

test("a 60 Hz probe sees a 1.5 Hz game behind a 30 Hz submission stream", async () => {
  let tick = 0;
  const pixels = [new Uint8ClampedArray(160 * 90 * 4).fill(100), new Uint8ClampedArray(160 * 90 * 4).fill(200)];
  const source = { width: 1280, height: 720 };
  const context = { drawImage(src) { assert.equal(src, source); }, getImageData() { return { data: pixels[Math.floor(tick / 40) % 2] }; } };
  const document = { querySelector: () => source, createElement: () => ({ getContext: () => context }) };
  const window = { __rpcs3Playable: { status: () => ({ frames: tick / 2, presented: tick / 2 }) } };
  const raf = cb => queueMicrotask(() => { cb(tick * 1000 / 60); tick++; });
  // Run in a separate scope like CDP so a dependency on the Node runner fails.
  const probe = Function("document", "window", "requestAnimationFrame", "return (" + probeCanvas + ")")(document, window, raf);
  const stats = await probe(10);
  assert.equal(stats.notificationsPerSecond, 30);
  assert.equal(stats.sampleHz, 60);
  assert.equal(stats.canvasChangesPerSecond, 1.5);
  assert.equal(stats.longestHoldMs, 667);
  assert.equal(stats.holdP95Ms, 666.67);
  assert.equal(stats.holdsOver40ms, 14);
  document.hidden = true;
  await assert.rejects(probe(1), /hidden/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { playbackPlan, presentationCanvas } from "../public/rpcs3-runtime-session.mjs";
import { createFpsMeter, formatHudStatus } from "../public/rpcs3-fps-meter.mjs";
import { emulationRate, playbackCadence, probeCanvas, sampleTouch } from "../scripts/playback-cadence.mjs";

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
  assert.match(formatHudStatus("running", snap, 10), /submit\/rAF/);
  assert.match(formatHudStatus("running", snap, 10, "capture"), /bitmap\/rAF/);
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

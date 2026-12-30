import test from "node:test";
import assert from "node:assert/strict";
import { createFpsMeter, formatHudStatus } from "../public/rpcs3-fps-meter.mjs";

test("closing a game never leaves a stale running frame rate on screen", () => {
  const snap = { fps: 29.5, surfaceHz: 29, p50Ms: 33.3, p95Ms: 50, maxMs: 50 };
  for (const state of ["stopping", "stopped", "failed"]) {
    assert.equal(formatHudStatus(state, snap, 1055), state);
  }
});

test("steady 60 Hz surface notifications report 60.0 fps and 16.7ms", () => {
  const meter = createFpsMeter({ windowSize: 120 });
  let ts = 1000;
  for (let i = 0; i < 61; i++) {
    meter.onPresent();
    meter.onRaf(ts);
    ts += 1000 / 60;
  }
  const snap = meter.snapshot(ts - 1000 / 60);
  assert.equal(snap.surfaceHz, 60.0);
  assert.equal(snap.fps, 0);
  assert.equal(snap.onePercentLowFps, 60.0);
  assert.equal(snap.p50Ms, 16.7);
  assert.equal(snap.p95Ms, 16.7);
  assert.equal(snap.stalls100ms, 0);
  assert.equal(snap.droppedPresents, 0);
});

test("a 1500ms freeze contributes to the interval rate, 1% low, maximum and stall count", () => {
  const meter = createFpsMeter({ windowSize: 120 });
  let ts = 0;
  meter.onPresent();
  meter.onRaf(ts);
  // 50 frames at 33.3ms (30fps), plus one 1500ms freeze
  for (let i = 0; i < 50; i++) {
    ts += 1000 / 30;
    meter.onPresent();
    meter.onRaf(ts);
  }
  ts += 1500;
  meter.onPresent();
  meter.onRaf(ts);

  const snap = meter.snapshot(ts);
  // Total wall time = 50 * 33.333 + 1500 = 3166.7ms over 51 intervals => ~16.1 fps
  assert.ok(snap.surfaceHz < 17 && snap.surfaceHz > 15);
  assert.equal(snap.maxMs, 1500);
  assert.equal(snap.stalls100ms, 1);
  assert.equal(snap.stalls250ms, 1);
  assert.ok(snap.onePercentLowFps < 1, `expected 1% low < 1 fps, got ${snap.onePercentLowFps}`);
});

test("active freeze (>250ms without new present) surfaces live STALL and drops fps to 0 after 1s", () => {
  const meter = createFpsMeter({ windowSize: 120 });
  meter.onPresent();
  meter.onRaf(1000);
  meter.onPresent();
  meter.onRaf(1016.7);

  // 400ms later, no new present
  assert.equal(meter.onRaf(1416.7), true);
  let snap = meter.snapshot(1416.7);
  assert.equal(snap.currentStallMs, 400);
  assert.match(formatHudStatus("running", snap, 700), /STALL 400ms/);

  // 1200ms later, still frozen -> fps drops to 0 instead of showing stale 60 fps
  assert.equal(meter.onRaf(2216.7), true);
  snap = meter.snapshot(2216.7);
  assert.equal(snap.surfaceHz, 0);
  assert.equal(snap.maxMs, 1200);
});

test("coalesced notifications and GPU completion latency are tracked separately", () => {
  const meter = createFpsMeter({ windowSize: 120 });
  // Emulator flips 2 frames per single 33.3ms rAF -> 60 guest fps, 30 displayed fps
  let ts = 0;
  for (let i = 0; i < 31; i++) {
    meter.onGuestFlip(i * 2 + 1, ts);
    meter.onPresent();
    meter.onGuestFlip(i * 2 + 2, ts + 16.6);
    meter.onPresent();
    meter.onRaf(ts);
    meter.onGpuDone(ts + 25, ts);
    ts += 33.333;
  }
  const snap = meter.snapshot(ts - 33.333);
  assert.equal(snap.surfaceHz, 30.0);
  assert.equal(snap.source, "rsx-emu-flip");
  assert.equal(snap.fps, 60);
  assert.equal(snap.coalescedNotifications, snap.droppedPresents);
  assert.ok(snap.guestFps >= 58 && snap.guestFps <= 62, `expected ~60 guestFps, got ${snap.guestFps}`);
  assert.ok(snap.droppedPresents >= 30, `expected >= 30 dropped presents, got ${snap.droppedPresents}`);
  assert.equal(snap.gpuFps, 30.0);
  assert.equal(snap.gpuLatencyP95Ms, 25.0);
  assert.match(formatHudStatus("running", snap, 500), /page 30\.0 Hz · game 60\.0 FPS/);
});

test("a blocked page reports the missed updates even after five guest flips arrive together", () => {
  const meter = createFpsMeter();
  const step = i => {
    const ts = i * (1000 / 30);
    meter.onGuestFlip(i + 1, ts);
    meter.onPresent();
    if (i <= 120 || i >= 125) meter.onRaf(ts);
  };
  for (let i = 0; i <= 125; i++) step(i);
  const snap = meter.snapshot();
  assert.equal(snap.fps, 30);
  assert.equal(snap.coalescedNotifications, 4);
  assert.ok(snap.recentSurfaceHz < 23, String(snap.recentSurfaceHz));
  assert.match(formatHudStatus("running", snap, 500), /^GAP 167ms · page 2\d\.\d Hz · game 30\.0 FPS/);
  for (let i = 126; i <= 155; i++) step(i);
  assert.equal(meter.snapshot().recentSurfaceHz, 30);
  assert.match(formatHudStatus("running", meter.snapshot(), 500), /GAP 167ms/);
  for (let i = 156; i <= 202; i++) step(i);
  assert.doesNotMatch(formatHudStatus("running", meter.snapshot(), 500), /GAP/);
  meter.reset();
  assert.equal(meter.snapshot().recentSurfaceHz, 0);
  assert.equal(meter.snapshot().recentGapMs, 0);
});

test("GPU completions expire on the page clock when the worker freezes", () => {
  const meter = createFpsMeter();
  meter.onGpuDone(100, 80, 90100);
  meter.onGpuDone(140, 115, 90143);
  assert.equal(meter.snapshot(90150).gpuFps, 25);
  assert.equal(meter.snapshot(91143).gpuFps, 0);
  assert.equal(meter.snapshot(134000).gpuFps, 0);
  meter.reset();
  assert.equal(meter.snapshot(90300).gpuFps, 0);
});

test("guest rate weights the full flip count when a worker batches status messages", () => {
  const meter = createFpsMeter();
  meter.onGuestFlip(1, 0);
  meter.onGuestFlip(31, 500);
  meter.onGuestFlip(32, 600);
  assert.equal(meter.snapshot(600).fps, 60);
  meter.onGuestFlip(32, 950); // Repeated status does not restart the timer.
  meter.onGuestFlip(36, 1000);
  assert.equal(meter.snapshot(1000).fps, 10);
  assert.equal(meter.snapshot(2100).fps, 0);
  meter.reset();
  assert.equal(meter.snapshot(0).fps, 0);
});

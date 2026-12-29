import test from "node:test";
import assert from "node:assert/strict";
import { createFpsMeter, formatHudStatus } from "../public/rpcs3-fps-meter.mjs";

test("steady 60 FPS compositor presentation reports 60.0 fps and 16.7ms", () => {
  const meter = createFpsMeter({ windowSize: 120 });
  let ts = 1000;
  for (let i = 0; i < 61; i++) {
    meter.onPresent();
    meter.onRaf(ts);
    ts += 1000 / 60;
  }
  const snap = meter.snapshot(ts - 1000 / 60);
  assert.equal(snap.fps, 60.0);
  assert.equal(snap.onePercentLowFps, 60.0);
  assert.equal(snap.p50Ms, 16.7);
  assert.equal(snap.p95Ms, 16.7);
  assert.equal(snap.stalls100ms, 0);
  assert.equal(snap.droppedPresents, 0);
});

test("21 FPS with a 1500ms freeze reports honest fps, 1% low, maxMs, and stall count", () => {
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
  assert.ok(snap.fps < 17 && snap.fps > 15, `expected ~16.1 fps, got ${snap.fps}`);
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
  assert.equal(snap.fps, 0);
  assert.equal(snap.maxMs, 1200);
});

test("dropped presents (guestFps > display fps) and GPU completion latency are tracked separately", () => {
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
  assert.equal(snap.fps, 30.0);
  assert.ok(snap.guestFps >= 58 && snap.guestFps <= 62, `expected ~60 guestFps, got ${snap.guestFps}`);
  assert.ok(snap.droppedPresents >= 30, `expected >= 30 dropped presents, got ${snap.droppedPresents}`);
  assert.equal(snap.gpuFps, 30.0);
  assert.equal(snap.gpuLatencyP95Ms, 25.0);
  assert.match(formatHudStatus("running", snap, 500), /30\.0 fps \(emu 60\.0\)/);
});

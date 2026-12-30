import test from "node:test";
import assert from "node:assert/strict";
import { compareImages, measureWindow } from "../scripts/measure-recorded-gameplay.mjs";

test("timestamp spacing, repeated pictures and animation without camera movement are distinct", () => {
  const samples = [0, 1, 3, 4, 6, 8, 9, 12].map(tick => ({
    time: tick / 60, difference: tick % 3 ? 0.09 : 6,
    shift: tick === 6 ? 5 : 0, improvement: tick === 6 ? 0.8 : 0,
  }));
  const measured = measureWindow(samples, 0, 0.2, 0.5);
  assert.equal(measured.imageChanges, 3);
  assert.equal(measured.changesPerSecond, 15);
  assert.equal(measured.horizontalSteps, 1);
  assert.deepEqual(measured.gapsMs, { 50: 2 });
  assert.equal(measured.longestHoldMs, 50);
  assert.equal(measured.largestRepeatDifference, 0.09);
  assert.equal(measured.smallestChangeDifference, 6);
  assert.throws(() => measureWindow(samples, 0, 1, 0.5), /cover/);
  assert.throws(() => measureWindow([samples[0], ...samples], 0, 0.2, 1), /timestamp/);
});

test("a terminal hold is visible in the window even with no more image changes", () => {
  const samples = [{ time: 0 }, { time: 0.05, difference: 12 }, { time: 1, difference: 0 }];
  assert.equal(measureWindow(samples, 0, 1, 0.5).longestHoldMs, 950);
  assert.equal(measureWindow(samples, 0.1, 1, 0.5).longestHoldMs, 900);
});

test("match camera movement in both directions and reject a flat or repeated scene", () => {
  const width = 128, height = 24;
  const frame = dx => Uint8Array.from({ length: width * height }, (_, i) => {
    const x = (i % width) - dx;
    return (x * x + 53 * x + Math.floor(i / width)) & 255;
  });
  for (const dx of [-5, 4, 0]) {
    const result = compareImages(frame(0), frame(dx), width, height);
    assert.equal(result.shift, dx);
    assert.equal(result.improvement, dx ? 1 : 0);
  }
  assert.equal(compareImages(frame(0).fill(77), frame(0).fill(72), width, height).shift, 0);
});

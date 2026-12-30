import assert from "node:assert/strict";
import test from "node:test";
import { padFrameGaps } from "./pad-frame-gaps.mjs";

const trace = { flipCounter: 34, entries: [
  { frame: 1, digital2: 64 },
  { frame: 3, digital2: 64, leftX: 0 },
  { frame: 8, digital2: 96 },
  { frame: 10, digital2: 96, leftX: 255 },
  { frame: 12, digital2: 0 },
  { frame: 15, digital2: 32 },
] };
const flipSamples = Array.from({ length: 34 }, (_, i) => ({ flipId: i + 1, t: (i + 1) * 1000 / 30 }));
const notificationSamples = flipSamples.filter(({ flipId }) => flipId < 8 || flipId >= 12)
  .map(x => ({ ...x, dpf: 550 }));
const benchmark = { flipSamples, notificationSamples, observationDrops: 0 };

test("matches actual GPU timestamps inside a long page gap even when the press was delivered late", () => {
  const gpu = flipSamples.map(({ flipId, t }) => ({ flipId, submit: t - 4, done: t + 2, waitMs: 1.5 }));
  const press = { flipCounter: 34, entries: [{ frame: 11, digital2: 32 }] };
  const first = rows => padFrameGaps(press, benchmark, 10, 33, rows).presses[0];
  assert.deepEqual(first(gpu).pageGap, { flipId: 12, ms: 166.67,
    submissions: [29.33, 62.67, 96, 129.33, 162.67],
    completions: [2, 35.33, 68.67, 102, 135.33] });
  assert.equal(first(gpu).displayWait[0][1], 1.5);
  assert.equal(first(gpu.slice(10)).pageGap, undefined);
  assert.equal(first([]).pageGap, undefined);
});

test("separates distinct gamepad presses from held controls and analog changes", () => {
  const result = padFrameGaps(trace, benchmark, 3);
  assert.deepEqual(result.presses.map(p => [p.frame, p.button]), [[8, "circle"], [15, "circle"]]);
  assert.equal(result.totalPresses, 2);
  assert.equal(result.last, 34);
  assert.equal(result.worstGuest[0].ms, 33.33);
  assert.deepEqual(result.worstSurface[0], { flipId: 12, ms: 166.67, advance: 5, draws: 550 });
  assert.deepEqual(result.presses[0].surface.find(row => row[0] === 4), [4, 166.67, 5, 550]);
  assert.equal(result.presses[1].surface.some(row => row[1] > 100), false);
});

test("the finite window includes simultaneous buttons and marks gaps in observation", () => {
  const result = padFrameGaps({ flipCounter: 50, entries: [{ frame: 1, digital2: 144 }] },
    { ...benchmark, observationDrops: 3, notificationSamples: [] }, 1, 4);
  assert.equal(result.observationDrops, 3);
  assert.equal(result.last, 4);
  assert.equal(result.flips, 3);
  assert.equal(result.notifications, 0);
  assert.deepEqual(result.presses.map(p => p.button), ["triangle", "square"]);
  assert.deepEqual(result.presses[0].surface, []);
  assert.ok(result.presses[1].guest.every(([delta]) => delta <= 3));
});

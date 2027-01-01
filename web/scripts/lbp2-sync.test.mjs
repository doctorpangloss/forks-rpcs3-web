import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFramePipeline, createLbp2IntroReplay, replayFrameLimit } from "../public/rpcs3-runtime-session.mjs";
import { earlyLbp2Inputs, readLbp2Sync } from "./write-lbp2-trace.mjs";

const entries = earlyLbp2Inputs(2600);
const sequence = [338, 336, 318, 313, 313, 311, 309, 309];
test("end at the matched measurement while retaining the frame budget and later diagnostics", () => {
  const options = { lbp2Sync: {}, frames: 5850, pipelineWindowEnd: 2850, pipelineEnd: 2851 };
  const match = { offset: 1200 };
  assert.equal(replayFrameLimit(options), 5850);
  assert.equal(replayFrameLimit(options, match), 4050);
  assert.equal(replayFrameLimit(options, { offset: 3400 }), 5850);
  assert.equal(replayFrameLimit({ ...options, frameTiming: "pipeline" }, match), 4051);
  assert.equal(replayFrameLimit({ ...options, presentationHashFrame: 4080 }, match), 5280);
  assert.equal(replayFrameLimit({ ...options, captureRgba: true }, match), 5850);
  assert.equal(replayFrameLimit({ ...options, lbp2Sync: undefined }, match), 5850);
});

async function reference(t, change = () => {}) {
  const dir = await mkdtemp(join(tmpdir(), "lbp2-sync-"));
  t.after(() => rm(dir, { recursive: true }));
  const report = {
    schemaVersion: 2, dropped: 0,
    padDelivery: [{ requested: { frame: 1320, digital1: 8 }, appliedFrame: 1320, firstReport: { frame: 1320, digital1: 8 } }],
    frames: Array.from({ length: 180 }, (_, i) => ({ emuFlipId: 1320 + i, drawCalls: sequence[i - 20] ?? 1 })),
  };
  change(report);
  const file = join(dir, "native-flips.json");
  await writeFile(file, JSON.stringify(report));
  return readLbp2Sync(file, entries);
}

test("one Start, a delayed 3D transition and a matching profiler window", async t => {
  const sync = await reference(t);
  const replay = createLbp2IntroReplay(entries, sync);
  const batches = [];
  let draws = 0;
  for (let i = 1; i < 2000; i++) {
    const queued = replay.update(i, draws += i <= 1200 ? 17 : sequence[i - 1640] ?? 1);
    if (queued) batches.push(queued);
    if (i < 1647) assert.equal(replay.match, undefined);
  }
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0].map(p => p.frame), [1320, 1360]);
  assert.deepEqual(replay.match, { flip: 1647, referenceFlip: 1347, offset: 300, draws: sequence });
  assert.equal(batches[1][0].frame, 1800);
  assert.equal(batches[1].find(p => p.leftX !== 128).frame, 2070);
  assert.deepEqual(replay.schedule(1320, undefined, 300), [...replay.initial, ...batches.flat()]);
  const recorder = createFramePipeline(2250, 2851, 2251, 2850);
  for (const match of [undefined, replay.match, replay.match]) recorder.align(match);
  assert.deepEqual(recorder.data, { first: 2550, last: 3151, start: 2551, end: 3150, events: [], dropped: 0 });
});

test("a missing flip breaks a match even with equal cumulative draw deltas", async t => {
  const replay = createLbp2IntroReplay(entries, await reference(t));
  let draws = 0;
  for (let i = 1; i <= 1800; i++) {
    if (i !== 1643) replay.update(i, draws += i <= 1200 ? 17 : sequence[i - 1640 - Number(i > 1643)] ?? 1);
  }
  assert.equal(replay.match, undefined);
  assert.throws(() => replay.schedule(1320), /Missing native/);
});

test("reject incomplete, ambiguous or incorrectly delivered references", async t => {
  await assert.rejects(reference(t, r => r.frames.splice(4, 1)), /incomplete/);
  await assert.rejects(reference(t, r => r.dropped++), /dropped/);
  await assert.rejects(reference(t, r => r.padDelivery[0].firstReport.frame++), /intro Start/);
  await assert.rejects(reference(t, r => r.padDelivery[0].firstReport.digital1 = 0), /intro Start/);
  await assert.rejects(reference(t, r => r.padDelivery.push(r.padDelivery[0])), /intro Start/);
  await assert.rejects(reference(t, r => sequence.forEach((n, i) => r.frames[70 + i].drawCalls = n)), /unique/);
  await assert.rejects(reference(t, r => r.frames.forEach(f => f.drawCalls = 600)), /unique/);
});

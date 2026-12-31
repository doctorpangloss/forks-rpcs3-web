import { expect, it } from "vitest";
import { processCpuBetween, measureWindow, hostPressureBetween, mlaaWindow, presentationGaps, replayTiming } from "../scripts/performance-metrics.mjs";

it("distinguishes repeated draw counts from coverage without averaging gaps or ambiguous counters", () => {
  const sample = (emuFlipId, draws) => ({ emuFlipId, hostTimeMs: emuFlipId * 10, directStats: { draws } });
  const frames = [sample(0, 1), sample(1, 2), sample(2, 502), sample(3, 1002), sample(3, 1002),
    sample(4, 1502), sample(4, 1501), sample(5, 2001), sample(7, 3001), sample(8, 0), sample(9, 700), sample(10, 800)];
  expect(replayTiming(frames[1], frames.at(-2), frames).drawDistribution).toEqual({
    samples: 3, distinct: 2, common: [{ draws: 500, flips: 2 }, { draws: 700, flips: 1 }],
  });
});

it("links gaps to the adjacent samples and preserves coalescing, duplicate and reset boundaries", () => {
  const frame = (emuFlipId, hostTimeMs, draws, padScheduleApplied) =>
    ({ emuFlipId, hostTimeMs, directStats: { draws }, padScheduleApplied });
  const frames = [frame(1, 0, 3, 1), frame(2, 1200, 5, 2), frame(3, 1250, 12, 2),
    frame(3, 1260, 12, 2), frame(6, 1420, 2, 3), frame(7, 2500, 4, 4)];
  const result = presentationGaps({ frames }, 3, 6, 2);
  expect(result).toMatchObject([
    { flip: 6, flips: 3, ms: 170, inputs: 1, draws: undefined },
    { flip: 3, flips: 1, ms: 50, inputs: 0, draws: 7 },
  ]);
  expect(result[0]).not.toHaveProperty("pressure");
  expect(presentationGaps({ frames }, 3, 6, 1)).toEqual(result.slice(0, 1));
  expect(presentationGaps({ frames }, 4, 5, 1)).toEqual([]);
});

it("keeps grouped callback gaps separate from actual flip timing, including the opening sample", () => {
  const samples = [1000, 1016, 1032, 1140].map((hostTimeMs, i) => ({ emuFlipId: 830 + i, hostTimeMs }));
  const callbacks = [{ hostTimeMs: 996, presented: 4 }, { hostTimeMs: 1001, presented: 5 },
    { hostTimeMs: 1139, presented: 8 }, { hostTimeMs: 1160, presented: 9 }];
  const result = replayTiming(samples[0], samples.at(-1), [samples[0], samples.at(-1)], samples, callbacks);
  expect(result.msPerFrame).toMatchObject({ samples: 3, unobserved: 0, p50: 16, p99: 108, max: 108, gapsOver100Ms: 1 });
  expect(result.notificationGapsMs).toMatchObject({ samples: 1, max: 138, coalesced: 2 });
});

it("never fills missing timings with averages or reuses a notification count as a flip ID", () => {
  const a = { emuFlipId: 10, hostTimeMs: 1200 }, b = { emuFlipId: 15, hostTimeMs: 1400 };
  const result = replayTiming(a, b, [a, b], [a, a, b], [{ t: 45, presented: 10 }, { t: 245, presented: 15 }]);
  expect(result.msPerFrame).toMatchObject({ samples: 0, unobserved: 5, mean: 40, p99: null, max: null });
  expect(result.notificationGapsMs).toBeUndefined();
  expect(replayTiming(undefined, undefined, [])).toEqual({});
});

it("associates first pipeline use only with adjacent flips and monotonic counters", () => {
  const frames = [[0, 0, 4], [1, 120, 5], [2, 160, 5], [4, 340, 8], [5, 425, 1],
    [6, 455, 1], [6, 455, 2], [7, 500, 3]].map(([emuFlipId, hostTimeMs, pipelines]) =>
    ({ emuFlipId, hostTimeMs, directStats: { pipelines } }));
  expect(replayTiming(frames[0], frames.at(-1), frames).pipelineIntervalsMs).toMatchObject({
    withNewPipeline: { samples: 1, gapsOver100Ms: 1, mean: 120 },
    withoutNewPipeline: { samples: 1, gapsOver100Ms: 0, mean: 40 },
    unclassified: 5,
  });
});

it("partitions queue gaps at the fence without double counting overlapping submissions", () => {
  const frames = [{ emuFlipId: 1, hostTimeMs: 0 }, { emuFlipId: 2, hostTimeMs: 600 }];
  const done = [[4, 50], [5, 200, 180], [6, 300, 185], [7, 400, 405], [9, 550, 500]]
    .map(([frame, hostTimeMs, fenceStartMs]) => ({ frame, hostTimeMs, fenceStartMs }));
  expect(replayTiming(frames[0], frames[1], frames, [], [], done).gpuCompletionGapsMs).toMatchObject({
    samples: 3, fenceSamples: 2, nonconsecutive: 1, longestGaps: [
      { frame: 5, gapMs: 150, beforeFenceMs: 130, pendingMs: 20 },
      { frame: 6, gapMs: 100, beforeFenceMs: 0, pendingMs: 100 },
    ],
  });
});

it("distinguishes a late observer from stalled GPU work without filling missing guest intervals", () => {
  const frames = [{ emuFlipId: 22, hostTimeMs: 100 }, { emuFlipId: 26, hostTimeMs: 350,
    captureMs: 248, hostTimings: { waitForPacketsMs: 249 },
    captureBatch: { batchSize: 4, lastWaitMs: 41, waitResult: "ok", hostTasksMs: 207 } },
    { emuFlipId: 28, hostTimeMs: 550 }];
  const done = [[88, 80], [89, 130], [90, 190], [91, 250], [93, 310], [94, 560]]
    .map(([frame, hostTimeMs]) => ({ frame, hostTimeMs }));
  const result = replayTiming(frames[0], frames[2], frames, [], [], done);
  expect(result.msPerFrame).toMatchObject({ samples: 0, unobserved: 6 });
  expect(result.gpuCompletionGapsMs).toMatchObject({
    records: 4, samples: 2, nonconsecutive: 1, max: 60, longestBatches: [
      { from: 22, to: 26, elapsedMs: 250, completions: 4, longestQuietMs: 60, captureMs: 248,
        roundTripMs: 249, captureBatch: { batchSize: 4, lastWaitMs: 41, waitResult: "ok", hostTasksMs: 207 } },
      { from: 26, to: 28, elapsedMs: 200, completions: 0, longestQuietMs: 200 },
    ],
  });
  expect(replayTiming(frames[0], frames[2], frames).gpuCompletionGapsMs).toBeUndefined();
});

it("measures framebuffer skips within the window and distinguishes missing or reset counters from zero", () => {
  const frame = (uploads, reads) => ({ spuAotTable: {
    gpuMlaaSkippedUploads: uploads, gpuMlaaSkippedReadbacks: reads, mlaaThresholdDispatches: 100 * uploads, mlaaThresholdFallbacks: 7,
  } });
  expect(mlaaWindow(frame(30, 30), frame(32, 30))).toEqual({
    spuMlaaDispatches: null, gpuMlaaDispatches: null, gpuMlaaSkippedUploads: 2, gpuMlaaSkippedReadbacks: 0,
    spuMlaaPairDispatches: null, spuMlaaPairFallbacks: null,
    spuMlaaThresholdDispatches: 200, spuMlaaThresholdFallbacks: 0,
    spuMlaaBlendDispatches: null, spuMlaaBlendFallbacks: null,
  });
  expect(mlaaWindow(frame(30, 30), frame(0, 1)).gpuMlaaSkippedUploads).toBeNull();
});

it("sums CPU counters across stable processes without counting process birth history", () => {
  const samples = [
    { hostTimeMs: 1000, processes: [{ id: 1, type: "renderer", cpuTime: 50 }] },
    { hostTimeMs: 2000, processes: [{ id: 1, type: "renderer", cpuTime: 52 }, { id: 2, type: "GPU", cpuTime: 3 }] },
    { hostTimeMs: 3000, processes: [{ id: 1, type: "renderer", cpuTime: 54 }, { id: 2, type: "GPU", cpuTime: 4 }] },
  ];
  expect(processCpuBetween(samples, 1500, 2500)).toEqual({ renderer: 2000, GPU: 500 });
});

it("does not invent individual frame latency from coalesced observations", () => {
  const report = { frames: [
    { emuFlipId: 10, hostTimeMs: 1000, presented: 10, directStats: { draws: 100 } },
    { emuFlipId: 40, hostTimeMs: 2000, presented: 40, directStats: { draws: 400 } },
  ] };
  const result = measureWindow(report, 10, 40);
  expect(result.fps).toBe(30);
  expect(result.drawsPerFrame).toBe(10);
  expect(result.frameIntervals.p95).toBeNull();
  expect(result.observedCpuMsPerFrame).toBeNull();
  expect(result.cpuAccounting).toContain("Not measured");
});

it("distinguishes measured zero CPU from absent or non-overlapping counters", () => {
  const report = { frames: [
    { emuFlipId: 10, hostTimeMs: 1000 },
    { emuFlipId: 20, hostTimeMs: 2000 },
  ], processSamples: [
    { hostTimeMs: 1000, processes: [{ id: 1, type: "renderer", cpuTime: 3 }] },
    { hostTimeMs: 2000, processes: [{ id: 1, type: "renderer", cpuTime: 3 }] },
  ] };
  expect(measureWindow(report, 10, 20).observedCpuMsPerFrame).toBe(0);
  expect(measureWindow({ ...report, processSamples: report.processSamples.slice(0, 1) }, 10, 20).observedCpuMsPerFrame).toBeNull();
  const earlier = report.processSamples.map((s) => ({ ...s, hostTimeMs: s.hostTimeMs - 2000 }));
  expect(measureWindow({ ...report, processSamples: earlier }, 10, 20).observedCpuMsPerFrame).toBeNull();
});


it("measures host pressure from cumulative stalls over the overlapping window", () => {
  const samples = [
    { hostTimeMs: 1000, cpuPressure: "some avg10=99.00 avg60=0.00 avg300=0.00 total=100000\nfull avg10=0 total=0\n" },
    { hostTimeMs: 2000, cpuPressure: "some avg10=99.00 avg60=0.00 avg300=0.00 total=300000\n" },
    { hostTimeMs: 3000, cpuPressure: "some avg10=99.00 avg60=0.00 avg300=0.00 total=700000\n" },
  ];
  expect(hostPressureBetween(samples, 1500, 2500)).toEqual({ someStallPercent: 30, coveredMs: 1000 });
  expect(hostPressureBetween(samples, 0, 500)).toEqual({ someStallPercent: null, coveredMs: 0 });
});

it("does not turn missing, failed or reset pressure counters into zero contention", () => {
  const s = (hostTimeMs, cpuPressure) => ({ hostTimeMs, cpuPressure });
  for (const samples of [[], [s(1, "some total=1")],
    [s(1, "some total=100"), s(1001, { error: "ENOENT" })],
    [s(1, "some total=100"), s(1001, "some total=50")]]) {
    expect(hostPressureBetween(samples, 0, 2000)).toEqual({ someStallPercent: null, coveredMs: 0 });
  }
  expect(hostPressureBetween([s(1, "some total=100"), s(1001, "some total=100")], 0, 2000))
    .toEqual({ someStallPercent: 0, coveredMs: 1000 });
});


it("reports matching-window renderer counters without treating bitmasks or resets as counts", () => {
  const r = { frames: [
    { emuFlipId: 10, hostTimeMs: 1000, directStats: { draws: 100, textureBindGroupHits: 80, textureBindGroupCreates: 20, textureUploads: 9, unnormalizedTextureSlots: 1 } },
    { emuFlipId: 20, hostTimeMs: 2000, directStats: { draws: 200, textureBindGroupHits: 170, textureBindGroupCreates: 30, textureUploads: 2, unnormalizedTextureSlots: 7, surfaceOps: 5 } },
  ] };
  expect(measureWindow(r, 10, 20).directCounterDeltas).toEqual({ draws: 100, textureBindGroupHits: 90, textureBindGroupCreates: 10 });
});

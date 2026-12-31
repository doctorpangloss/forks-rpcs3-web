export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function gaps(values) {
  return {
    samples: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95), p99: percentile(values, 0.99),
    max: values.length ? values.reduce((max, v) => Math.max(max, v), 0) : null,
    gapsOver100Ms: values.filter(v => v > 100).length,
  };
}

// A checkpoint can animate a single pose indefinitely while reporting high
// draw coverage. Expose the distribution to compare a replay with its cold
// control. Counts alone cannot establish motion or controller response.
function drawDistribution(first, last, frames) {
  const totals = new Map(), counts = new Map();
  for (const { emuFlipId: id, directStats } of frames) {
    if (!Number.isSafeInteger(id) || id < first || id > last || !Number.isSafeInteger(directStats?.draws)) continue;
    // A duplicate with conflicting counters cannot anchor either interval.
    if (!totals.has(id)) totals.set(id, directStats.draws);
    else if (totals.get(id) !== directStats.draws) totals.set(id, NaN);
  }
  let samples = 0;
  for (const [id, total] of totals) {
    const draws = total - totals.get(id - 1);
    if (!(draws >= 0)) continue;
    counts.set(draws, (counts.get(draws) ?? 0) + 1);
    samples++;
  }
  if (!samples) return {};
  const common = [...counts].sort(([a, x], [b, y]) => y - x || a - b).slice(0, 3)
    .map(([draws, flips]) => ({ draws, flips }));
  return { drawDistribution: { samples, distinct: counts.size, common } };
}

// Group only adjacent guest flips with usable cumulative counters. A new
// pipeline can overlap several CPU and GPU stages. This measures coincidence,
// not the time spent in the pipeline creation API.
function pipelineIntervals(first, last, frames) {
  const samples = new Map();
  for (const frame of frames) {
    const id = frame.emuFlipId;
    if (!Number.isSafeInteger(id) || id < first || id > last) continue;
    samples.set(id, samples.has(id) ? null : frame);
  }
  const created = [], reused = [];
  for (const [id, frame] of samples) {
    const previous = samples.get(id - 1);
    const a = previous?.directStats?.pipelines, b = frame?.directStats?.pipelines;
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a) continue;
    const ms = frame.hostTimeMs - previous.hostTimeMs;
    if (Number.isFinite(ms) && ms > 0) (b > a ? created : reused).push(ms);
  }
  if (!created.length && !reused.length) return {};
  const describe = values => ({ ...gaps(values),
    mean: values.length ? values.reduce((sum, x) => sum + x, 0) / values.length : null });
  return { pipelineIntervalsMs: { withNewPipeline: describe(created), withoutNewPipeline: describe(reused),
    unclassified: last - first - created.length - reused.length } };
}

// Queue completion callbacks use the RSX worker's own presentation sequence.
// Neither its IDs nor the event delivery times are guest flip boundaries.
function completionTiming(first, last, frames, completions) {
  const times = completions.filter(c => Number.isSafeInteger(c.frame) &&
    c.hostTimeMs >= first.hostTimeMs && c.hostTimeMs <= last.hostTimeMs);
  if (!times.length) return {};
  const intervals = [];
  const fences = [];
  for (let i = 1; i < times.length; i++) {
    const dt = times[i].hostTimeMs - times[i - 1].hostTimeMs;
    if (times[i].frame !== times[i - 1].frame + 1 || !(dt > 0)) continue;
    intervals.push(dt);
    // The queue can overlap the previous frame. Partition only the part of
    // this gap that remains after the previous completion was observed.
    const start = times[i].fenceStartMs;
    if (Number.isFinite(start) && start <= times[i].hostTimeMs) {
      const beforeFenceMs = Math.max(0, start - times[i - 1].hostTimeMs);
      fences.push({ frame: times[i].frame, gapMs: dt, beforeFenceMs, pendingMs: dt - beforeFenceMs });
    }
  }
  const sparse = [];
  let previous = first;
  for (const frame of frames) {
    if (frame.emuFlipId <= previous.emuFlipId || frame.emuFlipId > last.emuFlipId) continue;
    if (frame.emuFlipId > previous.emuFlipId + 1 && frame.hostTimeMs > previous.hostTimeMs)
      sparse.push({ from: previous.emuFlipId, to: frame.emuFlipId, start: previous.hostTimeMs, end: frame.hostTimeMs,
        captureMs: frame.captureMs, roundTripMs: frame.hostTimings?.waitForPacketsMs, captureBatch: frame.captureBatch });
    previous = frame;
  }
  const longestBatches = sparse.sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, 5)
    .map(({ from, to, start, end, captureMs, roundTripMs, captureBatch }) => {
      const during = times.filter(c => c.hostTimeMs > start && c.hostTimeMs <= end);
      const boundaries = [start, ...during.map(c => c.hostTimeMs).sort((a, b) => a - b), end];
      return { from, to, elapsedMs: end - start, captureMs, roundTripMs, captureBatch, completions: during.length,
        longestQuietMs: boundaries.slice(1).reduce((max, t, i) => Math.max(max, t - boundaries[i]), 0) };
    });
  return { gpuCompletionGapsMs: { ...gaps(intervals), records: times.length,
    ...(fences.length ? { fenceSamples: fences.length,
      longestGaps: fences.sort((a, b) => b.gapMs - a.gapMs).slice(0, 5) } : {}),
    nonconsecutive: times.length - 1 - intervals.length, longestBatches } };
}

export function replayTiming(first, last, frames, timings = [], callbacks = [], completions = []) {
  if (!first || !last || last.emuFlipId <= first.emuFlipId) return {};
  const flips = last.emuFlipId - first.emuFlipId;
  // The opening counter sample is the start of the first measured interval.
  // A missing sample leaves a hole. Dividing a long gap between notifications
  // across their batched flips would erase exactly the stalls we need to see.
  const intervals = records => {
    const byId = new Map();
    for (const { emuFlipId: id, hostTimeMs: time } of records) {
      if (Number.isSafeInteger(id) && id >= first.emuFlipId && id <= last.emuFlipId &&
          Number.isFinite(time) && !byId.has(id)) byId.set(id, time);
    }
    const result = [];
    for (const [id, time] of byId) {
      const dt = time - byId.get(id - 1);
      if (dt > 0) result.push(dt);
    }
    return result;
  };
  const timed = intervals(timings);
  const observed = intervals(frames);
  const useTimed = timed.length > 0 && timed.length >= observed.length;
  const frameTimes = gaps(useTimed ? timed : observed);
  const msPerFrame = {
    ...frameTimes, unobserved: flips - frameTimes.samples,
    timingSource: useTimed ? "per-flip engine timings" : "presented-frame records",
    mean: (last.hostTimeMs - first.hostTimeMs) / flips,
  };
  // A page notification counter does not have to equal an emulated flip ID.
  // Older reports lack the shared clock and cannot establish this window.
  let previous;
  let coalesced = 0;
  const callbackGaps = [];
  for (const { hostTimeMs, presented } of callbacks) {
    if (!(hostTimeMs >= first.hostTimeMs && hostTimeMs <= last.hostTimeMs) || !Number.isSafeInteger(presented)) continue;
    if (previous && hostTimeMs > previous.hostTimeMs && presented > previous.presented) {
      callbackGaps.push(hostTimeMs - previous.hostTimeMs);
      coalesced += presented - previous.presented - 1;
    }
    previous = { hostTimeMs, presented };
  }
  return { msPerFrame, ...drawDistribution(first.emuFlipId, last.emuFlipId, frames),
    ...completionTiming(first, last, frames, completions),
    ...pipelineIntervals(first.emuFlipId, last.emuFlipId, frames),
    ...(callbackGaps.length && { notificationGapsMs: { ...gaps(callbackGaps), coalesced } }) };
}

export function mlaaWindow(first, last) {
  const delta = key => {
    const before = first?.spuAotTable?.[key], after = last?.spuAotTable?.[key];
    return Number.isSafeInteger(before) && Number.isSafeInteger(after) && after >= before ? after - before : null;
  };
  const service = last?.spuAotTable?.mlaaService;
  const initial = first?.spuAotTable?.mlaaService;
  return {
    ...(service && initial && { spuMlaaService: Object.fromEntries(Object.entries(service).map(([key, count]) =>
      [key, Number.isSafeInteger(initial[key]) && count >= initial[key] ? count - initial[key] : null])) }),
    spuMlaaDispatches: delta("mlaaDispatches"), gpuMlaaDispatches: delta("gpuMlaaDispatches"),
    spuMlaaPairDispatches: delta("mlaaPairDispatches"), spuMlaaPairFallbacks: delta("mlaaPairFallbacks"),
    spuMlaaThresholdDispatches: delta("mlaaThresholdDispatches"), spuMlaaThresholdFallbacks: delta("mlaaThresholdFallbacks"),
    spuMlaaBlendDispatches: delta("mlaaBlendDispatches"), spuMlaaBlendFallbacks: delta("mlaaBlendFallbacks"),
    gpuMlaaSkippedReadbacks: delta("gpuMlaaSkippedReadbacks"), gpuMlaaSkippedUploads: delta("gpuMlaaSkippedUploads"),
  };
}

export function processCpuBetween(samples, startMs, endMs) {
  const totals = new Map();
  for (let i = 1; i < samples.length; ++i) {
    const before = samples[i - 1], after = samples[i];
    const duration = after.hostTimeMs - before.hostTimeMs;
    const overlap = Math.max(0, Math.min(endMs, after.hostTimeMs) - Math.max(startMs, before.hostTimeMs));
    if (!overlap || duration <= 0) continue;
    const previous = new Map(before.processes.map((process) => [process.id, process]));
    for (const process of after.processes) {
      const old = previous.get(process.id);
      // A newly observed process includes CPU used since birth, not just this interval.
      if (!old || old.type !== process.type || process.cpuTime < old.cpuTime) continue;
      totals.set(process.type, (totals.get(process.type) ?? 0) + (process.cpuTime - old.cpuTime) * 1000 * overlap / duration);
    }
  }
  return Object.fromEntries(totals);
}

// Host-wide pressure is contextual evidence, not CPU charged to the emulator.
// Interpolate boundary intervals just as for process counters; retain coverage so
// a short measured fragment cannot silently stand in for the entire frame window.
export function hostPressureBetween(samples, startMs, endMs) {
  let stalledMs = 0, coveredMs = 0;
  const total = (sample) => {
    if (typeof sample.cpuPressure !== "string") return NaN;
    const match = sample.cpuPressure.match(/^some\s+[^\n]*\btotal=(\d+)\s*$/m);
    return match ? Number(match[1]) : NaN;
  };
  for (let i = 1; i < samples.length; i++) {
    const before = samples[i - 1], after = samples[i];
    const duration = after.hostTimeMs - before.hostTimeMs;
    const overlap = Math.max(0, Math.min(endMs, after.hostTimeMs) - Math.max(startMs, before.hostTimeMs));
    const deltaUs = total(after) - total(before);
    if (!(duration > 0 && overlap > 0 && Number.isFinite(deltaUs) && deltaUs >= 0)) continue;
    stalledMs += deltaUs / 1000 * overlap / duration;
    coveredMs += overlap;
  }
  return { someStallPercent: coveredMs ? 100 * stalledMs / coveredMs : null, coveredMs };
}

// Same observation boundary as replayTiming's presented-frame records.
// Keep coalesced notifications explicitly multi-flip. They locate a hole
// in observation, but can't establish the duration of any single flip.
export function presentationGaps(report, from, to, top) {
  let previous;
  const gaps = [];
  for (const frame of report.frames) {
    const id = frame.emuFlipId;
    if (!Number.isSafeInteger(id) || !Number.isFinite(frame.hostTimeMs) ||
        id < from - 1 || id > to || (previous && id <= previous.emuFlipId)) continue;
    if (previous && frame.hostTimeMs > previous.hostTimeMs) {
      gaps.push({ previous, frame, ms: frame.hostTimeMs - previous.hostTimeMs });
    }
    previous = frame;
  }
  return gaps.sort((a, b) => b.ms - a.ms).slice(0, top).map(({ previous, frame, ms }) => {
    const begin = previous.hostTimeMs, end = frame.hostTimeMs;
    const delta = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : undefined;
    const counters = {};
    for (const name of ["draws", "clears", "programs", "pipelines", "textureUploads", "ringUploadBytes", "streamUploadBytes"]) {
      counters[name] = delta(previous.directStats?.[name], frame.directStats?.[name]);
    }
    const pressure = hostPressureBetween(report.hostSamples ?? [], begin, end);
    return { flip: frame.emuFlipId, flips: frame.emuFlipId - previous.emuFlipId, ms, end,
      inputs: delta(previous.padScheduleApplied, frame.padScheduleApplied),
      ...counters,
      ...(pressure.coveredMs && { pressure }),
      ...(report.processSamples?.length && { processCpuMs: processCpuBetween(report.processSamples, begin, end) }) };
  });
}

export function measureWindow(report, from, to) {
  const samples = report.frames.filter((frame) => frame.emuFlipId >= from && frame.emuFlipId <= to);
  if (samples.length < 2) throw new Error("insufficient frame observations for requested window");
  const first = samples[0], last = samples.at(-1);
  const durationMs = last.hostTimeMs - first.hostTimeMs;
  const frames = last.emuFlipId - first.emuFlipId;
  if (!(durationMs > 0 && frames > 0)) throw new Error("invalid frame window");
  // Counter deltas cover the same guest window as timing and CPU accounting.
  // Missing/reset diagnostics remain absent rather than becoming fabricated zeroes.
  const directCounterDeltas = Object.fromEntries(Object.entries(last.directStats ?? {})
    .filter(([key, value]) => /^(draws|drawsSkipped|clears|programs|pipelines|textureUploads|textureInvalidations|textureHits|surfaceHits|surfaceOps|translationFailures|unsupported|textureBindGroupHits|textureBindGroupCreates|bindGroupHits|bindGroupCreates)$/.test(key)
      && Number.isFinite(value) && Number.isFinite(first.directStats?.[key]) && value >= first.directStats[key])
    .map(([key, value]) => [key, value - first.directStats[key]]));
  const timings = (report.flipTimings ?? []).filter((frame) => frame.emuFlipId >= first.emuFlipId && frame.emuFlipId <= last.emuFlipId);
  const intervals = [];
  for (let i = 1; i < timings.length; ++i) {
    if (timings[i].emuFlipId === timings[i - 1].emuFlipId + 1) intervals.push(timings[i].hostTimeMs - timings[i - 1].hostTimeMs);
  }
  const cpuByProcessTypeMs = processCpuBetween(report.processSamples ?? [], first.hostTimeMs, last.hostTimeMs);
  const hasCpuObservations = Object.keys(cpuByProcessTypeMs).length > 0;
  const cpuMs = Object.values(cpuByProcessTypeMs).reduce((a, b) => a + b, 0);
  const threadCpu = report.threadSamples && processCpuBetween(report.threadSamples.map((sample) => ({
    hostTimeMs: sample.hostTimeMs,
    processes: sample.threads.map((thread) => ({ id: `${thread.pid}:${thread.tid}:${thread.startTicks}`,
      type: `${thread.pid}:${thread.tid} ${thread.name}`, cpuTime: thread.cpuTime })),
  })), first.hostTimeMs, last.hostTimeMs);
  return {
    from: first.emuFlipId, to: last.emuFlipId, frames, durationMs, fps: frames * 1000 / durationMs,
    drawsPerFrame: Number.isFinite(last.directStats?.draws) && Number.isFinite(first.directStats?.draws) ? (last.directStats.draws - first.directStats.draws) / frames : null,
    presentationHandoffsPerSecond: Number.isFinite(last.presented) && Number.isFinite(first.presented) ? (last.presented - first.presented) * 1000 / durationMs : null,
    frameIntervals: { samples: intervals.length, p50: percentile(intervals, 0.5), p95: percentile(intervals, 0.95), p99: percentile(intervals, 0.99), max: intervals.length ? Math.max(...intervals) : null },
    ...(threadCpu ? { threadCpuMs: Object.fromEntries(Object.entries(threadCpu).sort((a, b) => b[1] - a[1])) } : {}),
    hostCpuPressure: hostPressureBetween(report.hostSamples ?? [], first.hostTimeMs, last.hostTimeMs),
    directCounterDeltas,
    cpuByProcessTypeMs, observedCpuMsPerFrame: hasCpuObservations ? cpuMs / frames : null,
    cpuAccounting: hasCpuObservations
      ? "OS process CPU counters; boundary intervals interpolated; process birth/death tails excluded"
      : "Not measured: no comparable process CPU counters overlap this window",
    timingDrops: report.timingDrops ?? null,
  };
}

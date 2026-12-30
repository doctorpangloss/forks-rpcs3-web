export function semaphoreStalls(timing) {
  const waits = timing.longestSemaphore ? [timing.longestSemaphore] : [];
  if (timing.otherSemaphores) waits.push(...timing.otherSemaphores);
  return waits.filter(wait => wait?.durationUs > 0 && Number.isFinite(wait.durationUs));
}

// Flips delimit RSX wall-time scopes. Keep overlapping counters separate
// (e.g. fifoPutWait is a subset of fifoIdle, submitQueue of submit).
// Compare frames against wall-clock deadlines, never against a draw filter.
export function summarizeRsxTimings({ firstFlip, lastFlip, timings, drops = 0 }, top = 5) {
  if (!Number.isSafeInteger(firstFlip) || !(lastFlip > firstFlip) || timings.length !== lastFlip - firstFlip + 1) {
    throw new Error("Missing RSX timing boundaries");
  }
  const frames = [];
  const clockRegressions = {};
  for (let i = 0; i < timings.length; i++) {
    const current = timings[i];
    if (current.emuFlipId !== firstFlip + i || !Number.isFinite(current.monotonicUs)) {
      throw new Error("RSX timings must contain consecutive guest flips with monotonic timestamps");
    }
    if (!i) continue;
    const previous = timings[i - 1];
    const elapsed = current.monotonicUs - previous.monotonicUs;
    if (!(elapsed > 0)) throw new Error("Non-increasing RSX clock");
    const phases = current.phasesUs;
    if (!phases) throw new Error(`Missing RSX phases at flip ${current.emuFlipId}`);
    for (const [name, us] of Object.entries(phases)) {
      if (!Number.isFinite(us)) throw new Error(`Invalid RSX phase ${name} = ${us} us at flip ${current.emuFlipId}`);
      if (us < 0) {
        const negative = clockRegressions[name] ??= { samples: 0, minUs: 0, first: current.emuFlipId };
        negative.samples++;
        negative.minUs = Math.min(negative.minUs, us);
      }
    }
    frames.push({ flip: current.emuFlipId, elapsed, phases, waits: semaphoreStalls(current),
      omitted: current.omittedSemaphores, vblanks: current.vblankCount - previous.vblankCount });
  }
  const ms = us => Number((us / 1000).toFixed(3));
  const summarize = values => {
    values.sort((a, b) => a - b);
    const p = q => ms(values[Math.ceil(q * values.length) - 1]);
    return { mean: ms(values.reduce((a, b) => a + b, 0) / values.length),
      p50: p(0.50), p95: p(0.95), p99: p(0.99), max: p(1) };
  };
  const vblanks = {};
  const names = new Set();
  for (const { phases, vblanks: count } of frames) {
    if (Number.isFinite(count)) vblanks[count] = (vblanks[count] ?? 0) + 1;
    for (const name of Object.keys(phases)) if (phases[name]) names.add(name);
  }
  const slow = frames.filter(f => f.elapsed > 40000);
  const phaseMs = {};
  for (const name of names) {
    const samples = frames.map(f => f.phases[name] ?? 0);
    const stats = summarize(samples);
    if (slow.length) stats.over40msMean = ms(slow.reduce((s, f) => s + (f.phases[name] ?? 0), 0) / slow.length);
    phaseMs[name] = stats;
  }
  const worst = frames.toSorted((a, b) => b.elapsed - a.elapsed).slice(0, top).map(f => ({
    flip: f.flip, elapsedMs: ms(f.elapsed), vblanks: f.vblanks,
    phasesMs: Object.fromEntries(Object.entries(f.phases).filter(([, us]) => us >= 250).map(([name, us]) => [name, ms(us)])),
  }));
  const byAddress = new Map();
  let omitted = 0, longestOnly = 0, retainedUs = 0, totalUs = 0;
  for (const frame of frames) {
    totalUs += frame.phases.semaphoreWait ?? 0;
    omitted += frame.omitted ?? 0;
    if (frame.waits.length && frame.omitted === undefined) longestOnly++;
    for (const { address, durationUs } of frame.waits) {
      let row = byAddress.get(address);
      if (!row) byAddress.set(address, row = { spans: 0, total: 0, perFlip: new Map() });
      row.spans++;
      row.total += durationUs;
      row.perFlip.set(frame.flip, (row.perFlip.get(frame.flip) ?? 0) + durationUs);
      retainedUs += durationUs;
    }
  }
  const semaphoreCoverage = !byAddress.size ? undefined : {
    omitted, longestOnly, retainedMs: ms(retainedUs), totalMs: ms(totalUs),
    addresses: [...byAddress].sort((a, b) => b[1].total - a[1].total).slice(0, top).map(([address, row]) => ({
      address: '0x' + address.toString(16).padStart(8, '0'), spans: row.spans, flips: row.perFlip.size,
      meanMsPerFrame: ms(row.total / frames.length), whenPresentMs: summarize([...row.perFlip.values()]),
    })),
  };
  return { type: "rsx-wall-time", firstFlip, lastFlip, intervals: frames.length, drops, vblanks,
    intervalMs: summarize(frames.map(f => f.elapsed)), over40ms: slow.length, clockRegressions, phaseMs, semaphoreCoverage, worst };
}

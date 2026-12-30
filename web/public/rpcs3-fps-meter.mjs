// Measure rAF ticks with a surface update notification, queue completions and
// guest flips separately. None of these is a physical display timestamp.

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function summarize(samples) {
  if (!samples.length) {
    return { count: 0, fps: 0, onePercentLowFps: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, stalls100ms: 0, stalls250ms: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  let sum = 0;
  let stalls100ms = 0;
  let stalls250ms = 0;
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i];
    sum += v;
    if (v >= 100) stalls100ms += 1;
    if (v >= 250) stalls250ms += 1;
  }
  const meanMs = sum / sorted.length;
  const p50Ms = percentile(sorted, 0.5);
  const p95Ms = percentile(sorted, 0.95);
  const p99Ms = percentile(sorted, 0.99);
  const maxMs = sorted[sorted.length - 1];
  const slow = sorted.slice(-Math.ceil(sorted.length / 100));
  return {
    count: sorted.length,
    fps: meanMs > 0 ? 1000 / meanMs : 0,
    onePercentLowFps: 1000 * slow.length / slow.reduce((a, b) => a + b, 0),
    meanMs,
    p50Ms,
    p95Ms,
    p99Ms,
    maxMs,
    stalls100ms,
    stalls250ms,
  };
}

function round1(n) {
  return Number((Number.isFinite(n) ? n : 0).toFixed(1));
}

export function createFpsMeter({ windowSize = 120 } = {}) {
  const presentIntervals = [];
  const gpuIntervals = [];
  const gpuLatencies = [];
  let startFlip = 0;
  let startTime = null;
  let fps = 0;

  let presentedCount = 0;
  let lastRafObservedPresented = 0;
  let lastPresentedRafTs = null;
  let lastRafTs = null;
  // Keep page gaps visible through recovery. There is no opportunity to
  // redraw a "currently stalled" indication while the page itself is blocked.
  const gaps = [];
  let sessionMaxMs = 0;
  let sessionStalls100ms = 0;
  let sessionStalls250ms = 0;
  let droppedPresents = 0;

  let lastGpuDoneTs = null;
  let lastGpuArrivalTs = null;
  let lastGuestFlipId = 0;
  let lastGuestFlipTs = null;

  function pushCapped(arr, value) {
    arr.push(value);
    if (arr.length > windowSize) arr.shift();
  }

  return {
    reset() {
      presentIntervals.length = 0;
      gpuIntervals.length = 0;
      gpuLatencies.length = 0;
      startFlip = 0;
      startTime = null;
      fps = 0;
      presentedCount = 0;
      lastRafObservedPresented = 0;
      lastPresentedRafTs = null;
      lastRafTs = null;
      gaps.length = 0;
      sessionMaxMs = 0;
      sessionStalls100ms = 0;
      sessionStalls250ms = 0;
      droppedPresents = 0;
      lastGpuDoneTs = null;
      lastGpuArrivalTs = null;
      lastGuestFlipId = 0;
      lastGuestFlipTs = null;
    },

    // Called once per direct submit notification or transferred display bitmap.
    onPresent() {
      presentedCount += 1;
    },

    // Called on every main-thread requestAnimationFrame(rafTs).
    // Coalesced notifications need not imply dropped physical frames.
    onRaf(rafTs) {
      lastRafTs = rafTs;
      const deltaPresented = presentedCount - lastRafObservedPresented;
      if (deltaPresented <= 0) {
        return lastPresentedRafTs !== null && (rafTs - lastPresentedRafTs) >= 250;
      }
      if (deltaPresented > 1) {
        droppedPresents += deltaPresented - 1;
      }
      lastRafObservedPresented = presentedCount;
      if (lastPresentedRafTs !== null) {
        const dt = rafTs - lastPresentedRafTs;
        if (dt > 0) {
          pushCapped(presentIntervals, dt);
          if (dt >= 80) {
            while (gaps.length && gaps.at(-1).dt <= dt) gaps.pop();
            gaps.push({ at: rafTs, dt });
          }
          if (dt > sessionMaxMs) sessionMaxMs = dt;
          if (dt >= 100) sessionStalls100ms += 1;
          if (dt >= 250) sessionStalls250ms += 1;
        }
      }
      lastPresentedRafTs = rafTs;
      return true;
    },

    // Called passively when WebGPU queue.onSubmittedWorkDone() resolves for a presented frame.
    onGpuDone(doneTs, submitTs, arrivalTs = doneTs) {
      // The worker's time origin can differ from the page's. Use the worker
      // for intervals and latency, and the page clock for liveness.
      if (!Number.isFinite(doneTs) || !Number.isFinite(arrivalTs)) return;
      lastGpuArrivalTs = arrivalTs;
      if (lastGpuDoneTs !== null) {
        const dt = doneTs - lastGpuDoneTs;
        if (dt > 0) pushCapped(gpuIntervals, dt);
      }
      lastGpuDoneTs = doneTs;
      if (Number.isFinite(submitTs) && doneTs >= submitTs) {
        pushCapped(gpuLatencies, doneTs - submitTs);
      }
    },

    // Same half-second counter/timer as gs_frame::flip. The worker reads
    // command_queue::note_flip's cumulative counter, even after a batch.
    onGuestFlip(flipId, wallTs) {
      if (!Number.isSafeInteger(flipId) || flipId <= lastGuestFlipId || !Number.isFinite(wallTs)) return;
      lastGuestFlipId = flipId;
      lastGuestFlipTs = wallTs;
      if (startTime === null || wallTs - startTime >= 500) {
        if (startTime !== null) fps = 1000 * (flipId - startFlip) / (wallTs - startTime);
        startTime = wallTs;
        startFlip = flipId;
      }
    },

    snapshot(nowTs = lastRafTs) {
      const present = summarize(presentIntervals);
      const gpu = summarize(gpuIntervals);
      const gpuLat = summarize(gpuLatencies);
      const guestFps = lastGuestFlipTs !== null && nowTs - lastGuestFlipTs < 1000 ? round1(fps) : 0;
      const currentStallMs = (lastPresentedRafTs !== null && Number.isFinite(nowTs))
        ? Math.max(0, nowTs - lastPresentedRafTs)
        : 0;
      const effectiveFps = currentStallMs >= 1000 ? 0 : present.fps;
      // The longer diagnostic window smooths a single frozen input over
      // several seconds. For the HUD count distinct page updates in the
      // last half second, with a partially elapsed long gap in the denominator.
      while (gaps.length && nowTs - gaps[0].at >= 2500) gaps.shift();
      let duration = currentStallMs >= 80 ? currentStallMs : 0;
      let updates = 0;
      for (let i = presentIntervals.length - 1; i >= 0 && duration < 500; i--) {
        duration += presentIntervals[i];
        updates++;
      }
      return {
        source: "rsx-emu-flip",
        coalescedNotifications: droppedPresents,
        presentedFrames: presentedCount,
        droppedPresents,
        fps: guestFps,
        surfaceHz: round1(effectiveFps),
        recentSurfaceHz: duration > 0 ? round1(1000 * updates / duration) : 0,
        recentGapMs: round1(Math.max(gaps[0]?.dt ?? 0, currentStallMs)),
        onePercentLowFps: round1(currentStallMs >= 1000 ? 0 : present.onePercentLowFps),
        meanMs: round1(present.meanMs),
        p50Ms: round1(present.p50Ms),
        p95Ms: round1(present.p95Ms),
        p99Ms: round1(present.p99Ms),
        maxMs: round1(Math.max(present.maxMs, currentStallMs)),
        currentStallMs: round1(currentStallMs),
        stalls100ms: present.stalls100ms,
        stalls250ms: present.stalls250ms,
        sessionMaxMs: round1(Math.max(sessionMaxMs, currentStallMs)),
        sessionStalls100ms,
        sessionStalls250ms,
        gpuFps: lastGpuArrivalTs !== null && nowTs - lastGpuArrivalTs < 1000 ? round1(gpu.fps) : 0,
        gpuP50Ms: round1(gpu.p50Ms),
        gpuP95Ms: round1(gpu.p95Ms),
        gpuMaxMs: round1(gpu.maxMs),
        gpuLatencyP95Ms: round1(gpuLat.p95Ms),
        guestFps,
      };
    },
  };
}

export function formatHudStatus(state, snap, dpf, mode = "direct") {
  if (state === "stopping" || state === "stopped" || state === "failed") return state;
  const stall = snap.currentStallMs >= 80 ? `STALL ${Math.round(snap.currentStallMs)}ms · `
    : snap.recentGapMs >= 80 ? `GAP ${Math.round(snap.recentGapMs)}ms · ` : "";
  const source = mode === "direct" ? "page" : "bitmap";
  const hz = snap.recentSurfaceHz ?? snap.surfaceHz;
  return `${stall}${source} ${hz.toFixed(1)} Hz · game ${snap.fps.toFixed(1)} FPS · ${snap.p50Ms.toFixed(1)}ms (p95 ${snap.p95Ms.toFixed(1)}ms) · ${dpf} dpf`;
}

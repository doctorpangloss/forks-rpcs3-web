// Honest display-side FPS & frametime meter for browser WebGPU emulation.
//
// Measures three distinct signals instead of conflating CPU flip submissions with display output:
// 1. Compositor-presented display frames (onPresent + onRaf): actual wall-clock intervals between
//    rAF vsyncs that received a new presented frame. Reports true FPS, 1% low FPS, p50/p95/p99/max
//    frametimes, stall counts (>100ms / >250ms), and live stall duration while frozen.
// 2. GPU completion (onGpuDone): passive WebGPU queue.onSubmittedWorkDone() intervals and queue
//    latency so Metal/Vulkan/D3D12 shader or queue stalls are directly visible.
// 3. Guest flip rate (onGuestFlip): emulator flip counter rate, kept separate so dropped/overwritten
//    frames (guestFps > presentFps) are immediately exposed.

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  // Nearest-rank percentile so a 1% tail stall in <=100 samples is never dropped from p99 / 1% low.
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
  return {
    count: sorted.length,
    fps: meanMs > 0 ? 1000 / meanMs : 0,
    onePercentLowFps: p99Ms > 0 ? 1000 / p99Ms : 0,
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
  const guestIntervals = [];

  let presentedCount = 0;
  let lastRafObservedPresented = 0;
  let lastPresentedRafTs = null;
  let lastRafTs = null;
  let sessionMaxMs = 0;
  let sessionStalls100ms = 0;
  let sessionStalls250ms = 0;
  let droppedPresents = 0;

  let lastGpuDoneTs = null;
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
      guestIntervals.length = 0;
      presentedCount = 0;
      lastRafObservedPresented = 0;
      lastPresentedRafTs = null;
      lastRafTs = null;
      sessionMaxMs = 0;
      sessionStalls100ms = 0;
      sessionStalls250ms = 0;
      droppedPresents = 0;
      lastGpuDoneTs = null;
      lastGuestFlipId = 0;
      lastGuestFlipTs = null;
    },

    // Called whenever the renderer presents a new frame (runtime-present / runtime-presented).
    onPresent() {
      presentedCount += 1;
    },

    // Called on every main-thread requestAnimationFrame(rafTs).
    // Returns true if the HUD should refresh (either a new frame was displayed or we are in a stall).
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
          if (dt > sessionMaxMs) sessionMaxMs = dt;
          if (dt >= 100) sessionStalls100ms += 1;
          if (dt >= 250) sessionStalls250ms += 1;
        }
      }
      lastPresentedRafTs = rafTs;
      return true;
    },

    // Called passively when WebGPU queue.onSubmittedWorkDone() resolves for a presented frame.
    onGpuDone(doneTs, submitTs) {
      if (lastGpuDoneTs !== null) {
        const dt = doneTs - lastGpuDoneTs;
        if (dt > 0) pushCapped(gpuIntervals, dt);
      }
      lastGpuDoneTs = doneTs;
      if (Number.isFinite(submitTs) && doneTs >= submitTs) {
        pushCapped(gpuLatencies, doneTs - submitTs);
      }
    },

    // Called on worker runtime-frame updates to track emulator flip rate separately from display FPS.
    onGuestFlip(flipId, wallTs) {
      const delta = flipId - lastGuestFlipId;
      if (delta > 0 && lastGuestFlipTs !== null) {
        const dt = wallTs - lastGuestFlipTs;
        if (dt > 0) {
          const perFlip = dt / delta;
          const samplesToPush = Math.min(delta, 8);
          for (let i = 0; i < samplesToPush; i++) pushCapped(guestIntervals, perFlip);
        }
      }
      if (delta > 0 || lastGuestFlipTs === null) {
        lastGuestFlipId = flipId;
        lastGuestFlipTs = wallTs;
      }
    },

    snapshot(nowTs = lastRafTs) {
      const present = summarize(presentIntervals);
      const gpu = summarize(gpuIntervals);
      const gpuLat = summarize(gpuLatencies);
      const guest = summarize(guestIntervals);
      const currentStallMs = (lastPresentedRafTs !== null && Number.isFinite(nowTs))
        ? Math.max(0, nowTs - lastPresentedRafTs)
        : 0;
      const effectiveFps = currentStallMs >= 1000 ? 0 : present.fps;
      return {
        presentedFrames: presentedCount,
        droppedPresents,
        fps: round1(effectiveFps),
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
        gpuFps: round1(gpu.fps),
        gpuP50Ms: round1(gpu.p50Ms),
        gpuP95Ms: round1(gpu.p95Ms),
        gpuMaxMs: round1(gpu.maxMs),
        gpuLatencyP95Ms: round1(gpuLat.p95Ms),
        guestFps: round1(guest.fps),
      };
    },
  };
}

export function formatHudStatus(state, snap, dpf) {
  const stallTag = snap.currentStallMs >= 250 ? ` · STALL ${Math.round(snap.currentStallMs)}ms` : "";
  const guestDiff = snap.guestFps > 0 && Math.abs(snap.guestFps - snap.fps) >= 3
    ? ` (emu ${snap.guestFps.toFixed(1)})`
    : "";
  return `${state} · ${snap.fps.toFixed(1)} fps${guestDiff} · 1% low ${snap.onePercentLowFps.toFixed(1)} · ${snap.p50Ms.toFixed(1)}ms (p95 ${snap.p95Ms.toFixed(1)}ms, max ${Math.round(snap.maxMs)}ms) · ${dpf} dpf${stallTag}`;
}

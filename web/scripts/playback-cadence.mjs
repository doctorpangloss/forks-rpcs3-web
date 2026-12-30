// A WebContent replacement may preserve both the target ID and the URL.
// Detect it even when Web Inspector misses Page.frameNavigated.
export function playbackInterruption(previous, current) {
  if (!previous) return;
  if (previous.origin !== current.origin) return "Safari replaced the page during playback";
  if (current.frames < previous.frames || (previous.frames > 0 && current.state === "booting")) {
    return `Playback restarted after flip ${previous.frames}`;
  }
}

// Count every RSX flip, including those batched into one worker update.
// Report the actual boundaries. Never interpolate a missed flip timestamp.
export function emulationRate(samples, from = 0, to = Infinity, now = performance.now()) {
  const begin = samples?.findIndex(s => s.flipId >= from);
  if (begin == null || begin < 0) return null;
  const end = samples.findIndex((s, i) => i >= begin && s.flipId >= to);
  const first = samples[begin], last = end < 0 ? samples.at(-1) : samples[end];
  const elapsedMs = (end < 0 ? now : last.t) - first.t;
  const flips = last.flipId - first.flipId;
  if (!(elapsedMs > 0) || flips < 0) return null;
  return {
    firstFlip: first.flipId, lastFlip: last.flipId, flips,
    reachedEnd: end >= 0, exactWindow: first.flipId === from && last.flipId === to,
    elapsedMs: Number(elapsedMs.toFixed(3)), fps: Number((1000 * flips / elapsedMs).toFixed(3)),
  };
}

// Sent to both Playwright and Mobile Safari. These are worker notifications
// coalesced by main-thread rAF. Only the compositor knows physical scanout.
// Select one contiguous interval. A draw threshold drops the very stalls
// we want to measure and cannot discriminate a cinematic from gameplay.
export function playbackCadence(benchmark, from = 0, to = Infinity, now = performance.now()) {
  const all = benchmark?.notificationSamples ?? [];
  const begin = all.findIndex(s => s.flipId >= from);
  if (begin === -1) return null;
  const end = all.findIndex((s, i) => i >= begin && s.flipId >= to);
  const closed = end !== -1;
  const samples = all.slice(begin, closed ? end + 1 : undefined);
  const first = samples[0], last = samples.at(-1);
  const elapsed = (closed ? last.t : now) - first.t;
  if (!(elapsed > 0)) return null;
  const round = n => Math.round(n * 100) / 100;
  const intervals = [];
  let coalesced = 0, dpfSum = 0;
  for (let i = 1; i < samples.length; i++) {
    const s = samples[i];
    if (!(s.t > samples[i - 1].t) || s.presented <= samples[i - 1].presented) {
      throw new Error("Non-monotonic notification timeline");
    }
    intervals.push(s.t - samples[i - 1].t);
    coalesced += s.dropped ?? 0;
    dpfSum += s.dpf;
  }
  const tailMs = closed ? 0 : now - last.t;
  if (tailMs < 0) throw new Error("Incompatible clock origins");
  const sorted = intervals.toSorted((a, b) => a - b);
  const pct = p => sorted.length ? round(sorted[Math.ceil(p * sorted.length) - 1]) : null;
  const phases = {};
  const timings = (benchmark.flipTimings ?? []).filter(t => t.emuFlipId > first.flipId && t.emuFlipId <= last.flipId);
  for (const t of timings) {
    for (const [name, us] of Object.entries(t.phasesUs ?? {})) phases[name] = (phases[name] ?? 0) + us;
  }
  const count = intervals.length;
  return {
    firstFlip: first.flipId, lastFlip: last.flipId, reachedEnd: closed,
    elapsedMs: round(elapsed), intervals: count, coalesced, tailMs: round(tailMs),
    notificationsPerSecond: round(1000 * (last.presented - first.presented) / elapsed),
    rafWithNotificationPerSecond: round(1000 * count / elapsed),
    p50Ms: pct(0.5), p95Ms: pct(0.95), p99Ms: pct(0.99),
    maxGapMs: round(Math.max(tailMs, sorted.at(-1) ?? 0)),
    gaps100ms: sorted.filter(dt => dt >= 100).length + Number(tailMs >= 100),
    gaps250ms: sorted.filter(dt => dt >= 250).length + Number(tailMs >= 250),
    meanDraws: count ? round(dpfSum / count) : null,
    timingSamples: timings.length, timingDrops: benchmark.timingDrops,
    meanUs: Object.fromEntries(Object.entries(phases).map(([k, us]) => [k, round(us / timings.length)])),
  };
}

// A flip result arrives on the runtime worker after its render work. The
// page latches a separate presentation notification on the next animation
// frame. Both timestamps are in page time. Compare their phase over time
// without treating the notification as proof of display.
export function displayTiming(benchmark, from = 0, to = Infinity, group = 300, surface = []) {
  if (!Number.isSafeInteger(group) || group < 1) throw new Error("Invalid timing group");
  const ends = new Map(benchmark.flipSamples.map(s => [s.flipId, s.t]));
  const completions = new Map(surface.map(s => [s.flipId, s]));
  const windows = new Map();
  const period = 1000 / 60;
  for (const sample of benchmark.notificationSamples) {
    const { flipId, t, dt } = sample;
    if (flipId < from || flipId > to || !ends.has(flipId)) continue;
    const key = Math.floor((flipId - from) / group);
    let row = windows.get(key);
    if (!row) {
      row = { from: flipId, early: 0, late: 0, offsets: [], x: 0, y: 0, untilRaf: [], gpu: [], waits: [] };
      windows.set(key, row);
    }
    row.to = flipId;
    if (dt < 1.5 * period) row.early++;
    if (dt > 2.5 * period) row.late++;
    const offset = ends.get(flipId) - t;
    row.offsets.push(offset);
    const angle = 2 * Math.PI * offset / period;
    row.x += Math.cos(angle);
    row.y += Math.sin(angle);
    const timing = completions.get(flipId);
    if (timing) {
      row.untilRaf.push(t - timing.submit);
      row.gpu.push(timing.done - timing.submit);
      if (Number.isFinite(timing.waitMs)) row.waits.push(timing.waitMs);
    }
  }
  return [...windows.values()].map(({ from, to, early, late, offsets, x, y, untilRaf, gpu, waits }) => {
    const count = offsets.length;
    offsets.sort((a, b) => a - b);
    const round = n => Math.round(n * 100) / 100;
    const pct = q => round(offsets[Math.floor(q * (count - 1))]);
    const stats = list => {
      if (!list.length) return undefined;
      list.sort((a, b) => a - b);
      return { samples: list.length, p50: round(list[Math.floor((list.length - 1) / 2)]),
        p95: round(list[Math.ceil(.95 * list.length) - 1]) };
    };
    return { from, to, count, early, late, p05Ms: pct(.05), p50Ms: pct(.5), p95Ms: pct(.95),
      submitToRafMs: stats(untilRaf), submitToDoneMs: stats(gpu), waitMs: stats(waits),
      phase60Ms: round(Math.atan2(y, x) * period / (2 * Math.PI)), concentration: round(Math.hypot(x, y) / count) };
  });
}

// Diagnostic only. Sample RPCS3 thread states while the FIFO is empty or
// has unconsumed work. A guest PC is a dispatch boundary, not a CPU timer.
// Keep this self-contained for execution via Web Inspector.
export async function probeGuestThreads(seconds, api = window.__rpcs3Playable) {
  const threads = new Map();
  const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  const top = map => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]).slice(0, 10));
  const start = performance.now();
  const firstFlip = api.status().frames;
  let samples = 0, empty = 0, waitingForPut = 0, costMs = 0;
  let lastSnapshot;
  do {
    if (document.hidden || api.status().state !== "running") throw new Error("Foreground gameplay required");
    const t = performance.now();
    const { threads: snapshot } = await api.threadSnapshot();
    lastSnapshot = snapshot;
    costMs += performance.now() - t;
    const fifo = snapshot?.match(/^RSX .* dma-get=(0x\w+) dma-put=(0x\w+) wait-line=(0x\w+)/m);
    if (!fifo) throw new Error("Missing RSX state in thread snapshot");
    const idle = fifo[1] === fifo[2];
    if (idle) empty++;
    if (idle && Number(fifo[3]) !== 0xffffffff) waitingForPut++;
    for (const match of snapshot.matchAll(/^(PPU|SPU) id=(0x\w+) name=(.*?) pc=(0x\w+) .*?state=(0x\w+) current=(.*?) (?:last=|reservation=)/gm)) {
      const [, cpu, id, name, pc, state, current] = match;
      const tag = cpu + "/" + id;
      if (!threads.has(tag)) threads.set(tag, {
        cpu, id, name, seen: 0, waiting: 0, whileEmpty: 0, runnableWhileEmpty: 0,
        runningPc: new Map(), waitingCalls: new Map(), runningCalls: new Map(),
      });
      const row = threads.get(tag);
      row.seen++;
      // CPUThread.h stop, exit, wait, pause and suspend.
      const waiting = Boolean(Number(state) & 0x37);
      if (waiting) row.waiting++;
      if (idle) {
        row.whileEmpty++;
        if (waiting) count(row.waitingCalls, current || pc);
        else {
          row.runnableWhileEmpty++;
          count(row.runningPc, pc);
          if (current) count(row.runningCalls, current);
        }
      }
    }
    samples++;
    // Vary the spacing to avoid phase-locking to one point in a frame.
    await new Promise(resolve => setTimeout(resolve, 4 + samples % 7));
  } while (performance.now() - start < seconds * 1000);
  if (!threads.size) throw new Error("Missing CPU states in thread snapshot");
  const lastFlip = api.status().frames;
  return {
    diagnostic: true, firstFlip, lastFlip, samples, empty, waitingForPut,
    stalledThreads: lastFlip === firstFlip ? lastSnapshot : undefined,
    elapsedMs: performance.now() - start, snapshotRoundtripMs: costMs / samples,
    threads: [...threads.values()].map(row => ({
      ...row, runningPc: top(row.runningPc), waitingCalls: top(row.waitingCalls), runningCalls: top(row.runningCalls),
    })).sort((a, b) => b.runnableWhileEmpty - a.runnableWhileEmpty),
  };
}

export async function probeWorkerWaits(seconds, api = window.__rpcs3Playable) {
  if (!api?.workerWaits || document.hidden || api.status().state !== "running") throw new Error("Foreground gameplay with worker wait counters required");
  const start = await api.workerWaits(true);
  if (!start?.mark) throw new Error(start?.error ?? "No worker wait start");
  await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  const end = await api.workerWaits(false);
  if (!end?.report) throw new Error(end?.error ?? "No worker wait report");
  if (document.hidden || api.status().state !== "running" || end.report.lastFlip <= start.mark.flip) throw new Error("Playback interrupted during worker wait probe");
  return end.report;
}

// Measure the clock in a worker of the same origin. Resample timeOrigin
// separately to distinguish drift in the epoch from the relative clock.
export async function probeWorkerClock(iterations) {
  function run() {
    self.onmessage = ({ data: count }) => {
      let origin = performance.timeOrigin, relative = performance.now(), absolute = origin + relative;
      let originChanges = 0, relativeBackwards = 0, absoluteBackwards = 0;
      let minRelative = 0, minAbsolute = 0, maxOriginDrift = 0, step = Infinity;
      const start = relative;
      for (let i = 0; i < count; ++i) {
        const base = performance.timeOrigin;
        const next = performance.now();
        const delta = next - relative, total = base + next, gap = total - absolute;
        if (delta > 0) step = Math.min(step, delta);
        if (base !== origin) originChanges++;
        if (delta < 0) relativeBackwards++;
        if (gap < 0) absoluteBackwards++;
        minRelative = Math.min(minRelative, delta);
        minAbsolute = Math.min(minAbsolute, gap);
        maxOriginDrift = Math.max(maxOriginDrift, Math.abs(base - origin));
        relative = next;
        absolute = total;
      }
      const us = n => Number((1000 * n).toFixed(3));
      self.postMessage({ count, originChanges, relativeBackwards, absoluteBackwards,
        minRelativeUs: us(minRelative), minAbsoluteUs: us(minAbsolute),
        maxOriginDriftUs: us(maxOriginDrift), stepUs: us(step), elapsedMs: relative - start });
    };
  }
  const url = URL.createObjectURL(new Blob([`(${run})()`], { type: "text/javascript" }));
  let worker;
  try {
    worker = new Worker(url);
    return await new Promise((resolve, reject) => {
      worker.onmessage = e => resolve(e.data);
      worker.onerror = e => reject(new Error(e.message));
      worker.postMessage(iterations);
    });
  } finally {
    worker?.terminate();
    URL.revokeObjectURL(url);
  }
}

// Calibrate a USB tap against the game viewport. Mobile Safari can return
// portrait screen dimensions and viewport-relative screenX/Y in landscape.
export function sampleTouch(seconds) {
  if (!window.__rpcs3Playable || document.hidden) throw new Error("Open gameplay in the foreground");
  return new Promise(resolve => {
    const finish = event => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", finish, true);
      const point = event && {
        type: event.pointerType, x: event.screenX, y: event.screenY,
        clientX: event.clientX, clientY: event.clientY,
      };
      resolve({ width: screen.width, height: screen.height, viewport: [innerWidth, innerHeight], point: point ?? null });
    };
    const timer = setTimeout(finish, seconds * 1000);
    window.addEventListener("pointerdown", finish, true);
  });
}

// Diagnostic only. drawImage/getImageData can synchronize with the GPU.
// Sample the game canvas directly, before the recorder adds a changing HUD.
// A repeated image can be intentional. Never call pixel changes display FPS.
export function probeCanvas(seconds) {
  const source = document.querySelector("#gpu-output");
  if (!source || !source.width || !source.height) throw new Error("Missing game canvas");
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 90;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  let previous, first, last, lastChange, longest = 0, cost = 0;
  let samples = 0, changes = 0, black = 0, motion = 0;
  const holds = [];
  const start = window.__rpcs3Playable.status();
  return new Promise((resolve, reject) => {
    function tick(t) {
      try {
        if (document.hidden) throw new Error("Page hidden during pixel probe");
        const before = performance.now();
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let changed = 0, lit = false;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 48) lit = true;
          if (previous && (pixels[i] !== previous[i] || pixels[i+1] !== previous[i+1] || pixels[i+2] !== previous[i+2])) changed++;
        }
        first ??= t;
        lastChange ??= t;
        longest = Math.max(longest, t - lastChange);
        if (!lit) black++;
        if (changed) {
          if (changes) holds.push(t - lastChange);
          changes++;
          lastChange = t;
        }
        if (changed >= canvas.width * canvas.height * 0.01) motion++;
        samples++;
        previous = pixels;
        last = t;
        cost += performance.now() - before;
        const elapsed = last - first;
        if (elapsed < seconds * 1000) return requestAnimationFrame(tick);
        const end = window.__rpcs3Playable.status();
        const rate = n => Math.round(100000 * n / elapsed) / 100;
        holds.sort((a, b) => a - b);
        const percentile = p => holds.length ? Number(holds[Math.ceil(p * holds.length) - 1].toFixed(2)) : null;
        resolve({
          firstFlip: start.frames, lastFlip: end.frames, elapsedMs: Math.round(elapsed),
          samples, changes, black, sampleHz: rate(samples - 1),
          canvasChangesPerSecond: rate(changes), onePercentAreaChangesPerSecond: rate(motion),
          notificationsPerSecond: rate(end.presented - start.presented),
          holdP50Ms: percentile(0.5), holdP95Ms: percentile(0.95), holdP99Ms: percentile(0.99),
          holdsOver40ms: holds.filter(ms => ms > 40).length,
          longestHoldMs: Math.round(longest), meanProbeMs: Math.round(100 * cost / samples) / 100,
        });
      } catch (err) { reject(err); }
    }
    requestAnimationFrame(tick);
  });
}

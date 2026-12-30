// Capture activity at the page boundary without reloading, synthesizing
// controller events or changing the application's own event handlers.
export async function probeGamepad(seconds) {
  const start = performance.now();
  const log = [];
  const api = window.__rpcs3Playable;
  const round = v => Math.round(v * 10) / 10;
  const note = (kind, value) => {
    if (log.length < 1200) log.push([round(performance.now() - start), kind, value, api?.status()?.frames]);
  };
  const listeners = ["keydown", "keyup", "blur", "focus", "focusin", "focusout", "gamepadconnected", "gamepaddisconnected", "visibilitychange", "pageshow", "pagehide", "resize", "popstate"];
  const listener = e => {
    if (e.type.startsWith("key") && !["Escape", "BrowserBack", "GoBack", "Backspace"].includes(e.key)) return;
    note(e.type, e.key ?? e.target?.nodeName ?? document.visibilityState);
  };
  for (const type of listeners) addEventListener(type, listener, true);
  let oldMask = -1, lastTick = start, lastRaf = start, raf;
  let maxPoll = 0, polls = 0, frames = 0, control;
  const tick = () => {
    const before = performance.now();
    if (before - lastTick >= 45) note("timer", round(before - lastTick));
    lastTick = before;
    const pad = [...navigator.getGamepads()].find(p => p?.connected);
    const now = performance.now();
    if (now - before >= 20) note("getGamepads", round(now - before));
    maxPoll = Math.max(maxPoll, now - before);
    polls++;
    if (pad) {
      control ??= { id: pad.id, mapping: pad.mapping };
      const mask = pad.buttons.reduce((m, b, i) => b.pressed ? m | (1 << i) : m, 0);
      if (mask !== oldMask) note("buttons", mask);
      oldMask = mask;
    }
  };
  const paint = () => {
    const now = performance.now();
    if (now - lastRaf >= 45) note("raf", round(now - lastRaf));
    lastRaf = now;
    frames++;
    raf = requestAnimationFrame(paint);
  };
  const timer = setInterval(tick, 8);
  raf = requestAnimationFrame(paint);
  try {
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    return { control, elapsed: round(performance.now() - start), polls, frames, maxPoll: round(maxPoll), log };
  } finally {
    clearInterval(timer);
    cancelAnimationFrame(raf);
    for (const type of listeners) removeEventListener(type, listener, true);
  }
}

// Runs inside the attached Safari page. Anchor observations to the guest flip
// where the worker accepted a new pad state, before the game polls the pad.
// A notification records the next rAF that saw a submission, not scanout.
export function padFrameGaps(trace, benchmark, first = 0, last = Infinity, gpu = []) {
  const { flipSamples, notificationSamples, observationDrops } = benchmark;
  const presses = [];
  let previous = 0;
  for (const { frame, digital2 = 0 } of trace.entries) {
    const pressed = digital2 & ~previous;
    previous = digital2;
    if (frame < first || frame > last) continue;
    for (const [bit, button] of [[16, "triangle"], [32, "circle"], [64, "cross"], [128, "square"]]) {
      if (pressed & bit) presses.push({ frame, button });
    }
  }
  const intervals = (samples, clock = "t") => {
    const gaps = [];
    for (let i = 1; i < samples.length; i++) {
      const { flipId } = samples[i];
      if (flipId < first || flipId > last) continue;
      gaps.push({ flipId, ms: Number((samples[i][clock] - samples[i - 1][clock]).toFixed(2)),
        advance: flipId - samples[i - 1].flipId, draws: samples[i].dpf });
    }
    return gaps;
  };
  const guest = intervals(flipSamples);
  const surface = intervals(notificationSamples);
  const submits = intervals(gpu, "submit");
  const completions = intervals(gpu, "done");
  const waits = gpu.filter(g => g.flipId >= first && g.flipId <= last && Number.isFinite(g.waitMs))
    .map(g => ({ flipId: g.flipId, ms: Number(g.waitMs.toFixed(2)) }));
  function around(rows, frame) {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid].flipId < frame - 2) lo = mid + 1;
      else hi = mid;
    }
    const window = [];
    for (let i = lo; i < rows.length && rows[i].flipId <= frame + 15; i++) {
      const { flipId, ms, advance, draws } = rows[i];
      window.push([flipId - frame, ms, advance, draws]);
    }
    return window;
  }
  const worst = rows => rows.slice().sort((a, b) => b.ms - a.ms).slice(0, 16);
  // A delayed notification may span flips that predate the input report.
  // Join by actual page time, including work in flight when the gap began.
  // The page already converts GPU worker timestamps to its own time origin.
  function duringGap(frame, rows) {
    if (!gpu.length) return;
    const peak = rows.filter(row => row[0] >= 0).reduce((best, row) =>
      !best || row[1] > best[1] ? row : best, null);
    if (!peak) return;
    const flipId = frame + peak[0];
    const at = notificationSamples.findIndex(s => s.flipId === flipId);
    if (at < 1) return;
    const begin = notificationSamples[at - 1].t, end = notificationSamples[at].t;
    // Reject a partial capture at either boundary.
    if (gpu[0].done > begin || gpu.at(-1).done < end) return;
    const within = (name) => {
      let lo = 0, hi = gpu.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (gpu[mid][name] <= begin) lo = mid + 1;
        else hi = mid;
      }
      const events = [];
      for (let i = lo; i < gpu.length && gpu[i][name] <= end; i++) {
        events.push(Number((gpu[i][name] - begin).toFixed(2)));
      }
      return events;
    };
    return { flipId, ms: peak[1], submissions: within("submit"), completions: within("done") };
  }
  return { observationDrops, first, last: Math.min(last, trace.flipCounter),
    flips: guest.length, notifications: surface.length, totalPresses: presses.length,
    submissions: submits.length, worstSubmit: worst(submits), worstDone: worst(completions), worstWait: worst(waits),
    worstGuest: worst(guest), worstSurface: worst(surface),
    presses: presses.slice(-100).map(({ frame, button }) => {
      const page = around(surface, frame);
      return { frame, button, guest: around(guest, frame), surface: page,
        submit: around(submits, frame), done: around(completions, frame), displayWait: around(waits, frame),
        pageGap: duringGap(frame, page) };
    }) };
}

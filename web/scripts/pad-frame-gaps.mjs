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
export function padFrameGaps(trace, benchmark, first = 0, last = Infinity) {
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
  const intervals = (samples) => {
    const gaps = [];
    for (let i = 1; i < samples.length; i++) {
      const { flipId, t } = samples[i];
      if (flipId < first || flipId > last) continue;
      gaps.push({ flipId, ms: Number((t - samples[i - 1].t).toFixed(2)),
        advance: flipId - samples[i - 1].flipId, draws: samples[i].dpf });
    }
    return gaps;
  };
  const guest = intervals(flipSamples);
  const surface = intervals(notificationSamples);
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
  return { observationDrops, first, last: Math.min(last, trace.flipCounter),
    flips: guest.length, notifications: surface.length, totalPresses: presses.length,
    worstGuest: worst(guest), worstSurface: worst(surface),
    presses: presses.slice(-100).map(({ frame, button }) => ({
      frame, button, guest: around(guest, frame), surface: around(surface, frame),
    })) };
}

// Supply the latest HUD to a running tab without disturbing the worker,
// canvas, controller, or in-progress save. Also usable for older builds.
export async function livePageHud(action, loadMeter = () => import("/rpcs3-fps-meter.mjs?live=2")) {
  const api = window.__rpcs3Playable;
  if (action === "off") {
    window.__rpcs3DetachHud?.();
    return { active: false };
  }
  if (action !== "on") throw new Error("Use on or off");
  const original = document.querySelector("#status");
  if (!original || api?.status().state !== "running") throw new Error("Open a running game first");
  const { createFpsMeter, formatHudStatus } = await loadMeter();
  const meter = createFpsMeter();
  const first = api.status();
  if (!Number.isFinite(first.presented) || !Number.isFinite(first.guestFps) ||
      !Number.isFinite(meter.snapshot().recentSurfaceHz)) throw new Error("Page timing counters unavailable");
  window.__rpcs3DetachHud?.();
  const output = document.createElement("span");
  output.style.cssText = "font-weight:600;font-variant-numeric:tabular-nums;color:#92f3b4";
  const hidden = original.hidden;
  original.after(output);
  original.hidden = true;
  let last = first.presented, next = 0, raf;
  function detach() {
    cancelAnimationFrame(raf);
    original.hidden = hidden;
    output.remove();
    delete window.__rpcs3DetachHud;
  }
  function tick(ts) {
    const status = api.status();
    if (status.state !== "running" || status.presented < last) return detach();
    if (status.presented !== last) meter.onPresent();
    last = status.presented;
    meter.onRaf(ts);
    if (ts >= next) {
      const snap = meter.snapshot(ts);
      // Keep the worker's native-style flip rate. A burst of newer submits
      // can only count once toward this page callback's update rate.
      snap.fps = status.guestFps;
      output.textContent = formatHudStatus(status.state, snap, status.dpf, status.presentationMode);
      output.style.color = snap.recentGapMs >= 80 ? "#ffb568" : "#92f3b4";
      next = ts + 200;
    }
    raf = requestAnimationFrame(tick);
  }
  window.__rpcs3DetachHud = detach;
  raf = requestAnimationFrame(tick);
  return { active: true, frames: first.frames };
}

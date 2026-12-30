import assert from "node:assert/strict";
import test from "node:test";
import { livePageHud } from "../scripts/live-page-hud.mjs";

const meter = () => import("../public/rpcs3-fps-meter.mjs");

test("attach and detach the page HUD during gameplay without counting a catch-up burst as fresh repaints", async t => {
  const status = { state: "running", presented: 50, frames: 55, guestFps: 30, dpf: 552, presentationMode: "direct" };
  const original = { hidden: false, after(el) { this.next = el; } };
  const frames = new Map();
  let id = 0;
  const env = {
    window: { __rpcs3Playable: { status: () => ({ ...status }) } },
    document: { querySelector: () => original, createElement: () => ({ style: {}, remove() { this.removed = true; } }) },
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(i) { frames.delete(i); },
  };
  for (const [key, value] of Object.entries(env)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    globalThis[key] = value;
    t.after(() => desc ? Object.defineProperty(globalThis, key, desc) : delete globalThis[key]);
  }
  const tick = ts => {
    assert.equal(frames.size, 1);
    const fn = frames.get(id);
    frames.clear();
    fn(ts);
  };
  assert.deepEqual(await livePageHud("on", meter), { active: true, frames: 55 });
  assert.equal(original.hidden, true);
  status.presented++;
  tick(0);
  status.presented += 6;
  tick(200);
  assert.match(original.next.textContent, /GAP 200ms .*page 5.0 Hz .*game 30.0 FPS/);
  assert.equal(original.next.style.color, "#ffb568");
  const previous = original.next;
  await livePageHud("on", meter);
  assert.equal(previous.removed, true);
  status.state = "stopped";
  tick(300);
  assert.equal(frames.size, 0);
  assert.equal(original.hidden, false);
  assert.equal(original.next.removed, true);
  await assert.rejects(livePageHud("on", meter), /running game/);
  status.state = "running";
  await livePageHud("on", meter);
  await livePageHud("off", meter);
  assert.equal(original.hidden, false);
  assert.equal(frames.size, 0);
});

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

// Run the exact worker hooks with a synthetic rAF and controllable wakeups.
const src = readFileSync(new URL("../../rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.cpp", import.meta.url), "utf8");
function hook(name) {
  const start = src.indexOf(name + ", (), {");
  const end = src.indexOf("\n});", start);
  assert.ok(start > 0 && end > start);
  return new Function("self", "Atomics", "performance", src.slice(src.indexOf("{", start) + 1, end));
}
const armed = hook("rpcs3_web_has_display_clock");
const wait = hook("rpcs3_web_wait_display_clock");

test("a delayed completion carries its own frame's wait time", async () => {
  const start = src.indexOf("EM_ASYNC_JS(void, rpcs3_web_direct_present,");
  const end = src.indexOf("\n});", start);
  assert.ok(start > 0 && end > start);
  const AsyncFunction = (async () => {}).constructor;
  const present = new AsyncFunction("self", "WebGPU", "frame", "device", "target",
    src.slice(src.indexOf("{", start) + 1, end));
  const events = [];
  const self = { __rpcs3GpuCanvas: {}, __rpcs3DisplayWait: 12, __rpcs3YieldPresentation: async () => {},
    postMessage: event => events.push(event) };
  let done;
  const gpu = { queue: { onSubmittedWorkDone: () => new Promise(resolve => { done = resolve; }) } };
  await present(self, { getJsObject: () => gpu }, 7, {}, {});
  self.__rpcs3DisplayWait = 0;
  done();
  await Promise.resolve();
  assert.equal(events[1].rpcs3GpuDone.frame, 7);
  assert.equal(events[1].rpcs3GpuDone.waitMs, 12);
});

function renderer(period = 2) {
  const clock = new Int32Array([0, period]);
  const self = period ? { __rpcs3AdaptiveClock: clock } : { __rpcs3DisplayClock: clock };
  let ms = 0;
  return (tick, { divider = period, suspended = false, changeOnWake, racing = false } = {}) => {
    clock.set([tick, divider]);
    let waits = 0;
    const atomics = {
      load: (array, index) => array[index],
      wait(array, index, ticket, timeout) {
        assert.ok(timeout > 0);
        assert.equal(array[index], ticket);
        assert.ok(++waits <= 5);
        if (suspended) {
          ms += timeout;
          return "timed-out";
        }
        if (!racing) ms += 1000 / (30 * (period || 2));
        array[index]++;
        if (changeOnWake !== undefined) clock[1] = changeOnWake;
        return racing ? "not-equal" : "ok";
      },
    };
    const time = { now: () => ms };
    if (armed(self, atomics, time)) wait(self, atomics, time);
    return { tick: clock[0], waits, waitMs: self.__rpcs3DisplayWait };
  };
}

test("a frame already on its due tick never waits one more refresh", () => {
  for (const divisor of [2, 4]) {
    const frame = renderer(divisor);
    const base = frame(0).tick;
    for (let i = 1; i <= 200; i++) {
      const due = base + i * divisor;
      const early = i % 2;
      const result = frame(due - early);
      assert.equal(result.tick, due);
      assert.equal(result.waits, early);
    }
    const late = base + 201 * divisor + 2;
    assert.equal(frame(late).waits, 0);
    assert.equal(frame(late + 1).tick, late + divisor);
  }
});

test("clock waits are bounded on suspension, races and phase changes", () => {
  const frame = renderer(2);
  assert.equal(frame(1, { suspended: true }).waitMs, 1000 / 24);
  assert.deepEqual(frame(3, { racing: true }), { tick: 4, waits: 1, waitMs: 0 });
  assert.equal(frame(4, { changeOnWake: 0 }).waits, 1);
  assert.deepEqual(frame(40, { divider: 0 }), { tick: 40, waits: 0, waitMs: 0 });
  assert.equal(frame(46).tick, 47);
  const manual = renderer(0);
  assert.equal(manual(88, { suspended: true }).waitMs, 1000 / 60);
  assert.equal(manual(91).tick, 92);
});

test("the signed shared counter can roll over during a paced frame", () => {
  const frame = renderer();
  assert.equal(frame(0x7ffffffe).tick, 0x7fffffff);
  assert.equal(frame(-2147483648).tick, -2147483647);
  assert.equal(frame(-2147483645).waits, 0);
});

test("a missed page tick cannot charge the worker a new timeout on every frame", () => {
  const frame = renderer(2);
  assert.equal(frame(8, { suspended: true }).waits, 1);
  for (let i = 0; i < 18; i++) {
    assert.deepEqual(frame(8, { suspended: true }), { tick: 8, waits: 0, waitMs: 0 });
  }
  assert.equal(frame(9).tick, 10);
});

test("the GPU deadline uses the measured interval and the age of the last rAF across clock wrap", () => {
  for (const [period, tickUs, age] of [[2, 16667, 14], [4, 8333, 6], [2, 16667, 100]]) {
    const now = 2 ** 32 / 10 + 1;
    const clock = new Int32Array([38, period, Math.round((now - age) * 10), tickUs]);
    const self = { __rpcs3AdaptiveClock: clock };
    let elapsed = 0;
    const time = { now: () => 5000 + elapsed, timeOrigin: now - 5000 };
    const atomics = {
      load: (array, index) => array[index],
      wait(array, index, ticket, timeout) {
        assert.equal(array[index], ticket);
        assert.ok(timeout > 0);
        elapsed += timeout;
        return "timed-out";
      },
    };
    assert.equal(armed(self, atomics, time), 1);
    wait(self, atomics, time);
    assert.ok(Math.abs(elapsed - Math.max(0, tickUs / 1000 - age + 1)) < 0.01);
    assert.equal(armed(self, atomics, time), 0);
    clock[0]++;
    assert.equal(armed(self, atomics, time), 1);
  }
});

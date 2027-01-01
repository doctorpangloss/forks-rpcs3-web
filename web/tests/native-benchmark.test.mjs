import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Opt in with a configured native LLVM installation and the two homebrew
// fixtures from build-dispatch-fixture.mjs. The timed case needs a display.
const native = process.env.RPCS3_TEST_NATIVE;
const config = process.env.RPCS3_TEST_NATIVE_CONFIG;
const options = { skip: !native || !config };
const fixtures = fileURLToPath(new URL("../public/fixtures/", import.meta.url));

function runBenchmark(t, name, duration, extra = []) {
  const base = resolve(process.env.RPCS3_NATIVE_TEST_OUTPUT || tmpdir());
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, name + "-"));
  if (!process.env.RPCS3_NATIVE_TEST_OUTPUT) {
    t.after(() => rmSync(dir, { recursive: true, force: true }));
  }
  const report = join(dir, "native-flips.json");
  const trace = join(dir, "trace.json");
  writeFileSync(trace, JSON.stringify({ schema: 1, entries: [
    { frame: 2, digital1: 8 }, { frame: 4, digital1: 0 },
  ] }));
  const result = spawnSync(native, [
    name === "fiber-scheduler" ? "--headless" : "--no-gui",
    "--allow-any-location", "--config", resolve(config),
    "--benchmark-duration", String(duration), "--benchmark-report", report,
    "--input-trace", trace, "--trace-pad-delivery", ...extra, join(fixtures, name + ".elf"),
  ], {
    env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") },
    encoding: "utf8", timeout: duration + 30_000, killSignal: "SIGKILL",
  });
  writeFileSync(join(dir, "run.log"), (result.stdout ?? "") + (result.stderr ?? ""));
  assert.ifError(result.error);
  assert.equal(result.status, 0, `Native benchmark failed (${result.signal}), see ${dir}`);
  const data = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(data.schemaVersion, 2);
  assert.equal(data.dropped, 0);
  return { data, dir };
}

test("a guest exiting before the deadline still writes its report", options, t => {
  const { data, dir } = runBenchmark(t, "fiber-scheduler", 90_000);
  assert.match(readFileSync(join(dir, "cache/rpcs3/TTY.log"), "utf8"), /PASS fiber-scheduler/);
  assert.equal(data.deadlineReached, false);
  assert.equal(data.frames.length, 0);
  assert.deepEqual(data.padDelivery, []);
  assert.equal(data.inputEntriesApplied, 0);
});

test("timed shutdown keeps the original flip, pad and state samples", options, t => {
  // The benchmark includes cold LLVM compilation in a fresh cache.
  const { data } = runBenchmark(t, "memory-checkpoint", 120_000, [
    "--benchmark-state-frame", "3", "--benchmark-state-addresses", "0x10000",
  ]);
  assert.equal(data.deadlineReached, true);
  assert.ok(data.frames.length >= 4);
  assert.equal(data.frames[0].elapsedMs, 0);
  assert.ok(data.frames.every(s => Number.isSafeInteger(s.drawCalls) && s.drawCalls >= 0));
  assert.ok(data.frames.every((s, i) => s.emuFlipId === i + 1 &&
    (i === 0 || s.monotonicUs >= data.frames[i - 1].monotonicUs)));
  assert.equal(data.inputEntriesApplied, 2);
  assert.deepEqual(data.padDelivery.map(d => [d.appliedFrame, d.requested.digital1]), [[2, 8], [4, 0]]);
  assert.equal(data.stateProbe.emuFlipId, 3);
});

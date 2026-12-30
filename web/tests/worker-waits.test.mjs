import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { workerWaitReport } from "../public/rpcs3-worker-waits.mjs";

test("VM safe points, released and reassigned slots, finite deadlines and per-worker counters", t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "rpcs3-worker-waits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "test");
  execFileSync(process.env.CXX || "c++", ["-std=c++20", "-O2", "-pthread", "-I", root,
    join(root, "web/tests/worker-waits.cpp"), "-o", output]);
  execFileSync(output, [], { cwd: dir, timeout: 10000 });
});

const start = { flip: 100, at: 10 };
const end = { flip: 115, at: 510 };

test("Wasm worker wake counts distinguish notifications, stale waits and timeouts", () => {
  const rows = [
    [8, 4, 0, 1, 2, 3, 0, 0, 0, "SPU worker"],
    [1, 0, 0, 0, 0, 4, 5, 0, 1, "Timer"],
  ].map(row => row.join("\t")).join("\n");
  const stats = workerWaitReport(rows, start, end);
  assert.equal(stats.notified, 9);
  assert.equal(stats.changed, 4);
  assert.equal(stats.timedOut, 16);
  assert.equal(stats.timeoutsPerSecond, 32);
  assert.equal(stats.threads[0].name, "Timer");
  assert.equal(stats.threads[0].timeoutsPerSecond, 20);
  assert.deepEqual(stats.threads[1].timeoutUpperBounds, { "200us": 1, "500us": 2, "1ms": 3 });
});

test("rejects incomplete intervals and broken telemetry", () => {
  assert.throws(() => workerWaitReport("", start, end), /Missing/);
  assert.throws(() => workerWaitReport("1\tworker", start, end), /Invalid worker/);
  assert.throws(() => workerWaitReport("", start, start), /interval/);
  assert.throws(() => workerWaitReport("", start, { ...end, flip: 99 }), /interval/);
});

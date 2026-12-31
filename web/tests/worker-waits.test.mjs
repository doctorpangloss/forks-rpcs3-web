import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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

const sdk = process.env.RPCS3_WEB_EMSDK || process.env.EMSDK ||
  join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "emsdk-6.0.8");
const emxx = join(sdk, "upstream/emscripten/em++");
test("the Wasm64 reservation generation wakes real workers and closes the check-to-wait race", {
  skip: !existsSync(emxx) || typeof WebAssembly.Suspending !== "function",
}, t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "rpcs3-reservation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "reservation.mjs");
  // Only the atomic engine is linked. Unused RPCS3 logging and exception
  // imports trap if reached, including any failed internal ensure().
  execFileSync(emxx, ["-m64", "-matomics", "-mbulk-memory", "-O2", "-pthread", "-I.", "-Irpcs3",
    "-std=c++20", "-DRPCS3_WEB", "-DRPCS3_WEB_JSPI", "-msimd128", "-fwasm-exceptions",
    "web/tests/reservation-wait.cpp", "rpcs3/util/atomic.cpp", "-sPTHREAD_POOL_SIZE=2",
    "-sEXIT_RUNTIME=1", "-sJSPI=1", "-sERROR_ON_UNDEFINED_SYMBOLS=0", "-sENVIRONMENT=node",
    "-o", output], { cwd: root, stdio: "pipe", timeout: 120000 });
  execFileSync(process.execPath, [output], { cwd: dir, stdio: "pipe", timeout: 15000 });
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

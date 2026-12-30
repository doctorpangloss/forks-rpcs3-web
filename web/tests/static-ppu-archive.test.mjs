import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureStaticPpu, hasStaticPpu } from "../scripts/static-ppu-archive.mjs";
import { lbp2Inputs } from "../scripts/write-lbp2-trace.mjs";

test("a stale, interrupted or incomplete static lift cannot be reused", t => {
  const directory = mkdtempSync(join(tmpdir(), "rpcs3-title-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const archive = "libEBOOT_BIN_static.a";
  const registrar = "EBOOT_BIN_static_register.cpp";
  const compile = dst => {
    writeFileSync(join(dst, archive), "archive");
    writeFileSync(join(dst, registrar), "registration");
  };
  const build = (sourceHash, fn = compile) => ensureStaticPpu(directory, { sourceHash }, fn);
  assert.equal(build("flat"), true);
  assert.ok(hasStaticPpu(directory));
  assert.equal(build("flat", () => assert.fail("unchanged input rebuilt")), false);
  assert.throws(() => build("paged", dst => writeFileSync(join(dst, archive), "partial")), /registrar/);
  assert.equal(build("flat"), false);
  assert.throws(() => build("paged", () => { throw new Error("interrupted"); }), /interrupted/);
  assert.equal(build("paged"), true);
  writeFileSync(join(directory, registrar), "");
  assert.equal(build("paged"), true);
  writeFileSync(join(directory, "build-input.json"), "{");
  assert.equal(build("paged"), true);
});

test("LBP2 confirms once and drives alternating sweeps after the intro", () => {
  const trace = lbp2Inputs({ activeUntil: 14500 });
  assert.deepEqual(trace.filter(e => e.digital1 & 8).map(e => e.frame), [3300]);
  assert.ok(trace.every((e, i) => !i || trace[i-1].frame < e.frame));
  assert.ok(trace.at(-1).frame > 11000);
  assert.equal(trace.at(-1).leftX, 128);
  assert.ok(trace.some(e => e.leftX === 0));
  assert.ok(trace.some(e => e.frame > 5000 && e.leftX === 255 && e.digital2 === 64));
});

test("shifting the intro preserves one Start, the neutral resume and subsequent movement", () => {
  const timeline = (start) => lbp2Inputs({ startAt: start, activeFrom: start + 450,
    activeUntil: start + 1600, resumeAt: start + 180 });
  const shifted = (start) => timeline(start).filter(e => e.frame >= start)
    .map(e => ({ ...e, frame: e.frame - start }));
  assert.deepEqual(shifted(2280), shifted(3300));
  assert.deepEqual(timeline(2280).filter(e => e.digital1 & 8).map(e => e.frame), [2280]);
  assert.ok(timeline(2280).every((e, i, a) => !i || a[i-1].frame < e.frame));
  assert.throws(() => lbp2Inputs({ startAt: -1 }), /Invalid/);
  assert.throws(() => lbp2Inputs({ startAt: 1200, activeFrom: 1240 }), /Invalid/);
});

test("delayed controls leave the loading period untouched after a single Start", () => {
  const trace = lbp2Inputs({ activeFrom: 5500, activeUntil: 12000 });
  assert.deepEqual(trace.filter(e => e.digital1 & 8).map(e => e.frame), [3300]);
  assert.equal(trace.find(e => e.frame > 3340).frame, 5500);
  assert.equal(trace.find(e => e.leftX !== 128).frame, 5500);
  assert.throws(() => lbp2Inputs({ activeFrom: 3340 }), /Invalid gameplay/);
});

test("Resume Game is confirmed with both sticks centered before the first run", () => {
  const trace = lbp2Inputs({ activeFrom: 3750, activeUntil: 18000, resumeAt: 3480 });
  assert.deepEqual(trace.filter(e => e.frame >= 3300 && e.frame < 3750)
    .map(e => [e.frame, e.digital1, e.digital2, e.leftX, e.rightX]), [
      [3300, 8, 0, 128, 128], [3340, 0, 0, 128, 128], [3480, 0, 64, 128, 128], [3488, 0, 0, 128, 128],
    ]);
  assert.throws(() => lbp2Inputs({ activeFrom: 3484, activeUntil: 7000, resumeAt: 3480 }), /Invalid/);
});

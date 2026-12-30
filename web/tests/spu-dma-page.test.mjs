import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("DMA page handoff excludes overlapping PUTs, GETs and new reservations", t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "rpcs3-page-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "test");
  execFileSync(process.env.CXX || "c++", ["-std=c++20", "-O2", "-pthread", "-I", root,
    join(root, "web/tests/spu-dma-page.cpp"), "-o", output]);
  execFileSync(output, [], { cwd: dir, timeout: 10000 });
});

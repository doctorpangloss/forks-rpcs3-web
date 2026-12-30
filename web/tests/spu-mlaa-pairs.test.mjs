import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("SPU edge pairing handles boundaries, refuses partial inputs and agrees with paired AOT captures", t => {
  const dir = mkdtempSync(join(tmpdir(), "rpcs3-mlaa-"));
  try {
    const binary = join(dir, "check-pairs");
    const source = fileURLToPath(new URL("./spu-mlaa-pairs.cpp", import.meta.url));
    execFileSync(process.env.CXX ?? "c++", ["-std=c++20", "-O2", "-Wall", "-Wextra", source, "-o", binary]);
    const captures = process.env.RPCS3_TEST_MLAA_PAIR_CALLS?.split(delimiter) ?? [];
    const result = execFileSync(binary, captures, { encoding: "utf8" });
    if (captures.length) t.diagnostic(result.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

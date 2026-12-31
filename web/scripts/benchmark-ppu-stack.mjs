// Compare the actual PPU memory passes in one renderer, alternating order.
// The CDP ThreadTime delta measures renderer main-thread CPU. Elapsed time
// includes descheduling and is reported separately. Neither is game FPS.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "rpcs3-stack-"));
const modes = ["baseline", "simd", "group", "both"];
const iterations = 262144;
let browser;
try {
  const flags = execFileSync("llvm-config-22", ["--cxxflags", "--ldflags", "--libs", "core", "--system-libs"],
    { encoding: "utf8" }).trim().split(/\s+/);
  execFileSync("clang++-22", ["-I", root, join(root, "web/tests/ppu-memory-policy.cpp"), ...flags,
    "-std=c++20", "-o", "lift"], { cwd: dir });
  const modules = modes.map((_, mode) => {
    const ir = execFileSync(join(dir, "lift"), ["--benchmark", String(mode)]);
    execFileSync("llc-22", ["-O3", "-filetype=obj", "-mattr=+atomics,+bulk-memory,+simd128", "-o", "stack.o"],
      { cwd: dir, input: ir });
    execFileSync("wasm-ld-22", ["-mwasm64", "--no-entry", "--allow-undefined", "--export-all", "--shared-memory",
      "--max-memory=4295098368", "stack.o", "-o", "stack.wasm"], { cwd: dir });
    return [...readFileSync(join(dir, "stack.wasm"))];
  });
  browser = await chromium.launch({ executablePath: process.env.RPCS3_TEST_CHROME });
  const page = await browser.newPage();
  await page.route("http://localhost/", route => route.fulfill({ body: "<!doctype html>", contentType: "text/html",
    headers: { "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Opener-Policy": "same-origin" } }));
  await page.goto("http://localhost/");
  await page.evaluate(modules => {
    window.kernels = modules.map(code => {
      const fail = () => { throw new Error("Unexpected slow memory access"); };
      const env = { rpcs3_web_vm_read64_raw: fail, rpcs3_web_vm_write64_raw: fail };
      const w = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(code)), { env }).exports;
      w.memory.grow(65538n - BigInt(w.memory.buffer.byteLength / 65536));
      const data = new DataView(w.memory.buffer);
      for (const name of ["__rpcs3_guest_pages", "__rpcs3_guest_write_pages"])
        data.setBigUint64(Number(w[name].value) + (0xd0010000 >>> 12) * 8, 0x100001000n, true);
      return w.stack;
    });
  }, modules);
  const session = await page.context().newCDPSession(page);
  await session.send("Performance.enable");
  const cpu = async () => {
    const { metrics } = await session.send("Performance.getMetrics");
    const time = metrics.find(v => v.name === "ThreadTime")?.value;
    if (!Number.isFinite(time)) throw new Error("Renderer CPU clock is unavailable");
    return time * 1000;
  };
  const results = modes.map(() => []);
  for (let r = 0; r < 20; r++) {
    const checksums = new Set();
    for (let i = 0; i < modes.length; i++) {
      const index = (r + i) % modes.length;
      const before = await cpu();
      const { elapsed, result } = await page.evaluate(({ index, r, iterations }) => {
        const start = performance.now();
        const result = window.kernels[index](0xd0010000, iterations, 0xfedcba9876543210n + BigInt(r));
        return { elapsed: performance.now() - start, result };
      }, { index, r, iterations });
      const cpuMs = await cpu() - before;
      if (!(cpuMs > 0)) throw new Error("Renderer CPU clock did not advance");
      if (r >= 8) results[index].push({ cpuMs, elapsed });
      checksums.add(result);
    }
    if (checksums.size !== 1) throw new Error("Stack checksums diverged");
  }
  const median = values => {
    values.sort((a, b) => a - b);
    return +((values[5] + values[6]) / 2).toFixed(3);
  };
  console.log(JSON.stringify({ chrome: browser.version(), iterations, registers: 14, trials: 12,
    results: results.map((rows, i) => ({ mode: modes[i], medianCpuMs: median(rows.map(v => v.cpuMs)),
      medianWallMs: median(rows.map(v => v.elapsed)) })) }, null, 2));
} finally {
  await browser?.close();
  rmSync(dir, { recursive: true, force: true });
}

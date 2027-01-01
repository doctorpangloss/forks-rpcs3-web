// Chrome microbenchmark for the scalar byte swaps in PPU stack saves and
// dependent guest loads. Keep results separate from whole-game timings.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const variants = ["scalar", "shuffle", "swizzle"];
const packedVariants = [...variants, "packShuffle", "packSwizzle"];
function kernel(bits, kind, chains) {
  const ty = "i" + bits, bytes = bits / 8, lanes = "<" + 128 / bits + " x " + ty + ">";
  const vector = "<16 x i8>";
  const mask = Array.from({ length: 16 }, (_, i) => i ^ (bytes - 1));
  const indices = ty => "<" + mask.map(i => ty + " " + i).join(", ") + ">";
  const each = fn => Array.from({ length: chains }, (_, i) => fn(i)).join("\n");
  return `
define ${ty} @${kind}${bits}_${chains}(i32 %iterations, ${ty} %seed) {
entry:
  br label %loop
loop:
  %n = phi i32 [%iterations, %entry], [%next, %loop]
${each(i => `  %v${i} = phi ${ty} [%seed, %entry], [%out${i}, %loop]`)}
${each(i => {
  const arg = `  %x${i} = add ${ty} %v${i}, ${0x120508d + i * 9847}\n`;
  if (kind === "scalar") return arg + `  %out${i} = call ${ty} @llvm.bswap.${ty}(${ty} %x${i})`;
  // Charge lane insertion and extraction, as in a group of scalar guest
  // register spills. Vector loads or stores would change memory semantics.
  const width = kind.startsWith("pack") ? 128 / bits : 1;
  const lane = i % width;
  const insert = arg + `  %a${i} = insertelement ${lanes} ${lane ? "%a" + (i - 1) : "zeroinitializer"}, ${ty} %x${i}, i32 ${lane}`;
  if (lane + 1 !== width) return insert;
  const op = kind === "shuffle" || kind === "packShuffle"
    ? `shufflevector ${vector} %b${i}, ${vector} poison, <16 x i32> ${indices("i32")}`
    : `call ${vector} @llvm.wasm.swizzle(${vector} %b${i}, ${vector} ${indices("i8")})`;
  return insert + `
  %b${i} = bitcast ${lanes} %a${i} to ${vector}
  %sh${i} = ${op}
  %c${i} = bitcast ${vector} %sh${i} to ${lanes}
${Array.from({ length: width }, (_, n) =>
  `  %out${i - lane + n} = extractelement ${lanes} %c${i}, i32 ${n}`).join("\n")}`;
})}
  %next = sub i32 %n, 1
  %again = icmp ne i32 %next, 0
  br i1 %again, label %loop, label %done
done:
${each(i => `  %mix${i} = mul ${ty} %out${i}, ${2 * i + 1}
  %sum${i} = xor ${ty} %mix${i}, ${i ? "%sum" + (i - 1) : "%seed"}`)}
  ret ${ty} %sum${chains - 1}
}`;
}

const dir = mkdtempSync(join(tmpdir(), "rpcs3-endian-"));
const cases = [32, 64].flatMap(bits => [1, 8].map(chains =>
  ({ bits, chains, variants: chains === 1 ? variants : packedVariants })));
let browser;
try {
  const ir = `target triple = "wasm64-unknown-unknown"
declare i32 @llvm.bswap.i32(i32)
declare i64 @llvm.bswap.i64(i64)
declare <16 x i8> @llvm.wasm.swizzle(<16 x i8>, <16 x i8>)
` + cases.flatMap(({ bits, chains, variants }) => variants.map(v => kernel(bits, v, chains))).join("\n");
  execFileSync("llc-22", ["-O3", "-filetype=obj", "-mattr=+simd128", "-o", "endian.o"], { cwd: dir, input: ir });
  execFileSync("wasm-ld-22", ["-mwasm64", "--no-entry", "--export-all", "endian.o", "-o", "endian.wasm"], { cwd: dir });
  browser = await chromium.launch({ executablePath: process.env.RPCS3_TEST_CHROME });
  const page = await browser.newPage();
  const results = await page.evaluate(async ({ cases, code }) => {
    const { instance } = await WebAssembly.instantiate(new Uint8Array(code));
    const results = [];
    for (const { bits, chains, variants } of cases) {
      const ticks = variants.map(() => []);
      for (let round = 0; round < 15; round++) {
        const seed = bits === 64 ? 0xfedcba9876543210n + BigInt(round) : 0xfedcba98 + round;
        const values = [];
        for (let i = 0; i < variants.length; i++) {
          const index = (i + round) % variants.length;
          const fn = instance.exports[variants[index] + bits + "_" + chains];
          const iterations = 4194304 / chains;
          const t = performance.now();
          const value = fn(iterations, seed);
          const elapsed = performance.now() - t;
          if (round >= 6) ticks[index].push(elapsed);
          values.push(value);
        }
        if (new Set(values).size !== 1) throw new Error("Endian kernels disagree");
      }
      results.push({ bits, chains, medianMs: Object.fromEntries(variants.map((v, i) =>
        [v, Number(ticks[i].sort((a, b) => a - b)[4].toFixed(3))])) });
    }
    return results;
  }, { cases, code: [...readFileSync(join(dir, "endian.wasm"))] });
  console.log(JSON.stringify({ chrome: browser.version(), swapsPerTrial: 4194304, results }, null, 2));
} finally {
  await browser?.close();
  rmSync(dir, { recursive: true, force: true });
}

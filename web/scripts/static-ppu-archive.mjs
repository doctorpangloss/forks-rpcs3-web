import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const products = ["libEBOOT_BIN_static.a", "EBOOT_BIN_static_register.cpp"];

export function hasStaticPpu(directory) {
  return products.every(name => {
    const file = statSync(join(directory, name), { throwIfNoEntry: false });
    return file?.isFile() && file.size > 0;
  });
}

// A failed lift must never pair an old registrar with a new static library.
// Compile privately, validate both products, then publish the stamp last.
export function ensureStaticPpu(directory, inputs, compile) {
  if (!inputs.sourceHash) throw new Error("Missing static PPU source hash");
  const stamp = join(directory, "build-input.json");
  if (hasStaticPpu(directory)) {
    try {
      if (JSON.parse(readFileSync(stamp, "utf8"))?.sourceHash === inputs.sourceHash) return false;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
  }
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(join(directory, ".static-"));
  try {
    compile(staging);
    if (!hasStaticPpu(staging)) throw new Error("Missing static PPU archive or registrar");
    const next = join(staging, "build-input.json");
    writeFileSync(next, JSON.stringify({ sourceHash: null }) + "\n");
    renameSync(next, stamp);
    for (const product of readdirSync(staging, { withFileTypes: true })) {
      if (product.isFile()) renameSync(join(staging, product.name), join(directory, product.name));
    }
    writeFileSync(next, JSON.stringify(inputs, null, 2) + "\n");
    renameSync(next, stamp);
    return true;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

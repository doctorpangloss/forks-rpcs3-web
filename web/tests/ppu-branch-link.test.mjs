import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const compiler = process.env.RPCS3_PS3RECOMP ??
  fileURLToPath(new URL("../../build-rpcs3-native/bin/ps3recomp", import.meta.url));
const available = existsSync(compiler) && ["llvm-mc-22", "ld.lld-22"].every(
  tool => spawnSync(tool, ["--version"]).status === 0);

test("link fixed PPU branches across LLVM shards without losing resumable blocks", {
  skip: !available && "requires native ps3recomp and LLVM 22",
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "ppu-branches-"));
  const run = (tool, args, input, status = 0) => {
    const result = spawnSync(tool, args, { encoding: "utf8", input, cwd: dir,
      env: { ...process.env, RPCS3_WASM64: "1", RPCS3_PPU_STATIC_CROSS_SHARD: "0" },
      stdio: ["pipe", "ignore", "pipe"] });
    assert.equal(result.status, status, result.stderr?.slice(-900));
    return result.stderr;
  };
  try {
    // Exceed sixteen 64-block object files. Each function's bl must
    // return through LR to its own interior continuation.
    const n = 600;
    const functions = Array.from({ length: n }, (_, i) => `
    proc${i}:
      mflr 30
      bl leaf
      mtlr 30
      blr`).join("\n");
    run("llvm-mc-22", ["-triple=powerpc64-unknown-linux", "-filetype=obj", "-o", "game.o"], `
      .text
      .globl start, entry
    start:
      mflr 31
      bl proc0
      mtlr 31
      blr
      ${functions}
    leaf:
      addi 3,3,1
      blr
      .section .opd,"aw"
    entry:
      .long start, 0x30000
      ${Array.from({ length: n }, (_, i) => ".long proc" + i + ", 0x30000").join("\n")}
      .long leaf, 0x30000
    `);
    run("ld.lld-22", ["-m", "elf64ppc", "--omagic", "--image-base=0", "-Ttext=0x10000", "-e", "entry", "game.o", "-o", "game.elf"]);
    const args = ["build", "game.elf", "--paged-memory", "--shard-blocks", "64", "--no-jump-tables", "-j", "2"];
    assert.match(run(compiler, [...args, "--link-ppu-branches", "-o", "invalid"], undefined, 2), /--return-dispatch/);
    const build = (name, ...options) => {
      const summary = run(compiler, [...args, "--return-dispatch", ...options, "-o", name]);
      const match = summary.match(/(\d+) blocks -> (\d+) Wasm parts .*linked_ppu_branches=(\d+)/);
      assert.ok(match, summary.slice(-700));
      assert.equal(summary.match(/local_table_parts=(\d+)/)?.[1], match[2], summary.slice(-700));
      return match.slice(1).map(Number);
    };
    const [blocks, parts, external] = build("control");
    const [linkedBlocks, linkedParts, calls] = build("linked", "--link-ppu-branches");
    assert.ok(parts > 1, `expected multiple Wasm parts for ${blocks} blocks`);
    assert.equal(external, 0);
    assert.equal(linkedBlocks, blocks);
    assert.equal(linkedParts, 1);
    assert.ok(calls > n / 2, `linked only ${calls} calls`);
    // The leaf is outside this plan. Such branches must retain dispatch.
    assert.deepEqual(build("entry", "--link-ppu-branches", "--plan-range", "0x10010:0x10020").slice(1), [1, 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

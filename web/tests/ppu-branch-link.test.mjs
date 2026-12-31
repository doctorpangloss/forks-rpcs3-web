import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const compiler = process.env.RPCS3_PS3RECOMP ??
  fileURLToPath(new URL("../../build-rpcs3-native/bin/ps3recomp", import.meta.url));
const available = Number(process.versions.node.split(".")[0]) >= 24 &&
  existsSync(compiler) && ["llvm-mc-22", "ld.lld-22"].every(
  tool => spawnSync(tool, ["--version"]).status === 0);

// Leave the host dispatch pages empty. Only a direct cross-object call can
// reach the leaf and execute its slow load before returning to the host.
function loadProgram(directory, entry, readTarget) {
  const [filename] = readdirSync(directory).filter(path => path.endsWith(".wasm"));
  const wasm = new WebAssembly.Module(readFileSync(join(directory, filename)));
  const memory = new WebAssembly.Memory({ address: "i64", initial: 256n, maximum: 32768n, shared: true });
  const table = new WebAssembly.Table({ address: "i64", initial: 4096n, element: "anyfunc" });
  const checks = [];
  let reads = 0, interrupt, syscall;
  const { exports } = new WebAssembly.Instance(wasm, { env: {
    memory, __indirect_function_table: table, __memory_base: 65536n, __table_base: 1n,
    __check: (_thread, pc) => checks.push(Number(pc)),
    __syscall: (...args) => syscall(...args),
    rpcs3_web_vm_read32_raw: address => {
      if (readTarget) return readTarget(address);
      assert.equal(address, 0);
      ++reads;
      interrupt?.();
      return 0x12345678;
    },
    __error: () => assert.fail("PPU error"),
  }, "GOT.mem": { __rpcs3_guest_pages: new WebAssembly.Global({ value: "i64", mutable: true }, 0x600000n) } });
  exports.__wasm_init_memory?.();
  exports.__wasm_apply_data_relocs?.();
  exports.__wasm_call_ctors?.();
  const data = new DataView(memory.buffer);
  const blocks = new Map();
  for (const name of Object.keys(exports).filter(name => name.startsWith("__ppu_blocks_"))) {
    const base = 65536 + Number(exports[name].value);
    for (let i = 0; i < data.getUint32(base, true); ++i) {
      blocks.set(data.getUint32(base + 4 + i * 4, true),
        table.get(BigInt(exports[name.replace("__ppu_blocks_", "__ppu_block_index_")](i))));
    }
  }
  const proc = blocks.get(entry);
  assert.equal(typeof proc, "function");
  const thread = 0x200000;
  const context = new BigUint64Array(memory.buffer, thread, 512);
  const args = [0x400000n, BigInt(thread), 0n, 0x300000n, 0x11111111n, 0x22222222n, 0x33333333n];
  proc(...args);
  // Detect the actual ABI prefix independently of the host's ppu_thread size.
  const gpr = context.indexOf(args[4]);
  assert.ok(gpr >= 0);
  // The vector file starts at the next 16-byte boundary after the FPRs.
  const vr = Math.ceil((thread + gpr * 8 + 32 * 16) / 16) * 16;
  const cia = vr + 32 * (16 + 1 + 1) + 20;
  return { proc, blocks, checks, context, args, data, gpr, cia,
    get reads() { return reads; },
    set interrupt(callback) { interrupt = callback; },
    set syscall(callback) { syscall = callback; },
  };
}

function runLeaf(directory) {
  const program = loadProgram(directory, 0x10010);
  const { proc, blocks, checks, context, args, data, gpr, cia } = program;
  const syscallProc = blocks.get(0x10020), syscallResume = blocks.get(0x10028);
  assert.equal(typeof syscallResume, "function");
  assert.equal(data.getUint32(cia, true), 0x10018);
  proc(...args);
  assert.equal(data.getUint32(cia, true), 0);
  assert.deepEqual([...context.slice(gpr, gpr + 5)], [...args.slice(4), 1n, 0x78563412n]);
  assert.equal(program.reads, 1);
  assert.deepEqual(checks, []);
  const output = [...context];
  // Deliver a stop inside the slow load and resume at the interior PC.
  context.fill(0n);
  const interrupt = () => context.fill(1n | (1n << 32n), 0, gpr);
  program.interrupt = interrupt;
  proc(...args);
  proc(...args);
  assert.deepEqual(checks, [0x10018]);
  assert.equal(data.getUint32(cia, true), 0x10018);
  context.fill(0n, 0, gpr);
  proc(...args);
  assert.equal(data.getUint32(cia, true), 0);
  assert.equal(context[gpr + 3], 1n);
  assert.equal(program.reads, 2);
  assert.deepEqual([...context], output);
  // An ordinary syscall must use the newly committed result without
  // going through the empty host table. A stop or redirect must unwind.
  for (const mode of ["normal", "suspend", "redirect"]) {
    context.fill(0n);
    let calls = 0;
    program.syscall = (pointer, code) => {
      ++calls;
      assert.equal(pointer, args[1]);
      assert.equal(code, 141n);
      assert.equal(data.getUint32(cia, true), 0x10024);
      context[gpr + 3] = 40n;
      data.setUint32(cia, mode === "redirect" ? 0x50000 : 0x10028, true);
      if (mode === "suspend") interrupt();
    };
    syscallProc(...args);
    assert.equal(calls, 1);
    assert.equal(context[gpr + 3], mode === "normal" ? 42n : 40n);
    assert.equal(data.getUint32(cia, true), mode === "redirect" ? 0x50000 : mode === "suspend" ? 0x10028 : 0);
    if (mode === "suspend") {
      context.fill(0n, 0, gpr);
      syscallResume(...args);
      assert.equal(calls, 1);
      assert.equal(context[gpr + 3], 42n);
      assert.equal(data.getUint32(cia, true), 0);
    }
  }
}

function runner(dir) {
  return (tool, args, input, status = 0) => {
    const result = spawnSync(tool, args, { encoding: "utf8", input, cwd: dir,
      env: { ...process.env, RPCS3_WASM64: "1", RPCS3_PPU_STATIC_CROSS_SHARD: "0" },
      stdio: ["pipe", "ignore", "pipe"] });
    if (result.error) throw result.error;
    assert.equal(result.status, status, result.stderr?.slice(-900) || result.signal || tool);
    return result.stderr;
  };
}

test("a recovered bctr uses live CTR and falls back on an unexpected destination", {
  skip: !available && "requires Node 24+, native ps3recomp and LLVM 22",
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "ppu-bctr-"));
  const run = runner(dir);
  try {
    run("llvm-mc-22", ["-triple=powerpc64-unknown-linux", "-filetype=obj", "-o", "game.o"], `
      .text
      .globl start, entry
    start:
      cmplwi 3,3
      bgt default
      lis 4,targets@ha
      addi 4,4,targets@l
      slwi 5,3,2
      lwzx 5,4,5
      mtctr 5
      bctr
    first:
      li 3,17
      blr
    second:
      li 3,23
      blr
    default:
      li 3,42
      blr
      .section .rodata,"a"
    targets:
      .long first, second, first, second
      .section .opd,"aw"
    entry:
      .long start, 0x30000
    `);
    run("ld.lld-22", ["-m", "elf64ppc", "--omagic", "--image-base=0", "-Ttext=0x10000", "-e", "entry", "game.o", "-o", "game.elf"]);
    const options = ["build", "game.elf", "--paged-memory", "--return-dispatch"];
    assert.match(run(compiler, [...options, "-o", "switch"]), /jump_tables=1 lowered_jump_tables=1/);
    assert.match(run(compiler, [...options, "--no-jump-tables", "-o", "control"]), /jump_tables=0 lowered_jump_tables=0/);
    // The input index stays zero. Change the big-endian word returned to
    // lwzx, including a target which the offline analysis never observed.
    let target = 0x10020;
    const word = Buffer.alloc(4);
    const readTarget = () => {
      word.writeUInt32BE(target);
      return word.readUInt32LE();
    };
    for (const name of ["control", "switch"]) {
      const { proc, context, args, data, gpr, cia } = loadProgram(join(dir, name), 0x10000, readTarget);
      for (const [address, result] of [[0x10020, 17n], [0x10028, 23n], [0x20000, 0n]]) {
        target = address;
        context.fill(0n);
        proc(...args);
        const expected = name === "switch" ? result : 0n;
        assert.equal(context[gpr + 3], expected);
        assert.equal(data.getUint32(cia, true), expected ? 0 : address);
        // Values produced before bctr survive both paths.
        assert.equal(context[gpr + 5], BigInt(address));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("link fixed PPU branches across LLVM shards without losing resumable blocks", {
  skip: !available && "requires Node 24+, native ps3recomp and LLVM 22",
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "ppu-branches-"));
  const run = runner(dir);
  try {
    // Exceed sixteen 64-block object files. Each function's bl must
    // return through LR to its own interior continuation.
    const n = 600;
    const functions = Array.from({ length: n }, (_, i) => i === 1 ? `
    proc1:
      li 11,141
      sc
      addi 3,3,2
      blr` : `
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
      lwz 4,0(5)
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
    runLeaf(join(dir, "linked"));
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

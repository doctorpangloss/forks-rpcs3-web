import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { createSpuDispatcher } from "../public/rpcs3-spu-dispatcher.mjs";
import { loadSpuAotBundle } from "../public/rpcs3-spu-aot-table.mjs";
import { wasmMaximumMemoryPages } from "../public/rpcs3-wasm-memory.mjs";

it("identifies the manifest URL when an SPU bundle serves an HTML fallback", async () => {
  const manifestUrl = "data:text/html,<!doctype html>";
  await expect(loadSpuAotBundle({ mainMemory: new WebAssembly.Memory({ initial: 1 }), manifestUrl }))
    .rejects.toThrow(`SPU AOT manifest is not valid JSON at ${manifestUrl}`);
});

const recompiler = process.env.RPCS3_PS3RECOMP ?? fileURLToPath(new URL("../../build-rpcs3-native/bin/ps3recomp", import.meta.url));

it.skipIf(!existsSync(recompiler))("adds offline resume points for reachable committed SPU waits, without changing straight-line code", () => {
  const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-wait-entry-"));
  try {
    const image = Buffer.alloc(0x40000);
    const rdch = channel => 0x01a00002 | (channel << 7);
    image.writeUInt32BE(0x40200000, 0x140); // nop
    image.writeUInt32BE(rdch(0), 0x144); // SPU_RdEventStat
    image.writeUInt32BE(rdch(11), 0x148); // SPU_RdEventMask, non-blocking
    image.writeUInt32BE(rdch(29), 0x14c); // SPU_RdInMbox
    image.writeUInt32BE(2, 0x150); // stop 2
    image.writeUInt32BE(rdch(0), 0x270); // unreachable data
    const imagePath = join(scratch, "code.ls");
    const catalogPath = join(scratch, "entries.json");
    writeFileSync(imagePath, image);
    execFileSync(recompiler, ["spu-ir", imagePath, "-o", scratch, "--entry", "0x140",
      "--follow-direct", "--entry-catalog", catalogPath], { stdio: "pipe", env: { ...process.env, RPCS3_WASM64: "1" } });
    const entries = JSON.parse(readFileSync(catalogPath, "utf8"));
    expect(entries).toEqual(expect.arrayContaining([0x140, 0x144, 0x14c]));
    expect(entries).not.toContain(0x148);
    expect(entries).not.toContain(0x270);
    expect(entries.length).toBe(new Set(entries).size);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it.skipIf(!existsSync(recompiler))("publishes only compiled entries when optional SPU continuations fail", () => {
  const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-optional-entry-"));
  try {
    const image = Buffer.alloc(0x40000);
    image.writeUInt32BE(2, 0x1000); // stop 2
    image.writeUInt32BE(0x9196a3b1, 0x2000); // data word that cannot be analysed as an entry
    const imagePath = join(scratch, "code.ls");
    const catalogPath = join(scratch, "entries.json");
    writeFileSync(imagePath, image);
    const args = ["spu-ir", imagePath, "-o", scratch, "--entry", "0x1000", "--entry", "0x2000", "--entry-catalog", catalogPath];
    const options = { stdio: "pipe" };
    expect(() => execFileSync(recompiler, args, options)).toThrow();
    execFileSync(recompiler, [...args, "--allow-uncompiled-entries"], options);
    expect(JSON.parse(readFileSync(catalogPath, "utf8"))).toEqual([0x1000]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function compileSpuFixture(scratch, image, entry, guardLiterals = false, hooks = {}, memory64 = false) {
  const envOptions = { ...process.env, RPCS3_WASM64: memory64 ? "1" : "0" };
  const ptr = memory64 ? BigInt : Number;
  const imagePath = join(scratch, "code.ls");
  const output = join(scratch, "code.wasm");
  writeFileSync(imagePath, image);
  const buildLog = execFileSync(recompiler, ["spu-ir", imagePath, "-o", scratch, "--entry", String(entry)], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: { ...envOptions, RPCS3_SPU_WASM_GUARD_LITERALS: guardLiterals ? "1" : "0" },
  });
  if (guardLiterals) expect(buildLog).toMatch(/guarded byte shuffles: 1\b/);
  const input = join(scratch, readdirSync(scratch).find(name => name.endsWith(".wasm.ll")));
  execFileSync(process.execPath, ["scripts/compile-ppu-ir-to-wasm.mjs", input, output, "--pic", "--export-all"], {
    cwd: new URL("..", import.meta.url), stdio: "pipe", env: envOptions,
  });
  const memory = new WebAssembly.Memory({ initial: ptr(16), maximum: ptr(wasmMaximumMemoryPages(memory64)),
    shared: true, address: memory64 ? "i64" : "i32" });
  const env = { memory, __memory_base: ptr(0), __table_base: ptr(0) };
  const module = new WebAssembly.Module(readFileSync(output));
  // A constant single transfer enters the device with the command already
  // stored in ch_mfc_cmd. Dynamic and list commands use WRCH. Observe both
  // at the same boundary, including the command byte emitted by the lifter.
  const directMfc = hooks.spu_write_channel && (thread =>
    hooks.spu_write_channel(thread, 21, view.getUint8(Number(thread) + (memory64 ? 2128 : 2112))));
  for (const imported of WebAssembly.Module.imports(module)) {
    if (imported.kind === "function") env[imported.name] = hooks[imported.name]
      ?? (imported.name === "spu_exec_mfc_cmd" ? directMfc : undefined)
      ?? (imported.name === "spu_dispatcher" ? () => ptr(0) : () => 0);
  }
  const instance = new WebAssembly.Instance(module, { env });
  const prefix = `__spu-0x${entry.toString(16).padStart(5, "0")}-`;
  const name = Object.keys(instance.exports).find(symbol => symbol.startsWith(prefix) && !symbol.includes("-pp-"));
  const bytes = new Uint8Array(memory.buffer);
  const view = new DataView(memory.buffer);
  const context = 0x1000;
  const localStore = 0x50000;
  bytes.set(image, localStore);
  return { bytes, view, context, localStore, run: () => {
    view.setUint32(context + 20, 0, true);
    view.setUint32(context + 24, entry, true);
    instance.exports[name](ptr(context), ptr(localStore), 0n);
  } };
}

function compileSpursFixture(scratch, memory64) {
  const provider = join(scratch, "select.wasm");
  execFileSync(process.env.RPCS3_CLANGXX || "clang++-22", [
    "--target=" + (memory64 ? "wasm64" : "wasm32") + "-unknown-unknown",
    "-msimd128", "-mbulk-memory", "-O3", "-ffreestanding", "-nostdlib", "-std=c++20",
    "-Wl,--no-entry,--export=select_workload,--export=idle_action,--export=prepare_workload,--export=commit_workload,--export-memory,--initial-memory=262144",
    "-I", fileURLToPath(new URL("../../", import.meta.url)),
    fileURLToPath(new URL("spurs-kernel2.cpp", import.meta.url)), "-o", provider,
  ]);
  const fast = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(provider))).exports;
  const data = Buffer.from(fast.memory.buffer, 0x20000, 0xf0);
  const tail = new DataView(fast.memory.buffer, 0x200f0, 8);
  const pointer = offset => memory64 ? BigInt(offset) : offset;
  return { fast, data, tail, pointer };
}

describe("SPU LLVM WebAssembly AOT dispatch", () => {
  const idleImage = process.env.RPCS3_TEST_SPURS_IDLE;
  it.skipIf(!idleImage)("replays the stock SPURS idle publication, event mask and wakeup sequence", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spurs-idle-"));
    try {
      const image = readFileSync(idleImage);
      expect(image.length).toBe(0x40000);
      expect(createHash("sha1").update(image.subarray(0xcc8, 0x1230)).update(image.subarray(0x2b20, 0x2b40)).digest("hex"))
        .toBe("38c08f0c28a2dc9de13940a41f61b1119aa63efe");
      const memory64 = Number(process.versions.node.split(".")[0]) >= 24;
      const { fast, data, pointer } = compileSpursFixture(scratch, memory64);
      const seen = new Set();
      let input, status, action, waited, acknowledged, mask, attempt, retry, result;
      const { run, context, localStore, bytes, view } = compileSpuFixture(scratch, image, 0xcc8, false, {
        spu_write_channel(thread, channel, value) {
          if (channel === 1) { mask = value; return; }
          if (channel === 2) {
            expect(value).toBe(0x400);
            expect(waited).toBe(true);
            acknowledged = true;
            return;
          }
          expect(channel).toBe(21);
          expect(mask).toBe(0x400);
          if (value === 0xd0) {
            if (++attempt > 6) throw new Error("unexpected idle service loop");
            result = Buffer.from(input.subarray(0x70, 0x80)).reverse();
            bytes.set(input.subarray(0, 128), localStore + 0x100);
            data.set(input);
            action = fast.idle_action(pointer(0x20000));
            seen.add(action);
            waited = acknowledged = false;
            status = 4;
            return;
          }
          expect(value).toBe(0xb4);
          const guest = Buffer.from(bytes.buffer, localStore + 0x100, 0xf0);
          if (!data.equals(guest) || waited !== (action === 2) || acknowledged !== waited) {
            throw new Error(`idle action=${action} wait=${waited}/${acknowledged} idling=${guest[0x73]}/${data[0x73]} input=${input.toString("hex")}`);
          }
          // Model losing the reservation either to an unrelated writer or
          // to a producer setting our service bit during the event wait.
          status = waited || (retry && attempt === 1) ? 1 : 0;
          if (!status) input.set(data.subarray(0, 128));
          if (waited) input[0x72] |= 1 << input[0xcb];
        },
        spu_read_channel(thread, channel) {
          expect(channel).toBe(27);
          const result = status;
          status = undefined;
          return result;
        },
        spu_read_events_committed() {
          waited = true;
          return 0x400;
        },
        spu_web_fatal() { throw new Error("unexpected SPU fatal"); },
      }, memory64);
      const preferred = reg => context + (memory64 ? 64 : 48) + reg * 16 + 12;
      let seed = 0xbaddad;
      const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24;
      for (let index = 0; index < 2048; ++index) {
        input = Buffer.from(image.subarray(0x100, 0x1f0));
        if (index) {
          input.writeUInt32BE(next() % 6, 0xc8);
          input.writeUInt32BE(32, 0xdc);
          for (let i = 0; i < 32; ++i) input[i] = next() % 12;
          for (let i = 0; i < 16; ++i) {
            input[0x20 + i] = ((next() % 5) << 4) | next() % 5;
            input[0x50 + i] = ((next() % 9) << 4) | next() % 9;
            input[0xa0 + i] = next();
          }
          for (const j of [0x70, 0x71, 0x73, 0x78, 0x79, 0xec, 0xed, 0xee, 0xef]) input[j] = next();
          if (index % 4 === 0) input.fill(0, 0xec, 0xf0);
          input[0x72] = index % 7 === 0 ? next() : 0;
          input[0x73] &= 0x3f;
          if (index % 13 === 0) {
            input[0x74] = 0xc0;
            if (index % 26 === 0) input[0x73] = 0x3f;
          }
          input[0x77] = next() % 33;
          input.writeUInt32BE(next() & 1 ? 0xffffffff : 0, 0x6c);
        }
        mask = attempt = 0;
        retry = index % 3 === 0;
        bytes.set(input, localStore + 0x100);
        view.setUint32(preferred(0), 0x860, true);
        view.setUint32(preferred(1), 0x3ff00, true);
        view.setUint32(preferred(3), 0x100, true);
        run();
        const exited = action === 3;
        expect(view.getUint32(context + 24, true)).toBe(exited ? 0xa58 : 0x860);
        if (!exited) {
          expect(action).toBe(0);
          expect(Buffer.from(bytes.buffer, preferred(3) - 12, 16)).toEqual(result);
        } else {
          expect(view.getUint32(preferred(3), true)).toBe(0x100);
        }
        expect(status).toBeUndefined();
      }
      expect([...seen].sort()).toEqual([0, 1, 2, 3]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  const selectorImage = process.env.RPCS3_TEST_SPURS_KERNEL2;
  it.skipIf(!selectorImage)("replays the stock SPURS 32-workload selection transaction", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spurs-select-"));
    try {
      const image = readFileSync(selectorImage);
      expect(image.length).toBe(0x40000);
      expect(createHash("sha1").update(image.subarray(0x290, 0x6e4)).digest("hex"))
        .toBe("ac28f72245c7ada6b5e6c1239d4bae7c76692ee7");
      const commands = [];
      let status, input, retry, poll, proposal;
      const memory64 = Number(process.versions.node.split(".")[0]) >= 24;
      const { fast, data, tail, pointer } = compileSpursFixture(scratch, memory64);
      const { run, context, localStore, bytes, view } = compileSpuFixture(scratch, image, 0x290, false, {
        spu_write_channel(thread, channel, command) {
          expect(channel).toBe(21);
          const offset = Number(thread) + (memory64 ? 2128 : 2112);
          expect(view.getUint8(offset + 1)).toBe(0);
          expect(view.getUint16(offset + 2, true)).toBe(128);
          expect(view.getUint32(offset + 4, true)).toBe(0x100);
          expect(view.getUint32(offset + 8, true)).toBe(image.readUInt32BE(0x1c4));
          commands.push(command);
          if (command === 0xd0) {
            bytes.set(input.subarray(0, 128), localStore + 0x100);
            if (retry && commands.length === 1) bytes[localStore + 0x172] ^= 1 << input[0xcb];
            // Refill the scratch line only. Keep the private state from
            // before the lost reservation, just like the live scheduler.
            data.set(bytes.subarray(localStore + 0x100, localStore + 0x180));
            proposal = fast.prepare_workload(pointer(0x20000), poll, pointer(0x200f0));
          } else {
            expect(command).toBe(0xb4);
            const changed = data.findIndex((b, i) => bytes[localStore + 0x100 + i] !== b);
            if (changed !== -1) throw new Error(`SPURS proposal differs at byte ${changed} poll=${poll} retry=${retry}`);
          }
          status = command === 0xd0 ? 4 : retry && commands.length === 2 ? 1 : 0;
          if (!status) fast.commit_workload(pointer(0x20000), poll, proposal);
          if (commands.length > 4) throw new Error("unexpected reservation retry");
        },
        spu_read_channel(thread, channel) {
          expect(channel).toBe(27);
          const result = status;
          status = undefined;
          return result;
        },
        spu_web_fatal() { throw new Error("unexpected SPU fatal"); },
      }, memory64);
      const preferred = reg => context + (memory64 ? 64 : 48) + reg * 16 + 12;
      let seed = 0xace1;
      const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24;
      const selected = new Set();
      for (let index = 0; index < 4096; ++index) {
        poll = index & 1;
        retry = index % 7 === 0;
        input = Buffer.from(image.subarray(0x100, 0x1f0));
        if (index > 1) {
          const current = next() % 33;
          input.writeUInt32BE(next() % 6, 0xc8);
          input.writeUInt32BE(current, 0xdc);
          input.fill(0, 0x80, 0xa0);
          for (let i = 0; i < 16; ++i) {
            input[0x20 + i] = ((next() % 4) << 4) | next() % 4;
            input[0x30 + i] = ((next() % 4) << 4) | next() % 4;
            input[0x50 + i] = ((next() % 9) << 4) | next() % 9;
            input[0xa0 + i] = next();
          }
          for (let i = 0; i < 32; ++i) input[i] = next() % 9;
          for (const [start, owner] of [[0x80, current], [0x90, next() % 33]]) {
            if (owner === 32) continue;
            const j = owner % 16, delta = owner < 16 ? 1 : 16;
            input[start + j] = delta;
            input[start - 0x60 + j] += delta;
          }
          for (const j of [0x70, 0x71, 0x78, 0x79, 0xec, 0xed, 0xee, 0xef]) input[j] = next();
          if (index % 17 === 0) input.fill(0, 0xec, 0xf0);
          input[0x72] = index % 11 === 0 ? 0xff : 0;
          input.writeUInt32BE(next() & 1 ? 0xffffffff : 0, 0x6c);
          input[0x77] = next() % 33;
        }
        commands.length = 0;
        data.set(input);
        bytes.set(input, localStore + 0x100);
        view.setUint32(preferred(0), 0x860, true);
        view.setUint32(preferred(1), 0x3ff00, true);
        view.setUint32(preferred(3), poll, true);
        run();
        expect(commands).toEqual(retry ? [0xd0, 0xb4, 0xd0, 0xb4] : [0xd0, 0xb4]);
        expect(status).toBeUndefined();
        expect(view.getUint32(context + 24, true)).toBe(0x860);
        const actual = view.getBigUint64(preferred(3) - 4, true);
        const low = view.getBigUint64(preferred(3) - 12, true);
        const guest = Buffer.from(bytes.buffer, localStore + 0x100, 0xf0);
        expect(proposal).toBe(actual);
        expect(tail.getBigUint64(0, true)).toBe(low);
        expect(data.equals(guest)).toBe(true);
        for (const scalar of [false, true]) {
          data.set(input);
          const predicted = fast.select_workload(pointer(0x20000), poll, scalar, pointer(0x200f0));
          expect(tail.getBigUint64(0, true)).toBe(low);
          const diff = data.findIndex((v, i) => v !== guest[i]);
          if (predicted !== actual || diff !== -1) {
            throw new Error(`case ${index} poll=${poll} retry=${retry} scalar=${scalar} guest=${actual.toString(16)} host=${predicted.toString(16)} first byte=${diff} guest=${guest[diff]} host=${data[diff]} input=${input.toString("hex")}`);
          }
        }
        selected.add(Number(actual >> 32n));
      }
      expect(selected.size).toBe(33);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(!existsSync(recompiler)).each(Number(process.versions.node.split(".")[0]) >= 24 ? [false, true] : [false])(
    "keeps the RPCS3 FREST + FI mantissa at a blend boundary (memory64=%s)", memory64 => {
      const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-frest-"));
      try {
        const entry = 0x1000;
        const image = Buffer.alloc(0x40000);
        image.writeUInt32BE(0x37000811, entry); // frest r17, r16
        image.writeUInt32BE(0x7a84484d, entry + 4); // fi r77, r16, r17
        image.writeUInt32BE(2, entry + 8);
        const { context, view, run } = compileSpuFixture(scratch, image, entry, false, {}, memory64);
        const lane = (reg, index) => context + (memory64 ? 64 : 48) + reg * 16 + index * 4;
        const lengths = [1, 2, 3, 1280];
        lengths.forEach((value, i) => view.setFloat32(lane(16, i), value, true));
        run();
        // Normal-number lookup values from RPCS3's SPU reciprocal table.
        // These lengths have zero low 19 bits, so FI retains the base fraction.
        expect(lengths.map((_, i) => view.getUint32(lane(77, i), true)))
          .toEqual([0x3f7ff800, 0x3efff800, 0x3eaaa800, 0x3a4cc800]);
        const slope = Math.trunc(65536 * view.getFloat32(lane(77, 1), true));
        expect(slope).toBe(32764);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

  it.skipIf(!existsSync(recompiler))("saturates SPU float-to-unsigned conversions in every lane", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-cfltu-"));
    try {
      const entry = 0x1000;
      const image = Buffer.alloc(0x40000);
      image.writeUInt32BE(0x76400000 | (173 << 14) | (2 << 7) | 3, entry); // cfltu r3, r2, 173
      image.writeUInt32BE(0x76400000 | (157 << 14) | (2 << 7) | 4, entry + 4); // cfltu r4, r2, 157
      image.writeUInt32BE(2, entry + 8); // stop 2
      const { context, view, run } = compileSpuFixture(scratch, image, entry);
      const laneOffset = (register, lane) => context + 48 + register * 16 + lane * 4;
      const expectRegister = (register, lanes) => {
        expect(lanes.map((_, lane) => view.getUint32(laneOffset(register, lane), true))).toEqual(lanes);
      };

      [1.5, -65536, 4294967040, 4294967296].forEach((value, lane) => {
        view.setFloat32(laneOffset(2, lane), value, true);
      });
      run();
      expectRegister(3, [1, 0, 0xffffff00, 0xffffffff]);
      expectRegister(4, [98304, 0, 0xffffffff, 0xffffffff]);

      [0x7f800001, 0xff800001, 0x80000000, 0x00000001].forEach((value, lane) => {
        view.setUint32(laneOffset(2, lane), value, true);
      });
      run();
      expectRegister(3, [0xffffffff, 0, 0, 0]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(recompiler))("services pending DMA before consuming a ready tag status", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-tag-status-"));
    try {
      const entry = 0x1000;
      const image = Buffer.alloc(0x40000);
      image.writeUInt32BE(0x01a00e83, entry); // rdch r3, SPU_RdInMbox
      image.writeUInt32BE(0x40801504, entry + 4); // il r4, 42
      image.writeUInt32BE(0x01a00c02, entry + 8); // rdch r2, MFC_RdTagStat
      image.writeUInt32BE(2, entry + 12); // stop 2
      const pending = 1 << 10;
      const ready = 0x8000000000000007n;
      const observed = [];
      let pendingDma = true;
      const fixture = compileSpuFixture(scratch, image, entry, false, {
        spu_read_in_mbox(thread) {
          if (pendingDma) fixture.view.setUint32(thread + 20, pending, true);
          return 0;
        },
        spu_read_channel(thread, channel) {
          observed.push({
            channel,
            pc: fixture.view.getUint32(thread + 24, true),
            register: fixture.view.getUint32(thread + 48 + 4 * 16 + 12, true),
            tag: fixture.view.getBigUint64(thread + 2656, true),
          });
          fixture.view.setUint32(thread + 20, 0, true);
          return 7;
        },
      });
      fixture.view.setBigUint64(fixture.context + 2656, ready, true);
      fixture.run();
      expect(observed).toEqual([{ channel: 24, pc: entry + 8, register: 42, tag: ready }]);

      pendingDma = false;
      fixture.view.setBigUint64(fixture.context + 2656, ready, true);
      fixture.run();
      expect(observed).toHaveLength(1);
      expect(fixture.view.getBigUint64(fixture.context + 2656, true)).toBe(0n);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(recompiler)).each([
    { name: "atomic status", channel: 27, offset: 2704 },
    { name: "list stall status", channel: 25, offset: 2688 },
  ])("commits registers before a blocked $name read", ({ channel, offset }) => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-mfc-status-"));
    try {
      const entry = 0x1000;
      const image = Buffer.alloc(0x40000);
      image.writeUInt32BE(0x40801504, entry); // il r4, 42
      image.writeUInt32BE(0x01a00002 | (channel << 7), entry + 4); // rdch r2, channel
      image.writeUInt32BE(0x40803184, entry + 8); // il r4, 99
      image.writeUInt32BE(2, entry + 12); // stop 2
      const observed = [];
      const fixture = compileSpuFixture(scratch, image, entry, false, {
        spu_read_channel(thread, actualChannel) {
          observed.push({ channel: actualChannel, pc: fixture.view.getUint32(thread + 24, true),
            register: fixture.view.getUint32(thread + 48 + 4 * 16 + 12, true) });
          return 7;
        },
      });
      fixture.run();
      expect(observed).toEqual([{ channel, pc: entry + 4, register: 42 }]);

      fixture.view.setBigUint64(fixture.context + offset, 0x8000000000000007n, true);
      fixture.run();
      expect(observed).toHaveLength(1);
      expect(fixture.view.getBigUint64(fixture.context + offset, true)).toBe(0n);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(recompiler)).each([
    { name: "SYNC", command: 0xcc },
    { name: "GET", command: 0x40 },
    { name: "GETL", command: 0x44 },
    { name: "GETLLAR", command: 0xd0 },
    { name: "PUTLLC", command: 0xb4 },
  ])("uses the DMA runtime when AOT $name finds a full queue", ({ command }) => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-mfc-full-"));
    try {
      const entry = 0x1000;
      const image = Buffer.alloc(0x40000);
      image.writeUInt32BE(0x40800003 | (command << 7), entry); // il r3, command
      image.writeUInt32BE(0x40801504, entry + 4); // il r4, 42
      image.writeUInt32BE(0x21a00a83, entry + 8); // wrch MFC_Cmd, r3
      image.writeUInt32BE(2, entry + 12); // stop 2
      const commands = [];
      const fixture = compileSpuFixture(scratch, image, entry, false, {
        spu_write_channel(thread, channel, value) {
          commands.push({ channel, command: value, pc: fixture.view.getUint32(thread + 24, true),
            register: fixture.view.getUint32(thread + 48 + 4 * 16 + 12, true) });
        },
        spu_web_fatal() { throw new Error("unexpected SPU fatal"); },
      });
      const queueSize = fixture.context + 2384;
      fixture.view.setUint32(queueSize, 16, true);
      fixture.run();
      expect(commands).toEqual([{ channel: 21, command, pc: entry + 8, register: 42 }]);

      if (command !== 0xcc) return;
      fixture.view.setUint32(queueSize, 15, true);
      fixture.view.setUint8(fixture.context + 2113, 7); // DMA command tag
      fixture.run();
      expect(commands).toHaveLength(1);
      expect(fixture.view.getUint32(queueSize, true)).toBe(16);
      expect(fixture.view.getUint8(fixture.context + 2128 + 15 * 16 + 1)).toBe(7);
      expect(fixture.view.getUint32(fixture.context + 2392, true)).toBe(1 << 7);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(recompiler))("preserves DMA address high and saturates the transfer size", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-mfc-parameters-"));
    try {
      const entry = 0x1000;
      const image = Buffer.alloc(0x40000);
      const instructions = [
        0x41000083, // ilhu r3, 1
        0x60800803, // iohl r3, 16
        0x21a00883, // wrch MFC_EAH, r3
        0x21a00983, // wrch MFC_Size, r3
        0x40802004, // il r4, MFC_GET_CMD
        0x21a00a84, // wrch MFC_Cmd, r4
        0x40800005, // il r5, 0
        0x21a00885, // wrch MFC_EAH, r5
        0x40800805, // il r5, 16
        0x21a00985, // wrch MFC_Size, r5
        0x21a00a84, // wrch MFC_Cmd, r4
        2, // stop 2
      ];
      instructions.forEach((word, index) => image.writeUInt32BE(word, entry + 4 * index));
      const observed = [];
      const fixture = compileSpuFixture(scratch, image, entry, false, {
        spu_write_channel(thread, channel, command) {
          observed.push({ channel, command, size: fixture.view.getUint16(thread + 2114, true),
            addressHigh: fixture.view.getUint32(thread + 2124, true) });
        },
      });
      fixture.run();
      expect(observed).toEqual([
        { channel: 21, command: 0x40, size: 0xffff, addressHigh: 0x10010 },
        { channel: 21, command: 0x40, size: 16, addressHigh: 0 },
      ]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  const descriptorFaultCapture = process.env.RPCS3_TEST_SPU_DESCRIPTOR_FAULT_CAPTURE;
  it.skipIf(!descriptorFaultCapture || !existsSync(recompiler))("replays the captured descriptor load and DMA address", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-descriptor-fault-"));
    try {
      const image = readFileSync(descriptorFaultCapture);
      const registers = readFileSync(`${descriptorFaultCapture}.gpr`);
      const scalar = register => registers.readUInt32LE(register * 16 + 12);
      // lqx at 0x8cb0 aligns r94 + 0x98, then rotqby selects the word using r80.
      const descriptorWord = ((scalar(94) + 0x98) & 0x3fff0) + (scalar(80) & 0xf);
      expect(image.readUInt32BE(descriptorWord)).toBe(scalar(3));
      expect(scalar(3)).toBe(0x3f800000);
      const load = compileSpuFixture(mkdtempSync(join(scratch, "load-")), image, 0x8cb0);
      load.bytes.set(registers, load.context + 48);
      load.view.setUint32(load.context + 48 + 4 * 16 + 12, 0x98, true);
      load.view.setUint32(load.context + 48 + 3 * 16 + 12, 0, true);
      load.run();
      expect(load.view.getUint32(load.context + 48 + 3 * 16 + 12, true)).toBe(0x3f800000);
      expect(load.view.getUint32(load.context + 24, true)).toBe(0x9080);
      const entry = 0x9090;
      const stopAtDma = new Error("captured DMA command");
      const commands = [];
      const fixture = compileSpuFixture(scratch, image, entry, false, {
        spu_write_channel(thread, channel, command) {
          commands.push({ channel, command, pc: fixture.view.getUint32(thread + 24, true),
            tag: fixture.view.getUint8(thread + 2113), size: fixture.view.getUint16(thread + 2114, true),
            lsa: fixture.view.getUint32(thread + 2116, true), ea: fixture.view.getUint32(thread + 2120, true) });
          throw stopAtDma;
        },
      });
      for (const ea of [0x3f800000, 0x14248b90]) {
        fixture.bytes.set(registers, fixture.context + 48);
        fixture.view.setUint32(fixture.context + 48 + 3 * 16 + 12, ea, true);
        expect(() => fixture.run()).toThrow(stopAtDma);
      }
      const command = { channel: 21, command: 0x40, pc: 0x90a4, tag: 30, size: 0x40, lsa: 0x3de40 };
      expect(commands).toEqual([{ ...command, ea: 0x3f800000 }, { ...command, ea: 0x14248b90 }]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  const pairingCapture = process.env.RPCS3_TEST_MLAA_PAIRS_CAPTURE;
  it.skipIf(!pairingCapture || !existsSync(recompiler))("reproduces a captured MLAA pair list", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-pair-"));
    try {
      const capture = readFileSync(pairingCapture);
      const gprs = readFileSync(`${pairingCapture}.gpr`);
      const lsSize = 0x40000;
      expect(capture.length).toBe(lsSize * 2);
      expect(gprs.length).toBe(4096);
      const entry = 0x8610;
      const image = capture.subarray(0, lsSize);
      const stopPc = process.env.RPCS3_TEST_MLAA_PAIR_STOP_PC;
      if (stopPc !== undefined) {
        const pc = Number(stopPc);
        expect(Number.isInteger(pc) && pc >= entry && pc < lsSize && pc % 4 === 0).toBe(true);
        image.writeUInt32BE(2, pc);
      }
      const { bytes, view, context, localStore, run } = compileSpuFixture(scratch, image, entry);
      bytes.set(gprs.subarray(0, 2048), context + 48);
      run();
      if (stopPc !== undefined) {
        expect(view.getUint32(context + 24, true)).toBe(Number(stopPc) + 4);
        for (const reg of (process.env.RPCS3_TEST_MLAA_PAIR_WATCH_REGISTERS ?? "26").split(",").map(Number)) {
          expect(Number.isInteger(reg) && reg >= 0 && reg < 128).toBe(true);
          const words = Array.from({ length: 4 }, (_, lane) =>
            view.getUint32(context + 48 + reg * 16 + (3 - lane) * 4, true).toString(16).padStart(8, "0"));
          console.log(`Wasm r${reg} ${words.join(" ")}`);
        }
        return;
      }
      expect(view.getUint32(context + 24, true)).toBe(gprs.readUInt32LE(12) & 0x3fffc);
      const first = gprs.readUInt32LE(8 * 16 + 12);
      const end = gprs.readUInt32LE(2048 + 3 * 16 + 12);
      expect(end).toBeGreaterThan(first);
      expect(bytes.slice(localStore + first, localStore + end)).toEqual(Uint8Array.from(capture.subarray(lsSize + first, lsSize + end)));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(recompiler))("rejects code changes that cancel in an additive verifier", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-verify-"));
    try {
      const entry = 0x100;
      const image = Buffer.alloc(0x40000);
      for (let index = 0; index < 10; ++index) {
        image.writeUInt32BE(0x40800000 | (index << 7) | (index + 1), entry + index * 4); // il
      }
      image.writeUInt32BE(2, entry + 40); // stop 2
      const { bytes, view, context, localStore, run } = compileSpuFixture(scratch, image, entry);
      const blockCounter = context + 3592;
      const failures = context + 3608;
      run();
      expect(view.getBigUint64(failures, true)).toBe(0n);
      const initialWeight = view.getBigUint64(blockCounter, true);
      expect(initialWeight).toBeGreaterThan(0n);

      bytes[localStore + entry + 3] ^= 0x80;
      bytes[localStore + entry + 35] ^= 0x80;
      run();
      expect(view.getBigUint64(failures, true)).toBe(1n);
      expect(view.getBigUint64(blockCounter, true)).toBe(initialWeight);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(recompiler))("preserves SHUFB inputs and all selector values when a guarded literal changes", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-shufb-"));
    try {
      const entry = 0x100;
      const maskAddress = 0x200;
      const image = Buffer.alloc(0x40000);
      image.writeUInt32BE(0x33800000 | ((maskAddress - entry) / 4 << 7) | 3, entry); // lqr r3,maskAddress
      image.writeUInt32BE(0xb0000000 + (4 << 21) + (2 << 14) + (1 << 7) + 3, entry + 4); // shufb r4,r1,r2,r3
      image.writeUInt32BE(2, entry + 8); // stop 2
      for (let lane = 0; lane < 16; ++lane) image[maskAddress + 15 - lane] = lane;
      const { bytes, context, localStore, run } = compileSpuFixture(scratch, image, entry, true);
      const register = index => context + 48 + index * 16;
      const first = Uint8Array.from({ length: 16 }, (_, i) => 32 + i);
      const second = Uint8Array.from({ length: 16 }, (_, i) => 64 + i);
      bytes.set(first, register(1));
      bytes.set(second, register(2));
      for (let start = 0; start < 256; start += 16) {
        const mask = Uint8Array.from({ length: 16 }, (_, lane) => start + lane);
        bytes.set(mask.slice().reverse(), localStore + maskAddress);
        run();
        const expected = mask.map(selector => {
          if (selector >= 0xe0) return 0x80;
          if (selector >= 0xc0) return 0xff;
          if (selector >= 0x80) return 0;
          return (selector & 0x10 ? second : first)[15 - (selector & 0xf)];
        });
        expect(bytes.slice(register(4), register(5))).toEqual(expected);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(recompiler))("extracts a rotated descriptor from an indexed local-store load", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-rotqby-"));
    try {
      const entry = 0x100;
      const descriptor = 0x200;
      const output = 0x300;
      const image = Buffer.alloc(0x40000);
      image.writeUInt32BE((0x1c4 << 21) | (2 << 14) | (1 << 7) | 4, entry); // lqx r4,r1,r2
      image.writeUInt32BE((0x1dc << 21) | (3 << 14) | (4 << 7) | 5, entry + 4); // rotqby r5,r4,r3
      image.writeUInt32BE(0x24000000 | (6 << 7) | 5, entry + 8); // stqd r5,0(r6)
      image.writeUInt32BE(2, entry + 12); // stop 2
      const payload = Uint8Array.from({ length: 16 }, (_, lane) => 0x80 + lane * 3);
      image.set(payload, descriptor);

      const { bytes, view, context, localStore, run } = compileSpuFixture(scratch, image, entry);
      const setPreferredWord = (register, value) => view.setUint32(context + 48 + register * 16 + 12, value, true);
      setPreferredWord(1, descriptor);
      setPreferredWord(6, output);
      for (let offset = 0; offset < payload.length; ++offset) {
        setPreferredWord(2, offset);
        setPreferredWord(3, descriptor + offset);
        run();
        expect(bytes.slice(localStore + output, localStore + output + payload.length))
          .toEqual(payload.map((_, lane) => payload[(lane + offset) % payload.length]));
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("runs a translated block and resumes at its RPCS3 patchpoint", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rpcs3-spu-aot-test-"));
    try {
      const input = join(scratch, "block.ll");
      const output = join(scratch, "block.wasm");
      writeFileSync(input, `
target datalayout = "e-m:e-p:32:32-p10:8:8-p20:8:8-i64:64-i128:128-n32:64-S128"
target triple = "wasm32-unknown-unknown"

declare void @"__spu-0x00350-test-pp-0"(ptr, ptr, i32)

define void @"__spu-0x00350-test"(ptr %context, ptr %local_store, i64 %arg) {
entry:
  %pc = getelementptr i8, ptr %context, i32 24
  store volatile i32 852, ptr %pc, align 4
  call void @"__spu-0x00350-test-pp-0"(ptr %context, ptr %local_store, i32 0)
  ret void
}
`);
      execFileSync(process.execPath, [
        "scripts/compile-ppu-ir-to-wasm.mjs",
        input,
        output,
        "--pic",
        "--export-all",
      ], { cwd: new URL("..", import.meta.url), stdio: "ignore" });

      const memory = new WebAssembly.Memory({ initial: 256, maximum: 32768, shared: true });
      const context = 0x1000;
      const localStore = 0x10000;
      const words = new Uint32Array(memory.buffer);
      words[(context + 24) >>> 2] = 0x350;
      let readyMask = 1;
      let freed = 0;
      const mainExports = {
        rpcs3_web_spu_aot_ready_mask: () => readyMask,
        rpcs3_web_spu_aot_context: (index) => index === 0 ? context : 0,
        rpcs3_web_spu_aot_pc: () => words[(context + 24) >>> 2],
        rpcs3_web_spu_aot_ls: () => localStore,
        rpcs3_web_spu_aot_step: () => {
          words[(context + 24) >>> 2] += 4;
          return words[(context + 24) >>> 2];
        },
        rpcs3_web_set_spu_aot_handoff: () => { readyMask = 0; },
      };
      const dispatcher = createSpuDispatcher({
        module: { _malloc: () => 0x400000, _free: (pointer) => { freed = pointer; } },
        mainExports,
        mainMemory: memory,
        aotModules: [new WebAssembly.Module(readFileSync(output))],
      });

      const compiled = dispatcher.runBatch(1);
      expect(compiled.compiledBlocks).toBe(1);
      expect(compiled.patchpointBoundaries).toBe(1);
      expect(words[(context + 24) >>> 2]).toBe(0x354);

      const fallback = dispatcher.runBatch(1);
      expect(fallback.interpreterSteps).toBe(1);
      expect(words[(context + 24) >>> 2]).toBe(0x358);
      dispatcher.release();
      expect(readyMask).toBe(0);
      expect(freed).toBe(0x400000);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

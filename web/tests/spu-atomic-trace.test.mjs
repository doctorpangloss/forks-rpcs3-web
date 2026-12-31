import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeMfcTrace, parsePpuLoadSample, parseSpuAtomicPcs, startAtomicTrace, summarizeQueueDrains, summarizeQueueProgress, summarizeReservationGaps } from "../public/rpcs3-atomic-trace.mjs";

test("native MFC records decode like the worker ring, with no sample padding on short DMA", () => {
  const native = Uint32Array.from([
    52, 9, 3, 0x100, 0x2003, 0x2023, 1, 0xfffffffd,
    1, 0x204, 87, 0x21a00a84, 0xa0000000, 0, 0, 0, 0xa0000000, 0, 0, 0,
    51, 9, 2, 0x110, 0x2000, 0x3000, 48, 0xfffffffd,
    0, 0x810, 86, 0x21a00a85, 0x112233a0, 2, 3, 4, 5, 6, 7, 0xfeffeedd,
  ]);
  const buffer = new SharedArrayBuffer(16 + 8192 * 80);
  new Uint32Array(buffer, 16).set(native);
  const read = startAtomicTrace({
    _rpcs3_web_watch_spu_atomics: () => 16,
    HEAPU8: new Uint8Array(buffer),
  }, [0x100, 0x110]);
  const events = decodeMfcTrace(native);
  assert.deepEqual(read(), events);
  assert.deepEqual(events.map(e => [e.direction, e.address, e.size, e.descriptorSeq]), [
    ["PUT", "0x00002000", 48, 86], ["GET", "0x00002003", 1, 87],
  ]);
  assert.equal(events[0].head, "112233a0000000020000000300000004");
  assert.equal(events[0].tail, "000000050000000600000007feffeedd");
  assert.equal(events[1].head, "a0");
  assert.equal(events[1].tail, "a0");
  assert.equal(events[1].opcode, "0x21a00a84");
  assert.equal(events[1].ls, "0x00002023");
  assert.equal(summarizeReservationGaps(events).comparable, 0);
  assert.throws(() => decodeMfcTrace(native.subarray(1)), /whole/);
});

test("reservation probes use distinct aligned local-store addresses and reject incompatible cores", () => {
  assert.deepEqual(parseSpuAtomicPcs("0,0x3fffc"), [0, 0x3fffc]);
  assert.equal(startAtomicTrace({}, parseSpuAtomicPcs("")), undefined);
  assert.throws(() => startAtomicTrace({}, [0x80]), /support/);
  assert.deepEqual(parsePpuLoadSample("0x10000:9:0", [0]), [0x10000, 9, 0]);
  assert.throws(() => parsePpuLoadSample("0x10000:9:0"), /requires/);
  for (const value of ["3:9:1", "4:2:32", "4::0", "4:1"]) {
    assert.throws(() => parsePpuLoadSample(value, [0]), /requires/);
  }
  for (const pcs of ["0x10,16", "0,4,8,12,16,20,24,28,32", "-4", "0x40000", "3", "4,", "bad"]) {
    assert.throws(() => parseSpuAtomicPcs(pcs), /aligned/);
  }
});

test("overlapping SPU writes are inconclusive and a stable earlier slot is reported", () => {
  const module = {
    HEAPU8: new Uint8Array(new SharedArrayBuffer(8192 * 80 + 16)),
    _rpcs3_web_watch_spu_atomics: () => 16,
    _rpcs3_web_watch_ppu_load: (pc, base, observed) => pc === 4 && base === 9 && observed === 0,
  };
  const read = startAtomicTrace(module, [8], [4, 9, 0]);
  const view = new Uint32Array(module.HEAPU8.buffer, 16);
  view.set([1, 5, 0x1000000, 4, 0x18000, 128, 0, 0xffffffff,
    112, 8, 0x00080008, 116, 111, 0xffffffff, 120, 128, 0xffff0007, 124, 0, 0xffffffff]);
  const first = read()[0];
  assert.equal(first.stable, true);
  assert.equal(first.descriptorSeq, 111);
  assert.equal(first.address, "0x00018070");
  view[15] = 256;
  const second = read()[0];
  assert.equal(second.stable, false);
  const report = summarizeQueueProgress([first, second, { ...first, result: 7 }]);
  assert.equal(report.stable, 2);
  assert.equal(report.ahead, 1);
  assert.equal(report.firstAhead.minimum, 7);
});

test("matches a torn queue observation to both states of the same conditional commit", () => {
  const claim = { seq: 3, line: "0x1000", stamp: "0x180", count: 2, changes: [
    ["0x1070", "0x002f002e", "0x002f002f"], ["0x1078", "0xffffffff", "0xffff002e"],
  ] };
  const probe = { seq: 2, line: claim.line, address: "0x1070", stamp: "0x1c0", stable: false,
    words: ["0x002f002f", "0xffffffff", "0xffffffff", "0xffffffff"], result: "0x2f" };
  const report = summarizeQueueProgress([probe, claim]);
  assert.equal(report.tornReads, 1);
  assert.equal(report.firstTorn.prior, 46);
  assert.equal(report.firstTorn.next, 46);
  for (const other of [{ ...claim, line: "0x1080" }, { ...claim, count: 6 }, { ...claim, stamp: "0x200" }]) {
    assert.equal(summarizeQueueProgress([probe, other]).tornReads, 0);
  }
  assert.equal(summarizeQueueProgress([{ ...probe, result: "0x2e" }, claim]).tornReads, 0);
  assert.equal(summarizeQueueProgress([{ ...probe, words: [...probe.words.slice(0, 2),
    "0xffff002e", "0xffffffff"] }, claim]).tornReads, 0);
});

test("the last active slot releases the queue, not the earlier cursor advance", () => {
  const before = { seq: 1, thread: 3, pc: 12, line: "0x1000", address: "0x1070", stamp: "0x100",
    words: [0x00080007, 0xffffffff, 0xffffffff, 0xffffffff], result: 7, stable: true };
  const claim = { seq: 2, line: before.line, stamp: "0x100", pc: 24, thread: 9, count: 2,
    changes: [[0x1070, 0x00080007, 0x00080008], [0x1078, 0xffffffff, 0xffff0007]] };
  const retire = { seq: 3, line: before.line, stamp: "0x180", pc: 48, thread: 9, count: 1,
    changes: [[0x1078, 0xffff0007, 0xffffffff]] };
  const after = { ...before, seq: 4, stamp: "0x200", result: 8, words: [0x00080008, ...before.words.slice(1)] };
  const run = (...events) => summarizeQueueDrains([before, ...events]);
  const summary = run(claim, retire, after);
  assert.equal(summary.matched, 1);
  assert.equal(summary.writers[0].writerPc, 48);
  assert.equal(summary.writers[0].example.commit, retire.seq);
  // A later unrelated write on the line must not steal attribution.
  const other = { ...retire, seq: 4, pc: 72, stamp: "0x200", changes: [[0x1000, 3, 4]] };
  assert.equal(run(claim, retire, other, { ...after, seq: 5, stamp: "0x280" }).writers[0].writerPc, 48);
  for (const bad of [{ count: 2 }, { line: "0x1080" }, { stamp: "0x280" },
    { changes: [[0x1078, 0xffff0006, 0xffffffff]] }, { changes: [[0x1078, 0xffff0007, 0xffff0009]] }]) {
    assert.equal(run(claim, { ...retire, ...bad }, after).matched, 0);
  }
  for (const bad of [{ seq: 5 }, { thread: 99 }, { stable: false }, { result: 9 },
    { address: "0x1040" }, { words: [0x00090008, ...after.words.slice(1)] }]) {
    assert.equal(run(claim, retire, { ...after, ...bad }).matched, 0);
  }
  assert.equal(run(claim, retire, { ...other, store: 1 }, { ...after, seq: 5 }).matched, 0);
});

test("neighboring commits reveal lost decrements but known PPU writes and version gaps break continuity", () => {
  const first = { seq: 1, stamp: "0x180", line: "0x1000", changes: [["0x1010", "0xffed0208", "0xffec0208"]] };
  const second = { seq: 3, stamp: "0x200", line: "0x1000", changes: [["0x1010", "0xffeb0208", "0xffea0208"]] };
  const store = { seq: 2, line: "0x1000", address: "0x1010", size: 2, store: "0xffeb" };
  assert.equal(summarizeReservationGaps([first, second]).decrements, 1);
  assert.equal(summarizeReservationGaps([first, store, second]).gaps, 0);
  assert.equal(summarizeReservationGaps([first, { ...store, address: "0x1014" }, second]).gaps, 1);
  assert.equal(summarizeReservationGaps([first, { ...second, stamp: "0x280" }]).comparable, 0);
  assert.equal(summarizeReservationGaps([first, { ...second, count: 5 }]).comparable, 0);
});

test("observed PPU stores retain width, instruction origin and guest byte order", () => {
  const module = {
    HEAPU8: new Uint8Array(new SharedArrayBuffer(8192 * 80 + 16)),
    _rpcs3_web_watch_spu_atomics: () => 16,
  };
  const read = startAtomicTrace(module, [8]);
  const view = new Uint32Array(module.HEAPU8.buffer, 16);
  view.set([1, 6, 0x1000000, 0x1044, 0x10000, 256, 0, 0xfffffffe,
    4, 0, 1, 0, 2, 0, 0, 0x400, 0x1000, 0, 0, 0]);
  view.set([2, 7, 0x1000000, 0, 0x10000, 384, 0, 0xfffffffe,
    8, 0x10001, 0x1234ffff, 0, 8, 1, 0, 0x400, 0x1100, 0, 395, 0x1020], 20);
  const [half, conditional] = read();
  assert.equal(half.address, "0x00010004");
  assert.equal(half.pc, "0x00001044");
  assert.equal(half.store, "0x0001");
  assert.equal(conditional.store, "0x000100011234ffff");
  assert.equal(conditional.conditional, true);
  assert.equal(conditional.cia, "0x00001100");
  assert.equal(half.parentReturn, undefined);
  assert.equal(conditional.descriptorSeq, 395);
  assert.equal(conditional.parentReturn, "0x00001020");
  assert.equal(summarizeQueueProgress(read()).observed, 0);
});

test("ring wrap orders committed writes, ignores active writers and retains the total change count", () => {
  const module = {
    HEAPU8: new Uint8Array(new SharedArrayBuffer(8192 * 80 + 16)),
    _rpcs3_web_watch_spu_atomics(slot, pc) {
      assert.equal(pc, [4, 8][slot]);
      return 16n;
    },
  };
  const read = startAtomicTrace(module, [4, 8]);
  const view = new Uint32Array(module.HEAPU8.buffer, 16);
  view.set([8192, 198, 0x2000001, 4, 0x1080, 0x80, 2, 8, 120, 0x00010b08, 0x0b08]);
  view.set([0xffffffff, 198], 20);
  view.set([8191, 197, 0x2000002, 8, 0x2000, 0x100, 0, 1, 4, 1, 2], 8191 * 20);
  const events = read();
  assert.deepEqual(events.map(e => e.seq), [8191, 8192]);
  assert.equal(events[1].count, 8);
  assert.equal(events[1].changes.length, 4);
  assert.deepEqual(events[1].changes[0], ["0x000010f8", "0x00010b08", "0x00000b08"]);
  assert.equal(events[1].stamp, "0x200000080");
  // A subsequent memory growth must not leave a cached view behind.
  module.HEAPU8 = new Uint8Array(new SharedArrayBuffer(module.HEAPU8.byteLength + 65536));
  assert.deepEqual(read(), []);
});

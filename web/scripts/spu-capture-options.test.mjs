import assert from "node:assert/strict";
import test from "node:test";
import { matchesSpuCallCapture, parsePpuDescriptorPublish, parsePpuObservers, parsePpuStoreHistory, parseSpuCallReturnFilters, parseSpuFaultAddresses, parseSpuPutTransition, parseSpuTransferTarget } from "./spu-capture-options.mjs";

test("fault history uses bounded, unique word addresses on an enabled capture", () => {
  assert.equal(parseSpuFaultAddresses(undefined, false), undefined);
  assert.deepEqual(parseSpuFaultAddresses("4,0xfffffffc", true), [4, 0xfffffffc]);
  assert.throws(() => parseSpuFaultAddresses("4", false));
  for (const value of ["", "4,0", "4,4", "4,-4", "0x100000000", "2", "4,8,12,16,20,24,28,32,36"]) {
    assert.throws(() => parseSpuFaultAddresses(value, true));
  }
});

test("GET and PUT capture selectors preserve zero and distinguish an omitted word", () => {
  assert.deepEqual(parseSpuTransferTarget("0"), { pc: 0, word: undefined });
  assert.deepEqual(parseSpuTransferTarget("0x3fffc:0"), { pc: 0x3fffc, word: 0 });
  assert.deepEqual(parseSpuTransferTarget("4:0xffffffff"), { pc: 4, word: 0xffffffff });
  for (const value of ["", "1", "4:", "-4", "0x40000", "4:-1", "4:0x100000000", "4:1:0"]) {
    assert.throws(() => parseSpuTransferTarget(value), /aligned PC/);
  }
});

test("PPU observers require an instrumented EBOOT and exact instruction addresses", () => {
  assert.deepEqual(parsePpuObservers(undefined, false), []);
  assert.deepEqual(parsePpuObservers("4,0xfffffffc", true), ["4", "0xfffffffc"]);
  assert.throws(() => parsePpuObservers("4", false), /--ppu-boot-only/);
  for (const invalid of ["", "0", "3", "4,", "0x100000000", "04", "0x40,5", "8.0"]) {
    assert.throws(() => parsePpuObservers(invalid, true), /aligned/);
  }
});

test("store history is bounded to aligned guest cache lines at a configured observer", () => {
  assert.deepEqual(parsePpuStoreHistory("0xffffff80:128:31", "4,12"), [0xffffff80, 128, 31]);
  assert.deepEqual(parsePpuStoreHistory("0:0x1000000:0", "0x10000"), [0, 0x1000000, 0]);
  assert.throws(() => parsePpuStoreHistory("0:128:1"), /trace-pc/);
  for (const invalid of ["0:0:1", "1:128:1", "0:129:1", "0:128:32", "0:128:", "0:0x1000080:1", "0xffffff80:256:1"]) {
    assert.throws(() => parsePpuStoreHistory(invalid, "8"), /store history/);
  }
});

test("a PUT transition can select a particular writer instruction", () => {
  assert.deepEqual(parseSpuPutTransition("0xd3b930:0x3f800000"), [0xd3b930, 0x3f800000]);
  assert.deepEqual(parseSpuPutTransition("0xd3b930:0x3f800000:0x7f48"), [0xd3b930, 0x3f800000, 0x7f48]);
  for (const invalid of ["1:1:0x7f48", "1:2:", "1:2:0x7f49", "1:2:0x40000"]) {
    assert.throws(() => parseSpuPutTransition(invalid), /PUT transition/);
  }
});

test("requires a paired call capture and rejects a fault snapshot", () => {
  const entryPc = 0xa4e8;
  const snapshot = { watchedPc: 0x90a4, lsa: 0, ea: 0x3f800000,
    bytes: new Uint8Array(0x40000), gprs: new Uint8Array(0x800) };
  const call = { watchedPc: entryPc, lsa: 0, ea: 0,
    bytes: new Uint8Array(0x80000), gprs: new Uint8Array(0x1000) };
  assert.equal(matchesSpuCallCapture(snapshot, entryPc), false);
  assert.equal(matchesSpuCallCapture({ ...call, gprs: snapshot.gprs }, entryPc), false);
  assert.equal(matchesSpuCallCapture(call, entryPc + 4), false);
  assert.equal(matchesSpuCallCapture(call, entryPc), true);
});

test("SPU return filters retain the original format and optionally require masked changes", () => {
  assert.deepEqual(parseSpuCallReturnFilters("0x100:0x42,0x200:0x43:0xff"), [[0x100, 0x42], [0x200, 0x43, 0xff]]);
  assert.deepEqual(parseSpuCallReturnFilters("0x100:0x42:changed,0x200:0x43:0xff:changed"),
    [[0x100, 0x42, 0xffffffff, true], [0x200, 0x43, 0xff, true]]);
  assert.throws(() => parseSpuCallReturnFilters("0x101:0x42:changed"), /return capture/);
  assert.throws(() => parseSpuCallReturnFilters("0x100:0x42:changed:0xff"), /return capture/);
});

test("publication tracing requires an enabled descriptor trace and watched addresses", () => {
  const filter = "0x613d1c:3:0x9c:0x100";
  assert.deepEqual(parsePpuDescriptorPublish(filter, true, [0x135d0b9c]), [0x613d1c, 3, 0x9c, 0x100]);
  assert.throws(() => parsePpuDescriptorPublish(filter, false, [0x135d0b9c]), /requires descriptor history/);
  assert.throws(() => parsePpuDescriptorPublish(filter, true, []), /watched addresses/);
});

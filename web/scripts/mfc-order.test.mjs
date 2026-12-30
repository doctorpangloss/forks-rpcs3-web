import test from "node:test";
import assert from "node:assert/strict";
import { mfcOrder } from "./mfc-order.mjs";

const put = { direction: "PUT", pc: "0x00001000", address: "0x00008000", size: 128,
  head: "102030405060708090a0b0c0d0e0f000", tail: "0102030405060708090a0b0c0d0e0f10" };
const get = { direction: "GET", pc: "0x00002000", address: "0x00008001", size: 2, head: "2030", tail: "2030" };
const order = (rows, ea = "0x8001") => mfcOrder(rows.map((item, seq) => ({ seq, ...item })), ea + ":4096:0x2000");

test("compare only available bytes at the selected EA, across overlapping transfers", () => {
  const report = order([get, put, get, { ...put, address: "0x8002" }, get, { ...get, head: "2000" }]);
  assert.equal(report.generations, 1);
  assert.equal(report.unknown, 1);
  assert.equal(report.matched, 2);
  assert.equal(report.differentBytes, 1);
  assert.equal(report.firstDifference.row.seq, 5);
  assert.equal(order([put, { ...get, address: "0x807f", size: 1, head: "10" }], "0x807f").matched, 1);
  assert.equal(order([put, { ...get, address: "0x8040" }], "0x8040").unknown, 1);
});

test("stale and intervening writers are different from missing history", () => {
  const report = order([put, { ...put, pc: "0x1040" }, get, put, { store: "0x20", address: "0x8001", size: 1 }, get,
    put, { ...get, seq: 10 }]);
  assert.equal(report.unexpectedWriter, 2);
  assert.equal(report.firstUnexpected.last.pc, "0x1040");
  assert.equal(report.matched, 0);
  assert.equal(report.unknown, 1);
  assert.throws(() => mfcOrder([], "1:2:3"), /EA/);
  assert.throws(() => mfcOrder([], "0x100000000:4:8"), /EA/);
});

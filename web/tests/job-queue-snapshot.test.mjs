import test from "node:test";
import assert from "node:assert/strict";
import { readJobQueueSnapshot, snapshotJobQueues } from "../public/rpcs3-job-queue-snapshot.mjs";

function threadLines(cursor, end = 18, commands = 0x30f80, index = 3) {
  const format = (base, words) => `Guest line addr=0x${base.toString(16)} stamp=0x100 words= ` +
    words.map(word => word.toString(16).padStart(8, "0")).join(" ");
  const context = new Array(32).fill(0);
  const header = new Array(32).fill(0);
  context.splice(16, 5, 0x10000, 0x20000, 2, 8, 0x504f5354);
  context.splice(24, 2, commands, 256);
  header.splice(0, 3, 0x34000, 0x2100, index);
  header[12 + index] = commands;
  header[16 + index * 4] = (end << 16) | cursor;
  return [format(0x10000, header), format(0x11000, context)].join("\n");
}

test("stall dump follows the big-endian command cursor across noncontiguous Wasm pages", () => {
  const heap = new Uint8Array(0x6000);
  const view = new DataView(heap.buffer);
  view.setUint32(0x4ff8, 2);
  view.setUint32(0x4ffc, 0x35000);
  view.setUint32(0x2000, 2);
  view.setUint32(0x2004, 0x35002);
  view.setUint32(0x1000, 0x00030002);
  const mappings = new Map([[0x30f80, 0x4f80n], [0x31000, 0x2000n], [0x35000, 0x1000n]]);
  const [queue] = readJobQueueSnapshot(threadLines(16), {
    HEAPU8: heap, _rpcs3_web_debug_guest_ptr: address => mappings.get(address) ?? 0n,
  });
  assert.equal(queue.name, "POST");
  assert.equal(queue.context, "0x00011040");
  assert.equal(queue.cursor, 16);
  assert.equal(queue.nearby.find(entry => entry.index === 15).remaining, 3);
  assert.equal(queue.nearby.find(entry => entry.index === 16).remaining, 2);
});

test("the job descriptor follows only the current entry and the encoded byte length", () => {
  const [queue] = snapshotJobQueues(threadLines(0, 2, 0x30000, 0), address => {
    if (address === 0x30000) return [0x80001, 0x32000, 0x80001, 0x33000];
    if (address === 0x32000) return [123, 456, 789];
    throw new Error("unrelated queue entry");
  });
  assert.deepEqual(queue.nearby[0].job, ["0x0000007b", "0x000001c8"]);
  assert.equal(queue.nearby[1].job, undefined);
});

test("a dependency traces back to a descriptor on a different workload of the same SPURS instance", () => {
  const threads = threadLines(0, 1, 0x30000).replace("00000100 00000000", "00000100 00011040");
  const lines = new Map();
  const write = (address, value) => {
    const base = address & ~127;
    if (!lines.has(base)) lines.set(base, new Array(32).fill(0));
    lines.get(base)[(address & 127) >> 2] = value;
  };
  write(0x30000, 2);
  write(0x30004, 0x33000);
  write(0x33000, 0x10002);
  const sibling = 0x11080;
  write(sibling, 0x21000);
  write(sibling + 4, 0x20000);
  write(sibling + 8, 3);
  write(sibling + 32, 0x35000);
  write(sibling + 36, 256);
  write(sibling + 40, sibling);
  write(0x21030, 0x35000);
  write(0x21040, 0x10001);
  write(0x35000, 0x100001);
  write(0x35004, 0x34000);
  write(0x34004, 0x33000);
  const [queue] = snapshotJobQueues(threads, address => lines.get(address));
  assert.equal(queue.graph.workloads.length, 2);
  assert.equal(queue.graph.references.length, 1);
  assert.equal(queue.graph.references[0].workload, 3);
  assert.equal(queue.graph.references[0].offset, 4);
  assert.equal(queue.graph.references[0].job, "0x00034000");
  assert.equal(queue.graph.truncated, false);
  write(sibling + 4, 0x40000);
  assert.equal(snapshotJobQueues(threads, address => lines.get(address))[0].graph.references.length, 0);
});

test("rejects inconsistent contexts, unmapped pages and overflowing addresses", () => {
  const reject = () => assert.fail("unexpected memory access");
  assert.deepEqual(snapshotJobQueues(threadLines(25), reject), []);
  assert.deepEqual(snapshotJobQueues(threadLines(0, 257), reject), []);
  assert.deepEqual(snapshotJobQueues(threadLines(0, 2, 0x30003), reject), []);
  assert.deepEqual(snapshotJobQueues(threadLines(0), () => undefined)[0].nearby, []);
  assert.deepEqual(snapshotJobQueues(threadLines(20, 32, 0xffffff80), reject)[0].nearby, []);
});

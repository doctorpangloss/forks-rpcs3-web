import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { stateWriter } from "./ipad-checkpoint.mjs";

function writer(initial = [], options = {}) {
  const data = new Uint8Array(64);
  data.set(initial);
  let length = initial.length, closed = false, flushed = false, reply;
  const handle = {
    getSize: () => length,
    read(target, { at }) {
      target.set(data.subarray(at, at + target.length));
      if (options.corrupt) target[0] ^= 1;
      return target.length;
    },
    write(bytes, { at }) {
      assert.equal(at, length, "existing bytes must never be overwritten");
      if (options.shortWrite) return 0;
      data.set(bytes, at);
      length += bytes.length;
      return bytes.length;
    },
    flush() { flushed = true; },
    close() { closed = true; },
  };
  const file = { createSyncAccessHandle: () => handle, getFile: () => ({ size: length }) };
  const root = { getDirectoryHandle: () => ({ getFileHandle: () => file }) };
  const self = { postMessage: value => { reply = value; } };
  runInNewContext(`(${stateWriter})()`, { self, navigator: { storage: { getDirectory: () => root } } });
  return {
    send: async (data) => { await self.onmessage({ data }); return reply; },
    result: () => ({ closed, flushed, data: Array.from(data.subarray(0, length)) }),
  };
}

test("checkpoint writer verifies the local prefix, appends only new bytes and closes", async () => {
  for (const length of [0, 2, 3, 5]) {
    const data = [1, 4, 9, 16, 25];
    const w = writer(data.slice(0, length));
    assert.equal((await w.send({ name: "state", size: data.length })).existing, length);
    assert.equal((await w.send({ at: 0, chunk: Uint8Array.of(1, 4, 9) })).next, 3);
    assert.equal((await w.send({ at: 3, chunk: Uint8Array.of(16, 25) })).next, 5);
    assert.equal((await w.send({})).next, 5);
    assert.deepEqual(w.result(), { data, closed: true, flushed: true });
  }
});

test("mismatched, incomplete and out-of-order checkpoints fail without replacing existing data", async () => {
  for (const [initial, message, options, expected] of [
    [[4], { at: 0, chunk: Uint8Array.of(5) }, {}, /prefix/],
    [[], { at: 1, chunk: Uint8Array.of(5) }, {}, /offset/],
    [[], { at: 0, chunk: Uint8Array.of(1, 2, 3) }, {}, /offset/],
    [[], { at: 0, chunk: Uint8Array.of(4) }, { shortWrite: true }, /Incomplete/],
    [[], { at: 0, chunk: Uint8Array.of(4) }, { corrupt: true }, /round-trip/],
    [[], {}, {}, /Incomplete/],
  ]) {
    const w = writer(initial, options);
    await w.send({ name: "state", size: 2 });
    assert.match((await w.send(message)).error, expected);
    assert.equal(w.result().closed, true);
    assert.equal(w.result().flushed, false);
    if (initial.length) assert.deepEqual(w.result().data, initial);
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { frestFiAbi, unknownReciprocalAbi } from "../scripts/spu-float-abi.mjs";

test("only a complete, consistently lifted SPU program set advertises native FREST+FI", () => {
  const catalog = ["__spu-0x01000-aaa", "__spu-0x02000-bbb"].map(symbol => ({ symbol, frestFiAbi: 1 }));
  const names = catalog.map(p => p.symbol + ".wasm.ll");
  assert.equal(frestFiAbi(names, catalog), 1);
  assert.equal(frestFiAbi(names.toReversed(), catalog, { frestFiAbi: 1 }), 1);
  const legacy = catalog.map(p => ({ ...p, frestFiAbi: 0 }));
  assert.equal(frestFiAbi(names, legacy, { parts: [] }), 0);
  assert.equal(frestFiAbi(names, legacy, { frestFiAbi: 1 }), unknownReciprocalAbi);
  assert.equal(frestFiAbi(names, catalog, { parts: [] }), unknownReciprocalAbi);
  assert.equal(frestFiAbi(names, undefined), unknownReciprocalAbi);
  assert.equal(frestFiAbi([], catalog), unknownReciprocalAbi);
  assert.equal(frestFiAbi(names, [catalog[0]]), unknownReciprocalAbi);
  for (const version of [undefined, 0, "1", 2]) {
    const other = { ...catalog[1], frestFiAbi: version };
    assert.equal(frestFiAbi(names, [catalog[0], other]), unknownReciprocalAbi);
    assert.equal(frestFiAbi(names, [...catalog, other]), unknownReciprocalAbi);
  }
});

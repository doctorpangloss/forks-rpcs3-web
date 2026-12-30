import assert from "node:assert/strict";
import test from "node:test";
import { encodePresentationPpm } from "../scripts/presentation-ppm.mjs";

test("preserves RGB channel order for linear and sRGB WebGPU textures", () => {
  const expected = Buffer.concat([Buffer.from("P6\n1 2\n255\n"), Buffer.from([1, 2, 3, 4, 5, 6])]);
  for (const format of ["bgra8unorm", "rgba8unorm", "bgra8unorm-srgb", "rgba8unorm-srgb"]) {
    const pixels = Uint8Array.from(format.startsWith("bgra") ? [3, 2, 1, 0, 6, 5, 4, 255] : [1, 2, 3, 0, 4, 5, 6, 255]);
    assert.deepEqual(encodePresentationPpm({ pixels, width: 1, height: 2, format }), expected);
  }
});

test("rejects truncated, padded and unsupported readbacks", () => {
  const valid = { pixels: new Uint8Array(4), width: 1, height: 1, format: "rgba8unorm" };
  for (const change of [{ width: 2 }, { height: 0 }, { pixels: new Uint8Array(256) }, { format: "rgba16float" }]) {
    assert.throws(() => encodePresentationPpm({ ...valid, ...change }), /RGBA8/);
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { encodePresentationPpm } from "../scripts/presentation-ppm.mjs";

test("single-frame readback cannot be included in Chrome FPS acceptance", () => {
  const runner = fileURLToPath(new URL("../scripts/run-gameplay-sequence.mjs", import.meta.url));
  for (const key of ["RPCS3_PRESENTATION_HASH_FRAME", "RPCS3_PRESENTATION_IMAGE"]) {
    const result = spawnSync(process.execPath, [runner], {
      env: { RPCS3_GAMEPLAY_MIN_FPS: "30", [key]: "4275" }, encoding: "utf8", timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp("FPS acceptance requires a timing run without " + key));
  }
});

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

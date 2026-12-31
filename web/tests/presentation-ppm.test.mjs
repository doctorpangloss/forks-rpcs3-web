import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { encodePresentationPpm } from "../scripts/presentation-ppm.mjs";
import { presentationSequence } from "../scripts/presentation-sequence.mjs";

test("sparse presentation exports fail on missing, duplicated, or mislabelled flips", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rpcs3-present-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { directory, from: 9, every: 5, frames: 19 };
  for (const invalid of [{ from: 16 }, { every: 0 }, { every: 1.5 }, { frames: NaN }]) {
    await assert.rejects(presentationSequence({ ...options, ...invalid }), /nonempty capture/);
  }
  const sequence = await presentationSequence(options);
  const jpeg = Buffer.from([0xff, 0xd8, 123, 0xff, 0xd9]);
  const data = "data:image/jpeg;base64," + jpeg.toString("base64");
  await assert.rejects(sequence.receive(10, "data:image/jpeg;base64,/9g="), /Invalid JPEG/);
  await assert.rejects(sequence.receive(15, data), /Expected presentation 10/);
  await sequence.receive(10, data);
  assert.deepEqual(await readFile(join(directory, "000010.jpg")), jpeg);
  await assert.rejects(sequence.receive(10, data), /Expected presentation 15/);
  assert.throws(() => sequence.finish(), /Missing presentation 15/);
  await sequence.receive(15, data);
  await assert.rejects(sequence.receive(20, data), /Expected presentation/);
  assert.deepEqual(sequence.finish(), { first: 10, last: 15, every: 5, count: 2 });
  await assert.rejects((await presentationSequence(options)).receive(10, data), /EEXIST/);
});

test("readback cannot be included in Chrome FPS acceptance", () => {
  const runner = fileURLToPath(new URL("../scripts/run-gameplay-sequence.mjs", import.meta.url));
  for (const key of ["RPCS3_PRESENTATION_HASH_FRAME", "RPCS3_PRESENTATION_IMAGE",
    "RPCS3_CAPTURE_SEQUENCE_FROM", "RPCS3_CAPTURE_EVERY", "RPCS3_CAPTURE_RGBA", "RPCS3_READBACK"]) {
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

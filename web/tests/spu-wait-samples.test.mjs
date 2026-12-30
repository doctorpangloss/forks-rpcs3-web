import assert from "node:assert/strict";
import { test } from "node:test";
import { collectSpuWaitSamples } from "../public/rpcs3-spu-wait-samples.mjs";
import { playbackPlan } from "../public/rpcs3-runtime-session.mjs";
import { summarizeSpuWaitSamples } from "../scripts/spu-wait-samples.mjs";

test("distinguish worker samples from concurrent, idle, and discarded observations", () => {
  const words = new Uint32Array(220);
  let address = 16n;
  const sampler = collectSpuWaitSamples({ HEAPU32: words, _rpcs3_web_spu_wait_sample: () => address });
  words.set([0x400, 2, 0, 11, 0, 0, 0x100, 0, 0xabcd, 12, 0, 0, 0x100, 0, 0xabcd], 4);
  sampler.sample();
  words[15] = 1;
  sampler.sample();
  words[4] = 0xffffffff;
  words[9] = 1;
  sampler.sample();
  address = 0n;
  sampler.sample();
  const profile = { startFlip: 8, endFlip: 10, waitSamples: sampler.report() };
  const summary = summarizeSpuWaitSamples({ result: { spuDispatchProfile: profile } });
  assert.equal(summary.polls, 4);
  assert.equal(summary.discarded, 1);
  const [line, free] = summary.lines;
  assert.equal(line.address, "0x00000400");
  assert.deepEqual(line.concurrency, { 1: 1, 2: 1 });
  assert.equal(line.unflagged, 3);
  assert.equal(line.waiting, 1);
  assert.deepEqual(line.byAlone, [{ pc: "0x00100", lr: "0x00000", codeTag: "0000abcd", samples: 3, alone: 1 }]);
  assert.equal(free.address, null);
  assert.deepEqual(free.concurrency, { 0: 1 });
  assert.equal(free.bySamples.length, 0);
  assert.equal(summarizeSpuWaitSamples(profile, { search: "0x00300" }).lines[0].bySamples.length, 0);
  profile.waitSamples.polls++;
  assert.throws(() => summarizeSpuWaitSamples(profile), /Invalid SPU wait sample/);
});

test("bound site counts, preserve distinct overlay tags and reject unusable samples", () => {
  const words = new Uint32Array(64);
  const sampler = collectSpuWaitSamples({ HEAPU32: words, _rpcs3_web_spu_wait_sample: () => 4 }, { limit: 2 });
  words.set([0, 1, 0, 1, 0, 0, 0x10, 0, 1], 1);
  for (words[9] = 1; words[9] <= 3; words[9]++) sampler.sample();
  assert.equal(sampler.report().drops, 1);
  assert.equal(sampler.report().lines[0].sites.length, 2);
  words[2] = 33;
  assert.throws(sampler.sample, /Invalid SPU/);
  assert.throws(() => collectSpuWaitSamples({}), /cannot sample/);
  assert.throws(() => summarizeSpuWaitSamples({}), /Missing SPU/);
});

test("wait sampling is opt-in and bound to a playback profile window", () => {
  const plan = params => playbackPlan(new URLSearchParams(params), true);
  assert.throws(() => plan("spuWaitSamples=1"), /profile start/);
  assert.equal(plan("spuProfileStartFlip=7&spuProfileEndFlip=9&spuWaitSamples=1").spuWaitSamples, true);
  assert.equal(plan("spuProfileStartFlip=7&spuProfileEndFlip=9").spuWaitSamples, undefined);
});

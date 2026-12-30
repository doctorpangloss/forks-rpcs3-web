import test from "node:test";
import assert from "node:assert/strict";
import { GuestThreadSamples, threadSampleRange } from "./guest-thread-samples.mjs";

const ppu = "PPU id=0x0100001a name=game host thread pc=0x00db7274 lr=0x4ccc80 ctr=0x0 state=0x224 current=sys_net_socketselect last=sys_net_socketselect args=[0x19]";
const spu = "SPU id=0x02000000 name=worker pc=0x011a8 state=0x204 current=MFC Events read reservation=0x3000 event-mask=0x400";

test("samples each eligible guest flip once without synthesizing missing flips", () => {
  const samples = new GuestThreadSamples(threadSampleRange("10:21:3"));
  for (const flip of [9, 10, 10, 11, 14, 15, 20, 22]) samples.add(flip, [ppu, spu].join("\n"));
  const { flips, threads } = samples.report();
  assert.deepEqual(flips, [10, 14, 20]);
  assert.equal(threads[0].name, "game host thread");
  assert.equal(threads[0].sites[0].current, "sys_net_socketselect");
  assert.equal(threads[1].sites[0].current, "MFC Events read");
  assert.equal(threads[1].sites[0].count, 3);
});

test("a busy caller and a sleeping caller at the same location are separate sites", () => {
  const samples = new GuestThreadSamples(threadSampleRange("2:4:1"));
  samples.add(2, ppu);
  samples.add(3, ppu.replace("state=0x224 current=sys_net_socketselect", "state=0x0 current="));
  samples.add(4, ppu);
  const [thread] = samples.report().threads;
  assert.equal(thread.distinctSites, 2);
  assert.equal(thread.sites[0].count, 2);
  assert.equal(thread.sites[1].last, "sys_net_socketselect");
  for (const spec of ["0:1:1", "5:3:1", "4:8:0", "2:4:1.1", "2:4"]) assert.throws(() => threadSampleRange(spec));
});

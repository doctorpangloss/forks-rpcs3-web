import assert from "node:assert/strict";
import test from "node:test";
import { rankImportCalls } from "./firmware-operations.mjs";

test("compiled continuations distinguish firmware time, unwinds and successful returns across all rows", () => {
  const calls = [
    { fnid: 1, hle: 12, guest: 0, transfers: 11, linked: 10, resumed: 8, hleNs: 400, firmwareNs: 25000 },
    { fnid: 2, hle: 4, guest: 0, transfers: 3, linked: 2, resumed: 2, firmwareNs: 8000 },
    { fnid: 3, hle: 1, guest: 0, transfers: 1 },
  ];
  const profile = rankImportCalls([], { dropped: 0, calls }, { top: 1 });
  assert.equal(profile.calls.length, 1);
  assert.deepEqual([profile.transfers, profile.linked, profile.resumed, profile.firmwareNs], [15, 12, 10, 33000]);
});

const fnid = 0xd208f91d;
const modules = [{ imports: [
  { module: "sceNp", fnid, name: "sceNpUtilCmpNpId", policy: "guest-aot" },
  { module: "vshnet", fnid, policy: "runtime-binding" },
] }];

test("direct ABI calls retain their time and stay separate from generic calls to the same provider", () => {
  const fnid = 359914559;
  const provider = { module: "sysPrxForUser", fnid };
  const call = { fnid, guest: 0, transfers: 0, provider };
  const calls = [
    { ...call, hle: 5, hleNs: 9000, directAbi: true },
    { ...call, hle: 2, hleNs: 6000 },
  ];
  const profile = rankImportCalls([{ imports: [{ ...provider, name: "sys_lwmutex_lock", policy: "hle" }] }],
    { dropped: 0, calls }, { top: 10, search: /lwmutex_lock/ });
  assert.equal(profile.hle, 7);
  assert.deepEqual(profile.calls.map(row => [row.directAbi, row.hleNs]), [[true, 9000], [undefined, 6000]]);
});

test("resolved HLE routes distinguish providers sharing a NID", () => {
  const calls = [
    { fnid, hle: 19, guest: 0, transfers: 0, provider: { module: "vshnet", fnid } },
    { fnid, hle: 4, guest: 0, transfers: 0, provider: { module: "sceNp", fnid } },
    { fnid, hle: 0, guest: 2, transfers: 0, guestTarget: 0x10000 },
  ];
  const all = rankImportCalls(modules, { dropped: 0, calls }, { top: 10 });
  assert.equal(all.ambiguous, 1);
  assert.equal(all.hle, 23);
  assert.deepEqual(all.calls[0].candidates, ["vshnet.0xd208f91d"]);
  assert.deepEqual(all.calls[1].candidates, ["sceNp.sceNpUtilCmpNpId"]);
  assert.equal(all.calls[1].staticLinkPolicy, "guest-aot");
  assert.equal(all.calls[1].audit.coverage, "unverified");
  assert.equal(all.calls[2].guestTarget, 0x10000);

  const vsh = rankImportCalls(modules, { dropped: 0, calls }, { top: 10, search: /vshnet/ });
  assert.equal(vsh.hle, 19);
  assert.equal(vsh.guest, 2);
});

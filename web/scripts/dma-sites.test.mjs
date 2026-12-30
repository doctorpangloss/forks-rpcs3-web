import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeDmaSites } from "./dma-sites.mjs";

test("DMA rankings preserve overlay identity and share the same denominator after filtering", () => {
  const common = { pc: "0x04008", lr: "0x03010", direction: "GET", contended: 0 };
  const profile = {
    startFlip: 4000, endFlip: 4600, dmaCopySizes: { get: [2000, 1000], put: [10, 0] },
    dmaSites: { period: 256, dropped: 2, sites: [
      { ...common, codeTag: "ab", samples: 9, sampleBytes: 900, sampleNs: 7 },
      { ...common, codeTag: "bc", samples: 3, sampleBytes: 1200, sampleNs: 21 },
    ] },
  };
  const report = summarizeDmaSites({ result: { spuDispatchProfile: profile } });
  assert.equal(report.calls, 3010);
  assert.equal(report.dropped, 2);
  assert.equal(report.byCalls[0].codeTag, "ab");
  assert.equal(report.byBytes[0].codeTag, "bc");
  assert.equal(report.byElapsed[0].elapsedShare, 75);
  const selected = summarizeDmaSites({ spuDispatchProfile: profile }, { search: "bc" });
  assert.equal(selected.matched, 1);
  assert.equal(selected.byCalls[0].callShare, 25);
  assert.equal(selected.byCalls[0].meanBytes, 400);
});

test("missing or broken samples fail instead of appearing to be zero-cost", () => {
  assert.throws(() => summarizeDmaSites({}), /unavailable/);
  assert.throws(() => summarizeDmaSites({ dmaSites: { period: 256, sites: [{}] } }), /Invalid/);
  const site = { samples: 1, sampleNs: 0, sampleBytes: 8, contended: 0 };
  const report = summarizeDmaSites({ dmaSites: { period: 256, sites: [site] } });
  assert.equal(report.byElapsed[0].elapsedShare, null);
});

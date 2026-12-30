// These samples locate transfers for follow-up with capture and CPU data.
// They measure elapsed time on several workers, including preemption.
export function summarizeDmaSites(data, { top = 10, search } = {}) {
  const result = data.result ?? data;
  const profile = result.spuDispatchProfile ?? data.spuDispatchProfile ?? result;
  const sample = profile.dmaSites;
  if (!Array.isArray(sample?.sites) || !(sample.period > 0)) {
    throw new Error("DMA site samples unavailable. Collect an SPU dispatch profile with a sampling core.");
  }
  const filter = search && new RegExp(search, "i");
  const totals = { samples: 0, sampleBytes: 0, sampleNs: 0, contended: 0 };
  for (const site of sample.sites) {
    for (const key of Object.keys(totals)) {
      if (!Number.isSafeInteger(site[key]) || site[key] < 0) throw new Error("Invalid DMA site counters");
      totals[key] += site[key];
    }
  }
  const share = (n, total) => total > 0 ? Number((n * 100 / total).toFixed(2)) : null;
  const sites = sample.sites.filter(s => !filter || filter.test([s.direction, s.pc, s.lr, s.codeTag].join(" ")));
  const ranked = field => [...sites].sort((a, b) => b[field] - a[field] || b.samples - a.samples ||
    a.pc.localeCompare(b.pc) || a.lr.localeCompare(b.lr)).slice(0, top).map(s => ({
      ...s, callShare: share(s.samples, totals.samples), byteShare: share(s.sampleBytes, totals.sampleBytes),
      elapsedShare: share(s.sampleNs, totals.sampleNs), meanBytes: s.samples ? Math.round(s.sampleBytes / s.samples) : null,
    }));
  const counts = profile.dmaCopySizes;
  const calls = counts && [...counts.get, ...counts.put].reduce((sum, n) => sum + n, 0);
  return {
    type: "spu-dma-sites", startFlip: profile.startFlip, endFlip: profile.endFlip, period: sample.period,
    calls, ...totals, dropped: sample.dropped, matched: sites.length, distinct: sample.sites.length,
    timing: "Sampled worker elapsed time includes preemption and overlaps other workers.",
    byElapsed: ranked("sampleNs"), byCalls: ranked("samples"), byBytes: ranked("sampleBytes"),
  };
}

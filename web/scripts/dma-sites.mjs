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
  const grouped = profile.dmaGroupedCopies;
  const direct = profile.dmaDirect;
  if (direct) {
    for (const direction of ["get", "put"]) {
      const { attempts, copies } = direct[direction] ?? {};
      if (!Number.isSafeInteger(attempts) || !Number.isSafeInteger(copies) || copies < 0 || copies > attempts ||
          !Array.isArray(counts?.[direction]) || copies + (grouped?.[direction] ?? 0) > counts[direction].reduce((sum, n) => sum + n, 0)) {
        throw new Error(`Invalid direct ${direction} count`);
      }
    }
  }
  if (grouped) {
    for (const direction of ["get", "put"]) {
      if (!Number.isSafeInteger(grouped[direction]) || grouped[direction] < 0 ||
          !Array.isArray(counts?.[direction]) || grouped[direction] > counts[direction].reduce((sum, n) => sum + n, 0)) {
        throw new Error(`Invalid grouped ${direction} count`);
      }
    }
  }
  return {
    type: "spu-dma-sites", startFlip: profile.startFlip, endFlip: profile.endFlip, period: sample.period,
    calls, ...totals, dropped: sample.dropped, matched: sites.length, distinct: sample.sites.length,
    ...(grouped && { grouped, groupedShare: share(grouped.get + grouped.put, calls) }),
    ...(direct && { direct, directShare: share(direct.get.copies + direct.put.copies, calls) }),
    coverage: grouped ? "Grouped list transfers are included. Samples count elements, elapsed time counts each group once."
      : "Older profile. Some grouped list transfers may be missing.",
    timing: "Sampled worker elapsed time includes preemption and overlaps other workers.",
    byElapsed: ranked("sampleNs"), byCalls: ranked("samples"), byBytes: ranked("sampleBytes"),
  };
}

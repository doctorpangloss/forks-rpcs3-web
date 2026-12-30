export function summarizeSpuWaitSamples(data, { top = 10, search } = {}) {
  const result = data.result ?? data;
  const profile = result.spuDispatchProfile ?? data.spuDispatchProfile ?? result;
  const sample = profile.waitSamples;
  if (!sample?.polls || !Array.isArray(sample.lines)) throw new Error("Missing SPU wait samples");
  const { lines, ...meta } = sample;
  if (lines.reduce((n, line) => n + line.samples, sample.discarded) !== sample.polls) {
    throw new Error("Invalid SPU wait sample total");
  }
  const filter = search && new RegExp(search, "i");
  return {
    type: "spu-wait-samples", startFlip: profile.startFlip, endFlip: profile.endFlip,
    ...meta, pollHz: sample.spanMs > 0 ? Math.round(1000 * (sample.polls - 1) / sample.spanMs) : null,
    interpretation: "RSX semaphore lines are 128-byte aligned. Null means no observed wait. Unflagged SPUs may be preempted. Alone counts observations with one unflagged SPU.",
    lines: lines.map(({ sites, ...line }) => {
      if (Object.values(line.concurrency).reduce((a, b) => a + b, 0) !== line.samples ||
          sites.some(s => s.alone > s.samples)) throw new Error("Invalid SPU concurrency totals");
      const visible = sites.filter(s => !filter || filter.test([s.pc, s.lr, s.codeTag].join(" ")));
      const rank = field => [...visible].filter(s => s[field]).sort((a, b) => b[field] - a[field]).slice(0, top);
      return { ...line, bySamples: rank("samples"), byAlone: rank("alone") };
    }),
  };
}

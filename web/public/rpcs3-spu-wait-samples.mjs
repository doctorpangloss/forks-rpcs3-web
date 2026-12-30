// Independent snapshots during RSX waits. A CPU with no wait flag may be
// preempted. Counts are observations, never exclusive CPU or elapsed times.
export function collectSpuWaitSamples(module, { limit = 16384 } = {}) {
  if (!module?._rpcs3_web_spu_wait_sample) throw new Error("This core cannot sample SPU activity");
  const lines = new Map();
  let discarded = 0, overflow = 0, siteCount = 0, drops = 0, polls = 0, costMs = 0;
  let lastTime, firstTime, maxGapMs = 0;
  const hex = (value, width) => "0x" + value.toString(16).padStart(width, "0");
  function sample() {
    const start = performance.now();
    firstTime ??= start;
    if (lastTime !== undefined) maxGapMs = Math.max(maxGapMs, start - lastTime);
    lastTime = start;
    polls++;
    const address = Number(module._rpcs3_web_spu_wait_sample());
    if (!address) {
      discarded++;
      costMs += performance.now() - start;
      return;
    }
    const words = module.HEAPU32;
    const offset = address / 4;
    const line = words[offset], count = words[offset + 1];
    if (count > 32 || offset + 3 + count * 6 > words.length) throw new Error("Invalid SPU sample buffer");
    overflow += words[offset + 2];
    let group = lines.get(line);
    if (!group) {
      if (lines.size >= 64) { discarded++; costMs += performance.now() - start; return; }
      group = { address: line === 0xffffffff ? null : hex(line, 8), samples: 0,
        unflagged: 0, waiting: 0, concurrency: {}, workers: new Map(), sites: new Map() };
      lines.set(line, group);
    }
    group.samples++;
    let active = 0, first;
    for (let i = offset + 3; i < offset + 3 + count * 6; i += 6) {
      const id = words[i], state = words[i + 1];
      let worker = group.workers.get(id);
      if (!worker) {
        if (group.workers.size >= 128) { overflow++; continue; }
        worker = { id: hex(id, 8), unflagged: 0, waiting: 0, states: {} };
        group.workers.set(id, worker);
      }
      worker.states[state] = (worker.states[state] ?? 0) + 1;
      if (words[i + 2]) {
        group.waiting++;
        worker.waiting++;
        continue;
      }
      active++;
      worker.unflagged++;
      const pc = words[i + 3], lr = words[i + 4], tag = words[i + 5];
      const key = pc + "/" + lr + "/" + tag;
      let site = group.sites.get(key);
      if (!site) {
        if (siteCount >= limit) { drops++; continue; }
        site = { pc: hex(pc, 5), lr: hex(lr, 5), codeTag: tag.toString(16).padStart(8, "0"), samples: 0, alone: 0 };
        group.sites.set(key, site);
        siteCount++;
      }
      site.samples++;
      if (active === 1) first = site;
    }
    group.unflagged += active;
    if (active === 1 && first) first.alone++;
    group.concurrency[active] = (group.concurrency[active] ?? 0) + 1;
    costMs += performance.now() - start;
  }
  function report() {
    const byCount = (a, b) => b.samples - a.samples;
    return {
      polls, discarded, overflow, drops, costMs, maxGapMs, spanMs: polls > 1 ? lastTime - firstTime : 0,
      lines: [...lines.values()].sort(byCount).map(({ workers, sites, ...group }) => ({
        ...group, workers: [...workers.values()], sites: [...sites.values()].sort(byCount),
      })),
    };
  }
  return { sample, report };
}

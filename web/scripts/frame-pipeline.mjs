import { percentile } from "./performance-metrics.mjs";

function contiguousFlips(selected, first, end) {
  return Number.isSafeInteger(first) && Number.isSafeInteger(end) && end > first &&
    selected.length === end - first + 1 && selected.every((f, i) => f.emuFlipId === first + i &&
      Number.isFinite(f.monotonicUs) && (!i || f.monotonicUs > selected[i - 1].monotonicUs));
}

// Validate the same raw capture on both hosts before reporting success.
// The opening flip supplies the timestamp for the first interval.
export function pipelineCaptureStatus({ pipeline, flipTimings = [], timingDrops = 0 } = {}) {
  const events = pipeline?.events?.length ?? 0;
  const dropped = (pipeline?.dropped ?? 0) + timingDrops;
  const first = pipeline?.start > 1 ? pipeline.start - 1 : pipeline?.first;
  const end = pipeline?.end ?? pipeline?.last;
  const selected = flipTimings.filter(f => f.emuFlipId >= first && f.emuFlipId <= end);
  const complete = events > 0 && dropped === 0 && first >= pipeline.first && end <= pipeline.last &&
    contiguousFlips(selected, first, end);
  return { complete, events, dropped, first, end };
}

const ms = us => Math.round(us) / 1000;
const hex = word => "0x" + word.toString(16);
function stats(values) {
  if (!values.length) return null;
  return {
    count: values.length, mean: ms(values.reduce((a, b) => a + b, 0) / values.length),
    p50: ms(percentile(values, .5)), p95: ms(percentile(values, .95)), p99: ms(percentile(values, .99)),
    max: ms(values.reduce((a, b) => Math.max(a, b))),
  };
}

// Inputs in start order. Partition wall time at flip boundaries without
// charging overlapping jobs, children or queue callbacks twice.
export function covered(events, begin, end) {
  let total = 0, cursor = begin;
  for (const e of events) {
    if (e.begin >= end) break;
    if (e.end <= cursor) continue;
    const until = Math.min(e.end, end);
    total += until - Math.max(cursor, e.begin);
    cursor = until;
  }
  return total;
}

const isFifo = e => ["fifoEmpty", "fifoSpin", "fifoNop"].includes(e.name);
const isWait = e => e.name === "semaphore";
const isBlock = e => isWait(e) || isFifo(e) || ["present", "limiter", "blitReadbackWait"].includes(e.name);
const isJob = e => e.name.startsWith("MLAA ");
const isManaged = e => e.name === "SPU job" || e.name === "SPU entry";
const isQueue = e => e.name === "WebGPU queue";
const isPpu = e => e.name.startsWith("PPU ");
const duration = e => e.end - e.begin;
const identity = (addr, value) => addr + "/" + value;

// For a matched dependency, account only for the producer's own lane. Nested
// waits take precedence over the enclosing HLE or SPU job. No samples or
// truncated scopes are inferred to be CPU execution.
function splitProducerTime(rows, begin, end, categories) {
  const result = { interval: end - begin };
  const selected = new Set();
  let total = 0;
  for (const [category, match] of Object.entries(categories)) {
    for (const e of rows) if (match(e)) selected.add(e);
    const elapsed = covered(rows.filter(e => selected.has(e)), begin, end);
    result[category] = elapsed - total;
    total = elapsed;
  }
  result.unclassified = end - begin - total;
  return result;
}

function producerTime(events, threadWindows, categories) {
  const lanes = new Map();
  const values = { interval: [], ...Object.fromEntries(Object.keys(categories).map(k => [k, []])), unclassified: [] };
  for (const { thread, begin, end } of threadWindows) {
    if (!lanes.has(thread)) lanes.set(thread, events.filter(e => e.thread === thread && e.end > e.begin));
    const rows = lanes.get(thread).filter(e => e.begin < end && e.end > begin);
    const split = splitProducerTime(rows, begin, end, categories);
    for (const key of Object.keys(values)) values[key].push(split[key]);
  }
  return Object.fromEntries(Object.entries(values).map(([key, spans]) => [key, stats(spans)]));
}

const ppuStates = {
  queueWait: e => e.name === "PPU queue wait", park: e => e.name === "PPU park",
  timer: e => e.name === "PPU usleep",
  // Short HLE calls have no parent span. Count a recorded wake as HLE
  // even then, using the same union when its enclosing call is present.
  hle: e => e.name === "PPU HLE" || e.name === "PPU ready notify",
  slice: e => e.name === "PPU slice",
};

// Presentation and queue completion can overlap several frame intervals.
// Count the union of overlapping callbacks once, including nested fences.
function intersectWindows(left, right) {
  const windows = [];
  for (let i = 0, j = 0; i < left.length && j < right.length;) {
    const a = left[i], b = right[j];
    const begin = Math.max(a.begin, b.begin), end = Math.min(a.end, b.end);
    if (begin < end) {
      const last = windows.at(-1);
      if (last && last.end >= begin) last.end = Math.max(last.end, end);
      else windows.push({ begin, end });
    }
    if (a.end <= b.end) i++;
    else j++;
  }
  return windows;
}

// A frame may see multiple gaps, a gap crossing a flip, or no gap.
// Use all frames as the denominator and only the publisher's lane.
function publisherFrames(frames, events, thread, publishing, keepFifo = false) {
  const lane = events.filter(e => e.thread === Number(thread) && e.end > e.begin);
  const keys = ["interval", ...Object.keys(ppuStates), "unclassified"];
  const rows = [];
  let firstGap = 0, next = 0, active = [];
  for (const f of frames) {
    const row = Object.fromEntries(keys.map(key => [key, 0]));
    rows.push(row);
    if (keepFifo) (f.fifoPublishers ??= {})[thread] = row;
    active = active.filter(e => e.end > f.begin);
    while (next < lane.length && lane[next].begin < f.end) active.push(lane[next++]);
    while (firstGap < publishing.length && publishing[firstGap].end <= f.begin) ++firstGap;
    let cursor = f.begin;
    for (let i = firstGap; i < publishing.length && publishing[i].begin < f.end; ++i) {
      const begin = Math.max(cursor, publishing[i].begin), end = Math.min(f.end, publishing[i].end);
      if (end <= begin) continue;
      const part = splitProducerTime(active.filter(e => e.begin < end && e.end > begin), begin, end, ppuStates);
      for (const key of keys) row[key] += part[key];
      cursor = end;
    }
  }
  return Object.fromEntries(keys.map(k => [k, stats(rows.map(row => row[k]))]));
}

// Match the CPU profile's host-time selection exactly. Charge only the
// clipped, non-overlapping producer intervals in those flips, so the number
// of spans cannot change the denominator. A PPU slice is wall time, not CPU.
function publisherWindow(frames, flips, opts, dropped) {
  if (dropped) throw new Error("FIFO publisher filtering requires a complete pipeline");
  const thread = hex(opts.fifoPublisher);
  if (!frames[0]?.fifoPublishers?.[thread]) throw new Error("No FIFO notifications from " + thread);
  const rows = [];
  let selectedFlips = 0;
  for (const [i, frame] of frames.entries()) {
    const duration = flips[i + 1].hostTimeMs - flips[i].hostTimeMs;
    if (!(duration > 0 && Number.isFinite(duration))) throw new Error("Missing FIFO publisher host timestamps");
    if (duration <= (opts.minFlipMs ?? 0) || duration > (opts.maxFlipMs ?? Infinity)) continue;
    ++selectedFlips;
    const row = frame.fifoPublishers[thread];
    if (row.interval > 0) rows.push(row);
  }
  const keys = ["interval", ...Object.keys(ppuStates), "unclassified"];
  return {
    thread, minFlipMs: opts.minFlipMs, maxFlipMs: opts.maxFlipMs, selectedFlips, publishingFlips: rows.length,
    totalMs: Object.fromEntries(keys.map(k => [k, ms(rows.reduce((sum, row) => sum + row[k], 0))])),
    perPublishingFlipMs: Object.fromEntries(keys.map(k => [k, stats(rows.map(row => row[k]))])),
  };
}

// A timer returns before the scheduler lets the PPU resume guest execution.
// Split only a park containing one unambiguous runnable transition for this
// thread. A timer and a later park at the same PC are separate populations.
function schedulerStats(byName, thread, top, start, stop, dropped, publishing, frameCount) {
  const timers = new Map(), parks = new Map();
  const signals = (byName.get("LV2 runnable") ?? []).filter(e => hex(e.key) === thread);
  let next = 0;
  for (const e of byName.get("PPU usleep") ?? []) {
    if (hex(e.thread) !== thread) continue;
    const key = [e.key, e.value, e.site].join("/");
    if (!timers.has(key)) timers.set(key, {
      pc: hex(e.key), requestedUs: e.value, effectiveUs: e.site, spans: [], inFifo: 0,
    });
    const row = timers.get(key);
    row.spans.push(e.end - e.begin);
    // Publishing intervals only cover time before this thread notified
    // RSX. A sleep may straddle a publication or a frame boundary.
    while (next < publishing.length && publishing[next].end <= e.begin) next++;
    let endIndex = next;
    while (endIndex < publishing.length && publishing[endIndex].begin < e.end) endIndex++;
    row.inFifo += covered(publishing.slice(next, endIndex), e.begin, e.end);
  }
  let i = 0;
  for (const e of byName.get("PPU park") ?? []) {
    if (hex(e.thread) !== thread) continue;
    const key = [e.key, e.value].join("/");
    if (!parks.has(key)) parks.set(key, { pc: hex(e.key), state: hex(e.value), spans: [], blocked: [], runnable: [] });
    const row = parks.get(key);
    row.spans.push(e.end - e.begin);
    while (i < signals.length && signals[i].begin < e.begin) i++;
    if (!dropped && e.begin >= start && e.end <= stop &&
        i < signals.length && signals[i].begin < e.end && !(signals[i + 1]?.begin < e.end)) {
      // Attach the same split to the exported timeline. A second mark, a
      // truncated interval or missing events leave the park unsplit.
      e.runnableAt = signals[i].begin;
      row.blocked.push(signals[i].begin - e.begin);
      row.runnable.push(e.end - signals[i].begin);
    }
  }
  const ranked = groups => [...groups.values()].map(({ spans, blocked, runnable, inFifo, ...row }) => ({
    ...row, totalMs: ms(spans.reduce((a, b) => a + b, 0)), durationMs: stats(spans),
    ...(inFifo != null && { beforeNotifyMsPerFrame: ms(inFifo / frameCount) }),
    ...(blocked && { matched: blocked.length, beforeRunnableMs: stats(blocked), runnableToReturnMs: stats(runnable) }),
  })).sort((a, b) => b.totalMs - a.totalMs).slice(0, top);
  // A version change may be an intermediate claim or an unrelated write
  // on the line. Count it separately from a verified queue drain.
  const polls = new Map();
  for (const kind of ["advanced", "changed", "unchanged"]) {
    for (const e of byName.get("PPU poll " + kind) ?? []) {
      if (hex(e.thread) !== thread || e.begin < start || e.begin >= stop) continue;
      const id = identity(e.key, e.site);
      if (!polls.has(id)) polls.set(id, { pc: hex(e.site), line: hex(e.key), count: 0, advanced: 0, changed: 0, unchanged: 0 });
      const row = polls.get(id);
      ++row.count;
      ++row[kind];
    }
  }
  return { timers: ranked(timers), parks: ranked(parks),
    polls: [...polls.values()].sort((a, b) => b.count - a.count).slice(0, top) };
}

// Group the synchronous notify instructions by publisher and workload.
// The Wasm return value counts workers taken off the wait queue. It cannot
// identify which worker ran next, or which job consumed a publication.
function readyNotifications(events, beforeDispatch, start, stop, frames, top) {
  const groups = new Map();
  for (const e of events) {
    if (e.begin < start || e.end > stop) continue;
    const id = [e.thread, e.key, e.site].join("/");
    if (!groups.has(id)) groups.set(id, { thread: hex(e.thread), address: hex(e.key), workload: e.site,
      workersWoken: 0, wakeCounts: {}, calls: [] });
    const group = groups.get(id);
    group.calls.push(e);
    group.workersWoken += e.value;
    group.wakeCounts[e.value] = (group.wakeCounts[e.value] ?? 0) + 1;
  }
  const waits = [...beforeDispatch].sort((a, b) => a.begin - b.begin);
  return [...groups.values()].map(({ calls, ...row }) => ({
    ...row, durationMs: stats(calls.map(duration)),
    msPerFrame: ms(covered(calls, start, stop) / frames),
    beforeSignalJobMsPerFrame: ms(covered(intersectWindows(calls, waits), start, stop) / frames),
  })).sort((a, b) => b.msPerFrame - a.msPerFrame || b.durationMs.count - a.durationMs.count).slice(0, top);
}

// Both ready-count banks occupy the first reservation line of CellSpurs.
// A store can wake several SPUs and can race the return from RdEventStat.
// Report coincidence on that line, never assign a workload to a wake.
// A selector publishes workload ownership, not an individual job descriptor.
// Bind only the marker ending at this exact job entry on this SPU. A worker
// can retain the same workload across several jobs, even across frame edges.
function signalSelections(byName, links, start, stop) {
  const identity = (thread, entryTime, pc) => `${thread}/${entryTime}/${pc}`;
  const entries = new Map();
  for (const marker of byName.get("SPURS selection to job") ?? []) {
    const key = identity(marker.thread, marker.end, marker.site);
    entries.set(key, entries.has(key) ? null : marker);
  }
  const groups = new Map();
  let matched = 0;
  let eligible = 0;
  for (const link of links) {
    const { wait, job } = link;
    const begin = Math.max(start, wait.begin);
    if (!job || job.begin <= begin || job.begin > stop) continue;
    ++eligible;
    const marker = entries.get(identity(job.thread, job.begin, job.site));
    if (!marker || marker.value >= 32) continue;
    link.selection = marker;
    ++matched;
    const key = `${marker.key}/${marker.value}`;
    if (!groups.has(key)) groups.set(key, { address: hex(marker.key), workload: marker.value,
      alreadySelected: 0, before: [], after: [] });
    const group = groups.get(key);
    if (marker.begin <= begin) ++group.alreadySelected;
    const split = Math.max(begin, marker.begin);
    group.before.push(split - begin);
    group.after.push(job.begin - split);
  }
  return { eligible, matched, workloads: [...groups.values()].map(({ before, after, ...group }) =>
    ({ ...group, waitToSelectionMs: stats(before), selectionToJobInWaitMs: stats(after) }))
    .sort((a, b) => b.waitToSelectionMs.count - a.waitToSelectionMs.count) };
}

function reservationStats(byName, beforeDispatch, top) {
  const stores = new Map(), groups = new Map();
  for (const e of byName.get("PPU ready count") ?? []) {
    if (!stores.has(e.key)) stores.set(e.key, []);
    stores.get(e.key).push(e.begin);
  }
  for (const e of byName.get("SPU event wait") ?? []) {
    const key = [e.key, e.site, e.value].join("/");
    if (!groups.has(key)) groups.set(key, { address: hex(e.key), site: hex(e.site), mask: hex(e.value),
      durations: [], tails: [], overlap: 0, afterReady: 0, index: 0 });
    const group = groups.get(key);
    group.durations.push(duration(e));
    const line = stores.get(e.key) ?? [];
    while (group.index < line.length && line[group.index] < e.begin) group.index++;
    const firstStore = line[group.index] ?? Infinity;
    if (firstStore <= e.end) group.tails.push(e.end - firstStore);
    for (const w of beforeDispatch) if (w.thread === e.thread) {
      const start = Math.max(e.begin, w.begin), stop = Math.min(e.end, w.end);
      group.overlap += Math.max(0, stop - start);
      group.afterReady += Math.max(0, stop - Math.max(firstStore, start));
    }
  }
  return [...groups.values()].sort((a, b) => b.overlap - a.overlap || b.durations.length - a.durations.length)
    .slice(0, top).map(({ address, site, mask, durations, tails, overlap, afterReady }) => ({
      address, site, mask, waitMs: stats(durations), firstReadyStoreToReturnMs: stats(tails),
      beforeDispatchTotalMs: ms(overlap), afterReadyWithinTotalMs: ms(afterReady),
    }));
}

function linkSignals(events, wake = false) {
  const commands = new Map(), signals = new Map(), links = [], waits = [];
  for (const e of events) {
    if (!wake && e.name === "SPU command" && e.value) {
      const key = identity(e.value, e.site);
      if (!commands.has(key)) commands.set(key, []);
      commands.get(key).push(e);
    }
    if (e.name === (wake ? "LV2 wake" : "SPU signal")) {
      const key = identity(e.key, e.value);
      const batch = commands.get(key) ?? [];
      if (!signals.has(key)) signals.set(key, []);
      signals.get(key).push({ signal: e, batch });
      commands.delete(key);
    }
    if (wake ? e.name === "PPU queue wait" : isWait(e)) waits.push(e);
  }
  for (const wait of waits) {
    const candidates = signals.get(identity(wait.key, wait.value));
    if (!candidates?.length) continue;
    // Never attribute a stale signal, or a write outside the measured wait.
    const matches = candidates.filter(({ signal }) => signal.begin >= wait.begin && signal.begin <= wait.end);
    if (matches.length !== 1) continue;
    const { signal, batch } = matches[0];
    links.push({ wait, signal, batch });
  }
  return links;
}

// A NID can be exported by more than one library. Present all matching
// names instead of silently selecting a provider from a different importer.
export function pipelineSymbols(report) {
  const names = new Map();
  for (const module of report.modules) for (const entry of module.imports) {
    if (!entry.name || /^0x/i.test(entry.name)) continue;
    if (!names.has(entry.fnid)) names.set(entry.fnid, new Set());
    names.get(entry.fnid).add(entry.module + "." + entry.name);
  }
  return new Map([...names].map(([key, set]) => [key, [...set].sort().join(" / ")]));
}

export function pipelineReport(result, opts = {}, symbols = new Map()) {
  const { pipeline, flipTimings, chromeFrames = [] } = result;
  if (!pipeline?.events?.length) throw new Error("No pipeline events. Run with RPCS3_FRAME_TIMING=pipeline");
  const dropped = (pipeline.dropped ?? 0) + (result.timingDrops ?? 0);
  const first = opts.gameplayStartFlip || pipeline.start || Math.max(pipeline.first, flipTimings[0].emuFlipId + 1);
  const last = Number.isFinite(opts.gameplayEndFlip) ? opts.gameplayEndFlip : (pipeline.end ?? Math.min(pipeline.last, flipTimings.at(-1).emuFlipId));
  const flips = flipTimings.filter(f => f.emuFlipId >= first - 1 && f.emuFlipId <= last);
  if (first < pipeline.first || last > pipeline.last || !contiguousFlips(flips, first - 1, last))
    throw new Error("Missing or invalid pipeline flip boundaries");
  const start = flips[0].monotonicUs, stop = flips.at(-1).monotonicUs;
  const events = pipeline.events.map(([name, thread, begin, end, key, value, site]) => {
    if (!(Number.isFinite(begin) && Number.isFinite(end) && end >= begin)) throw new Error("Invalid span " + name);
    return { name, thread, begin, end, key, value, site,
      symbol: name === "PPU HLE" || name === "PPU import sample" ? symbols.get(key) : undefined };
  });
  const offset = percentile(flips.filter(f => Number.isFinite(f.hostTimeMs)).map(f => f.hostTimeMs * 1000 - f.monotonicUs), .5);
  if (offset != null) for (const f of chromeFrames) {
    const begin = f.hostTimeMs * 1000 - offset;
    if (Number.isFinite(begin)) events.push({ name: "rAF observation", thread: 0, begin, end: begin, key: f.presented, value: 0, site: 0 });
  }
  events.sort((a, b) => a.begin - b.begin || b.end - a.end);
  const visible = events.filter(e => e.end >= start && e.begin < stop);
  const inWindow = ({ wait }) => wait.begin < stop && wait.end > start;
  const links = linkSignals(events).filter(inWindow);
  const wakes = linkSignals(events, true).filter(inWindow);
  const frames = [];
  let active = [], index = 0;
  const metrics = {
    fifo: isFifo, semaphore: isWait, present: e => e.name === "present", submit: e => e.name === "submit",
    queueOutstanding: isQueue, parallelMLAA: isJob, ppuSlice: e => e.name === "PPU slice", ppuPark: e => e.name === "PPU park",
  };
  for (let i = 1; i < flips.length; i++) {
    const begin = flips[i - 1].monotonicUs, end = flips[i].monotonicUs;
    active = active.filter(e => e.end > begin);
    while (index < visible.length && visible[index].begin < end) active.push(visible[index++]);
    const f = { flip: flips[i].emuFlipId, begin, end, interval: end - begin };
    for (const [key, test] of Object.entries(metrics)) f[key] = covered(active.filter(test), begin, end);
    f.rsxOutsideWaits = f.interval - covered(active.filter(isBlock), begin, end);
    const intersection = (left, right) => covered(active.filter(left), begin, end) + covered(active.filter(right), begin, end) -
      covered(active.filter(e => left(e) || right(e)), begin, end);
    f.mlaaInWait = intersection(isWait, isJob);
    f.jobsInWait = intersection(isWait, isManaged);
    f.unattributedWait = f.semaphore - intersection(isWait, e => isManaged(e) || isJob(e));
    f.jobsInFifo = intersection(isFifo, isManaged);
    f.queueInPresent = intersection(isQueue, e => e.name === "present");
    f.ppuInFifo = intersection(isFifo, e => e.name === "PPU slice");
    frames.push(f);
  }
  const keys = Object.keys(frames[0]).slice(3);
  const frameMs = Object.fromEntries(keys.map(k => [k, stats(frames.map(f => f[k]))]));
  const waits = visible.filter(isWait);
  const releases = [...new Set(waits.map(e => e.key))].map(key => {
    const subset = waits.filter(e => e.key === key);
    const matched = links.filter(l => l.wait.key === key);
    const known = matched.filter(l => l.batch.length);
    return { address: hex(key), waitMs: stats(subset.map(duration)), signalled: matched.length, commands: known.length,
      beforeCommandMs: stats(known.map(l => Math.max(0, l.batch[0].begin - l.wait.begin))),
      commandToSignalInWaitMs: stats(known.map(l => l.signal.begin - Math.max(l.wait.begin, l.batch[0].begin))),
      afterSignalMs: stats(matched.map(l => l.wait.end - l.signal.begin)) };
  }).sort((a, b) => b.waitMs.mean * b.waitMs.count - a.waitMs.mean * a.waitMs.count);
  const byName = new Map();
  for (const e of visible) {
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name).push(e);
  }
  const spansMs = Object.fromEntries([...byName].map(([name, rows]) => [name, stats(rows.map(duration))]));
  // A single WebGPU queue may have multiple completion callbacks pending.
  // Use another lane only when a callback actually overlaps a previous one.
  const pending = [];
  for (const e of visible.filter(isQueue)) {
    e.slot = 0;
    if (e.end <= start || !duration(e)) continue;
    while (pending[e.slot] > e.begin) e.slot++;
    pending[e.slot] = e.end;
  }
  const maxQueueDepth = pending.length;
  const top = opts.top ?? 5;
  const importSamples = byName.get("PPU import sample") ?? [];
  let nextImport = 0;
  const importBursts = [];
  for (const f of frames) {
    const groups = new Map();
    let samples = 0;
    while (nextImport < importSamples.length && importSamples[nextImport].begin < f.end) {
      const e = importSamples[nextImport++];
      if (e.begin < f.begin) continue;
      const key = `${e.thread}/${e.key}/${e.site}`;
      if (!groups.has(key)) groups.set(key, { thread: hex(e.thread), fnid: hex(e.key), symbol: e.symbol,
        returnPC: hex(e.site), samples: 0 });
      ++groups.get(key).samples;
      ++samples;
    }
    if (samples) importBursts.push({ flip: f.flip, ms: ms(f.interval), samples,
      sites: [...groups.values()].sort((a, b) => b.samples - a.samples).slice(0, top) });
  }
  const longest = [...frames].sort((a, b) => b.interval - a.interval).slice(0, top).map(f => ({
    flip: f.flip, ...Object.fromEntries(keys.map(k => [k, ms(f[k])])),
  }));
  const landmarks = Object.fromEntries(["SPU command", "SPU signal", "semaphore", "MLAA rows", "WebGPU queue", "PPU HLE", "SPU job", "RSX notify"]
    .map(name => [name, (byName.get(name) ?? []).slice(0, top).map(e => [ms(e.begin - start), hex(e.thread), hex(e.key), hex(e.value), hex(e.site)])]));
  // This is overlap, not an assertion that an arbitrary worker caused a
  // stall. Only the actual producer of a matching value gets a flow link.
  const rank = (candidates, blocks) => {
    const groups = new Map();
    for (const e of candidates) {
      if (!groups.has(e.key)) groups.set(e.key, []);
      groups.get(e.key).push(e);
    }
    return [...groups].map(([key, rows]) => {
      const overlaps = [];
      let i = 0;
      for (const b of blocks) {
        while (i < rows.length && rows[i].end <= b.begin) i++;
        let j = i;
        while (j < rows.length && rows[j].begin < b.end) j++;
        overlaps.push(covered(rows.slice(i, j), Math.max(start, b.begin), Math.min(stop, b.end)));
      }
      return { key: hex(key), symbol: rows[0].symbol, sites: [...new Set(rows.map(e => hex(e.site)))].slice(0, 5), spansMs: stats(rows.map(duration)),
        overlapMsPerFrame: ms(overlaps.reduce((a, b) => a + b, 0) / frames.length), overlapMs: stats(overlaps.filter(v => v > 0)) };
    }).sort((a, b) => b.overlapMsPerFrame - a.overlapMsPerFrame).slice(0, top);
  };
  const jobs = visible.filter(isManaged);
  const jobsInWait = rank(jobs, waits);
  const fifo = visible.filter(isFifo);
  const jobsInFifo = rank(jobs, fifo);
  const hleInFifo = rank(byName.get("PPU HLE") ?? [], fifo);
  // An expensive background caller can be running throughout an empty FIFO.
  // Keep the guest thread ID when reporting observed HLE spans. Short calls
  // below the recording threshold are counted by the separate import probe.
  const hleThreads = new Map();
  for (const e of byName.get("PPU HLE") ?? []) {
    if (!hleThreads.has(e.thread)) hleThreads.set(e.thread, []);
    hleThreads.get(e.thread).push(e);
  }
  const ppuHleByThread = [...hleThreads].map(([thread, rows]) => ({
    thread: hex(thread), spans: rows.length, coveredMs: ms(covered(rows, start, stop)),
    calls: rank(rows, [{ begin: start, end: stop }]),
  })).sort((a, b) => b.coveredMs - a.coveredMs);
  const current = new Map();
  let indexJob = 0;
  for (const l of links) {
    while (indexJob < jobs.length && jobs[indexJob].begin <= l.signal.begin) {
      const job = jobs[indexJob++];
      current.set(job.thread, job);
    }
    const job = current.get(l.signal.thread);
    if (job?.end >= l.signal.begin) l.job = job;
  }
  const producerJobs = links.filter(l => l.job).map(l => l.job);
  const beforeDispatch = links.filter(l => l.job && l.job.begin > Math.max(l.wait.begin, start) && l.job.begin <= stop)
    .map(l => ({ thread: l.signal.thread, begin: Math.max(start, l.wait.begin), end: l.job.begin }));
  const signalWorkerBeforeDispatchMs = producerTime(visible, beforeDispatch, {
    eventWait: e => e.name === "SPU event wait", otherJob: isManaged, mlaa: isJob,
  });
  const reservationWaits = reservationStats(byName, beforeDispatch, top);
  const signalJobSelections = signalSelections(byName, links, start, stop);
  const readyNotifies = readyNotifications(byName.get("PPU ready notify") ?? [], beforeDispatch, start, stop, frames.length, top);
  const workloadStores = new Map();
  for (const store of byName.get("PPU ready count") ?? []) {
    const key = identity(store.key, store.site);
    if (!workloadStores.has(key)) workloadStores.set(key, {
      address: hex(store.key), workload: store.site, count: 0, values: {}, writers: {},
    });
    const row = workloadStores.get(key);
    row.count++;
    row.values[store.value] = (row.values[store.value] ?? 0) + 1;
    row.writers[hex(store.thread)] = (row.writers[hex(store.thread)] ?? 0) + 1;
  }
  const readyCounts = [...workloadStores.values()].sort((a, b) => b.count - a.count).slice(0, top);
  for (const release of releases) {
    const producers = links.filter(l => l.job && hex(l.wait.key) === release.address);
    release.beforeSignalJobMs = stats(producers.map(l => Math.max(0, l.job.begin - l.wait.begin)));
    release.signalJobToWriteMs = stats(producers.map(l => l.signal.begin - Math.max(l.job.begin, l.wait.begin)));
  }
  const signalJobs = rank(producerJobs, waits);
  const queueWake = {
    waits: byName.get("PPU queue wait")?.length ?? 0, matched: wakes.length,
    readyToReturnMs: stats(wakes.map(l => l.wait.end - l.signal.begin)),
  };
  const fifoPublishers = {};
  const notifications = byName.get("RSX notify") ?? [];
  let next = 0;
  for (const idle of fifo) {
    while (next < notifications.length && notifications[next].begin <= idle.end) next++;
    const last = notifications[next - 1];
    if (!last || last.begin < idle.begin) continue;
    const id = hex(last.thread);
    fifoPublishers[id] ??= { count: 0, addresses: {}, afterNotify: [], hle: [], publishing: [] };
    const owner = fifoPublishers[id];
    owner.count++;
    owner.addresses[hex(last.key)] = (owner.addresses[hex(last.key)] ?? 0) + 1;
    owner.afterNotify.push(idle.end - last.begin);
    owner.hle.push(idle);
    if (last.begin > start && last.begin <= stop)
      owner.publishing.push({ thread: last.thread, begin: Math.max(start, idle.begin), end: last.begin });
  }
  const presenting = intersectWindows(byName.get("present") ?? [], byName.get("WebGPU queue") ?? []);
  const fifoNotifications = Object.entries(fifoPublishers).map(([thread, info]) => ({
    thread, count: info.count, addresses: info.addresses, afterNotifyMs: stats(info.afterNotify),
    scheduler: schedulerStats(byName, thread, top, start, stop, dropped, info.publishing, frames.length),
    beforeNotifyMs: producerTime(visible, info.publishing, ppuStates),
    beforeNotifyPerFrameMs: publisherFrames(frames, visible, thread, info.publishing, true),
    // Concurrent activity is not necessarily a dependency on this fence.
    duringPresentQueuePerFrameMs: publisherFrames(frames, visible, thread, presenting),
    // The RSX can also wait on an SPU while the PPU submits work for
    // another frame. Preserve the PPU lane during that interval. This
    // measures overlap and does not infer a dispatch from a ready store.
    duringSignalJobLeadMs: producerTime(visible, beforeDispatch.map(w => ({ ...w, thread: Number(thread) })), ppuStates),
    parksBeforeSignalJob: rank((byName.get("PPU park") ?? []).filter(e => hex(e.thread) === thread),
      beforeDispatch).filter(group => group.overlapMsPerFrame > 0),
    hleInFifo: rank((byName.get("PPU HLE") ?? []).filter(e => hex(e.thread) === thread), info.hle),
    // CIA identifies where the producer stopped. Filter by the same guest
    // thread and clip the stall to the time *before* its publication.
    parksBeforeNotify: rank((byName.get("PPU park") ?? []).filter(e => hex(e.thread) === thread),
      info.publishing).filter(group => group.overlapMsPerFrame > 0),
  }));
  for (const source of fifoNotifications) {
    const intervals = fifoPublishers[source.thread].publishing;
    const hits = new Map();
    const stores = new Map();
    let i = 0;
    for (const sample of visible) {
      if (sample.name !== "PPU sample" && sample.name !== "PPU ready count") continue;
      if (hex(sample.thread) !== source.thread) continue;
      while (i < intervals.length && intervals[i].end <= sample.begin) i++;
      if (i === intervals.length || intervals[i].begin > sample.begin) continue;
      const key = identity(sample.key, sample.site);
      if (sample.name === "PPU ready count") {
        if (!stores.has(key)) stores.set(key, { address: hex(sample.key), workload: sample.site, count: 0 });
        stores.get(key).count++;
        continue;
      }
      if (!hits.has(key)) hits.set(key, { pc: hex(sample.key), lr: hex(sample.site), count: 0 });
      hits.get(key).count++;
    }
    source.publisherSamples = [...hits.values()].reduce((n, row) => n + row.count, 0);
    source.publisherLocations = [...hits.values()].sort((a, b) => b.count - a.count).slice(0, top);
    source.readyStoresBeforeNotify = [...stores.values()].sort((a, b) => b.count - a.count).slice(0, top);
  }
  return {
    summary: { first, last, events: pipeline.events.length, dropped, complete: !dropped, maxQueueDepth, frameMs, releases, spansMs, longest,
      ...(importBursts.length && { importBursts: importBursts.sort((a, b) => b.samples - a.samples).slice(0, top) }),
      jobsInWait, jobsInFifo, signalJobs, signalWorkerBeforeDispatchMs, signalJobSelections, reservationWaits, readyCounts, readyNotifies,
      hleInFifo, ppuHleByThread, fifoNotifications, queueWake, landmarks,
      ...(opts.pipeline && opts.fifoPublisher !== undefined &&
        { publisherWindow: publisherWindow(frames, flips, opts, dropped) }) },
    frames, events: visible, links, wakes, beforeDispatch,
    publishing: Object.values(fifoPublishers).flatMap(owner => owner.publishing).sort((a, b) => a.begin - b.begin),
  };
}

export function pipelineTrace({ frames, events, links, wakes }) {
  const traceEvents = [], tracks = new Map();
  const track = name => {
    if (!tracks.has(name)) {
      const tid = tracks.size + 1;
      tracks.set(name, tid);
      traceEvents.push({ name: "thread_name", pid: 1, tid, ph: "M", args: { name } });
    }
    return tracks.get(name);
  };
  const lane = e => isQueue(e) ? "Queue callback " + (e.slot + 1) : e.name === "rAF observation" ? "Browser"
    : isPpu(e) || e.thread >>> 24 === 1 ? "PPU " + hex(e.thread) : e.thread ? "Worker " + hex(e.thread) : "RSX";
  const span = (tid, name, e, args) => traceEvents.push({ name, cat: "rpcs3", pid: 1, tid, ts: e.begin, args,
    ...(duration(e) ? { ph: "X", dur: duration(e) } : { ph: "i", s: "t" }) });
  for (const frame of frames) span(track("Frames"), "Flip " + frame.flip, frame,
    frame.fifoPublishers && { fifoBeforeNotifyUs: frame.fifoPublishers });
  for (const e of events) span(track(lane(e)), e.symbol ?? e.name, e, { key: hex(e.key), value: hex(e.value), site: hex(e.site) });
  for (const [id, { signal, wait }] of [...links, ...wakes].entries()) {
    const flow = { name: signal.name + " " + hex(wait.key), cat: wait.name, id, pid: 1 };
    traceEvents.push({ ...flow, tid: track(lane(signal)), ts: signal.begin, ph: "s" },
      { ...flow, tid: track(lane(wait)), ts: wait.end, ph: "f", bp: "e" });
  }
  return { traceEvents, displayTimeUnit: "ms" };
}

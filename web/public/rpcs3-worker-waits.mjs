// RPCS3's atomic wait engine only. Browser, GPU and pthread-internal
// timers are outside these counters. The names refer to live RPCS3
// threads at the end of the diagnostic interval.
export function workerWaitReport(raw, start, end) {
  const elapsedMs = end.at - start.at;
  if (!(elapsedMs > 0) || end.flip < start.flip) throw new Error("Invalid worker wait interval");
  const timers = ["100us", "200us", "500us", "1ms", "2ms", "10ms", "longer"];
  const threads = [];
  const rate = count => Math.round(1e5 * count / elapsedMs) / 100;
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const fields = line.split("\t");
    const name = fields.pop();
    const values = fields.map(Number);
    if (values.length !== 9 || values.some(v => !Number.isSafeInteger(v) || v < 0)) throw new Error("Invalid worker wait counters");
    const [notified, changed, ...bins] = values;
    const timedOut = bins.reduce((sum, n) => sum + n, 0);
    threads.push({ name, notified, changed, timedOut, timeoutsPerSecond: rate(timedOut),
      timeoutUpperBounds: Object.fromEntries(timers.flatMap((key, i) => bins[i] ? [[key, bins[i]]] : [])) });
  }
  if (!threads.length) throw new Error("Missing named RPCS3 workers");
  const sum = key => threads.reduce((total, thread) => total + thread[key], 0);
  return { firstFlip: start.flip, lastFlip: end.flip, elapsedMs,
    notified: sum("notified"), changed: sum("changed"), timedOut: sum("timedOut"),
    timeoutsPerSecond: rate(sum("timedOut")),
    threads: threads.sort((a, b) => b.timedOut - a.timedOut || b.notified - a.notified) };
}

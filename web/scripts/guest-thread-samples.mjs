// Guest progress diagnostic. Sampling at flip boundaries is deliberately
// biased towards waits at the end of a frame. This is not a CPU time profile.
export function threadSampleRange(spec) {
  const parts = spec.split(":");
  const [first, last, step] = parts.map(Number);
  if (parts.length !== 3 || !parts.every(n => /^\d+$/.test(n) && Number.isSafeInteger(+n)) ||
      first < 1 || last < first || step < 1) {
    throw new Error("--thread-samples requires FIRST:LAST:STEP in guest flips");
  }
  return { first, last, step };
}

export class GuestThreadSamples {
  #threads = new Map();
  #flips = [];
  #next;
  constructor(range) {
    this.range = range;
    this.#next = range.first;
  }
  due(flip) {
    return flip >= this.#next && flip <= this.range.last;
  }
  add(flip, snapshot) {
    if (!this.due(flip)) return;
    const { first, step } = this.range;
    this.#next = first + (Math.floor((flip - first) / step) + 1) * step;
    this.#flips.push(flip);
    for (const line of snapshot.split("\n")) {
      const match = line.match(/^(PPU|SPU) id=(\S+) name=(.*?) pc=(\S+) (?:lr=(\S+) ctr=\S+ )?state=(\S+) current=(.*?) (?:last=(.*?) args=|reservation=)/);
      if (!match) continue;
      const [, type, id, name, pc, lr, state, current, last] = match;
      const key = [type, id, name].join(" ");
      const thread = this.#threads.get(key) ?? { type, id, name, count: 0, sites: new Map() };
      this.#threads.set(key, thread);
      thread.count++;
      const siteKey = [pc, lr, state, current, last].join(" ");
      const site = thread.sites.get(siteKey) ?? { pc, lr, state, current, last, first: flip, count: 0 };
      site.through = flip;
      site.count++;
      thread.sites.set(siteKey, site);
    }
  }
  report() {
    if (!this.#threads.size) throw new Error("No guest thread samples were captured");
    return {
      range: this.range, flips: this.#flips,
      threads: Array.from(this.#threads.values(), ({ sites, ...info }) => ({
        ...info, distinctSites: sites.size, sites: [...sites.values()].sort((a, b) => b.count - a.count).slice(0, 10),
      })),
    };
  }
}

// Diagnostic decoder for the doubleword command format used by a job
// manager running under SPURS. Never used for execution or work selection.
// A stalled PPU may hold the queue context and header in different GPRs.
// Validate both against the captured memory before following any pointer.
const lineBase = address => (address & ~127) >>> 0;
const hex = value => value === undefined ? undefined : "0x" + value.toString(16).padStart(8, "0");

export function snapshotJobQueues(threads, readLine) {
  const captured = new Map();
  for (const match of threads.matchAll(/^Guest line addr=0x([\da-f]+) .*?words= ([\da-f ]+)$/gmi)) {
    const words = match[2].trim().split(/ +/).map(word => parseInt(word, 16));
    if (words.length === 32) captured.set(parseInt(match[1], 16), words);
  }
  const cache = new Map(captured);
  let lineBudget = 64;
  function word(address) {
    if (address < 0x10000 || address >= 0x100000000 || (address & 3)) return;
    const line = lineBase(address);
    if (!cache.has(line) && cache.size - captured.size < lineBudget) cache.set(line, readLine(line));
    return cache.get(line)?.[(address & 127) >> 2];
  }
  const found = [];
  for (const [line, words] of captured) {
    for (const offset of [0, 16]) {
      const [header, spurs, workload, priority] = words.slice(offset, offset + 4);
      const state = captured.get(header);
      if (!state || (spurs & 127) || !spurs || workload >= 32 || priority > 15) continue;
      const index = state[2];
      if (index > 3 || !state[0] || !state[1] || state[1] > 0x40000) continue;
      const commands = state[12 + index];
      const capacity = words[offset + 9];
      if (!commands || (commands & 7) || commands !== words[offset + 8] || !capacity || capacity > 65535) continue;
      const progress = state[16 + 4 * index];
      const end = progress >>> 16;
      const cursor = progress & 0xffff;
      if (cursor > end || end > capacity) continue;
      let name = "";
      for (const w of words.slice(offset + 4, offset + 8)) {
        name += String.fromCharCode(w >>> 24, w >>> 16 & 255, w >>> 8 & 255, w & 255);
      }
      const nearby = [];
      for (let i = Math.max(0, cursor - 4); i < Math.min(capacity, cursor + 5); ++i) {
        const address = commands + i * 8;
        const command = word(address);
        const argument = word(address + 4);
        if (command === undefined || argument === undefined) break;
        const opcode = command & 0xffff;
        const entry = { index: i, opcode, command: hex(command), argument: hex(argument) };
        if (opcode === 2 && !(argument & 1)) {
          const value = word((argument & ~3) >>> 0);
          if (value !== undefined) {
            entry.dependency = hex(value);
            entry.remaining = (argument & 2) ? value & 65535 : value >>> 16;
          }
        }
        if (opcode === 1 && i === cursor) {
          const length = (command >>> 16) & 511;
          entry.job = Array.from({ length: Math.floor(length / 4) }, (_, j) => hex(word(argument + 4 * j)));
        }
        nearby.push(entry);
      }
      found.push({ context: hex(line + offset * 4), header: hex(header), spurs: hex(spurs), workload,
        name: name.split("\0")[0], program: hex(state[0]), programSize: state[1], commands: hex(commands),
        index, end, cursor, nearby });
    }
  }
  // A blocked dependency may be released by a job on a different queue.
  // Discover siblings by the common SPURS instance and self-pointer. Search
  // just their command lists for the dependency address. A reference alone
  // doesn't prove that a job ran, or that it retired the dependency.
  for (const queue of found) {
    const pending = queue.nearby.find(e => e.index === queue.cursor);
    if (!pending?.remaining || word(Number(queue.context) + 40) !== Number(queue.context)) continue;
    lineBudget = 4096;
    queue.graph = snapshotDependencies(queue, Number(pending.argument), word);
    if (cache.size - captured.size >= lineBudget) queue.graph.truncated = true;
  }
  return found;
}

function snapshotDependencies(blocked, dependency, word) {
  const workloads = [];
  const references = [];
  let inspected = 0;
  let truncated = false;
  const base = Number(blocked.context);
  const spurs = Number(blocked.spurs);
  for (let i = -32; i <= 32; i++) {
    const address = base + i * 64;
    if (word(address + 4) !== spurs || word(address + 40) !== address) continue;
    const header = word(address);
    const workload = word(address + 8);
    if (!header || header & 127 || !(workload < 32)) continue;
    const index = word(header + 8);
    if (!(index <= 3)) continue;
    const commands = word(header + 48 + index * 4);
    if (!commands || commands & 7 || commands !== word(address + 32)) continue;
    const progress = word(header + 64 + index * 16);
    const end = progress >>> 16;
    const cursor = progress & 65535;
    if (progress === undefined || cursor > end || !(end <= word(address + 36))) continue;
    const active = [];
    for (let s = 0; s < 6; s++) {
      const pair = word(header + 68 + index * 16 + (s >> 1) * 4);
      const slot = s & 1 ? pair & 65535 : pair >>> 16;
      if (slot !== 65535) active.push({ spu: s, slot });
    }
    const head = word(commands + cursor * 8);
    const next = word(commands + cursor * 8 + 4);
    const summary = { workload, header: hex(header), commands: hex(commands), end, cursor, active };
    if (cursor < end && head !== undefined) {
      summary.next = [hex(head), hex(next)];
      if ((head & 65535) === 2 && next) summary.dependency = hex(word((next & ~3) >>> 0));
    }
    workloads.push(summary);
    for (let j = 0; j < end; j++) {
      if (++inspected > 4096) {
        truncated = true;
        break;
      }
      const command = word(commands + j * 8);
      if ((command & 65535) !== 1) continue;
      const job = word(commands + j * 8 + 4);
      const size = (command >>> 16) & 511;
      if (!job || (job & 15) || (size & 15)) continue;
      for (let offset = 0; offset < size; offset += 4) {
        if (word(job + offset) !== dependency) continue;
        if (references.length >= 16) { truncated = true; break; }
        const words = Array.from({ length: size >> 2 }, (_, k) => hex(word(job + k * 4)));
        references.push({ workload, index: j, job: hex(job), offset, words });
      }
    }
  }
  return { workloads, references, inspected, truncated };
}

// One cache line cannot cross a 4 KiB guest page. Use each page's mapping
// independently, as adjacent guest pages may not be adjacent in Wasm.
export function readJobQueueSnapshot(threads, module) {
  if (!module?._rpcs3_web_debug_guest_ptr) return;
  return snapshotJobQueues(threads, address => {
    const ptr = Number(module._rpcs3_web_debug_guest_ptr(address));
    if (!ptr || ptr + 128 > module.HEAPU8.byteLength) return;
    const line = new DataView(module.HEAPU8.buffer, ptr, 128);
    return Array.from({ length: 32 }, (_, i) => line.getUint32(i * 4, false));
  });
}

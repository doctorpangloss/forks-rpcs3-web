// Matches spu_mfc_trace_slot. A writer claims a slot with UINT32_MAX,
// writes the completed PUTLLC delta, then publishes its sequence number.
const words = 20;
const slots = 8192;
const hex = n => "0x" + n.toString(16).padStart(8, "0");

export function parseSpuAtomicPcs(value) {
  if (!value) return;
  const pcs = value.split(",").map(v => v.trim() ? Number(v) : NaN);
  if (pcs.length > 8 || new Set(pcs).size !== pcs.length ||
      pcs.some(v => !Number.isInteger(v) || v < 0 || v > 0x3fffc || (v & 3))) {
    throw new Error("Expected up to eight distinct aligned SPU PCs for reservation tracing");
  }
  return pcs;
}

export function parsePpuLoadSample(value, pcs) {
  if (!value) return;
  const fields = value.split(":").map(v => v.trim() ? Number(v) : NaN);
  if (!pcs?.length || fields.length !== 3 || !fields.every(Number.isInteger) || fields[0] < 0 ||
      fields[0] > 0xfffffffc || (fields[0] & 3) || fields.slice(1).some(reg => reg < 0 || reg > 31)) {
    throw new Error("PPU load sampling requires SPU reservation tracing and PC:address-GPR:result-GPR");
  }
  return fields;
}

// The queue header packs end, cursor and six active slots as BE u16.
// The PPU reads the cursor, executes lwsync and then takes the minimum
// across the remaining slots.
function queueMinimum(words) {
  const [, cursor, ...active] = words.flatMap(word => [Number(word) >>> 16, Number(word) & 65535]);
  return Math.min(cursor, ...active);
}

// A cursor advance can also install an active slot, leaving the minimum
// unchanged. Replay each version between two stable polls by one consumer.
// This identifies the write that reaches the observed end. The caller's
// requested threshold and elapsed CPU time are not recorded in this trace.
function drainWriter(before, after, end, commits) {
  const words = before.words.map(Number);
  let stamp = BigInt(before.stamp), minimum = Number(before.result), release;
  const last = BigInt(after.stamp);
  if (last <= stamp || ((stamp | last) & 127n)) return;
  while (stamp < last) {
    const commit = commits.get(after.line + ":" + stamp);
    if (!commit || commit.seq <= before.seq || commit.seq >= after.seq ||
        commit.changes.length !== commit.count) return;
    for (const [address, oldValue, newValue] of commit.changes) {
      const index = (Number(address) - Number(after.address)) / 4;
      if (index < 0 || index >= 4) continue;
      if (!Number.isInteger(index) || words[index] !== Number(oldValue)) return;
      words[index] = Number(newValue);
    }
    const next = queueMinimum(words);
    if ((words[0] >>> 16) !== end || (words[0] & 65535) > end || next < minimum) return;
    if (minimum < end && next === end) release = commit;
    minimum = next;
    stamp += 128n;
  }
  if (words.every((word, i) => word === Number(after.words[i]))) return release;
}

export function summarizeQueueDrains(events) {
  const polls = new Map(), commits = new Map(), writers = new Map();
  let candidates = 0, matched = 0, priorSeq;
  for (const row of events) {
    if (priorSeq != null && row.seq !== priorSeq + 1) polls.clear();
    priorSeq = row.seq;
    if (row.changes && row.stamp != null) {
      const id = row.line + ":" + BigInt(row.stamp);
      commits.set(id, commits.has(id) ? null : row);
    }
    if (row.store != null) {
      for (const [key, poll] of polls) if (poll.line === row.line) polls.delete(key);
    }
    if (!row.stable || row.words?.length !== 4 || row.stamp == null ||
        Number(row.result) !== queueMinimum(row.words)) continue;
    const offset = Number(row.address) - Number(row.line);
    if (!Number.isInteger(offset) || offset < 0 || offset > 112 || offset % 16) continue;
    const key = [row.thread, row.pc, row.line, row.address].join("/");
    const before = polls.get(key);
    polls.set(key, row);
    const end = Number(row.words[0]) >>> 16;
    if (!before || Number(row.result) !== end || Number(before.result) >= end ||
        (Number(before.words[0]) & 65535) > end ||
        (Number(before.words[0]) >>> 16) !== end) continue;
    ++candidates;
    const release = drainWriter(before, row, end, commits);
    if (!release) continue;
    ++matched;
    const id = [row.thread, row.pc, release.pc].join("/");
    if (!writers.has(id)) writers.set(id, {
      consumer: row.thread, pollPc: row.pc, writerPc: release.pc, count: 0, workers: {},
      example: { flip: row.flip, address: row.address, end, priorPoll: before.seq,
        commit: release.seq, nextPoll: row.seq, changes: release.changes },
    });
    const writer = writers.get(id);
    ++writer.count;
    writer.workers[release.thread] = (writer.workers[release.thread] ?? 0) + 1;
  }
  return { candidates, matched, writers: [...writers.values()].sort((a, b) => b.count - a.count) };
}

// A lock by itself says nothing about the value returned by a racing
// observer. Require a matching commit of the exact line and version, a
// snapshot mixing its old and new words, and a result that was impossible
// on either side of the commit. Ignore truncated deltas and missing pairs.
function tornQueueRead(row, commit) {
  if (!commit?.changes || commit.count !== commit.changes.length) return;
  const before = row.words.slice(), after = row.words.slice();
  let sawOld = false, sawNew = false;
  for (const [address, oldWord, newWord] of commit.changes) {
    const index = (Number(address) - Number(row.address)) / 4;
    if (!Number.isInteger(index) || index < 0 || index >= 4 || oldWord === newWord) continue;
    if (row.words[index] === oldWord) sawOld = true;
    else if (row.words[index] === newWord) sawNew = true;
    else return;
    before[index] = oldWord;
    after[index] = newWord;
  }
  const prior = queueMinimum(before), next = queueMinimum(after);
  if (sawOld && sawNew && Number(row.result) === queueMinimum(row.words) &&
      Number(row.result) > Math.max(prior, next)) return { row, commit, prior, next };
}

export function summarizeQueueProgress(events) {
  let observed = 0, stable = 0, ahead = 0, tornReads = 0;
  let firstAhead, firstTorn;
  const commits = new Map();
  for (const row of events) {
    if (row.changes?.length && row.stamp != null) commits.set(row.line + ":" + BigInt(row.stamp), row);
  }
  for (const row of events) {
    if (row.words?.length !== 4) continue;
    observed++;
    if (!row.stable) {
      if (row.stamp != null && (BigInt(row.stamp) & 127n) === 64n) {
        const torn = tornQueueRead(row, commits.get(row.line + ":" + (BigInt(row.stamp) - 64n)));
        if (torn) {
          tornReads++;
          firstTorn ??= torn;
        }
      }
      continue;
    }
    const [end, cursor, ...active] = row.words.flatMap(word => [Number(word) >>> 16, Number(word) & 65535]);
    if (cursor > end) continue;
    stable++;
    const minimum = Math.min(cursor, ...active);
    if (Number(row.result) > minimum) {
      ahead++;
      firstAhead ??= { ...row, minimum, end, cursor, active };
    }
  }
  return { observed, stable, ahead, firstAhead, tornReads, firstTorn };
}

// Each committed reservation adds 128. A discontinuity in an unchanged
// line version is a lead, not proof of a failed PUTLLC. The PPU can also
// update it. Store observations are optional and sampled after the fact.
export function summarizeReservationGaps(events) {
  const previous = new Map();
  let comparable = 0, gaps = 0, stores = 0, decrements = 0;
  let firstGap, firstDecrement;
  for (const row of events) {
    if (row.store != null) {
      stores++;
      const words = previous.get(row.line)?.words;
      if (words) {
        for (const address of words.keys()) {
          if (Number(row.address) < Number(address) + 4 &&
              Number(address) < Number(row.address) + row.size) words.delete(address);
        }
      }
      continue;
    }
    if (!row.changes) continue;
    const last = previous.get(row.line);
    const stamp = BigInt(row.stamp);
    const words = last && last.stamp + 128n === stamp ? last.words : new Map();
    if (row.count > row.changes.length) words.clear();
    for (const [address, before, after] of row.changes) {
      const prior = words.get(address);
      if (prior) {
        comparable++;
        if (prior.after !== before) {
          const gap = { address, prior, seq: row.seq, flip: row.flip, pc: row.pc, stamp: row.stamp, before, after };
          gaps++;
          firstGap ??= gap;
          if (((Number(prior.after) - 65536) >>> 0) === Number(before)) {
            decrements++;
            firstDecrement ??= gap;
          }
        }
      }
      words.set(address, { seq: row.seq, flip: row.flip, stamp: row.stamp, pc: row.pc, after });
    }
    previous.set(row.line, { stamp, words });
  }
  return { comparable, gaps, stores, decrements, firstGap, firstDecrement };
}

export function startAtomicTrace(module, pcs, ppuSample) {
  if (!pcs?.length) return;
  if (!module?._rpcs3_web_watch_spu_atomics) throw new Error("This core does not support monitoring SPU reservations");
  let ptr;
  pcs.forEach((pc, slot) => {
    ptr = Number(module._rpcs3_web_watch_spu_atomics(slot, pc));
    if (!ptr) throw new Error("Invalid reservation trace selection");
  });
  if (ppuSample && !module._rpcs3_web_watch_ppu_load?.(...ppuSample)) {
    throw new Error("This core cannot observe compiled PPU loads");
  }
  return () => decodeMfcTrace(new Uint32Array(module.HEAPU8.buffer, ptr, slots * words));
}

export function decodeMfcTrace(view) {
  if (!(view instanceof Uint32Array) || !view.length || view.length % words) {
    throw new Error("Expected whole, nonempty MFC trace slots");
  }
  const events = [];
  for (let i = 0; i < view.length; i += words) {
    const seq = Atomics.load(view, i);
    if (!seq || seq === 0xffffffff) continue;
    const [, flip, thread, pc, line, lo, hi, count] = view.subarray(i, i + 8);
    const id = { seq, flip, thread: hex(thread), pc: hex(pc) };
    if (count === 0xfffffffd) {
      const [get, lr, descriptorSeq, opcode, ...payload] = view.subarray(i + 8, i + words);
      if (Atomics.load(view, i) !== seq) continue;
      const sample = payload.map(v => hex(v).slice(2)).join("");
      const length = Math.min(hi, 16) * 2;
      events.push({ ...id, direction: get ? "GET" : "PUT", address: hex(line), ls: hex(lo), size: hi,
        lr: hex(lr), descriptorSeq, opcode: hex(opcode), head: sample.slice(0, length), tail: sample.slice(32, 32 + length) });
      continue;
    }
    const changes = [];
    for (let j = i + 8; j < i + 8 + Math.min(4, count) * 3; j += 3) {
      changes.push([hex(line + view[j]), hex(view[j + 1]), hex(view[j + 2])]);
    }
    if (Atomics.load(view, i) !== seq) continue;
    const common = { ...id, line: hex(line), stamp: "0x" + hi.toString(16) + lo.toString(16).padStart(8, "0") };
    if (count === 0xffffffff) {
      events.push({ ...common, address: changes[0][0], result: changes[0][1],
        descriptorSeq: Number(changes[1][1]), words: changes.map(c => c[2]),
        stable: !(lo & 127) && lo === Number(changes[2][1]) && hi === Number(changes[3][1]) });
    } else if (count === 0xfffffffe) {
      const size = Number(changes[1][1]);
      const value = changes[0][1].slice(2) + changes[0][2].slice(2);
      events.push({ ...common, address: changes[0][0], size, store: "0x" + value.slice(-2 * size),
        conditional: Boolean(Number(changes[1][2])), lr: changes[2][1], cia: changes[2][2], descriptorSeq: Number(changes[3][1]),
        parentReturn: Number(changes[3][2]) ? changes[3][2] : undefined });
    } else {
      events.push({ ...common, count, changes });
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  return events;
}

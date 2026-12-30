// Compare sampled bytes at an effective address across program overlays.
// Observation order alone cannot establish release/acquire ordering. Report
// sample matches separately from the identity of the last observed writer.
export function mfcOrder(events, selection) {
  const params = selection?.split(":") ?? [];
  const [ea, writer, reader] = params.map(Number);
  if (params.length !== 3 || !params.every(p => p.trim() && Number.isInteger(Number(p))) ||
      ea < 0 || ea > 0xffffffff || [writer, reader].some(p => p < 0 || p > 0x3fffc || p % 4)) {
    throw new Error("Expected --mfc-order EA:PUT_PC:GET_PC");
  }
  const stats = { generations: 0, reads: 0, unknown: 0, unexpectedWriter: 0, differentBytes: 0, matched: 0 };
  let last, seq;
  for (const row of events) {
    if (seq !== undefined && row.seq !== seq + 1) last = undefined;
    seq = row.seq;
    const offset = ea - Number(row.address);
    if (!(offset >= 0 && offset < row.size)) continue;
    if (row.store != null) {
      last = row;
      continue;
    }
    if (row.direction === "PUT") {
      last = row;
      if (Number(row.pc) === writer) stats.generations++;
      continue;
    }
    if (row.direction !== "GET" || Number(row.pc) !== reader) continue;
    stats.reads++;
    if (!last) {
      stats.unknown++;
      continue;
    }
    if (last.direction !== "PUT" || Number(last.pc) !== writer) {
      stats.unexpectedWriter++;
      stats.firstUnexpected ??= { last, row };
      continue;
    }
    const sample = event => {
      const i = ea - Number(event.address);
      if (i < 16) return event.head.slice(i * 2);
      if (i >= event.size - 16) return event.tail.slice((i - event.size + 16) * 2);
      return "";
    };
    const a = sample(last), b = sample(row), n = Math.min(a.length, b.length);
    if (!n) stats.unknown++;
    else if (a.slice(0, n) === b.slice(0, n)) stats.matched++;
    else {
      stats.differentBytes++;
      stats.firstDifference ??= { last, row };
    }
  }
  return stats;
}

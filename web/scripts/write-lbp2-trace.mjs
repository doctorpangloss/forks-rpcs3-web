import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Shared by native, Dawn, Chrome and iPad replays. Frames are guest flip IDs.
export function lbp2Inputs({ startAt = 3300, activeUntil = 0, activeFrom = startAt + 100,
  menuRetryUntil = startAt + 40, resumeAt = 0 } = {}) {
  if (!Number.isSafeInteger(activeUntil) || activeUntil < 0 ||
      !Number.isSafeInteger(startAt) || startAt < 1 ||
      !Number.isSafeInteger(activeFrom) || activeFrom <= startAt + 40 ||
      !Number.isSafeInteger(menuRetryUntil) || menuRetryUntil < startAt + 40 ||
      !Number.isSafeInteger(resumeAt) || (resumeAt !== 0 &&
        (resumeAt <= menuRetryUntil || (activeUntil && resumeAt + 8 >= activeFrom)))) {
    throw new Error("Invalid gameplay trace limits");
  }
  const entries = [];
  const cross = 0x40;
  const start = 0x08;
  const padAt = (frame, digital1 = 0, digital2 = 0, leftX = 128) =>
    ({ frame, digital1, digital2, leftX, leftY: 128, rightX: 128, rightY: 128 });
  for (let frame = 20; frame < startAt - 300; frame += 90) {
    entries.push(padAt(frame, 0, cross), padAt(frame + 8));
  }
  entries.push(padAt(startAt, start), padAt(startAt + 40));
  for (let frame = startAt + 80; frame + 48 <= menuRetryUntil; frame += 90) {
    entries.push(padAt(frame + 40, 0, cross), padAt(frame + 48));
  }
  // With the pause menu up, moving the left stick right before Cross can
  // select Details. Confirm Resume Game with both sticks centered.
  if (resumeAt) entries.push(padAt(resumeAt, 0, cross), padAt(resumeAt + 8));
  for (let frame = activeFrom; frame + 90 <= activeUntil; frame += 120) {
    entries.push(padAt(frame, 0, 0, 255), padAt(frame + 30, 0, cross, 255),
      padAt(frame + 38, 0, 0, 255), padAt(frame + 60, 0, 0, 0), padAt(frame + 90));
  }
  return entries.sort((a, b) => a.frame - b.frame);
}

// Reproduce lbp2-early-3d.json. On longer runs turn back after each ten
// sweeps to exercise the starting area in both directions instead of
// continuously marching through the scripted credits.
export function earlyLbp2Inputs(activeUntil) {
  const activeFrom = 1770;
  const entries = lbp2Inputs({ startAt: 1320, resumeAt: 1500, activeFrom, activeUntil });
  for (const entry of entries) {
    if (entry.frame < activeFrom || entry.leftX === 128) continue;
    if (Math.floor((entry.frame - activeFrom) / 1200) % 2) entry.leftX = 255 - entry.leftX;
  }
  return entries;
}

// The movie ends at a different flip on each host. Match the changing
// geometry during level startup before sending the next controller command.
export async function readLbp2Sync(path, entries) {
  const native = JSON.parse(await readFile(path, "utf8"));
  const at = entries.findIndex(e => e.digital1 & 8);
  const start = entries[at]?.frame;
  const next = entries[at + 2]?.frame;
  const starts = native.padDelivery?.filter(e => e.requested?.digital1 & 8) ?? [];
  const [delivered] = starts;
  if (at < 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(next) || starts.length !== 1 ||
      delivered.requested.frame !== start || delivered.appliedFrame !== start ||
      delivered.firstReport?.frame !== start || !(delivered.firstReport.digital1 & 8) ||
      native.schemaVersion !== 2 || native.dropped !== 0) {
    throw new Error("Expected a native flip report with the same delivered intro Start and no dropped samples");
  }
  const frames = native.frames.filter(s => s.emuFlipId >= start && s.emuFlipId < next);
  if (frames.length !== next - start || frames.some((s, i) => s.emuFlipId !== start + i ||
      !Number.isSafeInteger(s.drawCalls) || s.drawCalls < 0)) {
    throw new Error("Native replay has incomplete draw counts between Start and the next press");
  }
  const first = frames.findIndex(s => s.drawCalls >= 300);
  const width = 8;
  const ends = new Map();
  for (let i = width - 1; i < frames.length; i++) {
    const draws = frames.slice(i - width + 1, i + 1).map(s => s.drawCalls);
    if (Math.min(...draws) < 300 || new Set(draws).size < 4) continue;
    const key = draws.join(",");
    ends.set(key, ends.has(key) ? null : frames[i].emuFlipId);
  }
  const signatures = Object.fromEntries([...ends].filter(([, end]) => end && end + 4 < next));
  if (!Object.keys(signatures).length) throw new Error("No unique 3D draw sequence in the native intro");
  return { signals: signatures, width, nativeFirstDraw: frames[first].emuFlipId };
}

// A scheduled change can be overwritten before the game ever polls cellPad.
// Ignore the boot prompts before Start. The game may still be opening its port.
export function earlyLbp2Delivery(entries, delivery, finalFlip) {
  const start = entries.findIndex(entry => entry.digital1 & 8);
  const expected = start < 0 ? [] : entries.slice(start).filter(entry => entry.frame < finalFlip);
  const reports = new Map((delivery ?? []).map(row => [row.requested.frame, row.firstReport]));
  const fields = ["digital1", "digital2", "leftX", "leftY", "rightX", "rightY"];
  const missed = expected.filter((entry, i) => {
    const pad = reports.get(entry.frame);
    return !Number.isSafeInteger(pad?.frame) || pad.frame < entry.frame ||
      pad.frame >= (expected[i + 1]?.frame ?? finalFlip) ||
      fields.some(field => pad[field] !== entry[field]);
  });
  return {
    expected: expected.length, matched: expected.length - missed.length,
    missedFrames: missed.slice(0, 10).map(entry => entry.frame),
    verified: !missed.length && expected.some(entry => entry.leftX !== 128 && (entry.digital2 & 0x40)),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, until, from, resume, start] = process.argv.slice(2);
  if (!out || !until) throw new Error("Usage: node web/scripts/write-lbp2-trace.mjs output.json activeUntil [activeFrom [resumeAt [startAt]]]");
  const entries = lbp2Inputs({ activeUntil: Number(until), activeFrom: from === undefined ? undefined : Number(from),
    resumeAt: Number(resume ?? 0), startAt: start === undefined ? undefined : Number(start) });
  const body = entries.map(entry => "    " + JSON.stringify(entry)).join(",\n");
  await writeFile(out, `{\n  "schema": 1,\n  "target": "LittleBigPlanet 2 - Special Edition",\n  "entries": [\n${body}\n  ]\n}\n`);
}

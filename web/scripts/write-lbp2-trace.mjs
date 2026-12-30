import { writeFile } from "node:fs/promises";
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, until, from, resume, start] = process.argv.slice(2);
  if (!out || !until) throw new Error("Usage: node web/scripts/write-lbp2-trace.mjs output.json activeUntil [activeFrom [resumeAt [startAt]]]");
  const entries = lbp2Inputs({ activeUntil: Number(until), activeFrom: from === undefined ? undefined : Number(from),
    resumeAt: Number(resume ?? 0), startAt: start === undefined ? undefined : Number(start) });
  const body = entries.map(entry => "    " + JSON.stringify(entry)).join(",\n");
  await writeFile(out, `{\n  "schema": 1,\n  "target": "LittleBigPlanet 2 - Special Edition",\n  "entries": [\n${body}\n  ]\n}\n`);
}

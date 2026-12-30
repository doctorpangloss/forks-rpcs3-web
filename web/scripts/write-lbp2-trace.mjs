import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Shared by native, Dawn, Chrome and iPad replays. Frames are guest flip IDs.
export function lbp2Inputs({ activeUntil = 0, activeFrom = 3400, menuRetryUntil = 3340 } = {}) {
  if (!Number.isSafeInteger(activeUntil) || activeUntil < 0 ||
      !Number.isSafeInteger(activeFrom) || activeFrom <= 3340 ||
      !Number.isSafeInteger(menuRetryUntil) || menuRetryUntil < 3340) {
    throw new Error("Invalid gameplay trace limits");
  }
  const entries = [];
  const cross = 0x40;
  const start = 0x08;
  const padAt = (frame, digital1 = 0, digital2 = 0, leftX = 128) =>
    ({ frame, digital1, digital2, leftX, leftY: 128, rightX: 128, rightY: 128 });
  for (let frame = 20; frame < 3000; frame += 90) {
    entries.push(padAt(frame, 0, cross), padAt(frame + 8));
  }
  entries.push(padAt(3300, start), padAt(3340));
  for (let frame = 3380; frame + 48 <= menuRetryUntil; frame += 90) {
    entries.push(padAt(frame + 40, 0, cross), padAt(frame + 48));
  }
  for (let frame = activeFrom; frame + 90 <= activeUntil; frame += 120) {
    entries.push(padAt(frame, 0, 0, 255), padAt(frame + 30, 0, cross, 255),
      padAt(frame + 38, 0, 0, 255), padAt(frame + 60, 0, 0, 0), padAt(frame + 90));
  }
  return entries.sort((a, b) => a.frame - b.frame);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, until, from] = process.argv.slice(2);
  if (!out || !until) throw new Error("Usage: node web/scripts/write-lbp2-trace.mjs output.json activeUntil [activeFrom]");
  const entries = lbp2Inputs({ activeUntil: Number(until), activeFrom: from === undefined ? undefined : Number(from) });
  await writeFile(out, JSON.stringify({ schema: 1, target: "LittleBigPlanet 2 - Special Edition", entries }) + "\n");
}

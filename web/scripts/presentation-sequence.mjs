import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// Keep pixel data out of the report and avoid buffering an entire run in
// Chrome. Require a complete sequence of renderer IDs, including the last
// multiple of 'every' when the stop frame isn't a sample.
export async function presentationSequence({ directory, from, every, frames }) {
  if (![from, every, frames].every(n => Number.isSafeInteger(n) && n > 0) ||
      Math.ceil(from / every) * every > frames) {
    throw new Error("Expected a nonempty capture interval with positive integer frame numbers and stride");
  }
  await mkdir(directory, { recursive: true });
  let next = Math.ceil(from / every) * every;
  const first = next;
  const prefix = "data:image/jpeg;base64,";
  return {
    async receive(frame, url) {
      if (frame !== next || frame > frames) throw new Error(`Expected presentation ${next}, received ${frame}`);
      if (typeof url !== "string" || !url.startsWith(prefix)) throw new Error("Expected JPEG presentation");
      const pixels = Buffer.from(url.slice(prefix.length), "base64");
      if (pixels.length < 4 || pixels.readUInt16BE(0) !== 0xffd8 || pixels.readUInt16BE(pixels.length - 2) !== 0xffd9) {
        throw new Error(`Invalid JPEG at presentation ${frame}`);
      }
      await writeFile(path.join(directory, String(frame).padStart(6, "0") + ".jpg"), pixels, { flag: "wx" });
      next += every;
    },
    finish() {
      if (next <= frames) throw new Error(`Missing presentation ${next}`);
      return { first, last: next - every, every, count: (next - first) / every };
    },
  };
}

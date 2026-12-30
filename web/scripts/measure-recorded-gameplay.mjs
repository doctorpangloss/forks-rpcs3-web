// Measure the images present in a VFR screen recording, independently of RPCS3.
// Select an in-game region that excludes the HUD, browser chrome and touch controls.
// node web/scripts/measure-recorded-gameplay.mjs movie.mp4 --crop w:h:x:y --from 2 --to 30 [--threshold 0.5] [--csv motion.csv]
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// A changing water shader can make every image different while the scene
// stays still. Also estimate horizontal translation by matching the scenery.
// This is useful during a sideways pan, not a general measure of simulation.
export function compareImages(a, b, width, height) {
  let total = 0;
  for (let i = 0; i < b.length; i++) total += Math.abs(b[i] - a[i]);
  const radius = Math.min(20, Math.floor(width / 6));
  const cost = dx => {
    let sum = 0;
    for (let y = 0; y < height; y += 3) {
      const row = y * width;
      for (let i = row + radius; i < row + width - radius; i += 4) sum += Math.abs(a[i] - b[i + dx]);
    }
    return sum;
  };
  const baseline = cost(0);
  let best = baseline, shift = 0;
  for (let dx = -radius; dx <= radius && best > 0; dx++) {
    const score = cost(dx);
    if (score < best) { best = score; shift = dx; }
  }
  return { difference: total / b.length, shift, improvement: baseline ? 1 - best / baseline : 0 };
}

const round = n => Number(n.toFixed(3));
export function measureWindow(samples, from, to, threshold) {
  if (!(to > from && from >= 0 && threshold > 0) || !Number.isFinite(threshold)) throw new Error("Invalid window or threshold");
  if (!samples.length || samples[0].time > from || samples.at(-1).time < to) throw new Error("Recording does not cover window");
  const gaps = {}, steps = {};
  let count = 0, changes = 0, last = from, longest = 0, moving = 0;
  let repeatMax = 0, changeMin = Infinity;
  for (const [i, { time, difference, shift, improvement }] of samples.entries()) {
    if (i && time <= samples[i - 1].time) throw new Error("Non-increasing screen recording timestamps");
    if (time < from || time >= to || !i) continue;
    count++;
    if (difference < threshold) {
      repeatMax = Math.max(repeatMax, difference);
      continue;
    }
    const gap = 1000 * (time - last);
    longest = Math.max(longest, gap);
    if (changes) gaps[round(gap)] = (gaps[round(gap)] ?? 0) + 1;
    last = time;
    changes++;
    changeMin = Math.min(changeMin, difference);
    if (shift && improvement >= 0.25) {
      moving++;
      steps[shift] = (steps[shift] ?? 0) + 1;
    }
  }
  return {
    from, to, threshold, encodedSamples: count, imageChanges: changes, changesPerSecond: round(changes / (to - from)),
    largestRepeatDifference: count > changes ? round(repeatMax) : null,
    smallestChangeDifference: changes ? round(changeMin) : null,
    longestHoldMs: round(Math.max(longest, 1000 * (to - last))), gapsMs: gaps,
    horizontalSteps: moving, shiftHistogram: steps,
  };
}

async function decode(input, crop) {
  const [w, h] = crop.split(":").map(Number);
  const width = Math.ceil(w / 4), height = Math.ceil(h / 4);
  // Grayscale at quarter resolution suppresses HEVC noise. Pass through
  // timestamps, including repeated pictures. Never convert to constant FPS.
  const proc = spawn("ffmpeg", [
    "-nostdin", "-hide_banner", "-nostats", "-threads", "4", "-filter_threads", "2", "-i", input, "-map", "0:v:0",
    "-vf", `crop=${crop},scale=${width}:${height}:flags=area,format=gray,showinfo=checksum=0`,
    "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(proc, "close");
  const times = [], scores = [], errors = [];
  let timeBase;
  const lines = createInterface({ input: proc.stderr });
  lines.on("line", line => {
    const base = line.match(/config in time_base: (\d+)\/(\d+)/);
    if (base) timeBase = Number(base[1]) / Number(base[2]);
    const pts = line.match(/\bn:\s*\d+ pts:\s*(-?\d+)/);
    if (pts) times.push(Number(pts[1]) * timeBase);
    if (!line.includes("showinfo")) {
      errors.push(line.slice(0, 200));
      if (errors.length > 4) errors.shift();
    }
  });
  const frameSize = width * height;
  let prev, frame = Buffer.alloc(frameSize), offset = 0;
  for await (const bytes of proc.stdout) {
    for (let pos = 0; pos < bytes.length;) {
      const n = bytes.copy(frame, offset, pos, pos + Math.min(bytes.length - pos, frameSize - offset));
      pos += n;
      offset += n;
      if (offset < frameSize) continue;
      scores.push(prev ? compareImages(prev, frame, width, height) : { difference: 0, shift: 0, improvement: 0 });
      [prev, frame] = [frame, prev ?? Buffer.alloc(frameSize)];
      offset = 0;
    }
  }
  const [code] = await closed;
  if (code !== 0 || offset || times.length !== scores.length || !times.every(Number.isFinite)) {
    throw new Error(`Failed to pair decoded frames and timestamps (${scores.length}/${times.length}): ${errors.join(" ")}`);
  }
  return scores.map((score, i) => ({ time: times[i] - times[0], ...score }));
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: Object.fromEntries(["from", "to", "crop", "threshold", "csv"].map(k => [k, { type: "string" }])),
  });
  if (positionals.length !== 1 || !/^[1-9]\d*:[1-9]\d*:\d+:\d+$/.test(values.crop) || !values.to) {
    throw new Error("Expected video --crop width:height:x:y --to seconds [--from seconds] [--threshold n] [--csv path]");
  }
  const samples = await decode(positionals[0], values.crop);
  const from = Number(values.from ?? 0), to = Number(values.to);
  const summary = measureWindow(samples, from, to, Number(values.threshold ?? 0.5));
  if (values.csv) {
    const lines = samples.map(s => [s.time.toFixed(6), s.difference.toFixed(5), s.shift, s.improvement.toFixed(4)].join(","));
    await writeFile(values.csv, ["seconds,meanAbsLumaChange,shiftQuarterPixels,matchImprovement", ...lines, ""].join("\n"));
  }
  console.log(JSON.stringify({ crop: values.crop, ...summary }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}

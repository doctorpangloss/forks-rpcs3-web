// node web/scripts/compare-pad-gaps.mjs physical.json[,repeat.json] direct.json report.html [circle] [cross]
// Use disjoint windows from run-ipad-cdp-benchmark --inspect --padTimingOut.
import { readFile, writeFile } from "node:fs/promises";

const [physical, direct, output, button = "circle", other] = process.argv.slice(2);
const controls = ["circle", "cross", "triangle", "square"];
if (!output || !controls.includes(button) || (other !== undefined && (!controls.includes(other) || other === button))) {
  throw new Error("Expected controller.json[,repeat.json] direct.json output.html [button] [other controller button]");
}
const reports = [];
const longest = rows => rows.filter(([delta]) => delta >= 0 && delta <= 15)
  .reduce((best, row) => !best || row[1] > best[1] ? row : best, null);
const groups = [[`Controller · ${button}`, physical, button]];
if (other) groups.push([`Controller · ${other}`, physical, other]);
groups.push([`Direct input · ${button}`, direct, button]);
for (const [name, paths, control] of groups) {
  const samples = [];
  for (const path of paths.split(",")) {
    const report = JSON.parse(await readFile(path, "utf8"));
    if (report.observationDrops || report.totalPresses !== report.presses.length) throw new Error("Use a shorter window with no missing observations");
    for (const press of report.presses) {
      if (press.button !== control || press.frame + 15 > report.last) continue;
      const page = longest(press.surface), game = longest(press.guest);
      if (!page || !game) throw new Error("Missing timestamps at flip " + press.frame);
      const gap = press.pageGap;
      if (gap && (gap.ms !== page[1] || gap.flipId !== press.frame + page[0] ||
          !gap.completions.every(t => Number.isFinite(t) && t >= 0 && t <= gap.ms))) {
        throw new Error("GPU timestamps do not match the page interval");
      }
      samples.push({ flip: press.frame, page: page[1], advance: page[2], game: game[1], gap });
    }
  }
  if (!samples.length) throw new Error("No complete input windows for " + name);
  const sorted = samples.map(s => s.page).sort((a, b) => a - b);
  const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  console.log(JSON.stringify({ name, button: control, presses: samples.length, median, min: sorted[0], max: sorted.at(-1) }));
  reports.push({ name, median, samples });
}
const scale = Math.ceil(Math.max(...reports.flatMap(r => r.samples.flatMap(s => [s.page, s.game]))) / 100) * 100;
const worst = reports[0].samples.reduce((a, b) => a.page > b.page ? a : b);
function aligned(gap) {
  if (!gap) return "";
  const count = gap.completions.length;
  return `<div class="timeline"><strong>${count} WebGPU completion${count === 1 ? "" : "s"} in the same ${gap.ms.toFixed(2)} ms page interval</strong>
<div class="ticks">${gap.completions.map(t => `<i style="left:${100 * t / gap.ms}%" title="${t.toFixed(2)} ms"></i>`).join("")}</div>
<div class="ends"><span>0 ms</span><span>${gap.ms.toFixed(2)} ms</span></div></div>`;
}
const markup = reports.map(({ name, median, samples }) => `
<section><h2>${name}<span>${median.toFixed(1)} ms median</span></h2>
<div class="labels"><span>Start flip</span><span>Longest interval</span><span>Page</span><span>Game</span></div>
${samples.map(({ flip, page, game, advance, gap }) => `
<details><summary><span>${flip}</span><span class="bar">
<i style="width:${100 * page / scale}%"></i><b style="width:${100 * game / scale}%"></b></span>
<strong>${page.toFixed(1)}</strong><span>${game.toFixed(1)}</span></summary>
<p>The game advanced by ${advance} flip${advance === 1 ? "" : "s"} between the two page observations ${page.toFixed(2)} ms apart.
The longest gap in the game’s own reports was ${game.toFixed(2)} ms.</p>${aligned(gap)}</details>`).join("")}</section>`).join("");
await writeFile(output, `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Safari controller timing</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f7f6f0;color:#19282f;font:15px/1.5 system-ui}
main{max-width:820px;padding:clamp(16px,5vw,52px);margin:auto}
h1{font-size:clamp(24px,4vw,36px);line-height:1.12;margin-top:8px;letter-spacing:-.035em}
.kicker{font-weight:650;letter-spacing:.08em;font-size:12px;text-transform:uppercase;color:#316663}
h2{display:flex;justify-content:space-between;align-items:center;font-size:18px;margin:26px 0 6px}
h2 span{font-size:14px}p{max-width:75ch}strong,.labels span:nth-child(3){color:#a6351f}
summary,.labels{display:grid;grid-template-columns:60px 1fr 52px 52px;align-items:center;cursor:pointer;gap:6px;
font-variant-numeric:tabular-nums;font-size:14px;text-align:right;min-height:29px;border-top:1px solid #d9ddd7}
summary::-webkit-details-marker{display:none}summary:hover,details[open]{background:#ecefe9}
.labels{border:0;font-weight:600;font-size:12px;cursor:auto}.labels span:nth-child(2){text-align:left}
summary span:first-child,.labels span:first-child{text-align:left}details p{margin:0;padding:8px 12px 13px;font-size:14px}
.bar{border-left:1px solid #afbbb5;background:repeating-linear-gradient(to right,transparent 0,transparent calc(${10000 / scale}% - 1px),#d9ddd7 calc(${10000 / scale}% - 1px),#d9ddd7 ${10000 / scale}%)}
i,b{display:block;height:6px}i{background:#d15536;margin-bottom:2px}b{background:#176962}
summary span:last-child,.labels span:last-child{color:#176962}footer{margin-top:24px;font-size:13px;color:#425658}
.timeline{padding:12px;background:#e6efed;color:#244544;border-radius:8px;font-size:14px}
.timeline strong{color:#244544}.ticks{position:relative;height:26px;margin:10px 0 4px;border-inline:2px solid #d15536}
.ticks i{position:absolute;background:#155a76;height:100%;width:2px}
.ends{display:flex;justify-content:space-between;font:12px system-ui;font-variant-numeric:tabular-nums}
</style><main>
<div class="kicker">iPad Safari · milliseconds</div>
<h1>How long did the page go without an update?</h1>
<p>Each row shows one press. ${button === "circle" && other === "cross" ? "On a standard Xbox pad, B maps to Circle and A maps to Cross. " : ""}The red bar measures the longest gap between Safari animation callbacks
that saw a new submission. The green bar measures the longest gap in guest flip reports.
Each grid line marks 100 ms. Tap a row to see how many flips elapsed.</p>
${worst.gap ? `<p>The longest controller gap ended at flip ${worst.gap.flipId}. Blue ticks show when the render worker received WebGPU queue completion callbacks between those two page updates.</p>${aligned(worst.gap)}` : ""}
${markup}
<footer>Intervals are selected by their end flip, from the recorded input through 15 flips later. Some started before the input reached the worker. Adjacent presses can share a gap.
The two longest intervals may occur at different times. Page and GPU callbacks cannot prove which frames reached the physical screen or what caused a gap.</footer></main></html>`);

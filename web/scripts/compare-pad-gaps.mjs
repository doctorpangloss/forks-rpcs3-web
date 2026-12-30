// node web/scripts/compare-pad-gaps.mjs physical.json[,repeat.json] direct.json report.html [circle]
// Use disjoint windows from run-ipad-cdp-benchmark --inspect --padTimingOut.
import { readFile, writeFile } from "node:fs/promises";

const [physical, direct, output, button = "circle"] = process.argv.slice(2);
if (!output || !["circle", "cross", "triangle", "square"].includes(button)) {
  throw new Error("Expected controller.json[,repeat.json] direct.json output.html [circle|cross|triangle|square]");
}
const reports = [];
const longest = rows => rows.filter(([delta]) => delta >= 0 && delta <= 15)
  .reduce((best, row) => !best || row[1] > best[1] ? row : best, null);
for (const [name, paths] of [["Controller", physical], ["Direct input", direct]]) {
  const samples = [];
  for (const path of paths.split(",")) {
    const report = JSON.parse(await readFile(path, "utf8"));
    if (report.observationDrops || report.totalPresses !== report.presses.length) throw new Error("Use a shorter window with no missing observations");
    for (const press of report.presses) {
      if (press.button !== button || press.frame + 15 > report.last) continue;
      const page = longest(press.surface), game = longest(press.guest);
      if (!page || !game) throw new Error("Missing timestamps at flip " + press.frame);
      samples.push({ flip: press.frame, page: page[1], advance: page[2], game: game[1] });
    }
  }
  if (!samples.length) throw new Error("No complete input windows for " + name);
  const sorted = samples.map(s => s.page).sort((a, b) => a - b);
  const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  console.log(JSON.stringify({ name, button, presses: samples.length, median, min: sorted[0], max: sorted.at(-1) }));
  reports.push({ name, median, samples });
}
const scale = Math.ceil(Math.max(...reports.flatMap(r => r.samples.flatMap(s => [s.page, s.game]))) / 100) * 100;
const markup = reports.map(({ name, median, samples }) => `
<section><h2>${name}<span>${median.toFixed(1)} ms median</span></h2>
<div class="labels"><span>Start flip</span><span>Longest interval</span><span>Page</span><span>Game</span></div>
${samples.map(({ flip, page, game, advance }) => `
<details><summary><span>${flip}</span><span class="bar">
<i style="width:${100 * page / scale}%"></i><b style="width:${100 * game / scale}%"></b></span>
<strong>${page.toFixed(1)}</strong><span>${game.toFixed(1)}</span></summary>
<p>The game advanced by ${advance} flip${advance === 1 ? "" : "s"} between the two page observations ${page.toFixed(2)} ms apart.
The longest gap in the game’s own reports was ${game.toFixed(2)} ms.</p></details>`).join("")}</section>`).join("");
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
</style><main>
<div class="kicker">iPad Safari · ${button} · milliseconds</div>
<h1>How long did the page go without an update?</h1>
<p>Each row shows one press. The red bar measures the longest gap between Safari animation callbacks
that saw a new submission. The green bar measures the longest gap in guest flip reports.
Each grid line marks 100 ms. Tap a row to see how many flips elapsed.</p>
${markup}
<footer>Each window starts at the flip when the worker recorded the input and ends 15 flips later. Adjacent presses can share a gap.
The two longest intervals may occur at different times. Page callbacks cannot measure physical screen refresh or identify the cause of a gap.</footer></main></html>`);

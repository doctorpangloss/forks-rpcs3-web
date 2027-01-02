// The HTML export contains no dependencies and can be opened offline.
export function pipelineHtml({ frames, events, links, summary }) {
  // Selection-to-entry is a dependency interval. Painting it as worker
  // activity would cover the jobs and waits that actually ran in between.
  const rows = events.filter(e => e.name !== "SPURS selection to job").map(e => {
    const row = [e.name, e.thread, e.begin, e.end, e.key, e.value, e.site, e.symbol, e.slot];
    if (e.runnableAt != null) row.push(e.runnableAt);
    return row;
  });
  const producers = summary.fifoNotifications.map(p => p.thread);
  const flows = links.map(({ wait, signal, batch, job, selection }) =>
    [wait.begin, wait.end, wait.key, signal.thread, signal.begin, batch[0]?.begin, job?.begin, job?.key,
      selection?.begin, selection?.value]);
  const json = JSON.stringify({ frames, rows, flows, producers, stats: summary.frameMs.interval, dropped: summary.dropped,
    notifications: summary.readyNotifies,
    ranks: [summary.jobsInFifo, summary.jobsInWait], mean: Object.fromEntries(Object.entries(summary.frameMs).map(([key, s]) => [key, s?.mean])) })
    .replaceAll("<", "\\u003c");
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>RPCS3 · Frame timeline</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#111820;color:#dae5ee;font:14px/1.45 system-ui,sans-serif}
main{max-width:2000px;margin:auto;padding:18px}header,nav{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header{justify-content:space-between}h1{font-size:20px;font-weight:600;margin:0}strong,#stats{color:#72e1c7}
button,select{border:1px solid #445466;border-radius:5px;background:#253343;color:#f0f6fc;padding:6px 10px;cursor:pointer}
button:hover{background:#3c546c}canvas{display:block;width:100%;margin:12px 0;touch-action:pan-y}
#strip{height:90px;cursor:pointer}#panel{background:#172331;border-radius:6px;max-height:68vh;overflow:auto}
details{margin:12px 0;padding:10px 14px;background:#192735;border-radius:6px;overflow:auto}
summary{cursor:pointer;color:#c8d9e9}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{text-align:right;padding:5px 10px;border-bottom:1px solid #33465a;white-space:nowrap}
th:first-child,td:first-child{text-align:left}button[aria-pressed="true"]{border-color:#72e1c7;color:#72e1c7}
#info{font:13px ui-monospace,monospace;min-height:2.8em;padding:8px 0}#sample{margin:12px 0}
#fifoCost{color:#f1cc90;font-variant-numeric:tabular-nums;white-space:pre-line;margin-bottom:6px}
small{color:#9db1c5}label{white-space:nowrap}#tip{position:fixed;pointer-events:none;max-width:min(480px,95vw);background:#08121e;
border:1px solid #617186;padding:10px 12px;border-radius:5px;font:12px/1.6 ui-monospace,monospace;white-space:pre-wrap}
</style><main>
<header><h1>RPCS3 · Frame timeline</h1><span id="stats"></span></header>
<canvas id="strip" aria-label="Frame intervals, click a bar to select a frame"></canvas>
<nav><button id="prev" aria-label="Previous frame">←</button><select id="frame" aria-label="Frame"></select>
<button id="next" aria-label="Next frame">→</button><button id="worst">Slowest</button>
<button id="minus" aria-label="Zoom out">−</button><button id="plus" aria-label="Zoom in">+</button><button id="fit">Fit frame</button>
<label><input type="checkbox" id="arrows" checked>Signal links</label>
<label><input type="checkbox" id="ppu" checked>PPU</label>
<label><input type="checkbox" id="parks" checked>Show parks</label>
<label id="focusLabel"><input type="checkbox" id="focus" checked>Only FIFO producers on PPU</label></nav>
<details><summary id="mean"></summary>
<p>SPU jobs ranked by overlap with RSX waits. Click a job to highlight it and jump to its longest call. Click it again to clear.</p>
<table><thead><tr><th>Image key</th><th>Calls</th><th>p95 per call</th><th>FIFO overlap / frame</th><th>Semaphore overlap / frame</th></tr></thead>
<tbody id="jobs"></tbody></table>
<small>Each ranking shows its leading jobs. A dash means the job was outside that list. Concurrent work may overlap a wait without causing it.</small></details>
<details id="notifyPanel" hidden><summary>SPURS ready counts and worker wakes</summary>
<table><thead><tr><th>PPU</th><th>SPURS</th><th>Workload</th><th>Notify calls</th><th>Woke none</th><th>Workers woken</th>
<th>ms/frame</th><th>Before signal job (ms/frame)</th></tr></thead><tbody id="notifications"></tbody></table>
<small>Each Wasm notify reports how many workers it woke. A worker can wake repeatedly.
The last column counts time overlapping a renderer wait before the signaling job starts.</small></details>
<div id="sample"></div>
<div id="producer"></div>
<div id="fifoCost" title="Only the notifying PPU during FIFO idle time before notification. Slice time excludes recorded waits and HLE. Unknown includes missing or truncated scopes."></div>
<small><span style="color:#e8bb70">■ FIFO idle</span>　<span style="color:#ff8f8d">■ Semaphore wait</span>　<span style="color:#bb9df0">■ MLAA</span>　<span style="color:#8fa4ba">■ Worker wait</span>　<span style="color:#ffebaa">■ Signal</span>　Frame budget 33.33 ms</small>
<div id="panel"><canvas id="time" aria-label="Parallel worker spans"></canvas></div>
<div id="info"></div><small>Pick a frame above. Drag horizontally to pan and use the wheel to zoom. Hover or tap a span for its identity.
Vertical guides mark RSX flips. Times are elapsed milliseconds. Queue spans end at the WebGPU callback and include callback delay.
The browser lane shows animation callbacks that observed a new presentation. Overlapping lanes do not add up to frame time.</small>
<div id="tip" hidden></div></main><script>(${viewer.toString()})(${json})</script></html>`;
}

function viewer({ frames, rows, flows, producers, stats, dropped, ranks, mean, notifications = [] }) {
  const el = id => document.getElementById(id);
  const ms = v => (v / 1000).toFixed(2);
  const hex = n => "0x" + n.toString(16);
  const strip = el("strip"), time = el("time"), tip = el("tip");
  const colors = { fifoEmpty: "#e8bb70", fifoSpin: "#dbaa63", fifoNop: "#d69a67", semaphore: "#ff8f8d",
    present: "#7caceb", submit: "#78d2eb", "SPU command": "#d4b4ff", "SPU signal": "#ffebaa",
    "RSX notify": "#e5bffd", "WebGPU queue": "#8da5f3", "rAF observation": "#eef6ff",
    "SPU event wait": "#647a91", "PPU queue wait": "#647a91", "PPU SPURS flag": "#70869c",
    "PPU ready count": "#68e4cb", "PPU ready notify": "#43bad5",
    "LV2 wake": "#ffebaa", "LV2 runnable": "#ffebaa", "PPU usleep": "#ccabed",
    "PPU park": "#758496", "PPU HLE": "#66cfb6", "PPU slice": "#537898", "PPU flip": "#faf0b8" };
  const start = frames[0].begin, end = frames.at(-1).end;
  const peak = frames.reduce((a, b) => a.interval >= b.interval ? a : b);
  const left = 122, height = 25;
  let index, center, span, hit, drag, highlight;
  const primary = producers.map(id => "PPU " + id);
  el("focusLabel").hidden = !primary.length;
  const lane = ([name, id, , , key, , , , slot]) => {
    if (name === "LV2 runnable") return "PPU " + hex(key);
    if (name === "WebGPU queue") return "GPU callback " + (slot + 1);
    if (name === "rAF observation") return "Browser";
    if (name === "RSX notify" || name.startsWith("submit") && name !== "submit") return "RSX detail";
    if (!id) return "RSX";
    return (name.startsWith("PPU") || (id >>> 24) === 1 ? "PPU " : "SPU ") + hex(id);
  };
  const tracks = new Map();
  for (const row of rows) {
    const id = lane(row);
    if (!tracks.has(id)) tracks.set(id, []);
    tracks.get(id).push(row);
  }
  function canvas(c, h) {
    const w = Math.max(200, c.clientWidth), dpr = Math.min(2, devicePixelRatio || 1);
    c.style.height = h + "px";
    c.width = Math.ceil(w * dpr);
    c.height = Math.ceil(h * dpr);
    const ctx = c.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.font = "11px ui-monospace, monospace";
    return [ctx, w];
  }
  function draw() {
    const current = frames[index];
    const [s, sw] = canvas(strip, 90);
    const bar = sw / frames.length;
    const scale = 68 / Math.max(33333, peak.interval);
    frames.forEach((f, i) => {
      s.fillStyle = i === index ? "#fff" : f.interval > 33334 ? "#ef9c80" : "#65d7be";
      s.fillRect(i * bar, 86, Math.max(1, bar - 1), -Math.max(1, f.interval * scale));
    });
    s.fillStyle = "#b5ccdf";
    s.fillText("Frame time · max " + ms(peak.interval) + " ms", 0, 11);
    s.fillStyle = "#ccdeef99";
    s.fillRect(0, 86 - 33333 * scale, sw, 1);
    const lo = center - span / 2, hi = center + span / 2;
    const usable = row => row[2] <= hi && row[3] >= lo && (row[0] !== "PPU park" || el("parks").checked);
    const fixed = ["RSX", "RSX detail", ...primary, ...[...tracks.keys()].filter(k => k.startsWith("GPU callback ")), "Browser"];
    const focus = primary.length && el("focus").checked;
    const lanes = [...fixed, ...[...tracks.keys()].filter(k => !fixed.includes(k)).sort().reverse()]
      .filter(k => !k.startsWith("PPU") || (el("ppu").checked && (!focus || primary.includes(k))))
      .filter(k => tracks.get(k)?.some(usable));
    el("producer").textContent = !el("ppu").checked ? "" : primary.map(name => {
      let blocked = 0, runnable = 0, unknown = 0, sleep = 0;
      const overlap = (a, b) => Math.max(0, Math.min(current.end, b) - Math.max(current.begin, a));
      for (const [label, , a, b, , , , , , ready] of tracks.get(name) ?? []) {
        if (label === "PPU usleep") sleep += overlap(a, b);
        if (label !== "PPU park") continue;
        if (ready == null) unknown += overlap(a, b);
        else {
          blocked += overlap(a, ready);
          runnable += overlap(ready, b);
        }
      }
      return name + "   ·   Sleep " + ms(sleep) + " ms   ·   Before LV2 wake " + ms(blocked) +
        " ms   ·   Runnable to resume " + ms(runnable) + " ms   ·   Other parks " + ms(unknown) + " ms";
    }).join("   /   ");
    el("fifoCost").textContent = !el("ppu").checked ? "" : Object.entries(current.fifoPublishers ?? {})
      .filter(([, cost]) => cost.interval)
      .map(([thread, cost]) => "FIFO before PPU " + thread + " notified RSX   ·   " + ms(cost.interval) +
        " ms   |   Sleep " + ms(cost.timer) + "   ·   Park " + ms(cost.park) + "   ·   Queue " + ms(cost.queueWait) +
        "   ·   HLE " + ms(cost.hle) + "   ·   Other PPU slice " + ms(cost.slice) +
        "   ·   Unknown " + ms(cost.unclassified) + " ms").join("\n");
    const [c, w] = canvas(time, height * (lanes.length + 1) + 8);
    const x = t => left + (t - lo) / span * (w - left);
    hit = [];
    lanes.forEach((name, i) => {
      const y = (i + 1) * height;
      c.fillStyle = i % 2 ? "#1b2a3a" : "#213344";
      c.fillRect(0, y, w, height);
      c.fillStyle = "#cfdef0";
      c.fillText(name, 8, y + 16);
      for (const row of tracks.get(name)) {
        if (!usable(row)) continue;
        const [label, , begin, finish, key] = row;
        const x1 = Math.max(left, x(begin)), x2 = Math.min(w, x(finish));
        const width = Math.max(2, x2 - x1);
        const inner = label === "PPU HLE" || label.startsWith("MLAA");
        const top = y + (inner ? 7 : 2), h = height - (inner ? 10 : 4);
        c.fillStyle = colors[label] || (label.startsWith("MLAA") ? "#bb9df0" :
          label === "SPU job" ? "hsl(" + (key % 110 + 135) + ",52%,66%)" : "#79b8df");
        c.fillRect(x1, top, width, h);
        if (row[9] != null && x(row[9]) < x2) {
          c.fillStyle = "#f5b57b";
          const split = Math.max(x1, x(row[9]));
          c.fillRect(split, top, x2 - split, h);
        }
        if (highlight && (label === "SPU job" || label === "SPU entry")) {
          if (hex(key) === highlight) {
            c.strokeStyle = "#fff2ad";
            c.lineWidth = 2;
            c.strokeRect(x1, top, width, h);
          } else {
            c.fillStyle = "#101b29aa";
            c.fillRect(x1, top, width, h);
          }
        }
        hit.push({ x1, x2: x1 + width, top, h, row });
        if (width > 32) {
          c.fillStyle = label.includes("wait") || label === "PPU slice" ? "#ffffff" : "#091321";
          const text = (row[7] || label) + (key ? " " + hex(key) : "") + "  " + ms(finish - begin);
          c.fillText(text.slice(0, Math.floor((width - 6) / 7)), x1 + 4, top + h / 2 + 4);
        }
      }
    });
    for (const f of frames) {
      if (f.end < lo || f.begin > hi) continue;
      c.fillStyle = f === current ? "#ffffff" : "#9fb4c8";
      if (x(f.end) - x(f.begin) > 68) c.fillText("#" + f.flip + "  " + ms(f.interval) + " ms", Math.max(left, x(f.begin)) + 4, 15);
      if (x(f.begin) >= left) c.fillRect(x(f.begin), 19, 1, height * lanes.length + 6);
    }
    if (el("arrows").checked) for (const [, release, , worker, signal] of flows) {
      if (signal < lo || signal > hi) continue;
      const i = lanes.indexOf("SPU " + hex(worker)), j = lanes.indexOf("RSX");
      if (i < 0 || j < 0) continue;
      c.strokeStyle = "#ffdfa4";
      c.lineWidth = 1.5;
      c.beginPath(); c.moveTo(x(signal), (i + 1.5) * height); c.lineTo(x(release), (j + 1.5) * height);
      c.lineTo(x(release) - 4, (j + 1.5) * height + 6); c.moveTo(x(release), (j + 1.5) * height);
      c.lineTo(x(release) + 4, (j + 1.5) * height + 6); c.stroke();
    }
    el("sample").textContent = "Frame " + current.flip + "   ·   " + ms(current.interval) + " ms    |    FIFO " +
      ms(current.fifo) + "    ·    Semaphores " + ms(current.semaphore) + "    ·    Present " + ms(current.present) +
      "    ·    MLAA during waits " + ms(current.mlaaInWait) + "    ·    View " + ms(span) + " ms";
    el("info").textContent = flows.filter(([b, e]) => b < current.end && e > current.begin)
      .map(([b, e, addr, id, t, cmd, launch, key, selected, workload]) => {
        const stage = launch != null ? "job " + hex(key) : cmd != null ? "command" : "";
        const since = Math.max(b, launch ?? cmd ?? b);
        const detail = selected == null ? "" : "  ·  workload " + workload + (selected <= b ? " already selected" :
          " selected after " + ms(selected - b) + " ms") + "  ·  " + ms(launch - Math.max(b, selected)) + " ms from there to entry";
        return hex(addr) + "  ·  SPU " + hex(id) + (stage ? "  ·  " + ms(since - b) + " ms waiting for " + stage : "") + detail +
          "  ·  " + ms(t - since) + " ms to write  ·  " + ms(e - t) + " ms to resume RSX";
      }).join("     |     ") || "No matched release in this frame.";
    tip.hidden = true;
  }
  function select(n) {
    index = Math.max(0, Math.min(frames.length - 1, n));
    const f = frames[index];
    center = (f.begin + f.end) / 2; span = f.interval * 1.45;
    el("frame").selectedIndex = index;
    draw();
  }
  function zoom(k, fraction = .5) {
    const next = Math.max(10, Math.min(end - start + peak.interval, span * k));
    center += (span - next) * (fraction - .5);
    span = next;
    draw();
  }
  el("stats").textContent = frames.length + " frames   ·   p50 " + stats.p50 + " ms   ·   p95 " + stats.p95 +
    " ms   ·   p99 " + stats.p99 + " ms   ·   " + dropped + " dropped events";
  el("mean").textContent = "SPU jobs and frame averages   ·   FIFO idle " + mean.fifo.toFixed(2) +
    " ms   ·   Semaphore waits " + mean.semaphore.toFixed(2) + " ms   ·   Present " + mean.present.toFixed(2) + " ms";
  for (const group of notifications) {
    el("notifyPanel").hidden = false;
    const row = el("notifications").insertRow();
    for (const value of [group.thread, group.address, group.workload, group.durationMs.count,
      group.wakeCounts[0] ?? 0, group.workersWoken, group.msPerFrame, group.beforeSignalJobMsPerFrame]) {
      row.insertCell().textContent = value;
    }
  }
  const buttons = new Map();
  for (const job of ranks.flat()) {
    if (buttons.has(job.key)) continue;
    const row = el("jobs").insertRow();
    const button = document.createElement("button");
    button.textContent = job.key;
    buttons.set(job.key, button);
    row.insertCell().append(button);
    row.insertCell().textContent = job.spansMs.count;
    row.insertCell().textContent = job.spansMs.p95 + " ms";
    for (const rank of ranks) {
      const match = rank.find(r => r.key === job.key);
      row.insertCell().textContent = match ? match.overlapMsPerFrame + " ms" : "—";
    }
    button.onclick = () => {
      highlight = highlight === job.key ? undefined : job.key;
      for (const [key, item] of buttons) item.setAttribute("aria-pressed", String(key === highlight));
      if (!highlight) return draw();
      const longest = rows.filter(r => (r[0] === "SPU job" || r[0] === "SPU entry") && hex(r[4]) === highlight)
        .reduce((a, b) => a[3] - a[2] > b[3] - b[2] ? a : b);
      select(frames.findIndex(f => f.end > longest[2]));
    };
  }
  for (const f of frames) el("frame").add(new Option("#" + f.flip + "   " + ms(f.interval) + " ms"));
  el("frame").onchange = e => select(e.target.selectedIndex);
  el("prev").onclick = () => select(index - 1);
  el("next").onclick = () => select(index + 1);
  el("worst").onclick = () => select(frames.indexOf(peak));
  el("plus").onclick = () => zoom(.5);
  el("minus").onclick = () => zoom(2);
  el("fit").onclick = () => select(index);
  for (const key of ["arrows", "ppu", "parks", "focus"]) el(key).onchange = draw;
  strip.onclick = e => select(Math.floor(e.offsetX / strip.clientWidth * frames.length));
  time.onwheel = e => {
    e.preventDefault();
    zoom(e.deltaY > 0 ? 1.25 : .8, (e.offsetX - left) / (time.clientWidth - left));
  };
  time.onpointerdown = e => { time.setPointerCapture(e.pointerId); drag = [e.clientX, center]; };
  time.onpointerup = time.onpointercancel = () => { drag = null; };
  time.onpointerleave = () => { tip.hidden = true; };
  time.onpointermove = e => {
    if (drag && Math.abs(e.clientX - drag[0]) > 2) {
      center = Math.min(end, Math.max(start, drag[1] - (e.clientX - drag[0]) * span / (time.clientWidth - left)));
      draw(); return;
    }
    const item = hit.findLast(r => e.offsetX >= r.x1 && e.offsetX <= r.x2 && e.offsetY >= r.top && e.offsetY <= r.top + r.h);
    tip.hidden = !item;
    if (!item) return;
    const [name, id, begin, finish, key, value, site, symbol] = item.row;
    tip.textContent = (symbol || name) + "   " + ms(finish - begin) + " ms\n" + ms(begin - frames[index].begin) +
      " ms from frame start\nWorker " + hex(id) + "   Key " + hex(key) + "\nValue " + hex(value) + "   Site " + hex(site);
    if (name === "PPU usleep") tip.textContent += "\nRequested " + value + " µs   Effective " + site + " µs";
    if (name === "PPU ready notify") tip.textContent += "\nWorkload " + site + "   Workers woken " + value;
    if (name === "PPU import sample") tip.textContent += "\nEvery 64th provider call   Ordinal " + value;
    if (name === "PPU ready count") tip.textContent += "\nWorkload " + site + "   Ready count " + value;
    if (item.row[9] != null) tip.textContent += "\nBefore LV2 wake " + ms(item.row[9] - begin) +
      " ms   Runnable to resume " + ms(finish - item.row[9]) + " ms";
    tip.style.left = Math.max(0, Math.min(innerWidth - tip.offsetWidth - 4, e.clientX + 12)) + "px";
    tip.style.top = Math.max(0, Math.min(innerHeight - tip.offsetHeight - 4, e.clientY + 12)) + "px";
  };
  window.onresize = draw;
  select(Math.floor(frames.length / 2));
}

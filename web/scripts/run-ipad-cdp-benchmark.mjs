#!/usr/bin/env node
// Reusable M4 iPad Pro Mobile Safari CDP benchmark & 60 FPS HUD gameplay video recorder.
// Connects to ios-safari-debug-cdp.service (default http://127.0.0.1:9333).
//
// Examples:
//   node web/scripts/run-ipad-cdp-benchmark.mjs --listOpfs
//   node web/scripts/run-ipad-cdp-benchmark.mjs \
//     --boot /opfs/games/tekken6.iso \
//     --coreUrl ./core/static-tekken6-m64/rpcs3-tekken6-m64.mjs \
//     --trace traces/tekken6-3d-fight.json \
//     --duration 150 --minDpf 100 --recordSeconds 25 \
//     --recordOut test-results/workstream-evidence/ipad/ipad-tekken6-gameplay-v2.mp4 \
//     --summaryOut test-results/workstream-evidence/ipad/ipad-tekken6-v2.summary.json

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

function parseArgs(argv) {
  const opts = {
    cdpUrl: process.env.IPAD_CDP_URL || "http://127.0.0.1:9333",
    origin: process.env.RPCS3_IPAD_ORIGIN || "https://rpcs3.appmana.com",
    boot: "",
    coreUrl: "",
    prxAotIndex: "firmware-wasm-m64/index.json",
    trace: "",
    spuDecoder: "asmjit",
    spuInterpFallback: "1",
    strictAot: "1",
    duration: 150,
    minDpf: 100,
    recordDelaySec: 6,
    recordSeconds: 25,
    recordOut: "",
    summaryOut: "",
    autoDrive: "",
    listOpfs: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--listOpfs") { opts.listOpfs = true; continue; }
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const val = argv[++i];
    if (key in opts) {
      opts[key] = typeof opts[key] === "number" ? Number(val) : val;
    }
  }
  return opts;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.closed = false;
    this.onEvent = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (e) => reject(new Error(`CDP WS error: ${e.message ?? e}`)), { once: true });
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error("CDP WebSocket closed (possible Jetsam reload)"));
      this.pending.clear();
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method && this.onEvent) {
        this.onEvent(msg.method, msg.params);
      }
    });
  }

  send(method, params = {}, timeoutMs = 30_000) {
    if (this.closed) return Promise.reject(new Error("CDP WebSocket already closed"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression, awaitPromise = true, timeoutMs = 30_000) {
    if (!awaitPromise) {
      const res = await this.send("Runtime.evaluate", {
        expression: `JSON.stringify(${expression})`,
        returnByValue: true,
      }, timeoutMs);
      if (res.exceptionDetails) {
        throw new Error(`Page eval exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
      }
      const raw = res.result?.value;
      if (typeof raw !== "string") return raw;
      try { return JSON.parse(raw); } catch { return raw; }
    }
    const slot = `__rpcs3CdpAsync_${++this.id}_${Date.now()}`;
    await this.send("Runtime.evaluate", {
      expression: `(() => {
        window[${JSON.stringify(slot)}] = { done: false };
        Promise.resolve().then(() => (${expression})).then(
          (val) => { window[${JSON.stringify(slot)}] = { done: true, ok: true, json: JSON.stringify(val) }; },
          (err) => { window[${JSON.stringify(slot)}] = { done: true, ok: false, error: String(err && err.stack || err) }; }
        );
        return true;
      })()`,
      returnByValue: true,
    }, timeoutMs);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await delay(100);
      const poll = await this.send("Runtime.evaluate", {
        expression: `(() => {
          const r = window[${JSON.stringify(slot)}];
          if (!r || !r.done) return null;
          delete window[${JSON.stringify(slot)}];
          return JSON.stringify(r);
        })()`,
        returnByValue: true,
      }, 15_000);
      const raw = poll.result?.value;
      if (typeof raw === "string") {
        const parsed = JSON.parse(raw);
        if (!parsed.ok) throw new Error(`Page async eval error: ${parsed.error}`);
        return parsed.json === undefined ? undefined : JSON.parse(parsed.json);
      }
    }
    throw new Error(`Page async eval timed out after ${timeoutMs}ms`);
  }

  close() {
    try { this.ws?.close(); } catch (_) {}
  }
}

async function discoverTarget(cdpUrl) {
  const res = await fetch(`${cdpUrl}/json`);
  if (!res.ok) throw new Error(`CDP discovery ${cdpUrl}/json returned ${res.status}`);
  const targets = await res.json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error(`No inspectable Safari page found at ${cdpUrl}/json (found ${targets.length} targets)`);
  return page;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const target = await discoverTarget(opts.cdpUrl);
  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");

  if (opts.listOpfs) {
    await cdp.send("Page.navigate", { url: `${opts.origin}/storage.html?headless=1` });
    await delay(2500);
    const files = await cdp.evalJson(`(async () => {
      const root = await navigator.storage.getDirectory();
      const out = [];
      async function walk(dir, prefix) {
        for await (const [name, handle] of dir.entries()) {
          const p = prefix ? prefix + "/" + name : name;
          if (handle.kind === "directory") await walk(handle, p);
          else {
            const f = await handle.getFile();
            out.push({ path: "/opfs/" + p, bytes: f.size });
          }
        }
      }
      await walk(root, "");
      return out;
    })()`);
    console.log(JSON.stringify({ target: target.id, opfs: files }, null, 2));
    cdp.close();
    return;
  }

  if (!opts.boot || !opts.coreUrl) {
    throw new Error("Required: --boot <opfs-path> --coreUrl <relative-mjs> (or --listOpfs)");
  }

  const query = new URLSearchParams({
    boot: opts.boot,
    coreUrl: opts.coreUrl,
    prxAotIndex: opts.prxAotIndex,
    suspending: "1",
    strictAot: opts.strictAot,
    spuDecoder: opts.spuDecoder,
    spuInterpFallback: opts.spuInterpFallback,
    spuDispatchCache: "1",
    spuExecutionSlices: "1",
    benchmark: `ipad-${Date.now()}`,
  });
  if (opts.trace) {
    query.set("trace", opts.trace.startsWith("http") ? opts.trace : `${opts.origin}/${opts.trace.replace(/^\//, "")}`);
  }
  const playUrl = `${opts.origin}/play.html?${query}`;
  await cdp.evalJson(`window.__rpcs3Playable && window.__rpcs3Playable.stop ? window.__rpcs3Playable.stop() : true`, true, 8000).catch(() => null);
  await delay(1200);
  console.error(`[ipad-cdp] Navigating to ${playUrl}`);
  try {
    await cdp.send("Page.navigate", { url: playUrl });
  } catch (navErr) {
    console.error(`[ipad-cdp] Page.navigate warning (continuing): ${navErr.message}`);
    await delay(2500);
  }

  const startMs = Date.now();
  const deadlineMs = startMs + opts.duration * 1000;
  let active3dFirstSeenMs = 0;
  let recordingArmed = false;
  let recordingStartedAt = 0;
  let recordingDone = false;
  let lastStatus = null;
  let jetsamReloaded = false;
  const active3dSamples = [];
  let driveStep = 0;
  let tekkenMenuDownSent = false;
  let tekkenMenu3dPolls = 0;

  async function tapKey(code, holdMs = 140) {
    await cdp.evalJson(`(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: ${JSON.stringify(code)}, bubbles: true }));
      return true;
    })()`, false, 5000);
    await delay(holdMs);
    await cdp.evalJson(`(() => {
      window.dispatchEvent(new KeyboardEvent("keyup", { code: ${JSON.stringify(code)}, bubbles: true }));
      return true;
    })()`, false, 5000);
  }

  cdp.onEvent = (method) => {
    if (method === "Page.frameNavigated" && Date.now() - startMs > 8000) {
      jetsamReloaded = true;
    }
  };

  while (Date.now() < deadlineMs) {
    await delay(2000);
    if (cdp.closed) { jetsamReloaded = true; break; }
    let st;
    try {
      st = await cdp.evalJson(`window.__rpcs3Playable ? window.__rpcs3Playable.status() : null`, false, 15_000);
    } catch (err) {
      console.error(`[ipad-cdp] status poll error: ${err.message}`);
      if (cdp.closed) { jetsamReloaded = true; break; }
      continue;
    }
    if (!st) continue;
    lastStatus = st;
    const fm = st.frameMetrics || {};
    console.error(`[ipad-cdp] t+${((Date.now() - startMs) / 1000).toFixed(0)}s state=${st.state} frames=${st.frames} dpf=${st.dpf} fps=${fm.fps ?? st.fps} 1%low=${fm.onePercentLowFps ?? 0} p50=${fm.p50Ms ?? 0}ms p95=${fm.p95Ms ?? 0}ms max=${fm.maxMs ?? 0}ms gpuFps=${fm.gpuFps ?? 0} spuHot=${st.spuHot?.compiled ?? 0} spuInterp=${st.spuInstructions ?? 0}`);
    if (st.state === "failed") {
      const detail = await cdp.evalJson(`document.querySelector("#detail")?.textContent || ""`, false, 5000).catch(() => "");
      console.error(`[ipad-cdp] FAILED detail: ${detail}`);
      break;
    }
    if ((st.dpf ?? 0) >= opts.minDpf && (fm.fps ?? 0) > 0) {
      if (!active3dFirstSeenMs) active3dFirstSeenMs = Date.now();
      active3dSamples.push({ frames: st.frames, dpf: st.dpf, fps: fm.fps, onePercentLowFps: fm.onePercentLowFps, p50Ms: fm.p50Ms, p95Ms: fm.p95Ms, gpuFps: fm.gpuFps });
    }

    if (opts.autoDrive && st.state === "running" && st.frames >= 120) {
      try {
        if (opts.autoDrive === "tekken6") {
          if ((st.dpf ?? 0) < opts.minDpf) {
            // Navigate intro (Start) -> Title Screen (dpf >= 180, poll 1: Enter) ->
            // Main Menu (dpf >= 180, poll 2: ArrowDown ONCE to Offline Mode) ->
            // Offline Mode / Arcade Battle / Character Select (Cross).
            if ((st.dpf ?? 0) >= 180) {
              tekkenMenu3dPolls++;
              if (tekkenMenu3dPolls === 1) {
                await tapKey("Enter", 150);
              } else if (tekkenMenu3dPolls === 2 && !tekkenMenuDownSent) {
                tekkenMenuDownSent = true;
                await tapKey("ArrowDown", 180);
              } else {
                await tapKey("KeyX", 150);
              }
            } else {
              const seq = ["Enter", "KeyX", "KeyX"];
              await tapKey(seq[driveStep++ % seq.length], 150);
            }
          } else {
            // Active 3D fight: alternate forward movement and attack combos
            const fightSeq = ["ArrowRight", "KeyZ", "KeyX", "KeyV", "KeyC", "ArrowRight", "KeyZ", "KeyV"];
            await tapKey(fightSeq[driveStep++ % fightSeq.length], 180);
          }
        } else if (opts.autoDrive === "3ddot") {
          if ((st.dpf ?? 0) < opts.minDpf) {
            const seq = ["Enter", "KeyX", "KeyX", "KeyX"];
            await tapKey(seq[driveStep++ % seq.length], 150);
          } else {
            const playSeq = ["KeyW", "KeyD", "KeyZ", "KeyX", "KeyA", "KeyS", "KeyZ"];
            await tapKey(playSeq[driveStep++ % playSeq.length], 220);
          }
        } else if (opts.autoDrive === "lbp2") {
          const seq = ["Enter", "KeyX", "KeyD", "KeyX"];
          await tapKey(seq[driveStep++ % seq.length], 180);
        }
      } catch (_) {}
    }

    // Start 60 FPS HUD-composited MediaRecorder once we are inside real steady-state 3D gameplay
    const readyToRecord = active3dFirstSeenMs > 0 && (Date.now() - active3dFirstSeenMs) >= opts.recordDelaySec * 1000;
    if (opts.recordOut && !recordingArmed && readyToRecord && st.state === "running" && (st.dpf ?? 0) >= opts.minDpf) {
      recordingArmed = true;
      recordingStartedAt = Date.now();
      console.error(`[ipad-cdp] Arming 60 FPS HUD-composited MediaRecorder for ${opts.recordSeconds}s at frame ${st.frames} (dpf=${st.dpf})`);
      const started = await cdp.evalJson(`(() => {
        const src = document.querySelector("#gpu-output");
        if (!src) return { ok: false, reason: "no #gpu-output" };
        const comp = document.createElement("canvas");
        comp.width = Math.min(1280, src.width || 1280);
        comp.height = Math.min(720, src.height || 720);
        const ctx = comp.getContext("2d", { alpha: false });
        const chunks = [];
        let active = true;
        function drawLoop() {
          if (!active) return;
          ctx.drawImage(src, 0, 0, comp.width, comp.height);
          const statusText = document.querySelector("#status")?.textContent || "";
          const detailText = document.querySelector("#detail")?.textContent || "";
          ctx.fillStyle = "rgba(0, 0, 0, 0.72)";
          ctx.fillRect(0, 0, comp.width, 46);
          ctx.fillStyle = "#5ef2a5";
          ctx.font = "bold 16px -apple-system, BlinkMacSystemFont, monospace";
          ctx.fillText("M4 iPad Pro · " + statusText, 12, 20);
          ctx.fillStyle = "#d8e6ff";
          ctx.font = "13px -apple-system, BlinkMacSystemFont, monospace";
          ctx.fillText(detailText, 12, 39);
          requestAnimationFrame(drawLoop);
        }
        requestAnimationFrame(drawLoop);
        const mime = ["video/mp4;codecs=avc1.42E01E", "video/mp4", "video/webm;codecs=vp8", "video/webm"]
          .find((m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) || "";
        const stream = comp.captureStream(60);
        const rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: 6_000_000 });
        rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
        const stopped = new Promise((resolve) => {
          rec.onstop = async () => {
            active = false;
            const blob = new Blob(chunks, { type: mime || "video/mp4" });
            const buf = new Uint8Array(await blob.arrayBuffer());
            window.__rpcs3IpadVideoBytes = buf;
            resolve({ bytes: buf.byteLength, mime: blob.type });
          };
        });
        window.__rpcs3IpadRecorder = { rec, stopped, stop: () => { if (rec.state !== "inactive") rec.stop(); return stopped; } };
        rec.start(500);
        return { ok: true, mime, width: comp.width, height: comp.height };
      })()`, false);
      console.error(`[ipad-cdp] Recorder started: ${JSON.stringify(started)}`);
    }

    if (recordingArmed && !recordingDone && (Date.now() - recordingStartedAt) >= opts.recordSeconds * 1000) {
      recordingDone = true;
      console.error(`[ipad-cdp] Stopping MediaRecorder and pulling MP4 over CDP...`);
      const info = await cdp.evalJson(`window.__rpcs3IpadRecorder.stop()`, true, 60_000);
      console.error(`[ipad-cdp] Video finalized: ${JSON.stringify(info)}`);
      const total = info.bytes;
      const chunkSize = 512 * 1024;
      const buffers = [];
      for (let offset = 0; offset < total; offset += chunkSize) {
        const b64 = await cdp.evalJson(`(() => {
          const u8 = window.__rpcs3IpadVideoBytes.subarray(${offset}, ${Math.min(total, offset + chunkSize)});
          let bin = "";
          for (let i = 0; i < u8.length; i += 0x8000) {
            bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
          }
          return btoa(bin);
        })()`, false, 30_000);
        buffers.push(Buffer.from(b64, "base64"));
      }
      await mkdir(path.dirname(path.resolve(opts.recordOut)), { recursive: true });
      await writeFile(opts.recordOut, Buffer.concat(buffers));
      console.error(`[ipad-cdp] Saved ${total} bytes to ${opts.recordOut}`);
      await cdp.evalJson(`(() => { delete window.__rpcs3IpadVideoBytes; delete window.__rpcs3IpadRecorder; return true; })()`, false);
      // Allow a brief extra window or finish right after video capture
      break;
    }
  }

  let compositorActive3d = null;
  if (!cdp.closed && !jetsamReloaded) {
    try {
      compositorActive3d = await cdp.evalJson(`(() => {
        const b = window.__rpcs3Playable?.benchmark();
        if (!b) return null;
        const active = (b.compositorSamples || []).filter((s) => s.dpf >= ${opts.minDpf} && s.dt > 0);
        if (!active.length) return { samples: 0 };
        const sorted = active.map((s) => s.dt).sort((a, c) => a - c);
        const pct = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
        const meanMs = sorted.reduce((a, v) => a + v, 0) / sorted.length;
        const p99Ms = pct(0.99);
        return {
          samples: active.length,
          fps: Number((1000 / meanMs).toFixed(1)),
          onePercentLowFps: Number((1000 / p99Ms).toFixed(1)),
          meanMs: Number(meanMs.toFixed(1)),
          p50Ms: Number(pct(0.5).toFixed(1)),
          p95Ms: Number(pct(0.95).toFixed(1)),
          p99Ms: Number(p99Ms.toFixed(1)),
          maxMs: Number(sorted[sorted.length - 1].toFixed(1)),
          stalls100ms: sorted.filter((v) => v >= 100).length,
          stalls250ms: sorted.filter((v) => v >= 250).length,
          droppedPresents: active.reduce((a, s) => a + (s.dropped || 0), 0),
          dpfMean: Number((active.reduce((a, s) => a + s.dpf, 0) / active.length).toFixed(1)),
        };
      })()`, false, 30_000);
    } catch (err) {
      console.error(`[ipad-cdp] compositorActive3d eval error: ${err.message}`);
    }
  }

  const summary = {
    device: target.id,
    boot: opts.boot,
    coreUrl: opts.coreUrl,
    trace: opts.trace,
    jetsamReloaded,
    compositorActive3d,
    videoPath: recordingDone ? opts.recordOut : null,
    lastStatus: lastStatus ? {
      state: lastStatus.state,
      frames: lastStatus.frames,
      presented: lastStatus.presented,
      dpf: lastStatus.dpf,
      draws: lastStatus.draws,
      ppuInstructions: lastStatus.ppuInstructions,
      spuInstructions: lastStatus.spuInstructions,
      frameMetrics: lastStatus.frameMetrics,
      spuHot: lastStatus.spuHot,
      backend: lastStatus.backend,
    } : null,
    active3dPolls: active3dSamples.slice(-20),
  };

  if (opts.summaryOut) {
    await mkdir(path.dirname(path.resolve(opts.summaryOut)), { recursive: true });
    await writeFile(opts.summaryOut, JSON.stringify(summary, null, 2) + "\n");
  }
  console.log(JSON.stringify(summary, null, 2));
  cdp.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

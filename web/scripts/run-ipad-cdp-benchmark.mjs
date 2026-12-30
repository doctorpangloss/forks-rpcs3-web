#!/usr/bin/env node
// Mobile Safari CDP runner. The DOM canvas stays live on timing runs.
// --fromFlip 3000 --toFlip 3600 selects one contiguous RSX counter window.
// emulation.fps uses the worker's flip counter and elapsed time. cadence
// describes separate rAF observations of surface notifications. Use
// --telemetry profile separately for RSX phases. --probeSeconds 10 samples
// the current tab in place with GPU readback and never navigates.
// --recordOut is a canvas movie. For an iPadOS recording, use Screen Recording
// in Control Center and --attach --livePad for an active 3D input sequence.
// --touchProbeSeconds 8 observes one tap to calibrate USB device orientation.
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

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { emulationRate, playbackCadence, probeCanvas, sampleTouch } from "./playback-cadence.mjs";

function parseArgs(argv) {
  const opts = {
    cdpUrl: process.env.IPAD_CDP_URL || "http://127.0.0.1:9333",
    origin: process.env.RPCS3_IPAD_ORIGIN || "https://rpcs3.appmana.com",
    boot: "",
    coreUrl: "",
    prxAotIndex: "firmware-wasm-m64/index.json",
    trace: "",
    traceOut: "",
    livePad: "",
    spuDecoder: "static",
    spuInterpFallback: "0",
    strictAot: "1",
    duration: 150,
    minDpf: 100,
    recordDelaySec: 6,
    recordSeconds: 25,
    recordOut: "",
    summaryOut: "",
    autoDrive: "",
    listOpfs: false,
    inspect: false,
    attach: false,
    snapshotDir: "",
    touchProbeSeconds: 0,
    probeSeconds: 0,
    telemetry: "timing",
    captureEvery: 0,
    fromFlip: 0,
    toFlip: Infinity,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--listOpfs") { opts.listOpfs = true; continue; }
    if (a === "--inspect") { opts.inspect = true; continue; }
    if (a === "--attach") { opts.attach = true; continue; }
    if (!a.startsWith("--")) throw new Error(`Unexpected argument ${a}`);
    const key = a.slice(2);
    const val = argv[++i];
    if (!Object.hasOwn(opts, key) || val === undefined || val.startsWith("--")) throw new Error(`Invalid option ${a}`);
    opts[key] = typeof opts[key] === "number" ? Number(val) : val;
  }
  if (!Number.isSafeInteger(opts.fromFlip) || opts.fromFlip < 0 || opts.toFlip <= opts.fromFlip ||
      !(opts.toFlip === Infinity || Number.isSafeInteger(opts.toFlip))) throw new Error("Invalid flip window");
  if (!["timing", "profile"].includes(opts.telemetry)) throw new Error("Expected --telemetry timing or profile");
  if (!Number.isFinite(opts.duration) || opts.duration <= 0 || !Number.isSafeInteger(opts.captureEvery) ||
      opts.captureEvery < 0 || !Number.isFinite(opts.probeSeconds) || opts.probeSeconds < 0 || opts.probeSeconds > 120) {
    throw new Error("Invalid duration, capture interval or probe length");
  }
  if (opts.trace && opts.autoDrive) throw new Error("Scheduled replay owns the pad. Choose --trace or --autoDrive.");
  if (opts.livePad && (!opts.attach || opts.autoDrive)) throw new Error("--livePad requires --attach without --autoDrive");
  if (!Number.isFinite(opts.touchProbeSeconds) || opts.touchProbeSeconds < 0 || opts.touchProbeSeconds > 30) {
    throw new Error("Touch calibration must be between 0 and 30 seconds");
  }
  if (opts.touchProbeSeconds && opts.probeSeconds) throw new Error("Choose one probe at a time");
  if (opts.touchProbeSeconds && opts.livePad) throw new Error("Calibrate touch separately from pad replay");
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

async function listTargets(cdpUrl) {
  const res = await fetch(`${cdpUrl}/json`);
  if (!res.ok) throw new Error(`CDP discovery ${cdpUrl}/json returned ${res.status}`);
  return res.json();
}

async function discoverTarget(cdpUrl, origin) {
  const targets = await listTargets(cdpUrl);
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl &&
    URL.canParse(t.url) && new URL(t.url).origin === new URL(origin).origin);
  if (pages.length !== 1) throw new Error(`Expected one Safari page for ${origin}, found ${pages.length}`);
  const [page] = pages;
  return page;
}

function inspectPlayback() {
  const api = window.__rpcs3Playable;
  const b = api?.benchmark();
  const s = api?.status();
  return {
    state: s?.state, frames: s?.frames, visible: document.visibilityState,
    runtimeDetail: s?.detail?.slice(-1024), padScheduleApplied: s?.padScheduleApplied,
    detail: document.querySelector("#detail")?.textContent?.slice(-1024),
    status: document.querySelector("#status")?.textContent?.slice(-1024),
    errors: b?.workerErrors?.slice(-3), lastEvent: b?.notificationSamples?.at(-1),
    presentationMode: s?.presentationMode, spuInstructions: s?.spuInstructions, spuCompiled: s?.spuHot?.compiled,
    timing: b?.flipTimings?.at(-1), fields: Object.keys(s ?? {}),
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  for (const output of [opts.summaryOut, opts.traceOut]) {
    if (output) await mkdir(path.dirname(path.resolve(output)), { recursive: true });
  }
  const target = await discoverTarget(opts.cdpUrl, opts.origin);
  let cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  async function runProbe() {
    const probe = opts.touchProbeSeconds ? sampleTouch : probeCanvas;
    const seconds = opts.touchProbeSeconds || opts.probeSeconds;
    try {
      const result = await cdp.evalJson(`(${probe})(${seconds})`, true, 15000 + seconds * 1000);
      const summary = JSON.stringify(result, null, 2);
      if (opts.summaryOut) await writeFile(opts.summaryOut, summary + "\n");
      console.log(summary);
    } finally {
      cdp.close();
    }
  }
  if (opts.touchProbeSeconds || (opts.probeSeconds && !opts.livePad)) return runProbe();
  if (opts.inspect) {
    if (opts.traceOut) {
      const trace = await cdp.evalJson("window.__rpcs3Playable.exportInputTrace()");
      await writeFile(opts.traceOut, JSON.stringify(trace, null, 2) + "\n");
    }
    console.log(JSON.stringify(await cdp.evalJson(`(${inspectPlayback})()`, false), null, 2));
    cdp.close();
    return;
  }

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

  if (opts.attach) {
    const params = new URL(target.url).searchParams;
    opts.telemetry = params.get("telemetry") ?? "profile";
    opts.captureEvery = params.has("capture") ? Number(params.get("captureEvery") ?? 1) : 0;
    if (!opts.fromFlip) opts.fromFlip = await cdp.evalJson("window.__rpcs3Playable.status().frames", false);
    for (const key of ["boot", "coreUrl", "prxAotIndex", "spuDecoder", "spuInterpFallback", "strictAot", "trace"]) {
      opts[key] = params.get(key) ?? "";
    }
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
    telemetry: opts.telemetry,
  });
  if (opts.captureEvery) {
    query.set("capture", "1");
    query.set("captureEvery", String(opts.captureEvery));
  }
  if (opts.trace) {
    query.set("trace", opts.trace.startsWith("http") ? opts.trace : `${opts.origin}/${opts.trace.replace(/^\//, "")}`);
  }
  const playUrl = `${opts.origin}/play.html?${query}`;
  let startupReload = false;
  if (!opts.attach) {
    await cdp.evalJson(`window.__rpcs3Playable && window.__rpcs3Playable.stop ? window.__rpcs3Playable.stop() : true`, true, 8000).catch(() => null);
    await delay(1200);
    console.error(`[ipad-cdp] Navigating to ${playUrl}`);
    try {
      await cdp.send("Page.navigate", { url: playUrl });
    } catch (navErr) {
      console.error(`[ipad-cdp] Page.navigate warning: ${navErr.message}`);
      await delay(2500);
      // Safari can lose the WebContent process between two large Wasm boots.
      // Retry only the same crashed tab and only before starting a window.
      const current = (await listTargets(opts.cdpUrl)).find(t => t.id === target.id);
      if (current?.title === "Webpage Crashed" && current.url === "about:blank") {
        startupReload = true;
        console.error("[ipad-cdp] Reloading crashed tab before measurement");
        // The inspector socket can outlive the old WebContent process but
        // no longer route commands. Reattach before sending Page.reload.
        cdp.close();
        await delay(1000);
        cdp = new CdpClient(current.webSocketDebuggerUrl);
        await cdp.connect();
        await cdp.send("Page.reload", { ignoreCache: true });
        await delay(2500);
        await cdp.send("Runtime.enable");
        await cdp.send("Page.enable");
      }
    }
  }

  const startMs = Date.now();
  const deadlineMs = startMs + opts.duration * 1000;
  let recordThresholdMs = 0;
  let recordingArmed = false;
  let recordingStartedAt = 0;
  let recordingDone = false;
  let lastStatus = null;
  let sessionInterrupted = false;
  let driveStep = 0;
  let tekkenMenuDownSent = false;
  let tekkenMenu3dPolls = 0;

  // Explore beyond the end of an existing replay. Record what the worker
  // actually received with --traceOut before making a cold input schedule.
  if (opts.livePad) {
    const { entries } = JSON.parse(await readFile(opts.livePad, "utf8"));
    if (!Array.isArray(entries) || !entries.length || entries.some((e, i) =>
      !Number.isSafeInteger(e.frame) || e.frame < (entries[i - 1]?.frame ?? 0))) throw new Error("Invalid relative pad trace");
    await cdp.evalJson(`(() => {
      const game = window.__rpcs3Playable;
      if (document.hidden || game?.status().state !== "running") throw new Error("Live input needs foreground gameplay");
      const initial = game.status().frames;
      const entries = ${JSON.stringify(entries)};
      let next = 0;
      function drive() {
        const elapsed = game.status().frames - initial;
        while (next < entries.length && entries[next].frame <= elapsed) game.setPad(entries[next++]);
        if (next < entries.length && game.status().state === "running") requestAnimationFrame(drive);
      }
      drive();
      return initial;
    })()`, false);
    if (opts.probeSeconds) return runProbe();
  }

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

  const diagnostics = [];
  await cdp.send("Console.enable").catch(() => {});
  cdp.onEvent = (method, params) => {
    const message = params?.message?.text ?? params?.args?.[0]?.value;
    if (typeof message === "string" && /fail-closed|fatal|AOT fail|exception|unreachable/i.test(message) && diagnostics.length < 12) {
      diagnostics.push(message.slice(0, 1024));
    }
    if (method === "Page.frameNavigated" && Date.now() - startMs > 8000) {
      sessionInterrupted = true;
    }
  };

  while (Date.now() < deadlineMs) {
    await delay(2000);
    if (cdp.closed) { sessionInterrupted = true; break; }
    let st;
    try {
      st = await cdp.evalJson(`(() => {
        if (!window.__rpcs3Playable) return null;
        return { ...window.__rpcs3Playable.status(), hidden: document.hidden, run: new URLSearchParams(location.search).get("benchmark") };
      })()`, false, 15_000);
    } catch (err) {
      console.error(`[ipad-cdp] status poll error: ${err.message}`);
      diagnostics.push(err.message);
      const pages = await listTargets(opts.cdpUrl).catch(() => []);
      if (cdp.closed || !pages.some(page => page.id === target.id && page.url !== "about:blank")) {
        sessionInterrupted = true;
        break;
      }
      continue;
    }
    if (!st) continue;
    if (st.hidden || (!opts.attach && st.run !== query.get("benchmark"))) {
      diagnostics.push(st.hidden ? "Tab hidden during playback" : "Safari did not load the requested run");
      sessionInterrupted = true;
      break;
    }
    lastStatus = st;
    if (opts.snapshotDir && st.frames > 0) {
      const jpeg = await cdp.evalJson(`(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 480; canvas.height = 270;
        canvas.getContext("2d").drawImage(document.querySelector("#gpu-output"), 0, 0, 480, 270);
        return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
      })()`, false);
      await mkdir(opts.snapshotDir, { recursive: true });
      await writeFile(path.join(opts.snapshotDir, String(st.frames).padStart(6, "0") + ".jpg"), Buffer.from(jpeg, "base64"));
    }
    const fm = st.frameMetrics || {};
    console.error(`[ipad-cdp] t+${((Date.now() - startMs) / 1000).toFixed(0)}s state=${st.state} frames=${st.frames} dpf=${st.dpf} fps=${st.fps} surfaceHz=${fm.surfaceHz ?? 0} 1%low=${fm.onePercentLowFps ?? 0} p50=${fm.p50Ms ?? 0}ms p95=${fm.p95Ms ?? 0}ms max=${fm.maxMs ?? 0}ms gpuFps=${fm.gpuFps ?? 0} spuHot=${st.spuHot?.compiled ?? 0} spuInterp=${st.spuInstructions ?? 0}`);
    if (st.state === "failed") {
      const detail = await cdp.evalJson(`document.querySelector("#detail")?.textContent || ""`, false, 5000).catch(() => "");
      console.error(`[ipad-cdp] FAILED detail: ${detail}`);
      break;
    }
    if (st.frames > opts.toFlip && !opts.recordOut) break;
    if ((st.dpf ?? 0) >= opts.minDpf && st.frames >= opts.fromFlip && !recordThresholdMs) {
      recordThresholdMs = Date.now();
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

    // Draw density only arms recording. A dialogue can clear this threshold.
    const readyToRecord = recordThresholdMs > 0 && (Date.now() - recordThresholdMs) >= opts.recordDelaySec * 1000;
    if (opts.recordOut && !recordingArmed && readyToRecord && st.state === "running" && (st.dpf ?? 0) >= opts.minDpf) {
      recordingArmed = true;
      recordingStartedAt = Date.now();
      console.error(`[ipad-cdp] Arming 60 Hz HUD-composited MediaRecorder for ${opts.recordSeconds}s at frame ${st.frames} (dpf=${st.dpf})`);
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
          ctx.fillText("RPCS3 · " + statusText, 12, 20);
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

  let cadence = null;
  let emulation = null;
  if (!cdp.closed && !sessionInterrupted) {
    try {
      ({ emulation, cadence } = await cdp.evalJson(`(() => {
        const b = window.__rpcs3Playable.benchmark(), t = performance.now();
        return {
          emulation: (${emulationRate})(b.flipSamples, ${opts.fromFlip}, ${opts.toFlip}, t),
          cadence: (${playbackCadence})(b, ${opts.fromFlip}, ${opts.toFlip}, t),
        };
      })()`, false));
      if (opts.traceOut) {
        const trace = await cdp.evalJson("window.__rpcs3Playable.exportInputTrace()");
        await writeFile(opts.traceOut, JSON.stringify(trace, null, 2) + "\n");
      }
    } catch (err) {
      diagnostics.push(err.message);
    }
  }
  const staticOnly = opts.strictAot === "1" && opts.spuDecoder === "static" && opts.spuInterpFallback === "0";
  const zeroFallback = lastStatus?.ppuInstructions === 0 && lastStatus?.spuInstructions === 0 && lastStatus?.spuHot?.compiled === 0;
  const completed = !sessionInterrupted && lastStatus?.state === "running" && emulation?.flips > 0 &&
    (!opts.recordOut || recordingDone) && (opts.toFlip === Infinity || emulation.reachedEnd) &&
    !lastStatus.workerErrorCount && (!staticOnly || zeroFallback);

  const summary = {
    device: target.id,
    boot: opts.boot,
    coreUrl: opts.coreUrl,
    trace: opts.trace,
    diagnostics,
    failure: lastStatus?.state === "failed" ? await cdp.evalJson(`(${inspectPlayback})()`, false).catch(() => null) : null,
    sessionInterrupted, startupReload,
    completed, emulation, cadence, staticOnly, zeroFallback,
    telemetry: opts.telemetry,
    diagnostic: Boolean(opts.snapshotDir || opts.recordOut || opts.captureEvery || opts.livePad || opts.autoDrive || opts.telemetry === "profile"),
    videoPath: recordingDone ? opts.recordOut : null,
    lastStatus: lastStatus ? {
      state: lastStatus.state,
      presentationMode: lastStatus.presentationMode,
      padScheduleApplied: lastStatus.padScheduleApplied,
      frames: lastStatus.frames,
      presented: lastStatus.presented,
      dpf: lastStatus.dpf,
      draws: lastStatus.draws,
      ppuInstructions: lastStatus.ppuInstructions,
      ppuAotDispatches: lastStatus.ppuAotDispatches,
      ppuDirectHleCalls: lastStatus.ppuDirectHleCalls,
      ppuFirmwareHleCalls: lastStatus.ppuFirmwareHleCalls,
      spursTasksetHleCreations: lastStatus.spursTasksetHleCreations,
      spursHandlerHleEntries: lastStatus.spursHandlerHleEntries,
      spuAotDispatches: lastStatus.spuAotDispatches,
      spuInstructions: lastStatus.spuInstructions,
      frameMetrics: lastStatus.frameMetrics,
      spuHot: lastStatus.spuHot,
      backend: lastStatus.backend,
    } : null,
  };

  if (opts.summaryOut) {
    await writeFile(opts.summaryOut, JSON.stringify(summary, null, 2) + "\n");
  }
  console.log(JSON.stringify(summary, null, 2));
  cdp.close();
  if (!completed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

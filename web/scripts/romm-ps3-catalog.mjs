#!/usr/bin/env node
/**
 * Reusable RomM PS3 catalog lister using the warm Firefox RDP session.
 * Opens a background tab (no focus stealing) to https://roms.hiddenswitch.com
 * if none is already open, lists PS3 titles via the logged-in session, and
 * closes any tab it opened.
 *
 * Usage:
 *   node web/scripts/romm-ps3-catalog.mjs [--search=TEXT] [--limit=100]
 */
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { FirefoxRDP } = require(join(homedir(), ".gemini/config/skills/firefox-control/scripts/firefox-rdp.cjs"));

const args = process.argv.slice(2);
const opt = (name) => {
  const p = `--${name}=`;
  return args.find((a) => a.startsWith(p))?.slice(p.length);
};
const search = opt("search") || "";
const limit = Number(opt("limit") || 100);
const infoId = opt("info-id");
const downloadId = opt("download-id");
const rommUrl = "https://roms.hiddenswitch.com/";

const ff = await FirefoxRDP.connect();
let openedBrowserId = null;
let parentTarget = null;
try {
  let tabs = await ff.tabs();
  let tab = tabs.find((t) => /roms\.hiddenswitch\.com/i.test(t.url || ""));
  if (!tab) {
    const processInfo = await ff.request({ to: "root", type: "getProcess", id: 0 });
    parentTarget = (await ff.request({ to: processInfo.processDescriptor.actor, type: "getTarget" })).process;
    openedBrowserId = await ff.evaluate(parentTarget, `(() => {
      const w = Services.wm.getMostRecentWindow("navigator:browser");
      const t = w.gBrowser.addTab(${JSON.stringify(rommUrl)}, {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal()
      });
      return t.linkedBrowser.browserId;
    })()`);
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 400));
      tabs = await ff.tabs();
      tab = tabs.find((t) => t.browserId === openedBrowserId && /roms\.hiddenswitch\.com/i.test(t.url || ""));
      if (tab) break;
    }
  }
  if (!tab) {
    console.log(JSON.stringify({ ok: false, reason: "tab_load_timeout" }, null, 2));
    process.exit(1);
  }
  const target = await ff.target(tab);
  const expr = infoId ? `
    (async () => {
      const rRes = await fetch("/api/roms/" + encodeURIComponent(${JSON.stringify(infoId)}), { credentials: "include" });
      if (!rRes.ok) return JSON.stringify({ ok: false, status: rRes.status });
      const r = await rRes.json();
      return JSON.stringify({
        ok: true,
        id: r.id,
        name: r.name,
        fs_name: r.fs_name,
        fs_size_bytes: r.fs_size_bytes,
        download_path: "/api/roms/" + r.id + "/content/" + encodeURIComponent(r.fs_name),
        url_cover: r.url_cover,
      });
    })()
  ` : downloadId ? `
    (async () => {
      const rRes = await fetch("/api/roms/" + encodeURIComponent(${JSON.stringify(downloadId)}), { credentials: "include" });
      if (!rRes.ok) return JSON.stringify({ ok: false, status: rRes.status });
      const r = await rRes.json();
      const dlUrl = "/api/roms/" + r.id + "/content/" + encodeURIComponent(r.fs_name);
      const a = document.createElement("a");
      a.href = dlUrl;
      a.download = r.fs_name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return JSON.stringify({ ok: true, started: true, id: r.id, fs_name: r.fs_name, fs_size_bytes: r.fs_size_bytes });
    })()
  ` : `
    (async () => {
      const pRes = await fetch("/api/platforms", { credentials: "include" });
      if (!pRes.ok) return JSON.stringify({ ok: false, status: pRes.status, url: location.href, detail: (await pRes.text()).slice(0, 200) });
      const platforms = await pRes.json();
      const ps3 = platforms.find((p) => /ps3|playstation 3/i.test(p.slug || "") || /ps3|playstation 3/i.test(p.name || ""));
      if (!ps3) return JSON.stringify({ ok: false, reason: "no_ps3_platform", platforms: platforms.map((p) => ({ id: p.id, slug: p.slug, name: p.name, rom_count: p.rom_count })) });
      const url = "/api/roms?platform_ids=" + encodeURIComponent(ps3.id) + "&limit=" + ${JSON.stringify(limit)} + (${JSON.stringify(search)} ? "&search_term=" + encodeURIComponent(${JSON.stringify(search)}) : "");
      const rRes = await fetch(url, { credentials: "include" });
      if (!rRes.ok) return JSON.stringify({ ok: false, status: rRes.status });
      const data = await rRes.json();
      const items = Array.isArray(data) ? data : (data.items || []);
      return JSON.stringify({
        ok: true,
        platform: { id: ps3.id, slug: ps3.slug, name: ps3.name, rom_count: ps3.rom_count },
        total: data.total ?? items.length,
        roms: items.map((r) => ({
          id: r.id,
          name: r.name,
          fs_name: r.fs_name,
          fs_size_bytes: r.fs_size_bytes,
          regions: r.regions,
        })),
      });
    })()
  `;
  const key = `__rommQuery_${Date.now()}`;
  await ff.evaluate(target, `window[${JSON.stringify(key)}] = null; (${expr}).then(v => { window[${JSON.stringify(key)}] = v; }).catch(e => { window[${JSON.stringify(key)}] = JSON.stringify({ ok: false, error: String(e) }); }); "started"`);
  let out = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const v = await ff.evaluate(target, `window[${JSON.stringify(key)}]`);
    if (typeof v === "string" && v.length > 0) {
      out = v;
      await ff.evaluate(target, `delete window[${JSON.stringify(key)}]; true`);
      break;
    }
  }
  console.log(out || JSON.stringify({ ok: false, reason: "timeout" }));
} finally {
  if (openedBrowserId && parentTarget) {
    try {
      await ff.evaluate(parentTarget, `(() => {
        for (const w of Services.wm.getEnumerator("navigator:browser")) {
          const t = Array.from(w.gBrowser.tabs).find((t) => t.linkedBrowser?.browserId === ${Number(openedBrowserId)});
          if (t) { w.gBrowser.removeTab(t); return true; }
        }
        return false;
      })()`);
    } catch {}
  }
  ff.close();
}

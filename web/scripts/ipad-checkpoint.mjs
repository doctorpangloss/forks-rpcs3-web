// Transfer a local checkpoint directly over the paired Inspector connection.
// Keep emulator RAM out of the Vite tree, URLs and server logs.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createHash } from "node:crypto";

// This runs in a dedicated Safari worker. Do not depend on page globals.
export function stateWriter() {
  let access, file, size, next = 0, existing = 0;
  self.onmessage = async ({ data }) => {
    try {
      if (data.name) {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle("rpc-replays", { create: true });
        file = await dir.getFileHandle(data.name, { create: true });
        size = data.size;
        access = await file.createSyncAccessHandle();
        existing = access.getSize();
        if (existing > size) throw new Error("Unexpected checkpoint size");
      } else if (data.chunk) {
        if (!access || data.at !== next || next + data.chunk.length > size) throw new Error("Unexpected offset");
        const bytes = data.chunk;
        const end = next + bytes.length;
        // A connection loss can leave a partial file. Verify every existing
        // byte before appending, including an incomplete previous write.
        const compare = Math.min(Math.max(0, existing - next), bytes.length);
        const read = new Uint8Array(bytes.length);
        if (compare && (access.read(read.subarray(0, compare), { at: next }) !== compare ||
            read.subarray(0, compare).some((v, i) => bytes[i] !== v))) throw new Error("Checkpoint prefix differs");
        if (compare < bytes.length && access.write(bytes.subarray(compare), { at: next + compare }) !== bytes.length - compare) {
          throw new Error("Incomplete checkpoint write");
        }
        if (access.read(read, { at: next }) !== bytes.length || read.some((v, i) => bytes[i] !== v)) {
          throw new Error("Checkpoint did not round-trip");
        }
        next = end;
      } else {
        if (!access || next !== size || access.getSize() !== size) throw new Error("Incomplete checkpoint");
        access.flush();
        access.close();
        access = null;
        if ((await file.getFile()).size !== size) throw new Error("Checkpoint size changed after close");
      }
      self.postMessage({ next, existing });
    } catch (error) {
      access?.close();
      self.postMessage({ error: String(error) });
    }
  };
}

function openWriter(source, name, size) {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  window.__rpcStateWriter = {
    close: () => worker.terminate(),
    send: (at, base64) => new Promise((resolve, reject) => {
      worker.onerror = (event) => reject(new Error(event.message));
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
      if (at < 0) return worker.postMessage({ name, size });
      if (!base64) return worker.postMessage({});
      const raw = atob(base64);
      const chunk = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) chunk[i] = raw.charCodeAt(i);
      worker.postMessage({ chunk, at }, [chunk.buffer]);
    }),
  };
  return window.__rpcStateWriter.send(-1);
}

export async function importCheckpoint(cdp, origin, input, progress = () => {}) {
  if (!/\.SAVESTAT\.zst$/i.test(input)) throw new Error("Expected a .SAVESTAT.zst file");
  const { size } = await stat(input);
  if (!size) throw new Error("Empty checkpoint");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(input)) hash.update(bytes);
  const sha256 = hash.digest("hex");
  const name = sha256 + ".SAVESTAT.zst";
  const page = await cdp.evalJson("({ origin: location.origin, path: location.pathname })", false);
  if (page?.origin !== new URL(origin).origin || page.path !== "/storage.html") throw new Error("Expected the storage page");
  const source = `(${stateWriter})()`;
  try {
    const { existing } = await cdp.evalJson(`(${openWriter})(${JSON.stringify(source)}, "${name}", ${size})`);
    let offset = 0;
    const check = createHash("sha256");
    for await (const bytes of createReadStream(input, { highWaterMark: 768 * 1024 })) {
      check.update(bytes);
      const result = await cdp.evalJson(`window.__rpcStateWriter.send(${offset}, "${bytes.toString("base64")}")`);
      offset += bytes.length;
      if (result?.next !== offset) throw new Error("Safari acknowledged an unexpected checkpoint offset");
      progress(offset, size);
    }
    if (check.digest("hex") !== sha256) throw new Error("Source checkpoint changed during transfer");
    await cdp.evalJson(`window.__rpcStateWriter.send(${offset})`);
    return { path: "/opfs/rpc-replays/" + name, bytes: size, existing, sha256 };
  } finally {
    await cdp.evalJson("(() => { window.__rpcStateWriter?.close(); delete window.__rpcStateWriter; return true; })()", false).catch(() => {});
  }
}

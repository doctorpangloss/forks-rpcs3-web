import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { checkpointInputs } from "../public/rpcs3-runtime-session.mjs";
export { checkpointInputs };

const isState = (file) => typeof file === "string" && /\.SAVESTAT(?:\.zst)?$/i.test(file);

export async function replayTitleBundles(publicDir, directory, spuBundle) {
  const titleDir = path.resolve(publicDir, directory);
  const titlePath = path.relative(publicDir, titleDir);
  if (!titlePath || titlePath === ".." || titlePath.startsWith(`..${path.sep}`) || path.isAbsolute(titlePath)) {
    throw new Error("RPCS3_TITLE_AOT_DIR must identify a build directory under web/public");
  }
  const inventory = JSON.parse(await readFile(path.join(titleDir, "inventory.json"), "utf8"));
  const bundles = {
    RPCS3_PPU_AOT_BUNDLE: inventory.ppu,
    RPCS3_SPU_AOT_BUNDLE: inventory.spu,
    RPCS3_PRX_AOT_INDEX: inventory.prx,
    ...(Array.isArray(inventory.executables) && inventory.executables.length > 0
      ? { RPCS3_PPU_EXEC_INVENTORY: "inventory.json" } : {}),
  };
  // An explicit SPU bundle is relative to the public root. It can also
  // supply the missing half of a PPU-only inventory. Validate every path
  // the inventory does specify before applying the explicit selection.
  if (inventory.spu === null && spuBundle) delete bundles.RPCS3_SPU_AOT_BUNDLE;
  const resolved = Object.fromEntries(Object.entries(bundles).map(([setting, entry]) => {
    if (typeof entry !== "string" || !entry || path.posix.isAbsolute(entry) || entry.includes("\\") || entry.split("/").includes("..")) {
      throw new Error(`Title inventory has an invalid ${setting} path`);
    }
    return [setting, path.posix.join(titlePath.split(path.sep).join("/"), entry)];
  }));
  if (spuBundle) resolved.RPCS3_SPU_AOT_BUNDLE = spuBundle;
  return resolved;
}

// Older restores recorded the input path only in the hardware report.
async function previousTarget(report) {
  const query = fileURLToPath(new URL("./query-profile.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [query, report, "--replay-options"]);
  const replay = JSON.parse(stdout);
  return { target: replay.target, coreUrl: replay.options?.coreUrl };
}

export async function replayCheckpoint(summary, explicitTrace, lookup = previousTarget) {
  const capture = summary.savestateBytes > 0 && isState(summary.savestatePath);
  const repeat = summary.checkpointDiagnostic === true;
  // A completed savestate remains usable if the capture run fails afterwards.
  // The restore itself will reject a damaged or incompatible state.
  if (!capture && (!(summary.runtimeOk ?? summary.ok) || !repeat || !(summary.gameplayFlips > 0))) {
    throw new Error("Expected a successful savestate capture or gameplay replay");
  }
  const previous = summary.report && ((!capture && !summary.checkpointPath) ||
    !summary.replayOptions?.RPCS3_CORE_URL) ? await lookup(summary.report) : undefined;
  const target = typeof previous === "string" ? previous : previous?.target;
  const coreUrl = summary.replayOptions?.RPCS3_CORE_URL ?? (typeof previous === "object" ? previous?.coreUrl : undefined);
  const game = capture ? summary.savestatePath : summary.checkpointPath ??
    target;
  if (!isState(game)) throw new Error("Could not identify the input savestate for this replay");

  // A repeated restore starts at the same guest frame. Only a new save
  // advances the checkpoint and consumes part of its input schedule.
  const advance = capture ? summary.savestateFlip ?? summary.finalFlip ?? summary.lastGameplayFlip : 0;
  const origin = repeat ? summary.checkpointFlip : 0;
  const flip = Number.isSafeInteger(origin) && Number.isSafeInteger(advance) ? origin + advance : undefined;
  if (explicitTrace || !summary.inputTrace || summary.traceEntries === 0) {
    return { game, flip, ...(coreUrl ? { coreUrl } : {}) };
  }
  const { entries } = JSON.parse(await readFile(summary.inputTrace, "utf8"));
  return { game, flip, entries: checkpointInputs(entries, advance), ...(coreUrl ? { coreUrl } : {}) };
}

export function matchedCheckpointWindow(cold, checkpointFlip) {
  const endFlip = cold.lastGameplayFlip - checkpointFlip;
  const firstFlip = endFlip - cold.gameplayFlips + 1;
  if (!cold.runtimeOk || cold.checkpointDiagnostic ||
    !Number.isSafeInteger(checkpointFlip) || checkpointFlip < 1 ||
    !Number.isSafeInteger(cold.lastGameplayFlip) || !Number.isSafeInteger(cold.gameplayFlips) ||
    cold.gameplayFlips < 1 || firstFlip < 2) {
    throw new Error("Expected a successful cold gameplay window after the checkpoint");
  }
  return { firstFlip, endFlip, flips: cold.gameplayFlips };
}

export function matchedCheckpointInputs(savedEntries, coldEntries, checkpointFlip) {
  if (!Array.isArray(savedEntries) || !Array.isArray(coldEntries) ||
    !Number.isSafeInteger(checkpointFlip) || checkpointFlip < 1) {
    throw new Error("A matched checkpoint needs both boot input traces and its capture flip");
  }
  const throughCapture = entries => entries.filter(entry => entry.frame <= checkpointFlip);
  if (!isDeepStrictEqual(throughCapture(savedEntries), throughCapture(coldEntries))) {
    throw new Error("Checkpoint and cold run used different inputs before the savestate");
  }
  return checkpointInputs(coldEntries, checkpointFlip);
}

// Console delivery timestamps provide early feedback while Chrome is running.
// Never use these estimates for the final worker-timestamp FPS or pass/fail.
export function checkpointPreview(startFlip, endFlip, minimumDraws) {
  let start;
  let lastFlip;
  return (line, now) => {
    const match = line.match(/^\[rpcs3-progress\] flip=(\d+) captures=\d+ draws=(\d+)\b/);
    if (!match) return;
    const flip = Number(match[1]);
    const draws = Number(match[2]);
    if (flip < startFlip - 1 || flip > endFlip) return;
    if (!start) {
      start = { flip, draws, now };
      lastFlip = flip;
      return;
    }
    if (flip <= lastFlip) return;
    const count = flip - start.flip;
    // Give the first estimate after ten flips, then at 30-flip boundaries.
    const next = lastFlip === start.flip ? 10 : (Math.floor((lastFlip - start.flip) / 30) + 1) * 30;
    if (count < next && flip !== endFlip) return;
    if (now <= start.now || draws - start.draws < minimumDraws * count) return;
    lastFlip = flip;
    return { flip, count, fps: 1000 * count / (now - start.now) };
  };
}

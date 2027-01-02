import { afterEach, expect, it, vi } from "vitest";
import { createDisplayPacer, createIntroStart, createLbp2IntroReplay, mlaaVerificationError, playbackFailure, ppuCodegenPolicies, preferGpuCompletion, readSpursSelector, runtimeOptions, spursSelectorError } from "../public/rpcs3-runtime-session.mjs";

it("distinguishes a concurrent SPURS proposal from an unverified store", () => {
  const counters = [0, 3, 0, 1, 0, 4, 0, 3];
  const read = vi.fn(index => {
    if (index === 5) counters[7] = 4;
    return counters[index];
  });
  expect(readSpursSelector("off", read)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  const snapshot = readSpursSelector("verify", read);
  expect(snapshot).toMatchObject({ guestStores: 4, proposals: 4, verified: 3 });
  expect(spursSelectorError("verify", snapshot)).toBeUndefined();
  counters[5]++;
  expect(spursSelectorError("verify", readSpursSelector("verify", read))).toMatch(/proposal/);
});

it("accepts framebuffer bypass only for the requested approximate MLAA mode", () => {
  const stats = { gpuMlaaSkippedReadbacks: 4, gpuMlaaSkippedUploads: 4, gpuMlaaDispatches: 2 };
  expect(mlaaVerificationError(undefined, stats)).toMatch(/Unverified/);
  expect(mlaaVerificationError(undefined, stats, 1)).toBeUndefined();
  expect(mlaaVerificationError(undefined, { ...stats, gpuMlaaDispatches: 0 }, 1)).toMatch(/GPU pass/);
  expect(mlaaVerificationError(undefined, { ...stats, gpuMlaaSkippedUploads: 3 }, 1)).toMatch(/matching/);
});

it("distinguishes verified guest SPURS reservations from host dispatches", () => {
  const stats = { mode: "verify", guestStores: 32, verified: 29, retries: 3, mismatches: 0, calls: 0 };
  expect(spursSelectorError("verify", stats)).toBeUndefined();
  expect(spursSelectorError("verify", { ...stats, verified: 0 })).toMatch(/requires/);
  expect(spursSelectorError("verify", { ...stats, guestStores: 0 })).toMatch(/requires/);
  expect(spursSelectorError("verify", { ...stats, calls: 2 })).toMatch(/requires/);
  expect(spursSelectorError("verify", { ...stats, mismatches: 1 })).toMatch(/differed/);
  expect(spursSelectorError("verify", { ...stats, proposals: 32 })).toBeUndefined();
  expect(spursSelectorError("verify", { ...stats, proposals: 29 })).toMatch(/proposal/);
  expect(spursSelectorError("hle", stats)).toMatch(/Requested/);
  expect(spursSelectorError("hle", { mode: "hle", calls: 0 })).toMatch(/No SPURS/);
  expect(spursSelectorError("hle", { mode: "hle", calls: 25 })).toBeUndefined();
  const chain = { mode: "chain", calls: 25, continuations: 21 };
  expect(spursSelectorError("chain", chain)).toBeUndefined();
  expect(spursSelectorError("chain", { ...chain, continuations: 0 })).toMatch(/continuation/);
  expect(spursSelectorError("chain", { ...chain, continuations: 26 })).toMatch(/continuation/);
  expect(spursSelectorError("chain", { ...chain, calls: 0 })).toMatch(/replaced/);
});

it("requires actual, matching MLAA comparisons on transferred guest pixels", () => {
  const stats = { mlaaMode: "verify", mlaaVerified: 40, mlaaMismatches: 0 };
  expect(mlaaVerificationError("verify", stats)).toBeUndefined();
  expect(mlaaVerificationError("verify", { ...stats, mlaaVerified: 0 })).toMatch(/No SPU/);
  expect(mlaaVerificationError("verify", { ...stats, mlaaMismatches: 1 })).toMatch(/differed/);
  expect(mlaaVerificationError("verify", { ...stats, gpuMlaaSkippedReadbacks: 1 })).toMatch(/bypassed/);
  expect(mlaaVerificationError(undefined, { gpuMlaaSkippedUploads: 1 })).toMatch(/bypassed/);
  expect(mlaaVerificationError("verify-compact", stats)).toMatch(/Requested/);
  const compact = { ...stats, mlaaMode: "verify-compact", mlaaVerifiedByStage: { compact: 0 } };
  expect(mlaaVerificationError("verify-compact", compact)).toMatch(/No SPU/);
  compact.mlaaVerifiedByStage.compact = 5;
  expect(mlaaVerificationError("verify-compact", compact)).toBeUndefined();
  expect(mlaaVerificationError("off", { mlaaMode: "off" })).toBeUndefined();
  const pairs = { ...stats, mlaaMode: "verify-pairs", mlaaVerifiedByStage: { pairs: 0 } };
  expect(mlaaVerificationError("verify-pairs", pairs)).toMatch(/No SPU/);
  pairs.mlaaVerifiedByStage.pairs = 2;
  expect(mlaaVerificationError("verify-pairs", pairs)).toBeUndefined();
  const native = { mlaaMode: "hle-pairs", mlaaDispatches: 30, mlaaPairDispatches: 0 };
  expect(mlaaVerificationError("hle-pairs", native)).toMatch(/No SPU/);
  expect(mlaaVerificationError("hle-pairs", { ...native, mlaaPairDispatches: 10 })).toBeUndefined();
});

it("validates the executable independently of firmware inlining", () => {
  const options = { strictAot: true, autoRecomp: false, semanticsVersion: 5 };
  const firmware = { inlineReads: true, inlineWrites: true, returnDispatch: true, wasmRegions: false };
  const policies = ppuCodegenPolicies({}, { ...options, firmware });
  expect(policies.executable).toEqual({
    semanticsVersion: 5, returnDispatch: true, inlineReads: true, inlineWrites: false, wasmRegions: true,
  });
  expect(policies.firmware).toEqual({ ...firmware, semanticsVersion: 5, inlineStoreAbi: 1 });
  const stores = ppuCodegenPolicies({ ppuInlineWrites: true }, options);
  expect(stores.executable.inlineStoreAbi).toBe(1);
  expect(stores.firmware).toEqual(stores.executable);
});

it("distinguishes verified guest threshold calls from replacements", () => {
  const guest = { mlaaMode: "verify-threshold", mlaaVerifiedByStage: { threshold: 250 },
    mlaaPairDispatches: 10, mlaaThresholdDispatches: 0, mlaaMismatches: 0 };
  expect(mlaaVerificationError("verify-threshold", guest)).toBeUndefined();
  expect(mlaaVerificationError("verify-threshold", { ...guest, mlaaThresholdDispatches: 1 })).toMatch(/replaced/);
  expect(mlaaVerificationError("verify-threshold", { ...guest, mlaaVerifiedByStage: { pairs: 1 } })).toMatch(/No SPU/);
  const hle = { ...guest, mlaaMode: "hle-threshold", mlaaThresholdDispatches: 4 };
  expect(mlaaVerificationError("hle-threshold", hle)).toBeUndefined();
  expect(mlaaVerificationError("hle-threshold", { ...hle, mlaaThresholdDispatches: 0 })).toMatch(/threshold replacements/);
  expect(mlaaVerificationError("hle-threshold", { ...hle, mlaaPairDispatches: 0 })).toMatch(/pair replacements/);
});

it("requires the expected active providers and a real primary blend comparison", () => {
  const guest = { mlaaMode: "verify-blend", mlaaVerifiedByStage: { blend: 100 },
    mlaaPairDispatches: 15, mlaaThresholdDispatches: 4, mlaaBlendDispatches: 0, mlaaMismatches: 0 };
  expect(mlaaVerificationError("verify-blend", guest)).toBeUndefined();
  expect(mlaaVerificationError("verify-blend", { ...guest, mlaaBlendDispatches: 1 })).toMatch(/replaced/);
  expect(mlaaVerificationError("verify-blend", { ...guest, mlaaVerifiedByStage: { threshold: 8 } })).toMatch(/No SPU/);
  const hle = { ...guest, mlaaMode: "hle-blend", mlaaBlendDispatches: 5 };
  expect(mlaaVerificationError("hle-blend", hle)).toBeUndefined();
  expect(mlaaVerificationError("hle-blend", { ...hle, mlaaThresholdDispatches: 0 })).toMatch(/threshold replacements/);
  expect(mlaaVerificationError("hle-blend", { ...hle, mlaaBlendDispatches: 0 })).toMatch(/blend replacements/);
});

it("finds a stable presentation period despite alternating early and late frames", () => {
  for (const hz of [60, 120]) {
    const tick = createDisplayPacer();
    expect(tick(0, 0)).toBe(0);
    const period = hz / 30;
    let frames = 0;
    for (let t = 1; t <= hz; t++) {
      if (t % (2 * period) === 1 || t % (2 * period) === 0) frames++;
      expect(tick(t * 1000 / hz, frames)).toBe(t < hz / 2 ? 0 : period);
    }
  }
});

it("publishes the measured refresh interval only after pacing stabilizes", () => {
  for (const hz of [60, 120]) {
    const tick = createDisplayPacer();
    const clock = new Int32Array(new SharedArrayBuffer(16));
    tick(0, 0, clock);
    for (let i = 1; i <= hz / 2; i++) {
      tick(i * 1000 / hz, Math.floor(i * 30 / hz), clock);
    }
    expect(clock[3]).toBe(Math.round(1e6 / hz));
    const now = Math.round((performance.timeOrigin + performance.now()) * 10);
    expect(Math.abs((now - clock[2]) | 0)).toBeLessThan(1000);
  }
});

it("releases overloaded, full-rate and backgrounded renderers, then re-locks", () => {
  const tick = createDisplayPacer();
  let time = 0, total = 0;
  tick(0, 0);
  function window(frames) {
    let result;
    for (let i = 1; i <= 30; i++) {
      result = tick(time + i * 1000 / 60, total + Math.floor(frames * i / 30));
    }
    total += frames;
    time += 500;
    return result;
  }
  expect(window(15)).toBe(2);
  expect(window(14)).toBe(2);
  expect(window(9)).toBe(0);
  expect(window(10)).toBe(0);
  expect(window(30)).toBe(0);
  expect(window(15)).toBe(2);
  time += 4000;
  expect(tick(time, total)).toBe(0);
  expect(window(15)).toBe(2);
  expect(tick(time + 17, 0)).toBe(0);
});

it("prefers GPU completion on a displayed iPad or iPhone canvas", () => {
  const ipad = { userAgent: "Macintosh AppleWebKit Safari", maxTouchPoints: 5 };
  expect(preferGpuCompletion(ipad, true)).toBe(true);
  expect(preferGpuCompletion({ userAgent: "iPhone AppleWebKit Safari" }, true)).toBe(true);
  expect(preferGpuCompletion(ipad, false)).toBe(false);
  expect(preferGpuCompletion({ ...ipad, maxTouchPoints: 0 }, true)).toBe(false);
  expect(preferGpuCompletion({ userAgent: "Android AppleWebKit Chrome", maxTouchPoints: 5 }, true)).toBe(false);
});

vi.mock("../public/rpcs3-suspending.mjs", () => ({ supportsSuspending: async () => true }));

afterEach(() => vi.unstubAllGlobals());

it("preserves terminal AOT failures without confusing a long load for a stopped guest", () => {
  const running = { type: "runtime-frame", ok: false, bootResult: 0, status: 1 };
  expect(playbackFailure(running)).toBeUndefined();
  expect(playbackFailure({ ...running, status: 0, detail: "stopped", rpcs3Log: "final line" }))
    .toEqual({ detail: "stopped", runtimeLog: "final line" });
  expect(playbackFailure({ type: "runtime-fatal", detail: "AOT miss", logs: ["fault"] }))
    .toEqual({ detail: "AOT miss", runtimeLog: "fault" });
  const { runtimeLog } = playbackFailure({ type: "runtime-fatal", setup: ["loaded 12 parts"], rpcs3Log: "x".repeat(20000) + "fault" });
  expect(runtimeLog).toHaveLength(16000);
  expect(runtimeLog.startsWith("loaded 12 parts\n")).toBe(true);
  expect(runtimeLog.endsWith("fault")).toBe(true);
  expect(playbackFailure({ type: "runtime-progress" })).toBeUndefined();
});

it("selects an exact strict bundle alias before a serial fallback", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ titles: [
    { disc: "/opfs/BCUS98372.iso", serial: "BCUS98372", ppu: "old.json" },
    { disc: "/opfs/BCUS98372.iso/00000027", serial: "BCUS98372", ppu: "ppu.json", spu: "spu.json", strictAot: true },
  ] }) })));
  const options = await runtimeOptions("/opfs/BCUS98372.iso/00000027", { suspending: false });
  expect(options.strictAot).toBe(true);
  expect(options.ppuAotBundle).toBe("ppu.json");
  expect(options.spuAotBundle).toBe("spu.json");
  expect(options.autoRecomp).toBe(false);
  expect(options.spuDecoder).toBe("static");
});

it("applies inline stores only to the indexed PPU bundle that requires them", async () => {
  const target = "/opfs/game.iso";
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ titles: [
    { disc: target, ppu: "inline-ppu.json", spu: "spu.json", strictAot: true, ppuInlineWrites: true },
  ] }) })));
  expect((await runtimeOptions(target, { suspending: false })).ppuInlineWrites).toBe(true);
  expect((await runtimeOptions(target, { suspending: false, ppuAotBundle: "other-ppu.json" })).ppuInlineWrites).toBeUndefined();
  expect((await runtimeOptions(target, { suspending: false, ppuInlineWrites: false })).ppuInlineWrites).toBe(false);
});

it("restores the indexed game at the same clock as a disc, even with multiple installed titles", async () => {
  const target = "/opfs/rpcs3//savestates/BLES00875/BLES00875_1_0.SAVESTAT.zst";
  const disc = "/opfs/games/3ddot.iso";
  const titles = [{ serial: "BCUS98372", ppu: "other.json" },
    { disc, serial: "BLES00875", ppu: "dot.json", spu: "spu.json", strictAot: true }];
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ titles }) })));
  const opts = { suspending: false };
  expect(await runtimeOptions(target, opts)).toEqual(await runtimeOptions(disc, opts));
  expect(await runtimeOptions(target.toLowerCase(), opts))
    .toMatchObject({ clockScale: 100, ppuAotBundle: "dot.json", strictAot: true });
  expect(await runtimeOptions(target, { ...opts, clockScale: 80 })).toMatchObject({ clockScale: 80 });
  titles.pop();
  expect((await runtimeOptions(target, opts)).ppuAotBundle).toBeUndefined();
  expect(await runtimeOptions("/opfs/quick.SAVESTAT", { ...opts, strictAot: true }))
    .toMatchObject({ clockScale: 100 });
});

it("uses the LBP2 defaults for its strict JSPI bundle and honors overrides", async () => {
  const target = "/opfs/rpcs3/savestates/BCUS98372/BCUS98372_1_4.SAVESTAT.zst";
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ titles: [
    { serial: "BCUS98372", ppu: "ppu.json", spu: "spu.json", strictAot: true },
  ] }) })));
  const options = await runtimeOptions(target);
  expect(options).toMatchObject({ strictAot: true, suspending: true, directSubmitDraws: 512, accurateSpuDma: true, clockScale: 100 });
  expect(options.introProfile).toBeUndefined();
  expect((await runtimeOptions("/opfs/games/BCUS98372.iso")).introProfile).toBe("lbp2");
  expect(options.spuMlaaMode).toBeUndefined();
  expect((await runtimeOptions(target, { spuMlaaMode: "hle" })).spuMlaaMode).toBe("hle");
  expect(await runtimeOptions(target, { spuMlaaMode: "off", directSubmitDraws: 0, clockScale: 50 }))
    .toMatchObject({ spuMlaaMode: "off", directSubmitDraws: 0, clockScale: 50 });
  expect((await runtimeOptions(target, { suspending: false })).spuMlaaMode).toBeUndefined();
});

it.each([[1200, 1320], [2190, 2284]])("queues one Start and keeps gameplay offsets after %d loading flips", (loading, start) => {
  const entries = [{frame:20,digital2:64}, {frame:1320,digital1:8}, {frame:1360},
    {frame:1500,digital2:64}, {frame:1770,leftX:255}];
  const replay = createLbp2IntroReplay(entries);
  expect(replay.initial).toEqual(entries.slice(0, 1));
  const queued = [];
  let draws = 0;
  for (let flip = 3; flip <= loading + 300; flip += 3) {
    const next = replay.update(flip, draws += flip <= loading ? 51 : 3);
    if (next) queued.push(...next);
  }
  expect(queued.map(entry => entry.frame)).toEqual([start, start + 40, start + 180, start + 450]);
  expect(queued.filter(entry => entry.digital1 & 8)).toHaveLength(1);
  expect(queued[3].leftX).toBe(255);
  expect(entries[1].frame).toBe(1320);
  expect(() => createLbp2IntroReplay([])).toThrow(/single scheduled Start/);
  expect(() => createLbp2IntroReplay([...entries, entries[1]])).toThrow(/single scheduled Start/);
});

it("confirms late calibration once without consuming the movie Start or losing the replay", () => {
  const entries = [{ frame: 100, digital2: 64 }, { frame: 108 }, { frame: 1320, digital1: 8 },
    { frame: 1360 }, { frame: 1500, digital2: 64 }];
  const replay = createLbp2IntroReplay(entries);
  let draws = 0;
  const batches = [];
  for (let flip = 1; flip <= 1800; flip++) {
    const next = replay.update(flip, draws += flip <= 1300 ? 17 : flip <= 1590 ? 18 : 1);
    if (next) batches.push(next);
  }
  expect(batches).toHaveLength(2);
  const [setup, movie] = batches;
  expect(setup.map(pad => [pad.frame, pad.digital2])).toEqual([[1334, 64], [1342, 0]]);
  expect(movie.map(pad => pad.frame)).toEqual([1684, 1724, 1864]);
  expect(replay.schedule(1684, 1334)).toEqual([...replay.initial, ...setup, ...movie]);
  expect(replay.schedule(1320)).toEqual(entries);
});

it.each([900, 3900])("sends Start once at the movie after %d loading flips", loading => {
  const gate = createIntroStart("lbp2");
  const edges = [];
  let draws = 0;
  for (let flip = 3; flip <= loading + 900; flip += 3) {
    draws += flip <= loading ? 51 : 3;
    const edge = gate.update(flip, draws);
    if (edge !== undefined) edges.push([flip, edge]);
    expect(gate.update(flip, draws)).toBeUndefined();
  }
  expect(edges).toEqual([[loading + 90, true], [loading + 132, false]]);
  expect(gate.state.phase).toBe("done");
});

it("does not send Start during a replay, a short transition or a movie after gameplay", () => {
  expect(createIntroStart("lbp2", true)).toBeUndefined();
  expect(createIntroStart(undefined)).toBeUndefined();
  const gate = createIntroStart("lbp2");
  let flip = 0, draws = 0;
  function advance(n, dpf) {
    for (let i = 0; i < n; ++i) expect(gate.update(++flip, draws += dpf)).toBeUndefined();
  }
  advance(300, 1);
  advance(200, 17);
  advance(60, 1);
  advance(100, 450);
  advance(180, 17);
  advance(300, 1);
  expect(gate.state.phase).toBe("cancelled");
});

it("accepts calibration only on request and stops if the player takes over", () => {
  for (const confirm of [false, true]) {
    const gate = createIntroStart("lbp2", false, confirm);
    const changes = [];
    let draws = 0;
    for (let f = 1; f <= 400; ++f) {
      const changed = gate.update(f, draws += f <= 160 ? 19 : 18);
      if (changed !== undefined) changes.push([f, changed]);
    }
    expect(changes).toEqual(confirm ? [[190, true], [198, false]] : []);
    gate.cancel();
    for (let f = 401; f < 590; ++f) expect(gate.update(f, ++draws)).toBeUndefined();
  }
});

it("preserves an explicit disabled bundle while supplying the other title default", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ titles: [
    { disc: "/opfs/game.iso", ppu: "ppu.json", spu: "spu.json" },
  ] }) })));
  const options = await runtimeOptions("/opfs/game.iso", { suspending: false, ppuAotBundle: null });
  expect(options.ppuAotBundle).toBeNull();
  expect(options.spuAotBundle).toBe("spu.json");
  expect(options.ppuBackend).toBe("aot");
  expect(options.ppuFailClosed).toBe(true);
  expect(options.ppuJit).toBe(false);
  expect(options.autoRecomp).toBe(true);
});

it("allows an explicit native-JIT comparison backend", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
  const options = await runtimeOptions("/opfs/game.iso", {
    suspending: false,
    ppuBackend: "jit",
    ppuFailClosed: false,
    ppuJit: true,
    autoRecomp: false,
  });
  expect(options.ppuBackend).toBe("jit");
  expect(options.ppuFailClosed).toBe(false);
  expect(options.ppuJit).toBe(true);
  expect(options.autoRecomp).toBe(false);
});

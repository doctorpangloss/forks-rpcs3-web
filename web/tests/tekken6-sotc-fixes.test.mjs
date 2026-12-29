import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { translateRsxProgram } from "../public/rpcs3-webgpu-renderer.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("Tekken 6 regression: web host provides non-null MsgDialogBase handler so cellMsgDialogOpen2 never loops BUSY", () => {
  const src = readFileSync(path.join(repoRoot, "web/host/rpcs3_web_main.cpp"), "utf8");
  assert.match(src, /struct web_msg_dialog final : MsgDialogBase/);
  assert.match(src, /state = MsgDialogState::Open;/);
  assert.match(src, /callbacks\.get_msg_dialog\s*=\s*\[\]\(\)\s*->\s*std::shared_ptr<MsgDialogBase>\s*\{\s*return std::make_shared<web_msg_dialog>\(\);/);
  assert.match(src, /CELL_MSGDIALOG_BUTTON_NONE/);
});

test("RSX WebGPU presentation handles overlapping RTTs, VRAM fallback, and local-to-local GPU blits", () => {
  const src = readFileSync(path.join(repoRoot, "rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.cpp"), "utf8");
  assert.match(src, /display_mode = "overlap-rtt"/);
  assert.match(src, /display_mode = "local-blit"/);
  assert.match(src, /display_mode = "vram-upload"/);
  assert.match(src, /const bool local_to_local = src\.dma == CELL_GCM_CONTEXT_DMA_MEMORY_FRAME_BUFFER && dst\.dma == CELL_GCM_CONTEXT_DMA_MEMORY_FRAME_BUFFER/);
});

test("SotC regression: RSX scalar vertex opcode 9 (BRI) translates without throwing", () => {
  // Minimal 1-instruction RSX vertex program with scalarOpcode=9 (BRI), vectorOpcode=0, end=1
  const vp = new ArrayBuffer(16);
  const vpv = new DataView(vp);
  vpv.setUint32(0, 0, true);
  vpv.setUint32(4, 9 << 27, true); // scalarOpcode = 9 (BRI)
  vpv.setUint32(8, 0, true);
  vpv.setUint32(12, 1, true); // end = 1

  // Minimal 1-instruction RSX fragment program (NOP + end)
  const fp = new ArrayBuffer(16);
  const fpv = new DataView(fp);
  // Fragment words are halfword-swapped big-endian: bit 0 of word0 is end=1 -> 0x00010000
  fpv.setUint32(0, 0x00010000, false);

  const result = translateRsxProgram({
    vertexProgram: new Uint8Array(vp),
    vertexProgramEntry: 0,
    vertexProgramControl: 0,
    vertexAttribOutputMask: 0x1,
    fragmentProgram: new Uint8Array(fp),
    fragmentProgramControl: 0,
    textureDimensions: new Uint8Array(16).fill(0xff),
    textureSwizzles: "",
    colorTargetCount: 1,
    alphaFunc: 0,
    colorOutputMap: 0,
  });
  assert.ok(result && typeof result.code === "string" && result.code.includes("@vertex"), "expected valid WGSL vertex shader output");
});

test("Tekken 6 regression: NV40 r32/r16 register aliasing syncs r32[0].xy writes into r16[0] for FP16 ROP exports", () => {
  // Minimal 1-instruction RSX vertex program (NOP + end)
  const vp = new ArrayBuffer(16);
  new DataView(vp).setUint32(12, 1, true);

  // 1-instruction RSX fragment program: MOV r32[0].xy, f[0] (opcode=0x01, dest=0, fp16=0, mask=xy=0x3, end=1)
  // Word0 layout (after halfword swap): bit0=end(1), bits1..6=dest(0), bit7=fp16(0), bits9..12=mask(0x3), bits24..29=opcode(0x01)
  // Word1 layout: bits18..20=execution(7=TR)
  const w0 = (1 << 0) | (0x3 << 9) | (0x01 << 24);
  const w1 = (7 << 18);
  const swap16 = (v) => (((v & 0xffff) << 16) | ((v >>> 16) & 0xffff)) >>> 0;
  const fp = new ArrayBuffer(16);
  const fpv = new DataView(fp);
  fpv.setUint32(0, swap16(w0), false);
  fpv.setUint32(4, swap16(w1), false); // src0 = temp r0, execution = 7 (TR)

  const result = translateRsxProgram({
    vertexProgram: new Uint8Array(vp),
    vertexProgramEntry: 0,
    vertexProgramControl: 0,
    vertexAttribOutputMask: 0x1,
    fragmentProgram: new Uint8Array(fp),
    fragmentProgramControl: 0, // 32_BITS_EXPORTS=0 -> ROP reads r16[0]
    textureDimensions: new Uint8Array(16).fill(0xff),
    textureSwizzles: "",
    colorTargetCount: 1,
    alphaFunc: 0,
    colorOutputMap: 0,
  });
  assert.match(result.code, /r16\[0\] = vec4f\(unpack2x16float\(bitcast<u32>\(r32\[0\]\.x\)\), r16\[0\]\.zw\);/);
  assert.match(result.code, /r16\[0\] = vec4f\(r16\[0\]\.xy, unpack2x16float\(bitcast<u32>\(r32\[0\]\.y\)\)\);/);
  assert.doesNotMatch(result.code, /r16\[\d+\]\.(xy|zw)\s*=/, "WebKit WGSL forbids multi-component swizzle LHS assignments");
  assert.match(result.code, /return r16\[0\];/);
});

test("Burnout Paradise regression: cellGcmSetSecondVHandler stores handler and RSX dispatches it on VBlank", () => {
  const gcm = readFileSync(new URL("../../rpcs3/Emu/Cell/Modules/cellGcmSys.cpp", import.meta.url), "utf8");
  const rsx = readFileSync(new URL("../../rpcs3/Emu/RSX/RSXThread.cpp", import.meta.url), "utf8");
  assert.match(gcm, /rsx->second_v_handler\s*=\s*handler/, "cellGcmSetSecondVHandler must store handler on RSX thread");
  assert.match(rsx, /second_v_ptr\s*=\s*second_v_handler/, "RSXThread::post_vblank_event must dispatch second_v_handler");
});

test("Ridge Racer 7 regression: libfontFT/libfreetype/libfreetypeTT match libfont LLE policy (0)", () => {
  const prx = readFileSync(new URL("../../rpcs3/Emu/Cell/lv2/sys_prx.cpp", import.meta.url), "utf8");
  assert.match(prx, /\{\s*"libfont\.sprx",\s*0\s*\}/);
  assert.match(prx, /\{\s*"libfontFT\.sprx",\s*0\s*\}/);
  assert.match(prx, /\{\s*"libfreetype\.sprx",\s*0\s*\}/);
  assert.match(prx, /\{\s*"libfreetypeTT\.sprx",\s*0\s*\}/);
});

test("Tekken 6 regression: libatrac3plus and libatxdec are paired as LLE (0) to prevent Arcade/Practice BGM teardown stall", () => {
  const prx = readFileSync(new URL("../../rpcs3/Emu/Cell/lv2/sys_prx.cpp", import.meta.url), "utf8");
  assert.match(prx, /\{\s*"libatrac3plus\.sprx",\s*0\s*\}/);
  assert.match(prx, /\{\s*"libatxdec\.sprx",\s*0\s*\}/);
});

test("Ridge Racer 7 regression: partial depth-texture blits fall back to shader blit instead of copyTextureToTexture", () => {
  const renderer = readFileSync(new URL("../public/rpcs3-webgpu-renderer.mjs", import.meta.url), "utf8");
  assert.match(renderer, /const isDepth = source\.kind === "depth" \|\| target\.kind === "depth";/);
  assert.match(renderer, /if \(sw === dw && sh === dh && \(!isDepth \|\| \(fullSubresource && source\.format === target\.format\)\)\)/);
});

test("SPUWasmRecompiler regression: rpcs3-runtime-session preserves explicit spuDecoder=asmjit under strictAot", () => {
  const session = readFileSync(new URL("../public/rpcs3-runtime-session.mjs", import.meta.url), "utf8");
  assert.match(session, /overrides\.spuDecoder === "asmjit" \? "asmjit"/);
});

test("SPU hot overlay regression: SPUThread keys hot-probe by (pc, content sig) and skips 1-shot cold blocks", () => {
  const spu = readFileSync(new URL("../../rpcs3/Emu/Cell/SPUThread.cpp", import.meta.url), "utf8");
  assert.match(spu, /atomic_t<u32> g_spu_web_hot_threshold\{4\};/);
  assert.match(spu, /struct spu_hot_probe_slot/);
  assert.match(spu, /std::array<spu_hot_probe_slot, 4096>/);
  assert.match(spu, /try_hot_overlay_compile/);
});

test("RSX WebGPU regression: front_and_back cull skips draw and onSubmittedWorkDone reports rpcs3GpuDone", () => {
  const wg = readFileSync(new URL("../../rpcs3/Emu/RSX/WG/WebGPUDirectGSRender.cpp", import.meta.url), "utf8");
  assert.match(wg, /rsx::cull_face::front_and_back/);
  assert.match(wg, /onSubmittedWorkDone[\s\S]*rpcs3GpuDone/);
  assert.match(wg, /front_face_mode == 0x0901 \? WGPUFrontFace_CCW : WGPUFrontFace_CW/);
});

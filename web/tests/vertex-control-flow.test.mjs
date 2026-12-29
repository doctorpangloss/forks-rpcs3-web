import test from "node:test";
import assert from "node:assert/strict";
import { translateRsxProgram } from "../public/rpcs3-webgpu-renderer.mjs";

function encodeVpInstr({
  d0 = 0, d1 = 0, d2 = 0, d3 = 0,
  vecOp = 0, scaOp = 0, end = false,
  iaddr = null, branchIndex = 0, brbCondTrue = false,
  cond = 7, condTest = false, condUpd0 = false, condUpd1 = false,
  dstTemp = 0x3f, scaDstTemp = 0x3f, dst = 0x1f, vecResult = false,
  vecMask = 0xf, scaMask = 0xf,
} = {}) {
  let w0 = (d0 >>> 0)
    | ((cond & 7) << 10)
    | ((condTest ? 1 : 0) << 13)
    | ((condUpd0 ? 1 : 0) << 14)
    | ((dstTemp & 0x3f) << 15)
    | ((condUpd1 ? 1 : 0) << 29)
    | ((vecResult ? 1 : 0) << 30);
  let w1 = (d1 >>> 0) | ((vecOp & 0x1f) << 22) | ((scaOp & 0x1f) << 27);
  let w2 = d2 >>> 0;
  let w3 = (d3 >>> 0)
    | (end ? 1 : 0)
    | ((dst & 0x1f) << 2)
    | ((scaDstTemp & 0x3f) << 7)
    | ((vecMask & 1) << 16) | (((vecMask >> 1) & 1) << 15) | (((vecMask >> 2) & 1) << 14) | (((vecMask >> 3) & 1) << 13)
    | ((scaMask & 1) << 20) | (((scaMask >> 1) & 1) << 19) | (((scaMask >> 2) & 1) << 18) | (((scaMask >> 3) & 1) << 17);
  if (iaddr !== null) {
    w0 = (w0 & ~(1 << 23)) | (((iaddr >> 9) & 1) << 23);
    w2 = (w2 & ~0x3f) | ((iaddr >> 3) & 0x3f);
    w3 = (w3 & 0x007fffff) | ((branchIndex & 0x1f) << 23) | ((brbCondTrue ? 1 : 0) << 28) | ((iaddr & 7) << 29);
  }
  const buf = new Uint8Array(16);
  const view = new DataView(buf.buffer);
  view.setUint32(0, w0 >>> 0, true);
  view.setUint32(4, w1 >>> 0, true);
  view.setUint32(8, w2 >>> 0, true);
  view.setUint32(12, w3 >>> 0, true);
  return buf;
}

function concat(...arrays) {
  const total = arrays.reduce((s, a) => s + a.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

// Minimal valid RSX FP: 1-instruction END NOP (16 bytes, swapped 16-bit halfwords)
function minimalFp() {
  const buf = new Uint8Array(16);
  const view = new DataView(buf.buffer);
  // word 0 = 0x00000001 (end=1, op=0 NOP) stored as swapped u16 halves
  view.setUint16(0, 0x0000, false);
  view.setUint16(2, 0x0001, false);
  return buf;
}

test("RSX_SCA_OPCODE_BRB (17) translates to WGSL checking transform_branch_bits and target PC", () => {
  // instr 0: BRB branchIndex=5, brbCondTrue=true -> iaddr=2
  // instr 1: SFL destination[0] (skipped when bit 5 set)
  // instr 2: STR destination[0], end=true
  const vp = concat(
    encodeVpInstr({ scaOp: 17, iaddr: 2, branchIndex: 5, brbCondTrue: true }),
    encodeVpInstr({ vecOp: 17, dst: 0, vecResult: true }),
    encodeVpInstr({ vecOp: 21, dst: 0, vecResult: true, end: true }),
  );
  const translated = translateRsxProgram({
    vertexProgram: vp,
    vertexProgramEntry: 0,
    vertexProgramControl: 0,
    vertexOutputMask: 1,
    fragmentProgram: minimalFp(),
    shaderControl: 0,
    textures: [],
    targetCount: 1,
  });
  assert.match(translated.code, /bitcast<u32>\(rsxVertexState\.environment\[4\]\.y\) & \(1u << 5u\)\) != 0u/);
  assert.match(translated.code, /vpPc = 2u;/);
  assert.match(translated.code, /case 2u:/);
});

test("RSX_SCA_OPCODE_CLB (18) + RET (12) + conditional BRA (8) with cc0 translate cleanly", () => {
  // instr 0: CLB branchIndex=3, brbCondTrue=false -> call iaddr=2
  // instr 1: STR destination[0], end=true
  // instr 2: SFL with condUpdateEnable0 -> sets cc0=0
  // instr 3: BRA cond=2 (EQ) -> iaddr=4
  // instr 4: RET cond=7
  const vp = concat(
    encodeVpInstr({ scaOp: 18, iaddr: 2, branchIndex: 3, brbCondTrue: false }),
    encodeVpInstr({ vecOp: 21, dst: 0, vecResult: true, end: true }),
    encodeVpInstr({ vecOp: 17, condUpd0: true }),
    encodeVpInstr({ scaOp: 8, cond: 2, iaddr: 4 }),
    encodeVpInstr({ scaOp: 12, cond: 7 }),
  );
  const translated = translateRsxProgram({
    vertexProgram: vp,
    vertexProgramEntry: 0,
    vertexProgramControl: 0,
    vertexOutputMask: 1,
    fragmentProgram: minimalFp(),
    shaderControl: 0,
    textures: [],
    targetCount: 1,
  });
  assert.match(translated.code, /vpCallStack\[vpSp\] = 1u/);
  assert.match(translated.code, /vpPc = 2u;/);
  assert.match(translated.code, /var vpCc: array<vec4f, 2>/);
  assert.match(translated.code, /any\(vpCc\[0\]\.xxxx == vec4f\(0\.0\)\)/);
  assert.match(translated.code, /vpPc = vpCallStack\[vpSp\];/);
});

test("Straight-line vertex programs without control flow omit switch/loop overhead", () => {
  const vp = concat(
    encodeVpInstr({ vecOp: 21, dst: 0, vecResult: true, end: true }),
  );
  const translated = translateRsxProgram({
    vertexProgram: vp,
    vertexProgramEntry: 0,
    vertexProgramControl: 0,
    vertexOutputMask: 1,
    fragmentProgram: minimalFp(),
    shaderControl: 0,
    textures: [],
    targetCount: 1,
  });
  assert.doesNotMatch(translated.code, /switch \(vpPc\)/);
  assert.doesNotMatch(translated.code, /var vpCc/);
});

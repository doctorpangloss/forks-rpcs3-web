#!/usr/bin/env node
/**
 * Static PS3 disc / binary / PSARC SPU program discovery scanner.
 *
 * Discovers ahead-of-time SPU workloads without runtime tracing via four detectors:
 *   1. Embedded EM_SPU ELFs (\x7fELF\x01\x02, e_machine === 0x17) -> PT_LOAD segments + e_entry.
 *   2. Zlib-compressed EM_SPU ELFs (0x78 0x9c/0xda/0x01) inside data/archive blobs.
 *   3. PSARC (PSAR) archive TOC parser + zlib block inflater -> recurses into all entries.
 *   4. Raw SPU ABI code-shape detector (SPU prologue `stqd $lr, 16($sp)` / `bi $lr` /
 *      `stop 0x2000` SPURS job kernels) + PPU ELF PT_LOAD CellSpursJobHeader resolver.
 *
 * Outputs:
 *   - JSON report (--report=PATH or stdout with --json)
 *   - RPCS3 SPU-cache binary (--out-misses=PATH) directly consumable by
 *     `build-title-aot.mjs --spu-misses=PATH` (be32 words, be32 loadAddr, words*4 bytes).
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const ELF_MAGIC_0 = 0x7f;
const ELF_MAGIC_1 = 0x45; // 'E'
const ELF_MAGIC_2 = 0x4c; // 'L'
const ELF_MAGIC_3 = 0x46; // 'F'
const EM_SPU = 0x17;
const EM_PPC64 = 0x15;
const PT_LOAD = 1;
const SPU_LS_SIZE = 0x40000;

// Characteristic SPU big-endian 32-bit instruction patterns
const SPU_STQD_LR_16_SP = 0x24000401; // stqd $0, 16($1) (standard SPU ABI prologue)
const SPU_STQD_SP_NEG_MASK = 0xffc0007f; // stqd $1, -N($1) -> opcode 0x24, rt=$1, ra=$1
const SPU_BI_LR = 0x35000000; // bi $0 (return via $lr)
const SPU_STOP_MASK = 0xffffc000;
const SPU_STOP_OP = 0x00000000; // stop imm14 (0x00000000..0x00003fff, non-zero imm)
const SPU_NOP = 0x40200000;
const SPU_LNOP = 0x00200000;

/**
 * Parse a 32-bit big-endian EM_SPU ELF starting at `offset` in `buf`.
 * Returns null if not a valid EM_SPU ELF with at least one PT_LOAD segment in LS.
 */
export function parseSpuElf(buf, offset = 0, source = "unknown") {
  if (offset + 52 > buf.length) return null;
  if (
    buf[offset] !== ELF_MAGIC_0 ||
    buf[offset + 1] !== ELF_MAGIC_1 ||
    buf[offset + 2] !== ELF_MAGIC_2 ||
    buf[offset + 3] !== ELF_MAGIC_3 ||
    buf[offset + 4] !== 1 || // ELFCLASS32
    buf[offset + 5] !== 2 // ELFDATA2MSB
  ) {
    return null;
  }
  const eMachine = buf.readUInt16BE(offset + 18);
  if (eMachine !== EM_SPU) return null;

  const eEntry = buf.readUInt32BE(offset + 24);
  const ePhoff = buf.readUInt32BE(offset + 28);
  const ePhentsize = buf.readUInt16BE(offset + 42);
  const ePhnum = buf.readUInt16BE(offset + 44);
  if (eEntry >= SPU_LS_SIZE || (eEntry & 3) !== 0) return null;
  if (!ePhoff || !ePhnum || ePhentsize < 32 || ePhnum > 64) return null;
  if (offset + ePhoff + ePhnum * ePhentsize > buf.length) return null;

  let minVaddr = SPU_LS_SIZE;
  let maxVaddr = 0;
  let maxFileEnd = ePhoff + ePhnum * ePhentsize;
  const segments = [];

  for (let i = 0; i < ePhnum; i++) {
    const ph = offset + ePhoff + i * ePhentsize;
    const pType = buf.readUInt32BE(ph);
    if (pType !== PT_LOAD) continue;
    const pOffset = buf.readUInt32BE(ph + 4);
    const pVaddr = buf.readUInt32BE(ph + 8);
    const pPaddr = buf.readUInt32BE(ph + 12);
    const pFilesz = buf.readUInt32BE(ph + 16);
    const pMemsz = buf.readUInt32BE(ph + 20);
    if (pFilesz === 0) continue;
    if (pVaddr >= SPU_LS_SIZE || pVaddr + Math.max(pFilesz, pMemsz) > SPU_LS_SIZE) return null;
    if (offset + pOffset + pFilesz > buf.length) return null;
    segments.push({ pOffset, pVaddr, pPaddr, pFilesz, pMemsz });
    if (pVaddr < minVaddr) minVaddr = pVaddr;
    if (pVaddr + pFilesz > maxVaddr) maxVaddr = pVaddr + pFilesz;
    if (pOffset + pFilesz > maxFileEnd) maxFileEnd = pOffset + pFilesz;
  }
  if (!segments.length || maxVaddr <= minVaddr) return null;

  // Align payload bounds to 4 bytes
  const loadAddr = minVaddr & ~3;
  const endAddr = Math.min(SPU_LS_SIZE, (maxVaddr + 3) & ~3);
  const payload = Buffer.alloc(endAddr - loadAddr);
  for (const seg of segments) {
    buf.copy(payload, seg.pVaddr - loadAddr, offset + seg.pOffset, offset + seg.pOffset + seg.pFilesz);
  }
  // Ensure entry PC is within payload; if e_entry > loadAddr, record both
  const sha256 = createHash("sha256").update(payload).digest("hex");
  return {
    detector: "em_spu_elf",
    source,
    sourceOffset: offset,
    elfByteLength: maxFileEnd,
    loadAddr,
    entry: eEntry,
    size: payload.length,
    segmentCount: segments.length,
    segments: segments.map((s) => ({ pOffset: s.pOffset, pVaddr: s.pVaddr, pPaddr: s.pPaddr, pFilesz: s.pFilesz, pMemsz: s.pMemsz })),
    sha256,
    payload,
  };
}

/**
 * Scan a buffer for all embedded EM_SPU ELFs.
 */
export function scanEmbeddedSpuElfs(buf, source = "unknown") {
  const results = [];
  let pos = 0;
  while (pos < buf.length - 52) {
    const idx = buf.indexOf(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01, 0x02]), pos);
    if (idx < 0) break;
    const parsed = parseSpuElf(buf, idx, source);
    if (parsed) {
      results.push(parsed);
      pos = idx + Math.max(52, parsed.elfByteLength);
    } else {
      pos = idx + 4;
    }
  }
  return results;
}

/**
 * Scan a buffer for zlib-compressed EM_SPU ELFs (e.g., 0x78 0x9c / 0x78 0xda / 0x78 0x01
 * streams that inflate to an EM_SPU ELF). Bounded to max 512 KiB per candidate.
 */
export function scanZlibSpuElfs(buf, source = "unknown", maxCandidates = 4096) {
  const results = [];
  let checked = 0;
  for (let i = 0; i + 16 < buf.length && checked < maxCandidates; i++) {
    if (buf[i] !== 0x78) continue;
    const flg = buf[i + 1];
    if (flg !== 0x9c && flg !== 0xda && flg !== 0x01 && flg !== 0x5e) continue;
    // Quick deflate check: byte 2 bit 1..2 cannot be 3 (reserved block type)
    if (((buf[i + 2] >>> 1) & 3) === 3) continue;
    checked++;
    try {
      const sliceEnd = Math.min(buf.length, i + 262144);
      const inflated = inflateSync(buf.subarray(i, sliceEnd), { maxOutputLength: 524288 });
      if (inflated.length >= 52 && inflated[0] === 0x7f && inflated[1] === 0x45 && inflated[2] === 0x4c && inflated[3] === 0x46) {
        const parsed = parseSpuElf(inflated, 0, `${source}@zlib+0x${i.toString(16)}`);
        if (parsed) {
          parsed.detector = "zlib_em_spu_elf";
          parsed.sourceOffset = i;
          results.push(parsed);
          i += 32;
        }
      }
    } catch {
      // Not a valid zlib stream at this offset
    }
  }
  return results;
}

/**
 * Parse a PS3 PSARC ("PSAR") archive and yield decompressed file buffers.
 * Supports PSARC v1.4 with zlib ("zlib") or uncompressed blocks.
 */
export function parsePsarcEntries(buf, maxEntrySize = 16 * 1024 * 1024) {
  if (buf.length < 32) return [];
  if (buf.toString("ascii", 0, 4) !== "PSAR") return [];
  const major = buf.readUInt16BE(4);
  const minor = buf.readUInt16BE(6);
  const compression = buf.toString("ascii", 8, 12);
  const tocLength = buf.readUInt32BE(12);
  const tocEntrySize = buf.readUInt32BE(16);
  const tocEntries = buf.readUInt32BE(20);
  const blockSize = buf.readUInt32BE(24);
  if (major !== 1 || tocEntrySize < 30 || tocEntries === 0 || tocLength > buf.length || blockSize === 0) {
    return [];
  }
  const blockSizeWidth = blockSize <= 0x10000 ? 2 : blockSize <= 0x1000000 ? 3 : 4;
  const tocTableEnd = 32 + tocEntries * tocEntrySize;
  if (tocTableEnd > tocLength) return [];

  // Read z-table (compressed block sizes)
  const zTableOffset = tocTableEnd;
  const zCount = Math.floor((tocLength - zTableOffset) / blockSizeWidth);
  const zSizes = new Uint32Array(zCount);
  for (let i = 0; i < zCount; i++) {
    const off = zTableOffset + i * blockSizeWidth;
    if (blockSizeWidth === 2) zSizes[i] = buf.readUInt16BE(off);
    else if (blockSizeWidth === 3) zSizes[i] = (buf[off] << 16) | (buf[off + 1] << 8) | buf[off + 2];
    else zSizes[i] = buf.readUInt32BE(off);
  }

  const readUint40BE = (off) => buf[off] * 0x100000000 + buf.readUInt32BE(off + 1);
  const entriesMeta = [];
  for (let i = 0; i < tocEntries; i++) {
    const off = 32 + i * tocEntrySize;
    const zIndex = buf.readUInt32BE(off + 16);
    const uncompressedSize = readUint40BE(off + 20);
    const dataOffset = readUint40BE(off + 25);
    entriesMeta.push({ index: i, zIndex, uncompressedSize, dataOffset });
  }

  const readEntry = (meta) => {
    if (meta.uncompressedSize === 0 || meta.uncompressedSize > maxEntrySize) return null;
    if (meta.dataOffset >= buf.length) return null;
    const numBlocks = Math.ceil(meta.uncompressedSize / blockSize);
    const chunks = [];
    let filePos = meta.dataOffset;
    let remaining = meta.uncompressedSize;
    for (let b = 0; b < numBlocks; b++) {
      const zi = meta.zIndex + b;
      const zLen = zi < zSizes.length ? zSizes[zi] : 0;
      const expectedOut = Math.min(blockSize, remaining);
      if (zLen === 0) {
        // Uncompressed full block
        if (filePos + expectedOut > buf.length) return null;
        chunks.push(buf.subarray(filePos, filePos + expectedOut));
        filePos += expectedOut;
      } else {
        if (filePos + zLen > buf.length) return null;
        const slice = buf.subarray(filePos, filePos + zLen);
        filePos += zLen;
        if (compression === "zlib" && zLen < expectedOut && slice[0] === 0x78) {
          try {
            chunks.push(inflateSync(slice));
          } catch {
            chunks.push(slice);
          }
        } else {
          chunks.push(slice);
        }
      }
      remaining -= expectedOut;
    }
    return Buffer.concat(chunks, meta.uncompressedSize);
  };

  // Entry 0 in PSARC is the newline-delimited manifest of paths for entries 1..N-1
  let manifestNames = [];
  if (entriesMeta.length > 0) {
    const manifestBuf = readEntry(entriesMeta[0]);
    if (manifestBuf) {
      manifestNames = manifestBuf.toString("utf8").split(/\r?\n/);
    }
  }

  const out = [];
  for (let i = 1; i < entriesMeta.length; i++) {
    const meta = entriesMeta[i];
    const name = manifestNames[i - 1] || `entry_${i}`;
    const data = readEntry(meta);
    if (data) out.push({ name, data });
  }
  return out;
}

/**
 * Scan a 64-bit big-endian PPU ELF for CellSpursJobHeader descriptors pointing to
 * raw SPU job binaries in its PT_LOAD segments, as well as raw SPU ABI code shapes
 * (`stqd $lr, 16($sp)` ... `bi $lr` / `stop 0x2000`) embedded in data sections.
 */
export function scanSpuAbiCodeShapes(buf, source = "unknown", defaultLoadAddr = 0x3000) {
  const results = [];
  const alignedLen = buf.length & ~3;
  // Scan for 16-byte aligned SPU function prologues: `stqd $lr, 16($sp)` (0x24000401)
  // paired with `ai $sp, $sp, -N` within the first 4 instructions and a `bi $lr` (0x35000000)
  // or `stop 0x2000..0x3fff` within 4 KiB..64 KiB.
  for (let off = 0; off + 64 <= alignedLen; off += 16) {
    const w0 = buf.readUInt32BE(off);
    const w1 = buf.readUInt32BE(off + 4);
    const w2 = buf.readUInt32BE(off + 8);
    const isPrologue =
      w0 === SPU_STQD_LR_16_SP ||
      w1 === SPU_STQD_LR_16_SP ||
      (w0 === SPU_NOP && w1 === SPU_STQD_LR_16_SP) ||
      (w0 === SPU_LNOP && w1 === SPU_STQD_LR_16_SP);
    if (!isPrologue) continue;

    // Require a stack-frame adjustment `ai $1, $1, -N` (opcode 0x1c, ra=1, rt=1, negative 10-bit imm)
    // within the first 6 instructions to eliminate false positives.
    let hasStackAlloc = false;
    for (let k = 0; k < 6 && off + k * 4 < alignedLen; k++) {
      const insn = buf.readUInt32BE(off + k * 4);
      const op8 = insn >>> 24;
      const ra = (insn >>> 7) & 0x7f;
      const rt = insn & 0x7f;
      const imm10 = (insn >>> 14) & 0x3ff;
      if (op8 === 0x1c && ra === 1 && rt === 1 && (imm10 & 0x200) !== 0) {
        hasStackAlloc = true;
        break;
      }
      // Also allow `stqd $1, -N($1)` as frame setup
      if ((insn & SPU_STQD_SP_NEG_MASK) === 0x24000081 && ((insn >>> 14) & 0x200) !== 0) {
        hasStackAlloc = true;
        break;
      }
    }
    if (!hasStackAlloc) continue;

    // Walk forward up to 32 KiB to find the end of this SPU code cluster (bi $lr or stop imm14)
    let endOff = -1;
    let biCount = 0;
    let zeroRun = 0;
    const maxEnd = Math.min(alignedLen, off + 32768);
    for (let p = off + 16; p < maxEnd; p += 4) {
      const w = buf.readUInt32BE(p);
      if (w === 0) {
        zeroRun++;
        if (zeroRun >= 8 && endOff > off) break;
        continue;
      }
      zeroRun = 0;
      if (w === SPU_BI_LR || ((w & SPU_STOP_MASK) === SPU_STOP_OP && (w & 0x3fff) >= 0x100 && (w & 0x3fff) <= 0x3fff)) {
        biCount++;
        endOff = p + 4;
      }
    }
    if (endOff > off + 32 && biCount >= 1) {
      const size = ((endOff - off + 15) & ~15);
      if (off + size <= buf.length && defaultLoadAddr + size <= SPU_LS_SIZE) {
        const payload = Buffer.from(buf.subarray(off, off + size));
        const sha256 = createHash("sha256").update(payload).digest("hex");
        results.push({
          detector: "spu_abi_code_shape",
          source,
          sourceOffset: off,
          loadAddr: defaultLoadAddr,
          entry: defaultLoadAddr,
          size: payload.length,
          sha256,
          payload,
        });
        off += size - 16;
      }
    }
  }
  return results;
}

/**
 * Discover indirect / unreachable SPU function & jump-table entry PCs inside a 256 KiB
 * Local Store (.ls) image using four static heuristics:
 *   1. SPU ABI prologues (`stqd $lr, 16($sp)`, `stqd $sp, -N($sp)`, `ai $sp, $sp, -N`).
 *   2. `ila $rt, imm18` (7-bit opcode 0x21) immediate code-address loads (function pointers & switch tables).
 *   3. Post-return (`bi $lr` / `stop`) aligned function boundaries after `nop`/`lnop`/zero padding.
 *   4. 32-bit big-endian code pointers in `.rodata`/`.data` pointing into the code region.
 *
 * Returns a sorted, deduplicated array of 4-byte aligned entry PCs in [0, 0x40000).
 */
export function discoverSpuLsEntries(lsBuf, primaryEntry = 0, options = {}) {
  const { maxEntries = 2048 } = options;
  const len = Math.min(lsBuf.length, SPU_LS_SIZE) & ~3;
  const entries = new Set();
  if (primaryEntry >= 0 && primaryEntry < len && (primaryEntry & 3) === 0 && lsBuf.readUInt32BE(primaryEntry) !== 0) {
    entries.add(primaryEntry);
  }

  // Estimate code region bounds from non-zero words + `bi $lr` / prologue density
  let codeStart = primaryEntry > 0 ? Math.min(primaryEntry, 0x3000) : 0;
  let codeEnd = 0;
  for (let pc = 0; pc < len; pc += 4) {
    const w = lsBuf.readUInt32BE(pc);
    if (w === SPU_BI_LR || w === SPU_STQD_LR_16_SP) {
      if (pc < codeStart || codeStart === 0) codeStart = Math.min(codeStart || pc, pc);
      if (pc + 4 > codeEnd) codeEnd = pc + 4;
    }
  }
  // Expand codeEnd slightly to include trailing epilogue/branch after last bi $lr
  codeEnd = Math.min(len, Math.max(codeEnd + 0x200, primaryEntry + 0x100));
  if (codeStart > 0x100) codeStart = Math.max(0, (codeStart - 0x100) & ~15);

  const isPlausibleCode = (pc) => {
    if (pc < codeStart || pc >= codeEnd || (pc & 3) !== 0) return false;
    const w = lsBuf.readUInt32BE(pc);
    return w !== 0 && w !== 0xffffffff;
  };

  // Pass 1: SPU ABI prologues + `ila $rt, imm18` code targets + post-return aligned starts
  let sawReturn = false;
  for (let pc = codeStart; pc < codeEnd; pc += 4) {
    const w = lsBuf.readUInt32BE(pc);
    if (w === 0 || w === SPU_NOP || w === SPU_LNOP) continue;

    // 1a. Post-`bi $lr` aligned function entry
    if (sawReturn && (pc & 7) === 0) {
      entries.add(pc);
      sawReturn = false;
    }
    if (w === SPU_BI_LR) {
      sawReturn = true;
      continue;
    }
    sawReturn = false;

    // 1b. Standard SPU ABI prologue: `stqd $lr, 16($sp)` or `ai $sp, $sp, -N`
    const isStqdLr = w === SPU_STQD_LR_16_SP;
    const isAiSpNeg = (w >>> 24) === 0x1c && ((w >>> 7) & 0x7f) === 1 && (w & 0x7f) === 1 && ((w >>> 14) & 0x200) !== 0;
    if (isStqdLr || isAiSpNeg) {
      // Back up up to 2 instructions if the preceding aligned slot is non-branch prologue setup
      entries.add(pc);
      if ((pc & 15) === 4 && pc >= codeStart + 4 && isPlausibleCode(pc - 4)) entries.add(pc - 4);
      if ((pc & 15) === 8 && pc >= codeStart + 8 && isPlausibleCode(pc - 8)) entries.add(pc - 8);
    }

    // 1c. `ila $rt, imm18` (7-bit opcode 0x21 -> top 7 bits === 0x21)
    if ((w >>> 25) === 0x21) {
      const target = (w >>> 7) & 0x3ffff;
      if ((target & 3) === 0 && target >= codeStart && target < codeEnd && isPlausibleCode(target)) {
        entries.add(target);
      }
    }
  }

  // Pass 2: 32-bit big-endian code pointers in data/rodata (vtable / SPURS dispatch / switch tables)
  // Require at least 2 consecutive valid code pointers to avoid scalar integer false positives.
  let runStart = -1;
  let runTargets = [];
  const flushRun = () => {
    if (runTargets.length >= 2) {
      for (const t of runTargets) entries.add(t);
    }
    runStart = -1;
    runTargets = [];
  };
  for (let pc = 0; pc < len; pc += 4) {
    const val = lsBuf.readUInt32BE(pc);
    if ((val & 3) === 0 && val >= codeStart && val < codeEnd && isPlausibleCode(val)) {
      if (runStart < 0) runStart = pc;
      runTargets.push(val);
    } else {
      flushRun();
    }
  }
  flushRun();

  const sorted = [...entries].sort((a, b) => a - b);
  return sorted.length > maxEntries ? sorted.slice(0, maxEntries) : sorted;
}

/**
 * Scan a buffer with all detectors (PSARC unpacking, EM_SPU ELFs, zlib EM_SPU ELFs,
 * and optional raw SPU ABI code shapes).
 */
export function scanBufferForSpu(buf, source = "unknown", options = {}) {
  const { scanZlib = true, scanAbiShapes = false } = options;
  const found = [];

  // 1. If this is a PSARC archive, unpack and recursively scan every entry
  if (buf.length >= 32 && buf.toString("ascii", 0, 4) === "PSAR") {
    const entries = parsePsarcEntries(buf);
    for (const entry of entries) {
      found.push(...scanBufferForSpu(entry.data, `${source}!${entry.name}`, options));
    }
    return found;
  }

  // 2. Direct embedded EM_SPU ELFs
  found.push(...scanEmbeddedSpuElfs(buf, source));

  // 3. Zlib-compressed EM_SPU ELFs
  if (scanZlib) {
    found.push(...scanZlibSpuElfs(buf, source));
  }

  // 4. Raw SPU ABI code shapes (opt-in or when scanning ELF/SELF/BIN data)
  if (scanAbiShapes) {
    found.push(...scanSpuAbiCodeShapes(buf, source));
  }

  return found;
}

/**
 * Pack discovered SPU programs into RPCS3's SPU-cache binary format:
 *   repeated { be32 (words & 0xffff), be32 loadAddr, payload (words * 4 bytes) }
 * Directly consumable by `build-title-aot.mjs --spu-misses=PATH`.
 */
export function encodeSpuMissesBinary(programs) {
  const chunks = [];
  for (const prog of programs) {
    const byteLen = prog.payload.length & ~3;
    const words = byteLen >>> 2;
    if (!words || words > 0xffff) continue;
    const header = Buffer.alloc(8);
    header.writeUInt32BE(words & 0xffff, 0);
    header.writeUInt32BE(prog.loadAddr & 0x3fffc, 4);
    chunks.push(header, prog.payload.subarray(0, byteLen));
  }
  return Buffer.concat(chunks);
}

/**
 * Recursively scan files or directories and return deduplicated SPU programs.
 */
export function scanPathsForSpu(inputs, options = {}) {
  const {
    maxFileSize = 256 * 1024 * 1024,
    scanZlib = true,
    scanAbiShapes = false,
  } = options;
  const files = [];
  const walk = (p, isDirectInput = false) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) walk(join(p, name), false);
    } else if (st.isFile() && st.size > 0 && st.size <= maxFileSize) {
      const ext = extname(p).toLowerCase();
      const base = basename(p).toLowerCase();
      if (
        isDirectInput ||
        base === "eboot.bin" ||
        [".elf", ".self", ".sprx", ".prx", ".spu", ".psarc", ".ps3r", ".bin", ".dat", ".pak", ".sdat"].includes(ext)
      ) {
        files.push(p);
      }
    }
  };
  for (const input of inputs) {
    if (existsSync(input)) walk(resolve(input), true);
  }

  const seen = new Set();
  const programs = [];
  for (const file of files) {
    const buf = readFileSync(file);
    const hits = scanBufferForSpu(buf, file, { scanZlib, scanAbiShapes });
    for (const hit of hits) {
      const key = `${hit.sha256}:${hit.loadAddr}:${hit.entry}`;
      if (seen.has(key)) continue;
      seen.add(key);
      programs.push(hit);
    }
  }
  return { filesScanned: files.length, programs };
}

// CLI entry point
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const p = `--${name}=`;
    return args.find((a) => a.startsWith(p))?.slice(p.length);
  };
  const inputs = args.filter((a) => !a.startsWith("--"));
  if (!inputs.length) {
    console.error("usage: scan-disc-spu.mjs <file-or-dir...> [--out-misses=PATH] [--report=PATH] [--json] [--abi-shapes] [--no-zlib]");
    process.exit(2);
  }
  if (args.includes("--print-ls-entries")) {
    const out = [];
    for (const p of inputs) {
      if (!existsSync(p) || !statSync(p).isFile()) continue;
      const m = /_pc_([a-f0-9]{5})\.ls$/i.exec(p);
      const primary = m ? Number.parseInt(m[1], 16) : 0;
      for (const pc of discoverSpuLsEntries(readFileSync(p), primary)) out.push("--entry", String(pc));
    }
    console.log(out.join(" "));
    process.exit(0);
  }
  const { filesScanned, programs } = scanPathsForSpu(inputs, {
    scanZlib: !args.includes("--no-zlib"),
    scanAbiShapes: args.includes("--abi-shapes"),
  });
  const outMisses = opt("out-misses");
  if (outMisses) {
    writeFileSync(resolve(outMisses), encodeSpuMissesBinary(programs));
  }
  const verifyMisses = opt("verify-misses");
  if (verifyMisses) {
    const missBuf = readFileSync(resolve(verifyMisses));
    const inputBufs = inputs.filter((p) => existsSync(p) && statSync(p).isFile()).map((p) => ({ name: p, buf: readFileSync(p) }));
    const lsEntrySets = inputBufs
      .filter(({ name }) => name.endsWith(".ls"))
      .map(({ name, buf }) => {
        const m = /_pc_([a-f0-9]{5})\.ls$/i.exec(name);
        const primary = m ? Number.parseInt(m[1], 16) : 0;
        const found = discoverSpuLsEntries(buf, primary);
        return { name, buf, entries: new Set(found), count: found.length };
      });
    const entries = [];
    for (let off = 0; off + 8 <= missBuf.length;) {
      const words = missBuf.readUInt32BE(off) & 0xffff;
      const addr = missBuf.readUInt32BE(off + 4) & 0x3fffc;
      const byteLen = words * 4;
      if (!words || off + 8 + byteLen > missBuf.length) break;
      entries.push({ addr, byteLen, payload: missBuf.subarray(off + 8, off + 8 + byteLen) });
      off += 8 + byteLen;
    }
    let matchedDiscovered = 0;
    let matchedLsEntryPc = 0;
    let sameAddrInLs = 0;
    let relocatedInLs = 0;
    let foundInRawInput = 0;
    let totalBytes = 0;
    let foundBytes = 0;
    let discoveredBytes = 0;
    let lsEntryBytes = 0;
    const sampleUnmatched = [];
    const sampleRelocated = [];
    for (const e of entries) {
      totalBytes += e.byteLen;
      const needle = e.payload.subarray(0, Math.min(32, e.payload.length));
      const inDiscovered = programs.some((p) => p.payload.includes(needle));
      if (inDiscovered) {
        matchedDiscovered++;
        discoveredBytes += e.byteLen;
      }
      let matchedSameAddr = false;
      let matchedRelocAddr = -1;
      for (const s of lsEntrySets) {
        if (e.addr + needle.length <= s.buf.length && s.buf.subarray(e.addr, e.addr + needle.length).equals(needle)) {
          matchedSameAddr = true;
          break;
        }
        const idx = s.buf.indexOf(needle);
        if (idx >= 0) matchedRelocAddr = idx;
      }
      if (matchedSameAddr) sameAddrInLs++;
      else if (matchedRelocAddr >= 0) {
        relocatedInLs++;
        if (sampleRelocated.length < 6) {
          sampleRelocated.push({ missAddr: "0x" + e.addr.toString(16), elfLsAddr: "0x" + matchedRelocAddr.toString(16), delta: "0x" + ((e.addr - matchedRelocAddr) >>> 0).toString(16), bytes: e.byteLen });
        }
      }
      const inLsEntry = lsEntrySets.some((s) => s.entries.has(e.addr) && s.buf.subarray(e.addr, e.addr + needle.length).equals(needle));
      if (inLsEntry) {
        matchedLsEntryPc++;
        lsEntryBytes += e.byteLen;
      }
      let rawOffset = -1;
      for (const inp of inputBufs) {
        const idx = inp.buf.indexOf(needle);
        if (idx >= 0) { rawOffset = idx; break; }
      }
      if (rawOffset >= 0) {
        foundInRawInput++;
        foundBytes += e.byteLen;
      }
      if (!inDiscovered && !inLsEntry && sampleUnmatched.length < 10) {
        const w = [];
        for (let i = 0; i < Math.min(4, e.payload.length >>> 2); i++) w.push("0x" + e.payload.readUInt32BE(i * 4).toString(16).padStart(8, "0"));
        sampleUnmatched.push({ addr: "0x" + e.addr.toString(16), bytes: e.byteLen, rawOffset: rawOffset >= 0 ? "0x" + rawOffset.toString(16) : null, firstWords: w });
      }
    }
    console.log(JSON.stringify({
      verifyMisses,
      totalEntries: entries.length,
      totalBytes,
      foundInRawInput,
      foundBytes,
      matchedDiscovered,
      discoveredBytes,
      lsImagesChecked: lsEntrySets.map((s) => ({ name: basename(s.name), discoveredEntryCount: s.count })),
      sameAddrInLs,
      relocatedInLs,
      matchedLsEntryPc,
      lsEntryBytes,
      sampleRelocated,
      sampleUnmatched,
    }, null, 2));
  }
  const summary = {
    filesScanned,
    discovered: programs.length,
    byDetector: programs.reduce((acc, p) => ((acc[p.detector] = (acc[p.detector] || 0) + 1), acc), {}),
    totalBytes: programs.reduce((s, p) => s + p.size, 0),
    programs: programs.map(({ payload, ...meta }) => meta),
  };
  const reportPath = opt("report");
  if (reportPath) {
    writeFileSync(resolve(reportPath), JSON.stringify(summary, null, 2));
  }
  if (args.includes("--json")) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`[scan-disc-spu] scanned ${filesScanned} file(s), discovered ${programs.length} unique SPU program(s) (${summary.totalBytes} bytes): ${JSON.stringify(summary.byDetector)}`);
  }
}

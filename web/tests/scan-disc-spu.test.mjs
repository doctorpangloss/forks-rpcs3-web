import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import {
  discoverSpuLsEntries,
  encodeSpuMissesBinary,
  parsePsarcEntries,
  parseSpuElf,
  scanBufferForSpu,
  scanEmbeddedSpuElfs,
  scanSpuAbiCodeShapes,
  scanZlibSpuElfs,
} from "../scripts/scan-disc-spu.mjs";

/**
 * Construct a minimal valid 32-bit big-endian EM_SPU ELF with one PT_LOAD segment.
 */
function buildMinimalSpuElf(loadAddr = 0x3000, entry = 0x3000, codeWords = [0x24000401, 0x1cffc081, 0x35000000, 0x40200000]) {
  const phOff = 52;
  const segOff = 128;
  const codeBytes = codeWords.length * 4;
  const buf = Buffer.alloc(segOff + codeBytes);
  // ELF header
  buf.write("\x7fELF", 0, "binary");
  buf[4] = 1; // ELFCLASS32
  buf[5] = 2; // ELFDATA2MSB
  buf[6] = 1; // EV_CURRENT
  buf.writeUInt16BE(2, 16); // ET_EXEC
  buf.writeUInt16BE(0x17, 18); // EM_SPU
  buf.writeUInt32BE(1, 20); // EV_CURRENT
  buf.writeUInt32BE(entry, 24); // e_entry
  buf.writeUInt32BE(phOff, 28); // e_phoff
  buf.writeUInt16BE(52, 40); // e_ehsize
  buf.writeUInt16BE(32, 42); // e_phentsize
  buf.writeUInt16BE(1, 44); // e_phnum
  // PT_LOAD program header
  buf.writeUInt32BE(1, phOff); // p_type = PT_LOAD
  buf.writeUInt32BE(segOff, phOff + 4); // p_offset
  buf.writeUInt32BE(loadAddr, phOff + 8); // p_vaddr
  buf.writeUInt32BE(loadAddr, phOff + 12); // p_paddr
  buf.writeUInt32BE(codeBytes, phOff + 16); // p_filesz
  buf.writeUInt32BE(codeBytes, phOff + 20); // p_memsz
  buf.writeUInt32BE(5, phOff + 24); // PF_R | PF_X
  buf.writeUInt32BE(16, phOff + 28); // p_align
  for (let i = 0; i < codeWords.length; i++) {
    buf.writeUInt32BE(codeWords[i] >>> 0, segOff + i * 4);
  }
  return buf;
}

/**
 * Construct a minimal valid PSARC v1.4 archive containing zlib-compressed files.
 */
function buildMinimalPsarc(files) {
  const blockSize = 65536;
  const manifest = Buffer.from(files.map((f) => f.name).join("\n"), "utf8");
  const allEntries = [manifest, ...files.map((f) => f.data)];
  const tocEntrySize = 30;
  const tocEntries = allEntries.length;
  const compressedBlocks = [];
  const zSizes = [];
  const entryMeta = [];

  for (const data of allEntries) {
    const zIndex = zSizes.length;
    const z = deflateSync(data);
    const useZlib = z.length < data.length;
    const block = useZlib ? z : data;
    zSizes.push(useZlib ? block.length : 0);
    compressedBlocks.push(block);
    entryMeta.push({ zIndex, uncompressedSize: data.length, block });
  }

  const tocLength = 32 + tocEntries * tocEntrySize + zSizes.length * 2;
  let dataOffset = tocLength;
  for (const m of entryMeta) {
    m.dataOffset = dataOffset;
    dataOffset += m.block.length;
  }

  const out = Buffer.alloc(dataOffset);
  out.write("PSAR", 0, "ascii");
  out.writeUInt16BE(1, 4);
  out.writeUInt16BE(4, 6);
  out.write("zlib", 8, "ascii");
  out.writeUInt32BE(tocLength, 12);
  out.writeUInt32BE(tocEntrySize, 16);
  out.writeUInt32BE(tocEntries, 20);
  out.writeUInt32BE(blockSize, 24);
  out.writeUInt32BE(0, 28);

  for (let i = 0; i < tocEntries; i++) {
    const off = 32 + i * tocEntrySize;
    const m = entryMeta[i];
    out.writeUInt32BE(m.zIndex, off + 16);
    out[off + 20] = Math.floor(m.uncompressedSize / 0x100000000);
    out.writeUInt32BE(m.uncompressedSize >>> 0, off + 21);
    out[off + 25] = Math.floor(m.dataOffset / 0x100000000);
    out.writeUInt32BE(m.dataOffset >>> 0, off + 26);
  }
  const zTableOff = 32 + tocEntries * tocEntrySize;
  for (let i = 0; i < zSizes.length; i++) {
    out.writeUInt16BE(zSizes[i], zTableOff + i * 2);
  }
  for (const m of entryMeta) {
    m.block.copy(out, m.dataOffset);
  }
  return out;
}

test("parseSpuElf and scanEmbeddedSpuElfs extract EM_SPU ELF embedded inside a PPU blob", () => {
  const spuElf = buildMinimalSpuElf(0x3000, 0x3000);
  const blob = Buffer.concat([Buffer.alloc(256, 0xaa), spuElf, Buffer.alloc(128, 0x55)]);
  const parsed = parseSpuElf(spuElf, 0, "unit");
  assert.ok(parsed);
  assert.equal(parsed.loadAddr, 0x3000);
  assert.equal(parsed.entry, 0x3000);
  assert.equal(parsed.size, 16);

  const hits = scanEmbeddedSpuElfs(blob, "blob.bin");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sourceOffset, 256);
  assert.equal(hits[0].loadAddr, 0x3000);
});

test("scanZlibSpuElfs discovers zlib-compressed EM_SPU ELFs inside data blobs", () => {
  const spuElf = buildMinimalSpuElf(0xc000, 0xc004, [0x40200000, 0x24000401, 0x1cffc081, 0x35000000]);
  const compressed = deflateSync(spuElf);
  const blob = Buffer.concat([Buffer.alloc(64, 0x11), compressed, Buffer.alloc(64, 0x22)]);
  const hits = scanZlibSpuElfs(blob, "data.bin");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].detector, "zlib_em_spu_elf");
  assert.equal(hits[0].loadAddr, 0xc000);
  assert.equal(hits[0].entry, 0xc004);
});

test("parsePsarcEntries unpacks PSARC v1.4 and scanBufferForSpu discovers nested SPU ELFs", () => {
  const spuElf = buildMinimalSpuElf(0x5000, 0x5000);
  const psarc = buildMinimalPsarc([
    { name: "jobs/physics.spu.elf", data: spuElf },
    { name: "readme.txt", data: Buffer.from("hello ps3", "utf8") },
  ]);
  const entries = parsePsarcEntries(psarc);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, "jobs/physics.spu.elf");
  assert.deepEqual(entries[0].data, spuElf);

  const hits = scanBufferForSpu(psarc, "game.psarc");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].source, "game.psarc!jobs/physics.spu.elf");
  assert.equal(hits[0].loadAddr, 0x5000);
});

test("scanSpuAbiCodeShapes detects raw stripped SPU ABI prologues + bi $lr", () => {
  const raw = Buffer.alloc(256, 0);
  // 16-byte aligned SPU function at offset 0x20:
  // stqd $lr, 16($sp); ai $sp, $sp, -64; nop; lnop; ...; bi $lr
  const words = [
    0x24000401, // stqd $0, 16($1)
    0x1cff0081, // ai $1, $1, -64
    0x40200000, // nop
    0x00200000, // lnop
    0x40200000, // nop
    0x00200000, // lnop
    0x40200000, // nop
    0x00200000, // lnop
    0x40200000, // nop
    0x35000000, // bi $0
  ];
  for (let i = 0; i < words.length; i++) raw.writeUInt32BE(words[i], 0x20 + i * 4);
  const hits = scanSpuAbiCodeShapes(raw, "stripped.bin", 0x3000);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].detector, "spu_abi_code_shape");
  assert.equal(hits[0].sourceOffset, 0x20);
  assert.equal(hits[0].loadAddr, 0x3000);
  assert.ok(hits[0].size >= 40);
});

test("encodeSpuMissesBinary emits RPCS3 SPU-cache format compatible with build-title-aot.mjs", () => {
  const spuElf = buildMinimalSpuElf(0x3000, 0x3000);
  const parsed = parseSpuElf(spuElf, 0, "unit");
  const bin = encodeSpuMissesBinary([parsed]);
  assert.equal(bin.length, 8 + 16);
  assert.equal(bin.readUInt32BE(0), 4); // 4 words
  assert.equal(bin.readUInt32BE(4), 0x3000); // loadAddr
});

test("discoverSpuLsEntries finds indirect SPU entries via prologues, ila targets, post-return alignment, and pointer tables", () => {
  const ls = Buffer.alloc(0x40000);
  // Primary entry at 0x3000: ila $3, 0x3040; nop; bi $lr
  const ila0x3040 = (0x21 << 25) | (0x3040 << 7) | 3;
  ls.writeUInt32BE(ila0x3040 >>> 0, 0x3000);
  ls.writeUInt32BE(0x40200000, 0x3004); // nop
  ls.writeUInt32BE(0x35000000, 0x3008); // bi $lr
  ls.writeUInt32BE(0x00200000, 0x300c); // lnop

  // Post-return aligned unreachable function at 0x3010
  ls.writeUInt32BE(0x24000401, 0x3010); // stqd $lr, 16($sp)
  ls.writeUInt32BE(0x1cffc081, 0x3014); // ai $sp, $sp, -16
  ls.writeUInt32BE(0x35000000, 0x3018); // bi $lr

  // Indirect ila target at 0x3040
  ls.writeUInt32BE(0x40200000, 0x3040);
  ls.writeUInt32BE(0x35000000, 0x3044);

  // Vtable/dispatch pointer table at 0x3100 pointing to 0x3060 and 0x3080
  ls.writeUInt32BE(0x40200000, 0x3060);
  ls.writeUInt32BE(0x35000000, 0x3064);
  ls.writeUInt32BE(0x40200000, 0x3080);
  ls.writeUInt32BE(0x35000000, 0x3084);
  ls.writeUInt32BE(0x3060, 0x3100);
  ls.writeUInt32BE(0x3080, 0x3104);

  const entries = discoverSpuLsEntries(ls, 0x3000);
  assert.ok(entries.includes(0x3000), "includes primary entry");
  assert.ok(entries.includes(0x3010), "includes post-return + prologue entry");
  assert.ok(entries.includes(0x3040), "includes ila indirect target");
  assert.ok(entries.includes(0x3060), "includes pointer table entry 0");
  assert.ok(entries.includes(0x3080), "includes pointer table entry 1");
});

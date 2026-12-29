import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { crc32, inflateRawSync } from "node:zlib";
import { ZipWriter } from "../../src/notes/export/zip.js";

interface ParsedZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  data: Buffer;
}

/** Minimal PKZIP reader for verifying ZipWriter output (local headers, data descriptors, central directory and EOCD). */
function parseZip(buf: Buffer): ParsedZipEntry[] {
  // Find EOCD at the end (no comment).
  const eocdOffset = buf.length - 22;
  expect(buf.readUInt32LE(eocdOffset)).toBe(0x06054b50);
  const count = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const out: ParsedZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;

    // Verify matching local file header.
    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    expect(data.length).toBe(uncompSize);
    expect(crc32(data) >>> 0).toBe(crc);

    if ((flags & 0x0008) !== 0) {
      const ddOffset = dataStart + compSize;
      expect(buf.readUInt32LE(ddOffset)).toBe(0x08074b50);
      expect(buf.readUInt32LE(ddOffset + 4)).toBe(crc);
      expect(buf.readUInt32LE(ddOffset + 8)).toBe(compSize);
      expect(buf.readUInt32LE(ddOffset + 12)).toBe(uncompSize);
    }

    out.push({ name, flags, method, crc, data });
  }
  expect(p).toBe(eocdOffset);
  return out;
}

async function buildZip(run: (w: ZipWriter) => Promise<void>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const stream = new PassThrough();
  stream.on("data", (c: Buffer) => chunks.push(c));
  const writer = new ZipWriter(stream, { mtime: new Date("2026-12-29T08:00:00Z") });
  await run(writer);
  await writer.finish();
  return Buffer.concat(chunks);
}

describe("ZipWriter", () => {
  it("packs UTF-8 buffer entries (compressed and empty) and streaming disk files into a valid PKZIP archive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "knb-zip-test-"));
    try {
      const binPath = join(dir, "sample.bin");
      const binData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 1024 }, (_, i) => i % 256)]);
      writeFileSync(binPath, binData);

      const mdText = "# 會議紀錄\n\n" + "這是一段可壓縮的重複內容。\n".repeat(40);
      const archive = await buildZip(async w => {
        await w.addBuffer("會議紀錄.md", Buffer.from(mdText, "utf8"));
        await w.addBuffer("assets/empty.txt", Buffer.alloc(0));
        await w.addFile("assets/圖片 (2).png", binPath);
      });

      const entries = parseZip(archive);
      expect(entries.map(e => e.name)).toEqual(["會議紀錄.md", "assets/empty.txt", "assets/圖片 (2).png"]);
      expect(entries[0]!.flags & 0x0800).toBe(0x0800);
      expect(entries[0]!.method).toBe(8);
      expect(entries[0]!.data.toString("utf8")).toBe(mdText);

      expect(entries[1]!.method).toBe(0);
      expect(entries[1]!.data.length).toBe(0);

      expect(entries[2]!.flags & 0x0808).toBe(0x0808);
      expect(entries[2]!.method).toBe(0);
      expect(entries[2]!.data.equals(binData)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

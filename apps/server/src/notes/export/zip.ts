import { createReadStream } from "node:fs";
import type { Writable } from "node:stream";
import { crc32, deflateRawSync } from "node:zlib";

const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
// Regular file 0644 in Unix external file attributes (high 16 bits).
const UNIX_FILE_ATTRS = (0o100644 << 16) >>> 0;

interface ZipEntry {
  nameBytes: Buffer;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  localHeaderOffset: number;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(Math.max(date.getUTCFullYear(), 1980), 2107);
  const dosTime = ((date.getUTCHours() & 0x1f) << 11) | ((date.getUTCMinutes() & 0x3f) << 5) | ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getUTCMonth() + 1) & 0x0f) << 5) | (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function writeChunk(out: Writable, buf: Buffer): Promise<void> {
  if (out.destroyed || out.writableEnded) return Promise.reject(new Error("zip stream closed"));
  if (out.write(buf)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("zip stream closed"));
    };
    const cleanup = () => {
      out.off("drain", onDrain);
      out.off("error", onError);
      out.off("close", onClose);
    };
    out.once("drain", onDrain);
    out.once("error", onError);
    out.once("close", onClose);
  });
}

function endStream(out: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      if (out.writableFinished) resolve();
      else reject(new Error("zip stream closed before finish"));
    };
    const cleanup = () => {
      out.off("finish", onFinish);
      out.off("error", onError);
      out.off("close", onClose);
    };
    out.once("finish", onFinish);
    out.once("error", onError);
    out.once("close", onClose);
    out.end();
  });
}

export class ZipAbortError extends Error {
  override name = "ZipAbortError";
}

/**
 * Minimal PKZIP 2.0 streaming writer for single-note exports (well within 32-bit ZIP limits).
 * Buffer entries use DEFLATE by default; disk files stream via STORE with a data descriptor so
 * large attachments are never buffered whole in memory.
 */
export class ZipWriter {
  private readonly entries: ZipEntry[] = [];
  private offset = 0;
  private readonly dosTime: number;
  private readonly dosDate: number;
  private readonly signal?: AbortSignal;
  private streamError: Error | null = null;

  constructor(
    private readonly out: Writable,
    opts: { mtime?: Date; signal?: AbortSignal } = {},
  ) {
    const { dosTime, dosDate } = toDosTimeDate(opts.mtime ?? new Date());
    this.dosTime = dosTime;
    this.dosDate = dosDate;
    this.signal = opts.signal;
    this.out.on("error", (err: Error) => {
      this.streamError ??= err;
    });
  }

  private checkAborted(): void {
    if (this.signal?.aborted) throw new ZipAbortError("ZIP packing aborted.");
  }

  private async emit(buf: Buffer): Promise<void> {
    this.checkAborted();
    if (this.streamError) throw this.streamError;
    await writeChunk(this.out, buf);
    this.offset += buf.length;
  }

  async addBuffer(name: string, data: Buffer, opts: { compress?: boolean } = {}): Promise<void> {
    const nameBytes = Buffer.from(name, "utf8");
    const checksum = crc32(data) >>> 0;
    const useDeflate = opts.compress !== false && data.length > 0;
    const payload = useDeflate ? deflateRawSync(data) : data;
    const method = useDeflate && payload.length < data.length ? METHOD_DEFLATE : METHOD_STORE;
    const body = method === METHOD_DEFLATE ? payload : data;
    const flags = FLAG_UTF8;
    const localHeaderOffset = this.offset;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(this.dosTime, 10);
    header.writeUInt16LE(this.dosDate, 12);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);

    await this.emit(header);
    await this.emit(nameBytes);
    if (body.length > 0) await this.emit(body);

    this.entries.push({
      nameBytes,
      flags,
      method,
      dosTime: this.dosTime,
      dosDate: this.dosDate,
      crc: checksum,
      compSize: body.length,
      uncompSize: data.length,
      localHeaderOffset,
    });
  }

  async addFile(name: string, filePath: string): Promise<void> {
    const nameBytes = Buffer.from(name, "utf8");
    const flags = FLAG_UTF8 | FLAG_DATA_DESCRIPTOR;
    const method = METHOD_STORE;
    const localHeaderOffset = this.offset;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(this.dosTime, 10);
    header.writeUInt16LE(this.dosDate, 12);
    header.writeUInt32LE(0, 14);
    header.writeUInt32LE(0, 18);
    header.writeUInt32LE(0, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);

    await this.emit(header);
    await this.emit(nameBytes);

    let checksum = 0;
    let size = 0;
    const src = createReadStream(filePath);
    try {
      for await (const chunk of src) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        checksum = crc32(buf, checksum) >>> 0;
        size += buf.length;
        await this.emit(buf);
      }
    } catch (err) {
      src.destroy();
      throw err;
    }

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(checksum, 4);
    descriptor.writeUInt32LE(size, 8);
    descriptor.writeUInt32LE(size, 12);
    await this.emit(descriptor);

    this.entries.push({
      nameBytes,
      flags,
      method,
      dosTime: this.dosTime,
      dosDate: this.dosDate,
      crc: checksum,
      compSize: size,
      uncompSize: size,
      localHeaderOffset,
    });
  }

  async finish(): Promise<void> {
    const cdOffset = this.offset;
    for (const e of this.entries) {
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE((3 << 8) | 20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(e.flags, 8);
      cd.writeUInt16LE(e.method, 10);
      cd.writeUInt16LE(e.dosTime, 12);
      cd.writeUInt16LE(e.dosDate, 14);
      cd.writeUInt32LE(e.crc, 16);
      cd.writeUInt32LE(e.compSize, 20);
      cd.writeUInt32LE(e.uncompSize, 24);
      cd.writeUInt16LE(e.nameBytes.length, 28);
      cd.writeUInt16LE(0, 30);
      cd.writeUInt16LE(0, 32);
      cd.writeUInt16LE(0, 34);
      cd.writeUInt16LE(0, 36);
      cd.writeUInt32LE(UNIX_FILE_ATTRS, 38);
      cd.writeUInt32LE(e.localHeaderOffset, 42);
      await this.emit(cd);
      await this.emit(e.nameBytes);
    }
    const cdSize = this.offset - cdOffset;

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(this.entries.length, 8);
    eocd.writeUInt16LE(this.entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);
    await this.emit(eocd);

    await endStream(this.out);
  }
}

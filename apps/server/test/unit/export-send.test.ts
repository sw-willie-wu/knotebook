import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sendFile } from "../../src/transfer/export-send.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kn-send-"));
  file = join(dir, "a.bin");
  writeFileSync(file, Buffer.alloc(200_000, 7));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("sendFile", () => {
  it("done: every byte reaches a reader that keeps up", async () => {
    let n = 0;
    const out = new Writable({
      write(chunk: Buffer, _enc, cb) {
        n += chunk.length;
        cb();
      },
    });
    expect(await sendFile(file, out, 1_000)).toBe("done");
    expect(n).toBe(200_000);
  });

  it("idle_timeout: a client that never reads is cut off and the connection destroyed", async () => {
    const out = new Writable({ highWaterMark: 1024, write() {} });
    const started = Date.now();
    expect(await sendFile(file, out, 150)).toBe("idle_timeout");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(out.destroyed).toBe(true);
  });

  it("client_closed: the connection closing mid-send ends it", async () => {
    const out = new Writable({ highWaterMark: 1024, write() {} });
    const p = sendFile(file, out, 10_000);
    setTimeout(() => out.destroy(), 20);
    expect(await p).toBe("client_closed");
  });

  it("a slow but progressing reader is not cut off", async () => {
    const out = new Writable({
      highWaterMark: 16 * 1024,
      write(_chunk, _enc, cb) {
        setTimeout(cb, 10);
      },
    });
    expect(await sendFile(file, out, 200)).toBe("done");
  });

  it("missing file is an error result, not a throw", async () => {
    const out = new Writable({
      write(_c, _e, cb) {
        cb();
      },
    });
    expect(await sendFile(join(dir, "nope"), out, 100)).toBe("error");
  });
});

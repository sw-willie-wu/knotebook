import { truncateSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExtractorClient } from "../src/extraction/client.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { extractionRow, extractionScene, insertUpload, pdfOfSize } from "./extraction-helpers.js";
import { loadExample, type FakeBehavior } from "./helpers/fake-extractor.js";

/** Makes opening or reading one upload fail the way the file system would, with the path in the message like Node's own errors. */
const fsFault = vi.hoisted(() => ({
  path: null as string | null,
  openError: null as string | null,
  readError: null as { code: string; afterMs: number; immediate?: boolean } | null,
}));

vi.mock("node:fs/promises", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const errno = (code: string, p: string) => Object.assign(new Error(`${code}: operation failed, open '${p}'`), { code, path: p });
  const open = async (...args: Parameters<typeof real.open>): Promise<FileHandle> => {
    const p = String(args[0]);
    if (fsFault.path !== p) return real.open(...args);
    if (fsFault.openError !== null) throw errno(fsFault.openError, p);
    const handle = await real.open(...args);
    const fault = fsFault.readError;
    if (fault === null) return handle;
    const faulty = {
      stat: () => handle.stat(),
      close: () => handle.close(),
      createReadStream: () => {
        void handle.close();
        let sent = false;
        return new Readable({
          read() {
            if (fault.immediate) {
              this.destroy(errno(fault.code, p));
              return;
            }
            if (sent) return;
            sent = true;
            this.push(Buffer.alloc(1_024));
            setTimeout(() => this.destroy(errno(fault.code, p)), fault.afterMs);
          },
        });
      },
    };
    return faulty as unknown as FileHandle;
  };
  return { ...real, open, default: { ...real, open } };
});

afterEach(() => {
  fsFault.path = null;
  fsFault.openError = null;
  fsFault.readError = null;
});

type Scene = Awaited<ReturnType<typeof extractionScene>>;

/** Two uploads; the newer one is processed first. */
async function twoUploads(s: Scene) {
  const older = await s.upload(pdfOfSize(5_001));
  const newer = await s.upload(pdfOfSize(5_002));
  await s.service.health()!.checkNow();
  return { older, newer };
}

async function expectUntouched(s: Scene, id: string) {
  const row = await extractionRow(s.pool, id);
  expect(row === undefined || (row.status === "pending" && row.attempts === 0 && row.claimed_at === null)).toBe(true);
}

describe("extraction error classification", () => {
  it("connection refused: no attempt, round ends, unreachable, no file failed", async () => {
    const s = await extractionScene();
    const { older, newer } = await twoUploads(s);
    await s.fake.close();
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
    expect(s.service.status().status).toBe("unreachable");
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts: 0, claimed_at: null });
    await expectUntouched(s, older);
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "not_ready" });
  });

  it("503: no attempt, round ends, unreachable, no file failed", async () => {
    const s = await extractionScene();
    const { older, newer } = await twoUploads(s);
    s.fake.enqueue({ json: { status: 503, body: loadExample("error.503") } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
    expect(s.service.status().status).toBe("unreachable");
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts: 0, claimed_at: null });
    await expectUntouched(s, older);
    expect(s.extractRequests()).toHaveLength(1);
  });

  it("a file that drops the connection three times becomes failed / sidecar_error; other files are unaffected", async () => {
    const s = await extractionScene();
    const { older, newer } = await twoUploads(s);
    s.fake.enqueue({ destroyAfterBody: true }, { destroyAfterBody: true }, { destroyAfterBody: true });
    for (const attempts of [1, 2]) {
      expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
      expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts, claimed_at: null });
      await expectUntouched(s, older);
      expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "not_ready" });
      await s.service.health()!.checkNow();
    }
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "failed", error_code: "sidecar_error", extractor_version: 1, attempts: 0, claimed_at: null });
    await expectUntouched(s, older);
    await s.service.health()!.checkNow();
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await extractionRow(s.pool, older)).toMatchObject({ status: "done", attempts: 0 });
  });

  it("401 ends the round with unauthorized", async () => {
    const s = await extractionScene();
    const { older, newer } = await twoUploads(s);
    s.fake.enqueue({ json: { status: 401, body: loadExample("error.401") } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unauthorized" });
    expect(s.service.status().status).toBe("unauthorized");
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts: 0, claimed_at: null });
    await expectUntouched(s, older);
  });

  it("400 on every request ends the round with incompatible, no file failed, a successful health check does not recover", async () => {
    const s = await extractionScene();
    const { older, newer } = await twoUploads(s);
    s.fake.setDefault({ json: { status: 400, body: loadExample("error.400") } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "bad_request" });
    expect(s.service.status().status).toBe("incompatible");
    expect(await s.service.health()!.checkNow()).toMatchObject({ status: "incompatible" });
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "not_ready" });
    expect(s.extractRequests()).toHaveLength(1);
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts: 0, claimed_at: null });
    await expectUntouched(s, older);
  });

  it("timeout counts an attempt", async () => {
    // The client gives up at timeout_ms + grace; both are shrunk so the test needn't wait for the 10 s minimum limit.
    const s = await extractionScene({
      client: cfg => {
        const real = createExtractorClient(cfg, { graceMs: 100 });
        return { health: signal => real.health(signal), extract: req => real.extract({ ...req, timeoutMs: 50 }) };
      },
    });
    const { older, newer } = await twoUploads(s);
    s.fake.enqueue({ hang: true });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts: 1, claimed_at: null });
    await expectUntouched(s, older);
  });

  it("oversized response is bad_response and counts an attempt", async () => {
    const s = await extractionScene();
    await s.siteLimits.update(s.alice.id, { extractTextMaxChars: 65_536 });
    const { older, newer } = await twoUploads(s);
    // Far past the cap for these limits (about 6.5 MB): socket buffers can absorb a few MB after the client stops reading.
    const HUGE = 64 * 1024 * 1024;
    s.fake.enqueue({ hugeBody: HUGE, chunked: true });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts: 1, claimed_at: null });
    await expectUntouched(s, older);
    expect(s.extractRequests()[0]!.responseBytesSent!).toBeLessThan(HUGE);
  });

  it("404 and 500 count an attempt and end the round with unreachable", async () => {
    for (const status of [404, 500]) {
      const s = await extractionScene();
      const { older, newer } = await twoUploads(s);
      s.fake.enqueue({ json: { status, body: { schema_version: 1, error: { code: "x", message: "x" } } } });
      expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
      expect(s.service.status().status).toBe("unreachable");
      expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts: 1, claimed_at: null });
      await expectUntouched(s, older);
    }
  });

  it("413, 415 and 422 settle the file without ending the round", async () => {
    const s = await extractionScene();
    const a = await s.upload(pdfOfSize(6_001));
    const b = await s.upload(pdfOfSize(6_002));
    const c = await s.upload(pdfOfSize(6_003));
    await s.service.health()!.checkNow();
    s.fake.enqueue(
      { json: { status: 413, body: loadExample("error.413") } },
      { json: { status: 415, body: loadExample("error.415") } },
      { json: { status: 422, body: loadExample("error.422") } },
    );
    expect(await s.service.runRound()).toEqual({ processed: 3, endedBy: "empty" });
    expect(s.service.status().status).toBe("connected");
    expect(await extractionRow(s.pool, c)).toMatchObject({ status: "failed", error_code: "too_large", extractor_version: 1, attempts: 0 });
    expect(await extractionRow(s.pool, b)).toMatchObject({ status: "unsupported", error_code: "unsupported_type", extractor_version: 1 });
    expect(await extractionRow(s.pool, a)).toMatchObject({ status: "failed", error_code: "unreadable", extractor_version: 1 });
  });

  it("a 422 code is stored cut to 100 characters with the unstorable ones replaced", async () => {
    const s = await extractionScene();
    const id = await s.upload(pdfOfSize(6_010));
    await s.service.health()!.checkNow();
    const body = loadExample("error.422") as { error: { code: string } };
    body.error.code = `bad\u0000${"x".repeat(146)}`;
    s.fake.enqueue({ json: { status: 422, body } });
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "empty" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "failed", error_code: `bad\uFFFD${"x".repeat(96)}`, attempts: 0, claimed_at: null });
  });

  it("early 401 / 503 / 413 without draining a full-size body are classified by status", async () => {
    const SIZE = 16 * 1024 * 1024;
    const cases: Array<{ status: number; endedBy: string; row: Record<string, unknown> }> = [
      { status: 401, endedBy: "unauthorized", row: { status: "pending", attempts: 0, claimed_at: null } },
      { status: 503, endedBy: "unreachable", row: { status: "pending", attempts: 0, claimed_at: null } },
      { status: 413, endedBy: "empty", row: { status: "failed", error_code: "too_large", attempts: 0, claimed_at: null } },
    ];
    for (const c of cases) {
      const s = await extractionScene();
      await s.siteLimits.update(s.alice.id, { extractFileMaxMib: 16 });
      const id = await insertUpload(s.db, s.note.id, s.alice.id, { size: SIZE });
      writeFileSync(uploadFilePath(s.uploadsDir, id), pdfOfSize(SIZE));
      await s.service.health()!.checkNow();
      const behavior: FakeBehavior = { respondEarlyWithoutDrain: { status: c.status, body: loadExample(`error.${c.status}`) } };
      s.fake.enqueue(behavior);
      expect(await s.service.runRound(), `status ${c.status}`).toEqual({ processed: 1, endedBy: c.endedBy });
      expect(await extractionRow(s.pool, id), `status ${c.status}`).toMatchObject(c.row);
      expect(s.extractRequests()[0]!.bodyBytes).toBeLessThan(SIZE);
    }
  });
});

describe("extraction: reading the stored file", () => {
  function captured() {
    const lines: string[] = [];
    return { lines, logger: { level: "info", stream: { write: (line: string) => { lines.push(line); } } } };
  }
  const linesFor = (lines: string[], id: string) => lines.map(l => JSON.parse(l) as Record<string, unknown>).filter(l => l.uploadId === id);

  it("an open error other than a missing file counts an attempt and ends the round as error, logging only the errno name", async () => {
    const { lines, logger } = captured();
    const s = await extractionScene({ logger });
    const { older, newer } = await twoUploads(s);
    const file = uploadFilePath(s.uploadsDir, newer);
    fsFault.path = file;
    fsFault.openError = "EACCES";

    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "error" });
    expect(await extractionRow(s.pool, newer)).toMatchObject({ status: "pending", attempts: 1, claimed_at: null, error_code: null });
    await expectUntouched(s, older);
    expect(s.extractRequests()).toHaveLength(0);
    expect(s.service.status().status).toBe("connected");
    expect(linesFor(lines, newer)).toEqual([expect.objectContaining({ outcome: "attempt_counted", errorCode: "EACCES" })]);
    const all = lines.join("\n");
    expect(all).not.toContain(file);
    expect(all).not.toContain("operation failed");
  });

  it("the same open error three times in a row ends as failed / sidecar_error with the health version", async () => {
    const s = await extractionScene();
    s.fake.health.tool.extractor_version = 3;
    const id = await s.upload(pdfOfSize(5_101));
    await s.service.health()!.checkNow();
    fsFault.path = uploadFilePath(s.uploadsDir, id);
    fsFault.openError = "EMFILE";

    for (const attempts of [1, 2]) {
      expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "error" });
      expect(await extractionRow(s.pool, id)).toMatchObject({ status: "pending", attempts, claimed_at: null });
    }
    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "error" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "failed", error_code: "sidecar_error", extractor_version: 3, attempts: 0, claimed_at: null });

    fsFault.path = null;
    expect(await s.service.runRound()).toEqual({ processed: 0, endedBy: "empty" });
    expect(s.extractRequests()).toHaveLength(0);
  });

  it("ENOENT, ENOTDIR and a size mismatch are file_missing at once", async () => {
    for (const code of ["ENOENT", "ENOTDIR", null]) {
      const s = await extractionScene();
      const id = await s.upload(pdfOfSize(5_201));
      await s.service.health()!.checkNow();
      if (code === null) {
        truncateSync(uploadFilePath(s.uploadsDir, id), 100);
      } else {
        fsFault.path = uploadFilePath(s.uploadsDir, id);
        fsFault.openError = code;
      }
      expect(await s.service.runRound(), String(code)).toEqual({ processed: 1, endedBy: "empty" });
      expect(await extractionRow(s.pool, id), String(code)).toMatchObject({ status: "failed", error_code: "file_missing", attempts: 0, claimed_at: null });
      expect(s.extractRequests()).toHaveLength(0);
      fsFault.path = null;
      fsFault.openError = null;
    }
  });

  it("a read error before anything was sent counts an attempt and leaves the sidecar's state alone", async () => {
    const s = await extractionScene();
    const id = await s.upload(pdfOfSize(5_302));
    await s.service.health()!.checkNow();
    fsFault.path = uploadFilePath(s.uploadsDir, id);
    fsFault.readError = { code: "EIO", afterMs: 0, immediate: true };

    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "error" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "pending", attempts: 1, claimed_at: null, error_code: null });
    expect(s.service.status().status).toBe("connected");
  });

  it("the sidecar dropping the connection while the file is still being sent is the sidecar's fault, not a read error", async () => {
    const SIZE = 10 * 1024 * 1024;
    const s = await extractionScene();
    const id = await insertUpload(s.db, s.note.id, s.alice.id, { size: SIZE });
    writeFileSync(uploadFilePath(s.uploadsDir, id), pdfOfSize(SIZE));
    await s.service.health()!.checkNow();
    s.fake.enqueue({ destroyBeforeResponse: true });

    expect(await s.service.runRound()).toEqual({ processed: 1, endedBy: "unreachable" });
    expect(await extractionRow(s.pool, id)).toMatchObject({ status: "pending", attempts: 1, claimed_at: null });
    expect(s.service.status().status).toBe("unreachable");
  });

  it("a read error while the file is being sent counts an attempt and leaves the sidecar's state alone", async () => {
    for (const afterMs of [0, 200]) {
      const { lines, logger } = captured();
      const s = await extractionScene({ logger });
      const id = await s.upload(pdfOfSize(5_301));
      await s.service.health()!.checkNow();
      const file = uploadFilePath(s.uploadsDir, id);
      fsFault.path = file;
      fsFault.readError = { code: "EIO", afterMs };

      expect(await s.service.runRound(), `after ${afterMs} ms`).toEqual({ processed: 1, endedBy: "error" });
      expect(await extractionRow(s.pool, id), `after ${afterMs} ms`).toMatchObject({ status: "pending", attempts: 1, claimed_at: null, error_code: null });
      expect(s.service.status().status, `after ${afterMs} ms`).toBe("connected");
      if (afterMs > 0) expect(s.extractRequests()).toHaveLength(1);
      expect(linesFor(lines, id), `after ${afterMs} ms`).toEqual([expect.objectContaining({ outcome: "attempt_counted", errorCode: "EIO" })]);
      expect(lines.join("\n")).not.toContain(file);
      fsFault.path = null;
      fsFault.readError = null;
    }
  });
});

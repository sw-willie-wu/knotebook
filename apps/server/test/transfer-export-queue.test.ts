import http from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { RANGE_GONE_MESSAGE } from "../src/routes/transfer.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { EXPORT_BUSY_MESSAGE, EXPORT_USER_BUSY_MESSAGE, EXPORT_WAIT_TIMEOUT_MESSAGE, tooManyNotesMessage } from "../src/routes/transfer.js";
import type { ExportOutcome, ExportTestHooks } from "../src/transfer/export-stream.js";
import { buildCollabTestApp } from "./helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { seedNote, seedUser } from "./group-helpers.js";
import { seedFolder, seedManyNotesInFolder, setNoteFolder } from "./folder-helpers.js";
import { readTarGz } from "./tar-read.js";
import { exportRaw, exportRawWhenFree, gate, issueBulkDirect, seedMd } from "./bulk-transfer-helpers.js";

type Ctx = Awaited<ReturnType<typeof buildCollabTestApp>>;

async function tokenFor(ctx: Ctx, userId: string): Promise<string> {
  const pat = await seedTokenForUser(ctx.db, userId, "notes:read");
  return (await issueBulkDirect(ctx.db, pat.tokenId, {})).token;
}
async function userWithBulk(ctx: Ctx) {
  const u = await seedUser(ctx.db);
  await seedNote(ctx.db, { ownerId: u.id });
  return { u, token: await tokenFor(ctx, u.id) };
}
const newTmp = () => mkdtempSync(join(tmpdir(), "kn-export-test-"));
/** Holds the first export that reaches beforeBatch(0) until the gate opens. */
function holdFirst() {
  const g = gate();
  const state = { started: false };
  const hooks: ExportTestHooks = {
    beforeBatch: async i => {
      if (i === 0 && !state.started) {
        state.started = true;
        await g.wait;
      }
    },
  };
  return { g, state, hooks };
}
async function setLimits(ctx: Ctx, set: Parameters<Ctx["siteLimits"]["update"]>[1]) {
  const admin = await seedUser(ctx.db);
  await ctx.siteLimits.update(admin.id, set);
}
/** A request that can be cancelled from outside. */
function cancellable(baseUrl: string, token: string) {
  const req = http.get(`${baseUrl}/api/transfer/export`, { headers: { authorization: `Bearer ${token}` } }, res => res.resume());
  req.on("error", () => {});
  return req;
}
const pending = (p: Promise<unknown>) => Promise.race([p.then(() => false), new Promise<boolean>(r => setTimeout(() => r(true), 300))]);

describe("export queue", () => {
  it("two people at once with concurrency 1: the second waits and gets the archive, not a 429", async () => {
    const h = holdFirst();
    const ctx = await buildCollabTestApp({ transferTestHooks: h.hooks, exportTmpDir: newTmp() });
    await setLimits(ctx, { exportConcurrency: 1 });
    const A = await userWithBulk(ctx);
    const B = await userWithBulk(ctx);
    const pa = exportRaw(ctx.baseUrl, A.token);
    await vi.waitFor(() => expect(h.state.started).toBe(true));
    const pb = exportRaw(ctx.baseUrl, B.token);
    expect(await pending(pb)).toBe(true);
    h.g.open();
    const [ra, rb] = await Promise.all([pa, pb]);
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(rb.complete).toBe(true);
    expect(readTarGz(rb.body).some(e => e.path === ".knotebook/manifest.json")).toBe(true);
  });

  it("a client that opens the download and never reads does not block the next person", async () => {
    const ctx = await buildCollabTestApp({ exportTmpDir: newTmp() });
    await setLimits(ctx, { exportConcurrency: 1 });
    const A = await userWithBulk(ctx);
    const B = await userWithBulk(ctx);
    const req = http.get(`${ctx.baseUrl}/api/transfer/export`, { headers: { authorization: `Bearer ${A.token}` } }, res => res.pause());
    req.on("error", () => {});
    try {
      const rb = await exportRaw(ctx.baseUrl, B.token);
      expect(rb.status).toBe(200);
      expect(rb.complete).toBe(true);
    } finally {
      req.destroy();
    }
  });

  it("queue full -> 429 + Retry-After; a rejected request is not charged against the hourly limit", async () => {
    const h = holdFirst();
    const ctx = await buildCollabTestApp({
      transferTestHooks: h.hooks,
      exportTmpDir: newTmp(),
      limiters: { transferExport: new FixedWindowLimiter({ limit: 3, windowMs: 3_600_000 }) },
    });
    await setLimits(ctx, { exportConcurrency: 1, exportQueueMax: 1 });
    const [A, B, C] = [await userWithBulk(ctx), await userWithBulk(ctx), await userWithBulk(ctx)];
    const pa = exportRaw(ctx.baseUrl, A.token);
    await vi.waitFor(() => expect(h.state.started).toBe(true));
    const pb = exportRaw(ctx.baseUrl, B.token);
    await pending(pb);
    for (let i = 0; i < 3; i++) {
      const r = await exportRaw(ctx.baseUrl, C.token);
      expect(r.status, `#${i}`).toBe(429);
      expect(r.headers["retry-after"]).toBe("30");
      expect(JSON.parse(r.body.toString("utf8")).error).toEqual({ code: "too_many_requests", message: EXPORT_BUSY_MESSAGE });
    }
    h.g.open();
    expect((await pa).status).toBe(200);
    expect((await pb).status).toBe(200);
    // Three rejections did not use C's budget: its single real attempt still passes (limit 3 is per person).
    expect((await exportRaw(ctx.baseUrl, C.token)).status).toBe(200);
  });

  it("waiting longer than the limit -> 429 and the entry leaves the queue", async () => {
    const h = holdFirst();
    const ctx = await buildCollabTestApp({ transferTestHooks: h.hooks, exportTmpDir: newTmp() });
    await setLimits(ctx, { exportConcurrency: 1 });
    const real = ctx.siteLimits.get.bind(ctx.siteLimits);
    vi.spyOn(ctx.siteLimits, "get").mockImplementation(k => (k === "exportQueueWaitMs" ? 200 : real(k)));
    const A = await userWithBulk(ctx);
    const B = await userWithBulk(ctx);
    const pa = exportRaw(ctx.baseUrl, A.token);
    await vi.waitFor(() => expect(h.state.started).toBe(true));
    const rb = await exportRaw(ctx.baseUrl, B.token);
    expect(rb.status).toBe(429);
    expect(rb.headers["retry-after"]).toBe("30");
    expect(JSON.parse(rb.body.toString("utf8")).error).toEqual({ code: "too_many_requests", message: EXPORT_WAIT_TIMEOUT_MESSAGE });
    h.g.open();
    expect((await pa).status).toBe(200);
    expect((await exportRaw(ctx.baseUrl, B.token)).status).toBe(200);
  });

  it("one per person across queued + running: the same person's second request is 429 at once, while another person still queues", async () => {
    const h = holdFirst();
    const ctx = await buildCollabTestApp({ transferTestHooks: h.hooks, exportTmpDir: newTmp() });
    await setLimits(ctx, { exportConcurrency: 1 });
    const A = await userWithBulk(ctx);
    const A2 = await tokenFor(ctx, A.u.id);
    const pa = exportRaw(ctx.baseUrl, A.token);
    await vi.waitFor(() => expect(h.state.started).toBe(true));
    const r = await exportRaw(ctx.baseUrl, A2);
    expect(r.status).toBe(429);
    expect(JSON.parse(r.body.toString("utf8")).error).toEqual({ code: "too_many_requests", message: EXPORT_USER_BUSY_MESSAGE });
    h.g.open();
    expect((await pa).status).toBe(200);
    // The response ends before the server deletes the temp file and returns A's slot, so the first retry can still see user_busy.
    await vi.waitFor(async () => expect((await exportRaw(ctx.baseUrl, A2)).status).toBe(200));
  });

  it("a client that disconnects while queued leaves the queue: its export never runs", async () => {
    const h = holdFirst();
    const ends: ExportOutcome[] = [];
    const ctx = await buildCollabTestApp({ transferTestHooks: { ...h.hooks, onExportEnd: o => void ends.push(o) }, exportTmpDir: newTmp() });
    await setLimits(ctx, { exportConcurrency: 1 });
    const [A, B, C] = [await userWithBulk(ctx), await userWithBulk(ctx), await userWithBulk(ctx)];
    const pa = exportRaw(ctx.baseUrl, A.token);
    await vi.waitFor(() => expect(h.state.started).toBe(true));
    const reqB = cancellable(ctx.baseUrl, B.token);
    await new Promise(r => setTimeout(r, 200));
    reqB.destroy();
    await new Promise(r => setTimeout(r, 200));
    const pc = exportRaw(ctx.baseUrl, C.token);
    h.g.open();
    expect((await pa).status).toBe(200);
    expect((await pc).status).toBe(200);
    // B was never run (only A and C ended), and B can queue again at once (its per-person count was returned).
    await vi.waitFor(() => expect(ends).toEqual(["done", "done"]));
    expect((await exportRaw(ctx.baseUrl, B.token)).status).toBe(200);
  });

  it("changing the settings applies at once: raising concurrency starts the waiting export; lowering the note cap refuses a bigger range", async () => {
    const h = holdFirst();
    const ctx = await buildCollabTestApp({ transferTestHooks: h.hooks, exportTmpDir: newTmp() });
    await setLimits(ctx, { exportConcurrency: 1 });
    const A = await userWithBulk(ctx);
    const B = await userWithBulk(ctx);
    const pa = exportRaw(ctx.baseUrl, A.token);
    await vi.waitFor(() => expect(h.state.started).toBe(true));
    const pb = exportRaw(ctx.baseUrl, B.token);
    expect(await pending(pb)).toBe(true);
    await setLimits(ctx, { exportConcurrency: 2 });
    expect((await pb).status).toBe(200); // A is still held
    h.g.open();
    expect((await pa).status).toBe(200);

    const f = await seedFolder(ctx.db, { personal: A.u.id }, { name: "many" });
    await seedManyNotesInFolder(ctx.db.$client, { ownerId: A.u.id }, f.id, 100);
    await setLimits(ctx, { exportMaxNotes: 100 });
    const r = await exportRawWhenFree(ctx.baseUrl, await tokenFor(ctx, A.u.id));
    expect(r.status).toBe(413);
    expect(JSON.parse(r.body.toString("utf8")).error.message).toBe(tooManyNotesMessage(100));
  });
});

describe("export temp files", () => {
  it("deleted after a completed download", async () => {
    const dir = newTmp();
    const ctx = await buildCollabTestApp({ exportTmpDir: dir });
    const A = await userWithBulk(ctx);
    expect((await exportRaw(ctx.baseUrl, A.token)).complete).toBe(true);
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]));
  });

  it("exists while packing and is deleted when the client disconnects mid-pack", async () => {
    const h = holdFirst();
    const dir = newTmp();
    const ends: ExportOutcome[] = [];
    const ctx = await buildCollabTestApp({ transferTestHooks: { ...h.hooks, onExportEnd: o => void ends.push(o) }, exportTmpDir: dir });
    const A = await userWithBulk(ctx);
    const req = cancellable(ctx.baseUrl, A.token);
    await vi.waitFor(() => expect(h.state.started).toBe(true));
    expect(readdirSync(dir)).toHaveLength(1);
    req.destroy();
    await new Promise(r => setTimeout(r, 100));
    h.g.open();
    await vi.waitFor(() => expect(ends).toEqual(["client_closed"]));
    expect(readdirSync(dir)).toEqual([]);
  });

  it("deleted when packing fails (token revoked midway)", async () => {
    const dir = newTmp();
    const ends: ExportOutcome[] = [];
    let tokenId = "";
    const ctx = await buildCollabTestApp({
      transferTestHooks: {
        beforeBatch: async i => {
          if (i === 1) await ctx.db.execute(sql`delete from transfer_tokens where id = ${tokenId}`);
        },
        onExportEnd: o => void ends.push(o),
      },
      exportTmpDir: dir,
    });
    const u = await seedUser(ctx.db);
    const f = await seedFolder(ctx.db, { personal: u.id }, { name: "many" });
    await seedManyNotesInFolder(ctx.db.$client, { ownerId: u.id }, f.id, 51);
    const pat = await seedTokenForUser(ctx.db, u.id, "notes:read");
    const b = await issueBulkDirect(ctx.db, pat.tokenId, {});
    tokenId = b.id;
    await exportRaw(ctx.baseUrl, b.token).catch(() => null);
    await vi.waitFor(() => expect(ends).toEqual(["aborted"]));
    expect(readdirSync(dir)).toEqual([]);
  });

  it("leftovers from a previous run are removed at startup", async () => {
    const dir = newTmp();
    writeFileSync(join(dir, "stale.tar.gz"), "x");
    await buildCollabTestApp({ exportTmpDir: dir });
    expect(readdirSync(dir)).toEqual([]);
  });
});

/** Notes too big for the socket buffers: a client that does not read stalls the send, not the packing. */
async function personWithBigNotes(ctx: Ctx) {
  const u = await seedUser(ctx.db);
  for (let i = 0; i < 8; i++) {
    const n = await seedNote(ctx.db, { ownerId: u.id }, { title: `big${i}` });
    await seedMd(ctx.db, n.id, randomBytes(Math.round(1.5 * 1024 * 1024)).toString("base64"));
  }
  return { u, token: await tokenFor(ctx, u.id) };
}
/** Opens the download and never reads it; resolves once the headers are in (the send has started). */
function stalledReader(baseUrl: string, token: string): Promise<http.ClientRequest> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/transfer/export`, { headers: { authorization: `Bearer ${token}` } }, res => {
      res.pause();
      resolve(req);
    });
    req.on("error", () => {});
    setTimeout(() => reject(new Error("no response")), 60_000);
  });
}

describe("sending a packed archive", () => {
  it("the person's count is held until the send ends: no second download meanwhile, but the packing slot is free for others", async () => {
    const ends: ExportOutcome[] = [];
    const dir = newTmp();
    const ctx = await buildCollabTestApp({ transferTestHooks: { onExportEnd: o => void ends.push(o) }, exportTmpDir: dir });
    await setLimits(ctx, { exportConcurrency: 1 });
    const A = await personWithBigNotes(ctx);
    const B = await userWithBulk(ctx);
    const req = await stalledReader(ctx.baseUrl, A.token);
    await new Promise(r => setTimeout(r, 1_000));
    expect(ends, "precondition: the send is still going").toEqual([]);
    expect(readdirSync(dir)).toHaveLength(1);
    const again = await exportRaw(ctx.baseUrl, await tokenFor(ctx, A.u.id));
    expect(again.status).toBe(429);
    expect(JSON.parse(again.body.toString("utf8")).error.message).toBe(EXPORT_USER_BUSY_MESSAGE);
    expect((await exportRaw(ctx.baseUrl, B.token)).status, "the packing place was freed when packing ended").toBe(200);
    req.destroy();
    await vi.waitFor(() => expect(ends).toContain("client_closed"), { timeout: 5_000 });
    expect((await exportRaw(ctx.baseUrl, await tokenFor(ctx, A.u.id))).status).toBe(200);
  }, 120_000);

  it("the temp file is deleted after an idle timeout during sending, and the idle limit setting reaches the send", async () => {
    const ends: ExportOutcome[] = [];
    const dir = newTmp();
    const ctx = await buildCollabTestApp({ transferTestHooks: { onExportEnd: o => void ends.push(o) }, exportTmpDir: dir });
    const real = ctx.siteLimits.get.bind(ctx.siteLimits);
    vi.spyOn(ctx.siteLimits, "get").mockImplementation(k => (k === "exportIdleMs" ? 300 : real(k)));
    const A = await personWithBigNotes(ctx);
    const req = await stalledReader(ctx.baseUrl, A.token);
    try {
      await vi.waitFor(() => expect(ends).toEqual(["idle_timeout"]), { timeout: 10_000 });
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      req.destroy();
    }
  }, 120_000);

  it("the temp file is deleted after the client disconnects during sending", async () => {
    const ends: ExportOutcome[] = [];
    const dir = newTmp();
    const ctx = await buildCollabTestApp({ transferTestHooks: { onExportEnd: o => void ends.push(o) }, exportTmpDir: dir });
    const A = await personWithBigNotes(ctx);
    const req = await stalledReader(ctx.baseUrl, A.token);
    await new Promise(r => setTimeout(r, 500));
    expect(ends, "precondition: the send is still going").toEqual([]);
    expect(readdirSync(dir)).toHaveLength(1);
    req.destroy();
    await vi.waitFor(() => expect(ends).toEqual(["client_closed"]), { timeout: 5_000 });
    expect(readdirSync(dir)).toEqual([]);
  }, 120_000);

  it("a token revoked after packing but before the first byte gets nothing, and the temp file is deleted", async () => {
    const ends: ExportOutcome[] = [];
    const dir = newTmp();
    let tokenId = "";
    const ctx = await buildCollabTestApp({
      transferTestHooks: {
        beforeStream: async () => void (await ctx.db.execute(sql`delete from transfer_tokens where id = ${tokenId}`)),
        onExportEnd: o => void ends.push(o),
      },
      exportTmpDir: dir,
    });
    const u = await seedUser(ctx.db);
    await seedNote(ctx.db, { ownerId: u.id });
    const pat = await seedTokenForUser(ctx.db, u.id, "notes:read");
    const b = await issueBulkDirect(ctx.db, pat.tokenId, {});
    tokenId = b.id;
    const r = await exportRaw(ctx.baseUrl, b.token).catch(() => null);
    expect(r === null || !r.complete).toBe(true);
    await vi.waitFor(() => expect(ends).toEqual(["aborted"]));
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a folder that disappears while its export waits in line gives 403, and the person's count is returned", async () => {
    const h = holdFirst();
    const ctx = await buildCollabTestApp({ transferTestHooks: h.hooks, exportTmpDir: newTmp() });
    await setLimits(ctx, { exportConcurrency: 1 });
    const A = await userWithBulk(ctx);
    const u = await seedUser(ctx.db);
    const f = await seedFolder(ctx.db, { personal: u.id }, { name: "soon gone" });
    const n = await seedNote(ctx.db, { ownerId: u.id });
    await setNoteFolder(ctx.db.$client, n.id, f.id);
    const pat = await seedTokenForUser(ctx.db, u.id, "notes:read");
    const tok = (await issueBulkDirect(ctx.db, pat.tokenId, { range: { kind: "folder", folderId: f.id } })).token;
    const pa = exportRaw(ctx.baseUrl, A.token);
    await vi.waitFor(() => expect(h.state.started).toBe(true));
    const pb = exportRaw(ctx.baseUrl, tok);
    expect(await pending(pb)).toBe(true);
    await ctx.db.execute(sql`update notes set folder_id = null where id = ${n.id}`);
    await ctx.db.execute(sql`delete from folders where id = ${f.id}`);
    h.g.open();
    expect((await pa).status).toBe(200);
    const rb = await pb;
    expect(rb.status).toBe(403);
    expect(JSON.parse(rb.body.toString("utf8")).error.message).toBe(RANGE_GONE_MESSAGE);
    expect((await exportRaw(ctx.baseUrl, await tokenFor(ctx, u.id))).status).toBe(200);
  });
});

import { writeFile } from "node:fs/promises";
import { crc32, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { SESSION_COOKIE } from "@knotebook/shared";
import { notes, uploads } from "../src/db/schema.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { buildCollabTestApp, signTestSession } from "./helpers.js";
import { bearer, seedTokenForUser } from "./editing-helpers.js";

const PASSWORD = "correct-horse-battery";
const cookieFor = async (userId: string) => `${SESSION_COOKIE}=${await signTestSession({ userId, tv: 0 })}`;

async function writeMarkdown(app: Awaited<ReturnType<typeof buildCollabTestApp>>["app"], noteId: string, cookie: string, markdown: string): Promise<void> {
  const res = await app.inject({
    method: "POST",
    url: `/api/notes/${noteId}/edits`,
    headers: { cookie },
    payload: { op: "append", markdown },
  });
  expect(res.statusCode, res.body).toBe(201);
}

function parseZipEntries(buf: Buffer): Map<string, Buffer> {
  const eocd = buf.length - 22;
  expect(buf.readUInt32LE(eocd)).toBe(0x06054b50);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;

    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    expect(crc32(data) >>> 0).toBe(crc);
    files.set(name, data);
  }
  return files;
}

describe("GET /api/notes/:id/export", () => {
  it("enforces cookie-only auth, access control (owner/editor/viewer allowed, stranger 404), and format validation", async () => {
    const ctx = await buildCollabTestApp();
    try {
      const owner = await ctx.createUser({ email: "exp-o@example.com", password: PASSWORD });
      const editor = await ctx.createUser({ email: "exp-e@example.com", password: PASSWORD });
      const viewer = await ctx.createUser({ email: "exp-v@example.com", password: PASSWORD });
      const stranger = await ctx.createUser({ email: "exp-x@example.com", password: PASSWORD });
      const note = await ctx.createNote(owner.id);
      await ctx.share(note.id, editor.id, "editor");
      await ctx.share(note.id, viewer.id, "viewer");

      // Unauthenticated -> 401
      const anon = await ctx.app.inject({ method: "GET", url: `/api/notes/${note.id}/export?format=markdown` });
      expect(anon.statusCode).toBe(401);

      // API token is rejected (cookie-only)
      const { token } = await seedTokenForUser(ctx.db, owner.id, "notes:read");
      const withToken = await ctx.app.inject({ method: "GET", url: `/api/notes/${note.id}/export?format=markdown`, headers: bearer(token) });
      expect(withToken.statusCode).toBe(401);

      // Invalid format -> 400
      const badFormat = await ctx.app.inject({
        method: "GET",
        url: `/api/notes/${note.id}/export?format=exe`,
        headers: { cookie: await cookieFor(owner.id) },
      });
      expect(badFormat.statusCode).toBe(400);
      expect(badFormat.json().error.code).toBe("invalid_body");

      // Plugin format when exporter is not configured -> 503 exporter_unavailable
      const unconfiguredPlugin = await ctx.app.inject({
        method: "GET",
        url: `/api/notes/${note.id}/export?format=pdf`,
        headers: { cookie: await cookieFor(owner.id) },
      });
      expect(unconfiguredPlugin.statusCode).toBe(503);
      expect(unconfiguredPlugin.json().error.code).toBe("exporter_unavailable");

      // Owner, editor and viewer can export; stranger gets 404
      for (const [u, expected] of [
        [owner, 200],
        [editor, 200],
        [viewer, 200],
        [stranger, 404],
      ] as const) {
        const res = await ctx.app.inject({
          method: "GET",
          url: `/api/notes/${note.id}/export?format=markdown`,
          headers: { cookie: await cookieFor(u.id) },
        });
        expect(res.statusCode, u.id).toBe(expected);
      }

      // Invalid UUID -> 404
      const badId = await ctx.app.inject({
        method: "GET",
        url: "/api/notes/not-a-uuid/export?format=markdown",
        headers: { cookie: await cookieFor(owner.id) },
      });
      expect(badId.statusCode).toBe(404);
    } finally {
      await ctx.destroy();
    }
  });

  it("exports plain Markdown with title, UTF-8 Content-Disposition, security headers, and without knowledge comments", async () => {
    const ctx = await buildCollabTestApp();
    try {
      const owner = await ctx.createUser({ email: "exp-md@example.com", password: PASSWORD });
      const cookie = await cookieFor(owner.id);
      const note = await ctx.createNote(owner.id);
      await ctx.db.update(notes).set({ title: "架構設計 筆記" }).where(eq(notes.id, note.id));
      await writeMarkdown(
        ctx.app,
        note.id,
        cookie,
        "## Overview\n<!-- knotebook:knowledge\nwhen: internal only\nconclusion: secret\nstatus: verified\n-->\n\nHello **world**.",
      );

      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/notes/${note.id}/export?format=markdown`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/markdown; charset=utf-8");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-disposition"]).toContain("attachment;");
      expect(res.headers["content-disposition"]).toContain(`filename*=UTF-8''${encodeURIComponent("架構設計 筆記.md")}`);
      expect(res.body).toContain("# 架構設計 筆記");
      expect(res.body).toContain("## Overview");
      expect(res.body).toContain("Hello **world**.");
      expect(res.body).not.toContain("knotebook:knowledge");
      expect(res.body).not.toContain("internal only");
    } finally {
      await ctx.destroy();
    }
  });

  it("exports Markdown with attachments ZIP, rewriting only this note's referenced uploads and excluding other notes' or unreferenced uploads", async () => {
    const ctx = await buildCollabTestApp();
    try {
      const owner = await ctx.createUser({ email: "exp-zip@example.com", password: PASSWORD });
      const cookie = await cookieFor(owner.id);
      const note = await ctx.createNote(owner.id);
      const otherNote = await ctx.createNote(owner.id);
      await ctx.db.update(notes).set({ title: "圖文報告" }).where(eq(notes.id, note.id));

      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const pdfBytes = Buffer.from("%PDF-1.4\n%test\n", "utf8");
      const otherBytes = Buffer.from("secret-other-note-file", "utf8");

      const [img1] = await ctx.db
        .insert(uploads)
        .values({ noteId: note.id, uploaderId: owner.id, chargedToId: owner.id, mime: "image/png", size: pngBytes.length, fileName: "diagram.png" })
        .returning();
      const [img2] = await ctx.db
        .insert(uploads)
        .values({ noteId: note.id, uploaderId: owner.id, chargedToId: owner.id, mime: "image/png", size: pngBytes.length, fileName: "Diagram.png" })
        .returning();
      const [pdf] = await ctx.db
        .insert(uploads)
        .values({ noteId: note.id, uploaderId: owner.id, chargedToId: owner.id, mime: "application/pdf", size: pdfBytes.length, fileName: "spec.pdf" })
        .returning();
      const [unused] = await ctx.db
        .insert(uploads)
        .values({ noteId: note.id, uploaderId: owner.id, chargedToId: owner.id, mime: "image/png", size: pngBytes.length, fileName: "unused.png" })
        .returning();
      const [foreign] = await ctx.db
        .insert(uploads)
        .values({ noteId: otherNote.id, uploaderId: owner.id, chargedToId: owner.id, mime: "image/png", size: otherBytes.length, fileName: "foreign.png" })
        .returning();

      await writeFile(uploadFilePath(ctx.uploadsDir, img1!.id), pngBytes);
      await writeFile(uploadFilePath(ctx.uploadsDir, img2!.id), pngBytes);
      await writeFile(uploadFilePath(ctx.uploadsDir, pdf!.id), pdfBytes);
      await writeFile(uploadFilePath(ctx.uploadsDir, unused!.id), pngBytes);
      await writeFile(uploadFilePath(ctx.uploadsDir, foreign!.id), otherBytes);

      await writeMarkdown(
        ctx.app,
        note.id,
        cookie,
        [
          `![first](/api/uploads/${img1!.id})`,
          `![second](/api/uploads/${img2!.id})`,
          `<embed src="/api/uploads/${pdf!.id}" data-name="spec.pdf">`,
          `![foreign](/api/uploads/${foreign!.id})`,
          "![external](https://example.com/pic.png)",
        ].join("\n\n"),
      );

      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/notes/${note.id}/export?format=markdown-zip`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/zip");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-disposition"]).toContain(`filename*=UTF-8''${encodeURIComponent("圖文報告.zip")}`);

      const files = parseZipEntries(res.rawPayload);
      expect([...files.keys()].sort()).toEqual([
        "assets/Diagram (2).png",
        "assets/diagram.png",
        "assets/spec.pdf",
        "圖文報告.md",
      ]);

      const md = files.get("圖文報告.md")!.toString("utf8");
      expect(md).toContain("# 圖文報告");
      expect(md).toContain("./assets/diagram.png");
      expect(md).toContain("./assets/Diagram%20%282%29.png");
      expect(md).toContain("./assets/spec.pdf");
      // Foreign upload and external URL are never bundled or rewritten.
      expect(md).toContain(`/api/uploads/${foreign!.id}`);
      expect(md).toContain("https://example.com/pic.png");
      expect(files.get("assets/diagram.png")!.equals(pngBytes)).toBe(true);
      expect(files.get("assets/spec.pdf")!.equals(pdfBytes)).toBe(true);
    } finally {
      await ctx.destroy();
    }
  });

  it("returns a valid ZIP containing only the Markdown file when the note has no attachments", async () => {
    const ctx = await buildCollabTestApp();
    try {
      const owner = await ctx.createUser({ email: "exp-noatt@example.com", password: PASSWORD });
      const cookie = await cookieFor(owner.id);
      const note = await ctx.createNote(owner.id);
      await ctx.db.update(notes).set({ title: "Plain Note" }).where(eq(notes.id, note.id));
      await writeMarkdown(ctx.app, note.id, cookie, "Just text.");

      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/notes/${note.id}/export?format=markdown-zip`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      const files = parseZipEntries(res.rawPayload);
      expect([...files.keys()]).toEqual(["Plain Note.md"]);
      expect(files.get("Plain Note.md")!.toString("utf8")).toBe("# Plain Note\n\nJust text.\n");
    } finally {
      await ctx.destroy();
    }
  });

  it("refuses a second archive by the same person while the first holds the shared export queue's per-person slot", async () => {
    const ctx = await buildCollabTestApp();
    try {
      const owner = await ctx.createUser({ email: "exp-queue@example.com", password: PASSWORD });
      const cookie = await cookieFor(owner.id);
      const note = await ctx.createNote(owner.id);
      await writeMarkdown(ctx.app, note.id, cookie, "Queued text.");

      // Stands in for a bulk transfer or another archive still running for this person (exportPerUser defaults to 1).
      const ticket = await ctx.app.exportQueue.acquire(owner.id);
      const busy = await ctx.app.inject({ method: "GET", url: `/api/notes/${note.id}/export?format=markdown-zip`, headers: { cookie } });
      expect(busy.statusCode).toBe(429);
      expect(busy.headers["retry-after"]).toBe("30");
      expect(busy.json().error.code).toBe("too_many_requests");

      // Plain Markdown writes no temp file and is not queued.
      const plain = await ctx.app.inject({ method: "GET", url: `/api/notes/${note.id}/export?format=markdown`, headers: { cookie } });
      expect(plain.statusCode).toBe(200);

      ticket.release();
      const ok = await ctx.app.inject({ method: "GET", url: `/api/notes/${note.id}/export?format=markdown-zip`, headers: { cookie } });
      expect(ok.statusCode).toBe(200);
      expect(ctx.app.exportQueue.running).toBe(0);

      const head = await ctx.app.inject({ method: "HEAD", url: `/api/notes/${note.id}/export?format=markdown-zip`, headers: { cookie } });
      expect(head.statusCode).toBe(404);
    } finally {
      await ctx.destroy();
    }
  });

  it("exports structured Export IR v1 JSON with frameScripts policy and only this note's referenced assets", async () => {
    const ctx = await buildCollabTestApp();
    try {
      const owner = await ctx.createUser({ email: "exp-ir@example.com", password: PASSWORD });
      const cookie = await cookieFor(owner.id);
      const note = await ctx.createNote(owner.id);
      const otherNote = await ctx.createNote(owner.id);
      await ctx.db.update(notes).set({ title: "IR Note" }).where(eq(notes.id, note.id));

      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const [owned] = await ctx.db
        .insert(uploads)
        .values({ noteId: note.id, uploaderId: owner.id, chargedToId: owner.id, mime: "image/png", size: pngBytes.length, fileName: "owned.png" })
        .returning();
      const [foreign] = await ctx.db
        .insert(uploads)
        .values({ noteId: otherNote.id, uploaderId: owner.id, chargedToId: owner.id, mime: "image/png", size: pngBytes.length, fileName: "foreign.png" })
        .returning();
      await writeFile(uploadFilePath(ctx.uploadsDir, owned!.id), pngBytes);
      await writeFile(uploadFilePath(ctx.uploadsDir, foreign!.id), pngBytes);

      await writeMarkdown(
        ctx.app,
        note.id,
        cookie,
        [
          "## Section",
          "<!-- knotebook:knowledge\nwhen: internal\n-->",
          "",
          `![owned](/api/uploads/${owned!.id})`,
          `![foreign](/api/uploads/${foreign!.id})`,
        ].join("\n"),
      );

      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/notes/${note.id}/export?format=ir`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["cache-control"]).toBe("no-store");

      const ir = res.json();
      expect(ir.schema_version).toBe(1);
      expect(ir.title).toBe("IR Note");
      expect(["off", "members", "everyone"]).toContain(ir.frameScripts);
      expect(ir.assets).toEqual([
        { id: owned!.id.toLowerCase(), mime: "image/png", fileName: "owned.png", size: pngBytes.length },
      ]);
      expect(JSON.stringify(ir)).not.toContain("internal");
    } finally {
      await ctx.destroy();
    }
  });

  it("delegates docx export to connected exporter plugin, frees packing slot before conversion, and excludes non-image attachments from the bundle limit", async () => {
    const fakeDocx = Buffer.from("PK\x03\x04fake-docx-bytes", "utf8");
    let receivedBundleBytes: Buffer | null = null;
    let queueRunningDuringConvert = -1;
    const { readFile } = await import("node:fs/promises");
    let ctxRef: Awaited<ReturnType<typeof buildCollabTestApp>> | null = null;
    const ctx = await buildCollabTestApp({
      exporterClient: {
        async checkHealth() {
          return {
            kind: "ok",
            health: {
              schema_version: 1,
              spec_versions: [1],
              tool: { name: "knotebook-exporter", release: "0.21.0", exporter_version: "1", flavor: "standard" },
              engines: { docx: "python-docx 1.2.0" },
              capabilities: { formats: ["docx"], max_concurrency: 2 },
              limits: { max_body_bytes: 16_384, max_assets: 200, timeout_sec: 60 },
            },
          };
        },
        async exportBundle(_format, zipPath, outPath) {
          queueRunningDuringConvert = ctxRef!.app.exportQueue.running;
          receivedBundleBytes = await readFile(zipPath);
          await writeFile(outPath, fakeDocx);
          return {
            kind: "ok",
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            size: fakeDocx.length,
          };
        },
      },
    });
    ctxRef = ctx;
    try {
      const admin = await ctx.createUser({ email: "exp-admin@example.com", password: PASSWORD, isAdmin: true });
      const member = await ctx.createUser({ email: "exp-member@example.com", password: PASSWORD });
      const adminCookie = await cookieFor(admin.id);
      const memberCookie = await cookieFor(member.id);

      // Non-admin cannot access admin exporter routes
      const forbidden = await ctx.app.inject({ method: "GET", url: "/api/admin/exporter", headers: { cookie: memberCookie } });
      expect(forbidden.statusCode).toBe(403);

      // Trigger manual recheck as admin -> transitions to connected
      const recheck = await ctx.app.inject({ method: "POST", url: "/api/admin/exporter/check", headers: { cookie: adminCookie } });
      expect(recheck.statusCode).toBe(200);
      expect(recheck.json().status).toBe("connected");
      expect(recheck.json().sidecar.formats).toEqual(["docx"]);

      // Members see available formats from export-capabilities
      const caps = await ctx.app.inject({ method: "GET", url: "/api/notes/export-capabilities", headers: { cookie: memberCookie } });
      expect(caps.statusCode).toBe(200);
      expect(caps.json()).toEqual({ formats: ["docx"] });

      // Attach a video larger than the sidecar's 16 KiB max_body_bytes: Word only prints its name, so it must not cause 413 or be bundled.
      const note = await ctx.createNote(member.id);
      await ctx.db.update(notes).set({ title: "Word 測試" }).where(eq(notes.id, note.id));
      const bigVideo = Buffer.alloc(32_768, 0x42);
      const [videoRow] = await ctx.db
        .insert(uploads)
        .values({ noteId: note.id, uploaderId: member.id, chargedToId: member.id, mime: "video/mp4", size: bigVideo.length, fileName: "demo.mp4" })
        .returning({ id: uploads.id });
      await writeFile(uploadFilePath(ctx.uploadsDir, videoRow!.id), bigVideo);

      await writeMarkdown(ctx.app, note.id, memberCookie, `Hello plugin.\n\n<video src="/api/uploads/${videoRow!.id}" data-name="demo.mp4"></video>`);

      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/notes/${note.id}/export?format=docx`,
        headers: { cookie: memberCookie },
      });
      expect(res.statusCode).toBe(200);
      expect(queueRunningDuringConvert).toBe(0);
      expect(res.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      expect(res.headers["content-disposition"]).toContain(`filename*=UTF-8''${encodeURIComponent("Word 測試.docx")}`);
      expect(res.rawPayload.equals(fakeDocx)).toBe(true);

      // Verify bundle sent to plugin contains document.json and excludes the video binary
      expect(receivedBundleBytes).not.toBeNull();
      const entries = parseZipEntries(receivedBundleBytes!);
      expect([...entries.keys()]).toEqual(["document.json"]);
      const docJson = JSON.parse(entries.get("document.json")!.toString("utf8"));
      expect(docJson.schema_version).toBe(1);
      expect(docJson.title).toBe("Word 測試");
    } finally {
      await ctx.destroy();
    }
  });
});

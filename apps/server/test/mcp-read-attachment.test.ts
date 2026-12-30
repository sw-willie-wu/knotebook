/** Model-facing strings are written as literals. */
import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { SESSION_COOKIE } from "@knotebook/shared";
import { noteShares, notes, spaceItems, uploads } from "../src/db/schema.js";
import type { Db } from "../src/db/index.js";
import { inScopeSql } from "../src/extraction/candidates.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { buildCollabTestApp, buildTestApp, freshLimiters, testConfig } from "./helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { PNG, seedUpload } from "./copy-helpers.js";
import { DOCX, PDF, insertLibraryFile, seedExtraction, seedItemExtraction, type SeedSegment } from "./extraction-helpers.js";
import { referenceItem, seedLibraryFileWithText } from "./reference-text-helpers.js";
import { startFakeExtractor } from "./helpers/fake-extractor.js";

const UPLOAD_NOT_FOUND =
  "No extracted text with that id. The file may not exist, may not be of a type the site reads text from, or may not be one you can read through this note.";
const NOTE_NOT_FOUND = "No note with that id. It may not exist, it may not be shared with you, or it may belong to a group you aren't in.";
const ONE_FILE = "Give either `upload_id` or `space_item_id`, not both.";
const DESCRIPTION =
  "Read the text the site extracted from a file attached to a note, or from a library file, one part (page, slide, sheet or section) at a time. " +
  "From search_notes `files`, give `id` as `upload_id` for an `attachment` or `space_item_id` for a `library` file, `noteId`, if present, as `note_id`, " +
  "and a match's `sectionId` as `section_id`; omit `section_id` to start at the first part. " +
  "At most 4000 characters per call: while `truncated` is true, call again with `offset` set to `nextOffset`; then continue with `nextSectionId`.";
const GENERIC_REASON = "The extractor could not read this file.";
const REASONS: Array<[string, string]> = [
  ["file_missing", "The file is missing from the server's storage."],
  ["too_large", "The file is larger than this site can extract text from."],
  ["sidecar_error", "The extractor could not process this file after several tries."],
  ["unreadable", "The file could not be parsed."],
  ["encrypted", "The file is password protected."],
  ["limits_exceeded", "The file is over a size or structure limit."],
  ["timeout", "The time limit ran out before any content was extracted."],
  ["worker_killed", "The extractor's worker was stopped by its memory or time limit."],
];

interface Payload {
  code: string;
  message: string;
  attachment: Record<string, unknown>;
  part: { id: string; kind: string; number: number; label?: string; format: string; source: string; machineRecognized?: true; notRecognized?: true; text: string };
  truncated: boolean;
  nextOffset: number | null;
  nextSectionId: string | null;
}
type Result = { isError?: true; content: Array<{ type: string; text?: string }>; structuredContent?: Payload };
interface Described { description?: string }
interface Tool {
  name: string;
  description: string;
  inputSchema: { properties: Record<string, Described>; required?: string[] };
  outputSchema: { properties: { attachment: { properties: Record<string, Described>; required: string[] }; part: { properties: Record<string, Described> }; nextSectionId: Described } };
}
type Auth = { token?: string; cookie?: string };

async function call(app: FastifyInstance, auth: Auth, name: string, args: unknown): Promise<Result> {
  const res = await mcpPost(app, rpc("tools/call", { name, arguments: args }), auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().result as Result;
}
const readAttachment = (app: FastifyInstance, token: string, args: Record<string, unknown>) => call(app, { token }, "read_note_attachment", args);
const bytes = (r: Result) => JSON.stringify({ isError: r.isError, content: r.content });
async function toolsOf(app: FastifyInstance, auth: Auth) {
  return (await mcpPost(app, rpc("tools/list"), auth)).json().result.tools as Tool[];
}

/** A configured app whose health check has run, so the site knows the sidecar's formats. */
async function configured(opts: { collab: boolean; contentRead?: FixedWindowLimiter }) {
  const fake = await startFakeExtractor();
  onTestFinished(async () => {
    await fake.close();
  });
  const config = { ...testConfig, extractor: { url: fake.url, secret: fake.secret } };
  const limiters = opts.contentRead ? freshLimiters({ contentRead: opts.contentRead }) : undefined;
  const ctx = opts.collab
    ? await buildCollabTestApp({ config, ...(limiters ? { limiters } : {}) })
    : await buildTestApp({ config, ...(limiters ? { limiters } : {}) });
  await ctx.app.extraction.health()!.checkNow();
  expect(ctx.app.extraction.status().capabilities?.formats).toContain(PDF);
  return ctx;
}

async function pdfUpload(ctx: { db: Db; uploadsDir: string }, noteId: string, userId: string, segments: readonly SeedSegment[] | null, opts: { fileName?: string; mime?: string } = {}) {
  const id = await seedUpload(ctx.db, ctx.uploadsDir, noteId, userId, Buffer.from("%PDF-1.4\n"), { mime: opts.mime ?? PDF, fileName: opts.fileName ?? "report.pdf" });
  if (segments !== null) await seedExtraction(ctx.db, id, { status: "done", segments });
  return id;
}

describe("read_note_attachment reading", () => {
  it("reads the first part when section_id is omitted, and says what the file is", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, [
      { number: 1, source: "text_layer", text: "alpha" },
      { number: 2, source: "text_layer", text: "beta" },
    ]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id });
    expect(r.isError).toBeUndefined();
    expect(r.content[0]!.text).toBe(JSON.stringify(r.structuredContent));
    expect(r.structuredContent).toEqual({
      attachment: { uploadId: id, name: "report.pdf", mimeType: PDF, status: "done", parts: 2 },
      part: { id: "p1", kind: "page", number: 1, format: "text", source: "text_layer", text: "alpha" },
      truncated: false,
      nextOffset: null,
      nextSectionId: "p2",
    });
    const second = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: `/api/uploads/${id}`, section_id: "p2" });
    expect(second.structuredContent!.part).toMatchObject({ id: "p2", text: "beta" });
    expect(second.structuredContent!.nextSectionId).toBeNull();
  });

  it("section ids use p, s, sh and sec by kind, in ord order", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, [
      { kind: "slide", number: 3, source: "text_layer", text: "one" },
      { kind: "sheet", number: 1, source: "text_layer", text: "two" },
      { kind: "section", number: 12, source: "text_layer", text: "three" },
    ], { mime: DOCX, fileName: "deck.docx" });
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const ids: string[] = [];
    let section: string | undefined;
    do {
      const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, ...(section ? { section_id: section } : {}) });
      ids.push(r.structuredContent!.part.id);
      section = r.structuredContent!.nextSectionId ?? undefined;
    } while (section);
    expect(ids).toEqual(["s3", "sh1", "sec12"]);
  });

  it("pages through a long part with offset and then moves on with nextSectionId", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const text = "x".repeat(4000) + "y".repeat(4000) + "z".repeat(1000);
    const id = await pdfUpload(ctx, n.id, me.id, [{ number: 1, source: "text_layer", text }, { number: 2, source: "text_layer", text: "next" }]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const pages: Array<{ text: string; truncated: boolean; nextOffset: number | null; nextSectionId: string | null }> = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const r: Result = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, section_id: "p1", ...(offset > 0 ? { offset } : {}) });
      const s = r.structuredContent!;
      pages.push({ text: s.part.text, truncated: s.truncated, nextOffset: s.nextOffset, nextSectionId: s.nextSectionId });
      offset = s.nextOffset;
    }
    expect(pages.map(p => [p.text.length, p.truncated, p.nextOffset, p.nextSectionId])).toEqual([
      [4000, true, 4000, "p2"],
      [4000, true, 8000, "p2"],
      [1000, false, null, "p2"],
    ]);
    expect(pages.map(p => p.text).join("")).toBe(text);
  });

  it("nextOffset never splits a surrogate pair", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const text = "a".repeat(3999) + "\u{1F600}" + "tail";
    const id = await pdfUpload(ctx, n.id, me.id, [{ number: 1, source: "text_layer", text }]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const first = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id });
    expect(first.structuredContent!.part.text).toBe("a".repeat(3999));
    expect(first.structuredContent!.nextOffset).toBe(3999);
    const second = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, offset: first.structuredContent!.nextOffset });
    expect(second.structuredContent!.part.text).toBe("\u{1F600}tail");
    expect(second.structuredContent!.truncated).toBe(false);
  });

  it("an offset past the end of the part gives empty text and no nextOffset", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, [{ number: 1, source: "text_layer", text: "short" }]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, offset: 50 });
    expect(r.structuredContent).toMatchObject({ part: { text: "" }, truncated: false, nextOffset: null });
  });

  it("last part has nextSectionId null", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, [{ number: 1, source: "text_layer", text: "only" }]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    expect((await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id })).structuredContent!.nextSectionId).toBeNull();
  });

  it("ocr part carries machineRecognized; none part carries notRecognized and empty text; a text layer carries neither", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, [
      { number: 1, source: "text_layer", text: "layer" },
      { number: 2, source: "ocr", text: "scanned" },
      { number: 3, source: "none" },
    ]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const part = async (section_id: string) => (await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, section_id })).structuredContent!.part;
    expect(await part("p1")).toEqual({ id: "p1", kind: "page", number: 1, format: "text", source: "text_layer", text: "layer" });
    expect(await part("p2")).toEqual({ id: "p2", kind: "page", number: 2, format: "text", source: "ocr", machineRecognized: true, text: "scanned" });
    expect(await part("p3")).toEqual({ id: "p3", kind: "page", number: 3, format: "text", source: "none", notRecognized: true, text: "" });
  });

  it("label is cut at 200 escaped characters; an empty label is left out", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, [
      { number: 1, source: "text_layer", text: "a", label: '"'.repeat(150) },
      { number: 2, source: "text_layer", text: "b", label: "Intro" },
      { number: 3, source: "text_layer", text: "c" },
    ]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const part = async (section_id: string) => (await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, section_id })).structuredContent!.part;
    expect((await part("p1")).label).toBe('"'.repeat(100));
    expect((await part("p2")).label).toBe("Intro");
    expect("label" in (await part("p3"))).toBe(false);
  });

  it("a partial row reads like a done one and carries its truncation reason", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await seedUpload(ctx.db, ctx.uploadsDir, n.id, me.id, Buffer.from("%PDF-1.4\n"), { mime: PDF });
    await seedExtraction(ctx.db, id, { status: "partial", truncatedReason: "max_pages", segments: [{ number: 1, source: "text_layer", text: "first" }] });
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id });
    expect(r.structuredContent!.attachment).toEqual({ uploadId: id, name: `${id}.pdf`, mimeType: PDF, status: "partial", parts: 1, truncated: "max_pages" });
  });

  it("a done file with no parts answers section_not_found", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, []);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id });
    expect(r.structuredContent).toEqual({ code: "section_not_found", message: "This file has no extracted parts." });
  });

  it("unknown section_id answers section_not_found; a malformed one is rejected by the input schema", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, [{ number: 1, source: "text_layer", text: "a" }]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    expect((await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, section_id: "p9" })).structuredContent).toEqual({
      code: "section_not_found",
      message: "This file has no part with that id. Omit `section_id` to start at the first part, then follow `nextSectionId`.",
    });
    expect((await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, section_id: "s1" })).structuredContent!.code).toBe("section_not_found");
    for (const bad of ["x1", "p0", "p01", "p1234567", "sh", "P1", "p1 ", "_top"]) {
      const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, section_id: bad });
      expect(r.isError, bad).toBe(true);
      expect(r.content[0]!.text, bad).toContain("Input validation error");
      expect(r.structuredContent, bad).toBeUndefined();
    }
    const negative = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id, offset: -1 });
    expect(negative.content[0]!.text).toContain("Input validation error");
  });
});

describe("read_note_attachment states", () => {
  it("pending, failed with a reason and unsupported answer not_extracted with status", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const upload = async (row: Parameters<typeof seedExtraction>[2]) => {
      const id = await seedUpload(ctx.db, ctx.uploadsDir, n.id, me.id, Buffer.from("%PDF-1.4\n"), { mime: PDF });
      await seedExtraction(ctx.db, id, row);
      return id;
    };
    const pending = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: await upload({ status: "pending" }) });
    expect(pending.isError).toBe(true);
    expect(pending.structuredContent).toEqual({ code: "not_extracted", message: "The text of this file has not been extracted yet.", status: "pending" });
    for (const [code, reason] of REASONS) {
      const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: await upload({ status: "failed", errorCode: code }) });
      expect(r.structuredContent, code).toEqual({ code: "not_extracted", message: "The text of this file could not be extracted.", status: "failed", reason });
    }
    const unsupported = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: await upload({ status: "unsupported", errorCode: "unsupported_type" }) });
    expect(unsupported.structuredContent).toEqual({ code: "not_extracted", message: "The extractor does not support this type of file.", status: "unsupported" });
  });

  it("an unknown error code, or none, gets the generic reason", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    for (const errorCode of ["something_new", null]) {
      const id = await seedUpload(ctx.db, ctx.uploadsDir, n.id, me.id, Buffer.from("%PDF-1.4\n"), { mime: PDF });
      await seedExtraction(ctx.db, id, { status: "failed", errorCode });
      const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id });
      expect(r.structuredContent).toMatchObject({ code: "not_extracted", status: "failed", reason: GENERIC_REASON });
    }
  });

  it("a file of an extractable type with no row yet is pending; a type the extractor doesn't read is the upload not_found", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    const fresh = await pdfUpload(ctx, n.id, me.id, null);
    expect((await readAttachment(ctx.app, token, { note_id: n.id, upload_id: fresh })).structuredContent).toEqual({
      code: "not_extracted",
      message: "The text of this file has not been extracted yet.",
      status: "pending",
    });
    for (const mime of ["application/msword", "image/png", "text/plain", "text/plain; charset=latin1"]) {
      const id = await pdfUpload(ctx, n.id, me.id, null, { mime });
      const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id });
      expect(r.structuredContent, mime).toEqual({ code: "not_found", message: UPLOAD_NOT_FOUND });
    }
    const utf8 = await pdfUpload(ctx, n.id, me.id, null, { mime: "text/plain; charset=utf-8" });
    expect((await readAttachment(ctx.app, token, { note_id: n.id, upload_id: utf8 })).structuredContent!.code).toBe("not_extracted");
  });

  it("before the site knows the sidecar's formats, a file with no row is the upload not_found", async () => {
    const fake = await startFakeExtractor();
    onTestFinished(async () => {
      await fake.close();
    });
    const ctx = await buildTestApp({ config: { ...testConfig, extractor: { url: fake.url, secret: fake.secret } } });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, null);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    expect((await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id })).structuredContent).toEqual({ code: "not_found", message: UPLOAD_NOT_FOUND });
  });

  it("the in-scope rule in JavaScript matches the SQL one the sweep uses", async () => {
    const ctx = await configured({ collab: false });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const formats = ctx.app.extraction.status().capabilities!.formats;
    const mimes = [PDF, "APPLICATION/PDF", "application/pdf; foo=bar", " application/pdf ", DOCX, "text/plain", "text/plain; charset=utf-8", "text/plain; charset=UTF-8", "text/plain;charset=utf-8", "text/plain; charset=latin1",
      "text/csv; charset=utf-8", "text/markdown", "text/markdown; charset=utf-8", "image/png", "application/msword", "text/html; charset=utf-8", ""];
    const ids = new Map<string, string>();
    for (const mime of mimes) {
      const [u] = await ctx.db.insert(uploads).values({ noteId: n.id, uploaderId: me.id, mime, size: 1 }).returning({ id: uploads.id });
      ids.set(u!.id, mime);
    }
    const inSql = await ctx.db.execute(sql`select ${uploads.id} as id from ${uploads} join ${notes} on ${notes.id} = ${uploads.noteId} where ${inScopeSql(formats)}`);
    const sqlSet = new Set((inSql.rows as Array<{ id: string }>).map(r => r.id));
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    for (const [id, mime] of ids) {
      const r = await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id });
      expect(r.structuredContent!.code === "not_extracted", JSON.stringify(mime)).toBe(sqlSet.has(id));
    }
    expect(sqlSet.size).toBeGreaterThan(5);
  });
});

describe("read_note_attachment authorization", () => {
  /** Notes `me` can't read in five ways, plus a readable one, each holding an extracted pdf. */
  async function scene() {
    const ctx = await configured({ collab: false });
    const [me, other, revoked] = await Promise.all([seedUser(ctx.db), seedUser(ctx.db), seedUser(ctx.db)]);
    const mine = await seedNote(ctx.db, { ownerId: me.id });
    const othersNote = await seedNote(ctx.db, { ownerId: other.id });
    const shareThenRevoke = await seedNote(ctx.db, { ownerId: other.id });
    await seedShare(ctx.db, shareThenRevoke.id, me.id, "viewer");
    const g = await seedGroup(ctx.db, "Team", [{ userId: me.id, role: "member" }, { userId: revoked.id, role: "member" }]);
    await setMemberRole(ctx.db, g.id, me.id, await seedRole(ctx.db, g.id, "Nothing", { canManageGroup: true }));
    const groupNote = await seedNote(ctx.db, { groupId: g.id });
    const trashed = await seedNote(ctx.db, { ownerId: me.id });
    const seg: SeedSegment[] = [{ number: 1, source: "text_layer", text: "secret words" }];
    const ids = {
      others: await pdfUpload(ctx, othersNote.id, other.id, seg),
      revoked: await pdfUpload(ctx, shareThenRevoke.id, other.id, seg),
      group: await pdfUpload(ctx, groupNote.id, other.id, seg),
      trashed: await pdfUpload(ctx, trashed.id, me.id, seg),
      pendingOthers: await pdfUpload(ctx, othersNote.id, other.id, null),
      mine: await pdfUpload(ctx, mine.id, me.id, seg),
    };
    await ctx.db.delete(noteShares).where(and(eq(noteShares.noteId, shareThenRevoke.id), eq(noteShares.userId, me.id)));
    await ctx.db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, trashed.id));
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    return { ctx, me, other, mine, othersNote, shareThenRevoke, groupNote, trashed, ids, token };
  }

  it("unreadable note_id answers the standard note not_found", async () => {
    const s = await scene();
    const upload = s.ids.mine;
    const notReadable = [s.othersNote.id, s.shareThenRevoke.id, s.groupNote.id, s.trashed.id, randomUUID()];
    const answers: Result[] = [];
    for (const noteId of notReadable) answers.push(await readAttachment(s.ctx.app, s.token, { note_id: noteId, upload_id: upload }));
    expect(answers[0]!.structuredContent!.code).toBe("not_found");
    for (const a of answers) expect(bytes(a)).toBe(bytes(answers[0]!));
    for (const noteId of notReadable) {
      const image = await call(s.ctx.app, { token: s.token }, "read_note_image", { note_id: noteId, upload_id: upload });
      expect(bytes(image)).toBe(bytes(answers[0]!));
    }
  });

  it("upload of an unreadable note answers the shared not_found", async () => {
    const s = await scene();
    const image = await seedUpload(s.ctx.db, s.ctx.uploadsDir, s.mine.id, s.me.id, PNG, { mime: "image/png" });
    const doc = await pdfUpload(s.ctx, s.mine.id, s.me.id, null, { mime: "application/msword" });
    const candidates = [s.ids.others, s.ids.revoked, s.ids.group, s.ids.trashed, randomUUID(), image, doc];
    const answers: Result[] = [];
    for (const id of candidates) answers.push(await readAttachment(s.ctx.app, s.token, { note_id: s.mine.id, upload_id: id }));
    expect(answers[0]!.structuredContent).toEqual({ code: "not_found", message: UPLOAD_NOT_FOUND });
    for (const [i, a] of answers.entries()) expect(bytes(a), `candidate ${i}`).toBe(bytes(answers[0]!));
  });

  it("not_extracted only after both checks pass", async () => {
    const s = await scene();
    const hidden = await readAttachment(s.ctx.app, s.token, { note_id: s.mine.id, upload_id: s.ids.pendingOthers });
    expect(hidden.structuredContent).toEqual({ code: "not_found", message: UPLOAD_NOT_FOUND });
    const ownPending = await pdfUpload(s.ctx, s.mine.id, s.me.id, null);
    expect((await readAttachment(s.ctx.app, s.token, { note_id: s.mine.id, upload_id: ownPending })).structuredContent!.code).toBe("not_extracted");
    const noteLevel = await readAttachment(s.ctx.app, s.token, { note_id: s.othersNote.id, upload_id: ownPending });
    expect(noteLevel.structuredContent!.code).toBe("not_found");
  });

  it("upload of another readable note can be read", async () => {
    const s = await scene();
    const readable = await seedNote(s.ctx.db, { ownerId: s.other.id });
    await seedShare(s.ctx.db, readable.id, s.me.id, "viewer");
    const id = await pdfUpload(s.ctx, readable.id, s.other.id, [{ number: 1, source: "text_layer", text: "shared words" }]);
    const r = await readAttachment(s.ctx.app, s.token, { note_id: s.mine.id, upload_id: id });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent!.part.text).toBe("shared words");
  });

  it("draws on the content-read budget", async () => {
    const ctx = await configured({ collab: false, contentRead: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) });
    const me = await seedUser(ctx.db);
    const n = await seedNote(ctx.db, { ownerId: me.id });
    const id = await pdfUpload(ctx, n.id, me.id, [{ number: 1, source: "text_layer", text: "a" }]);
    const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
    expect((await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id })).isError).toBeUndefined();
    expect((await readAttachment(ctx.app, token, { note_id: n.id, upload_id: id })).structuredContent!.code).toBe("too_many_requests");
  });
});

describe("read_note_attachment with space_item_id", () => {
  /**
   * alice is an admin of G, which holds F (two pages). N1 in G references F, N2 in G does not, T in G references F and is in the
   * trash. alice's personal note P references F, from another space. bob is in G with a role that only reads notes, so he is not a
   * library member; carol has a viewer share of P and is not in G. `foreign` is a file of another group H.
   */
  async function scene(opts: { contentRead?: FixedWindowLimiter } = {}) {
    const ctx = await configured({ collab: false, ...opts });
    const [alice, bob, carol, other] = await Promise.all([seedUser(ctx.db), seedUser(ctx.db), seedUser(ctx.db), seedUser(ctx.db)]);
    const g = await seedGroup(ctx.db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    await setMemberRole(ctx.db, g.id, bob.id, await seedRole(ctx.db, g.id, "Reader", { canRead: true }));
    const h = await seedGroup(ctx.db, "H", [{ userId: other.id, role: "member" }]);
    const f = await seedLibraryFileWithText(ctx.db, { groupId: g.id }, [{ number: 1, text: "first page" }, { number: 2, text: "second page" }]);
    const foreign = await seedLibraryFileWithText(ctx.db, { groupId: h.id }, [{ number: 1, text: "foreign page" }]);
    const n1 = await seedNote(ctx.db, { groupId: g.id });
    const n2 = await seedNote(ctx.db, { groupId: g.id });
    const t = await seedNote(ctx.db, { groupId: g.id });
    const p = await seedNote(ctx.db, { ownerId: alice.id });
    for (const n of [n1, t, p]) await referenceItem(ctx.db, n.id, f);
    await seedShare(ctx.db, p.id, carol.id, "viewer");
    await ctx.db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, t.id));
    const token = async (userId: string) => (await seedTokenForUser(ctx.db, userId, "notes:read")).token;
    return { ctx, g, f, foreign, n1, n2, t, p, alice, bob, carol, tokens: { alice: await token(alice.id), bob: await token(bob.id), carol: await token(carol.id) } };
  }

  it("reads a referenced file's first part, pages through it and moves on with nextSectionId", async () => {
    const s = await scene();
    const long = "x".repeat(4000) + "y".repeat(500);
    const id = await seedLibraryFileWithText(s.ctx.db, { groupId: s.g.id }, [
      { number: 1, text: long, label: "Cover" },
      { number: 2, text: "scanned words", source: "ocr" },
      { number: 3, text: "", source: "none" },
    ], { fileName: "manual.pdf" });
    await referenceItem(s.ctx.db, s.n1.id, id);
    const read = (args: Record<string, unknown>) => readAttachment(s.ctx.app, s.tokens.bob, { note_id: s.n1.id, space_item_id: id, ...args });

    const first = await read({});
    expect(first.isError).toBeUndefined();
    expect(first.content[0]!.text).toBe(JSON.stringify(first.structuredContent));
    expect(first.structuredContent).toEqual({
      attachment: { spaceItemId: id, name: "manual.pdf", mimeType: PDF, status: "done", parts: 3 },
      part: { id: "p1", kind: "page", number: 1, label: "Cover", format: "text", source: "text_layer", text: "x".repeat(4000) },
      truncated: true,
      nextOffset: 4000,
      nextSectionId: "p2",
    });
    const rest = await read({ section_id: "p1", offset: 4000 });
    expect(rest.structuredContent).toMatchObject({ part: { text: "y".repeat(500) }, truncated: false, nextOffset: null, nextSectionId: "p2" });
    expect((await read({ section_id: "p2" })).structuredContent!.part).toEqual({
      id: "p2", kind: "page", number: 2, format: "text", source: "ocr", machineRecognized: true, text: "scanned words",
    });
    const last = await read({ section_id: "p3" });
    expect(last.structuredContent!.part).toEqual({ id: "p3", kind: "page", number: 3, format: "text", source: "none", notRecognized: true, text: "" });
    expect(last.structuredContent!.nextSectionId).toBeNull();
    expect((await read({ section_id: "p9" })).structuredContent!.code).toBe("section_not_found");
    expect("uploadId" in first.structuredContent!.attachment).toBe(false);

    const session = await call(s.ctx.app, { cookie: (await cookieOf(s.alice.id))[SESSION_COOKIE]! }, "read_note_attachment", { note_id: s.n1.id, space_item_id: id.toUpperCase() });
    expect(session.structuredContent!.attachment).toMatchObject({ spaceItemId: id });
  });

  it("both ids or neither answer invalid_body", async () => {
    const s = await scene();
    const upload = await pdfUpload(s.ctx, s.n1.id, s.alice.id, [{ number: 1, source: "text_layer", text: "attached" }]);
    const both = await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, upload_id: upload, space_item_id: s.f });
    expect(both.isError).toBe(true);
    expect(both.structuredContent).toEqual({ code: "invalid_body", message: ONE_FILE });
    const neither = await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id });
    expect(bytes(neither)).toBe(bytes(both));
    const unreadable = await readAttachment(s.ctx.app, s.tokens.carol, { note_id: s.n1.id, upload_id: upload, space_item_id: s.f });
    expect(bytes(unreadable)).toBe(bytes(both));
    expect((await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, upload_id: upload })).structuredContent!.part.text).toBe("attached");
    expect((await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, space_item_id: s.f })).structuredContent!.part.text).toBe("first page");
    const malformed = await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, space_item_id: "not-a-uuid" });
    expect(malformed.content[0]!.text).toContain("Input validation error");
  });

  it("a note that doesn't reference the file, and another space's file for a non-member, answer not_found; a member reads it through the note", async () => {
    const s = await scene();
    const [link] = await s.ctx.db.insert(spaceItems).values({ groupId: s.g.id, kind: "link", url: "https://example.com/a", title: "a" }).returning({ id: spaceItems.id });
    const word = await insertLibraryFile(s.ctx.db, { groupId: s.g.id }, { mime: "application/msword" });
    const deleted = await seedLibraryFileWithText(s.ctx.db, { groupId: s.g.id }, [{ number: 1, text: "gone" }]);
    for (const id of [link!.id, word, deleted]) await referenceItem(s.ctx.db, s.n1.id, id);
    const asAlice = (noteId: string, itemId: string) => readAttachment(s.ctx.app, s.tokens.alice, { note_id: noteId, space_item_id: itemId });
    expect((await asAlice(s.n1.id, deleted)).structuredContent!.part.text).toBe("gone");
    await s.ctx.db.delete(spaceItems).where(eq(spaceItems.id, deleted));

    const ok = [
      await asAlice(s.n1.id, s.f),
      await asAlice(s.p.id, s.f),
      await readAttachment(s.ctx.app, s.tokens.bob, { note_id: s.n1.id, space_item_id: s.f }),
    ];
    for (const r of ok) expect(r.structuredContent!.part.text).toBe("first page");

    const refusals: Array<[string, Result]> = [
      ["no such item", await asAlice(s.n1.id, randomUUID())],
      ["member, note doesn't reference it", await asAlice(s.n2.id, s.f)],
      ["non-member, note doesn't reference it", await readAttachment(s.ctx.app, s.tokens.bob, { note_id: s.n2.id, space_item_id: s.f })],
      ["non-member, other space", await readAttachment(s.ctx.app, s.tokens.carol, { note_id: s.p.id, space_item_id: s.f })],
      ["another group's file", await asAlice(s.n1.id, s.foreign)],
      ["a link", await asAlice(s.n1.id, link!.id)],
      ["a type the extractor doesn't read", await asAlice(s.n1.id, word)],
      ["deleted from the library", await asAlice(s.n1.id, deleted)],
    ];
    expect(refusals[0]![1].structuredContent).toEqual({ code: "not_found", message: UPLOAD_NOT_FOUND });
    for (const [what, r] of refusals) expect(bytes(r), what).toBe(bytes(refusals[0]![1]));
  });

  it("a note the caller can't read answers the note not_found, whatever the item", async () => {
    const s = await scene();
    const randomNote = await readAttachment(s.ctx.app, s.tokens.carol, { note_id: randomUUID(), space_item_id: randomUUID() });
    expect(randomNote.structuredContent).toEqual({ code: "not_found", message: NOTE_NOT_FOUND });
    const cases: Array<[string, Result]> = [
      ["unreadable note, referenced item", await readAttachment(s.ctx.app, s.tokens.carol, { note_id: s.n1.id, space_item_id: s.f })],
      ["unreadable note, unreferenced item", await readAttachment(s.ctx.app, s.tokens.carol, { note_id: s.n2.id, space_item_id: s.f })],
      ["unreadable note, no such item", await readAttachment(s.ctx.app, s.tokens.carol, { note_id: s.n1.id, space_item_id: randomUUID() })],
      ["note in the trash, referenced item", await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.t.id, space_item_id: s.f })],
    ];
    for (const [what, r] of cases) expect(bytes(r), what).toBe(bytes(randomNote));
    expect((await readAttachment(s.ctx.app, s.tokens.carol, { note_id: s.p.id, upload_id: randomUUID() })).structuredContent!.code).toBe("not_found");
    expect((await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, space_item_id: s.f })).isError).toBeUndefined();
  });

  it("a person a personal note is shared with, outside every library, reads a file of the owner's library through it", async () => {
    const s = await scene();
    const own = await seedLibraryFileWithText(s.ctx.db, { ownerId: s.alice.id }, [{ number: 1, text: "own page" }]);
    await referenceItem(s.ctx.db, s.p.id, own);
    const asCarol = (itemId: string) => readAttachment(s.ctx.app, s.tokens.carol, { note_id: s.p.id, space_item_id: itemId });
    expect((await asCarol(own)).structuredContent!.part.text).toBe("own page");
    expect((await asCarol(s.f)).structuredContent).toEqual({ code: "not_found", message: UPLOAD_NOT_FOUND });
  });

  it("pending, failed and unsupported answer not_extracted; a file being extracted again still reads its stored text", async () => {
    const s = await scene();
    const withRow = async (row: Parameters<typeof seedItemExtraction>[2] | null) => {
      const id = await insertLibraryFile(s.ctx.db, { groupId: s.g.id });
      if (row !== null) await seedItemExtraction(s.ctx.db, id, row);
      await referenceItem(s.ctx.db, s.n1.id, id);
      return id;
    };
    const read = async (itemId: string) => (await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, space_item_id: itemId })).structuredContent;
    const pending = { code: "not_extracted", message: "The text of this file has not been extracted yet.", status: "pending" };
    expect(await read(await withRow(null))).toEqual(pending);
    expect(await read(await withRow({ status: "pending" }))).toEqual(pending);
    expect(await read(await withRow({ status: "failed", errorCode: "encrypted" }))).toEqual({
      code: "not_extracted", message: "The text of this file could not be extracted.", status: "failed", reason: "The file is password protected.",
    });
    expect(await read(await withRow({ status: "unsupported", errorCode: "unsupported_type" }))).toEqual({
      code: "not_extracted", message: "The extractor does not support this type of file.", status: "unsupported",
    });
    const redone = await read(await withRow({ status: "partial", truncatedReason: "max_pages", reextract: true, segments: [{ number: 1, source: "text_layer", text: "stored" }] }));
    expect(redone).toMatchObject({ attachment: { status: "partial", truncated: "max_pages" }, part: { text: "stored" } });
  });

  it("draws on the content-read budget; a call with both ids or neither doesn't", async () => {
    const s = await scene({ contentRead: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) });
    expect((await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, upload_id: randomUUID(), space_item_id: s.f })).structuredContent!.code).toBe("invalid_body");
    expect((await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id })).structuredContent!.code).toBe("invalid_body");
    expect((await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, space_item_id: s.f })).isError).toBeUndefined();
    expect((await readAttachment(s.ctx.app, s.tokens.alice, { note_id: s.n1.id, space_item_id: s.f })).structuredContent!.code).toBe("too_many_requests");
  });
});

describe("read_note_attachment without note_id", () => {
  const FILE_NOT_FOUND =
    "No extracted text with that id. The file may not exist, may not be of a type the site reads text from, or may not be in a library you are a member of. If a note you can see references it, give that note's id as `note_id`.";
  async function scene(opts: { contentRead?: FixedWindowLimiter } = {}) {
    const ctx = await configured({ collab: false, ...opts });
    const [alice, bob] = await Promise.all([seedUser(ctx.db), seedUser(ctx.db)]);
    const g = await seedGroup(ctx.db, "G", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
    await setMemberRole(ctx.db, g.id, bob.id, await seedRole(ctx.db, g.id, "Reader", { canRead: true }));
    const team = await seedLibraryFileWithText(ctx.db, { groupId: g.id }, [{ number: 1, text: "team page" }, { number: 2, text: "second page" }]);
    const own = await seedLibraryFileWithText(ctx.db, { ownerId: alice.id }, [{ number: 1, text: "own page" }]);
    const n = await seedNote(ctx.db, { groupId: g.id });
    await referenceItem(ctx.db, n.id, team);
    const token = async (userId: string) => (await seedTokenForUser(ctx.db, userId, "notes:read")).token;
    return { ctx, alice, n, team, own, asAlice: await token(alice.id), asBob: await token(bob.id) };
  }

  it("a member of the library reads its files", async () => {
    const s = await scene();
    expect((await readAttachment(s.ctx.app, s.asAlice, { space_item_id: s.own })).structuredContent).toMatchObject({ attachment: { spaceItemId: s.own }, part: { id: "p1", text: "own page" } });
    expect((await readAttachment(s.ctx.app, s.asAlice, { space_item_id: s.team.toUpperCase(), section_id: "p2", offset: 7 })).structuredContent!.part.text).toBe("page");
  });

  it("anyone else gets the answer of a file that doesn't exist, also when a note lets them read it", async () => {
    const s = await scene();
    const answers = [];
    for (const id of [s.own, s.team, randomUUID()]) answers.push(await readAttachment(s.ctx.app, s.asBob, { space_item_id: id }));
    expect(answers[0]!.structuredContent).toEqual({ code: "not_found", message: FILE_NOT_FOUND });
    expect(new Set(answers.map(bytes)).size).toBe(1);
    expect((await readAttachment(s.ctx.app, s.asBob, { note_id: s.n.id, space_item_id: s.team })).structuredContent!.part.text).toBe("team page");
  });

  it("upload_id still needs it, and neither that nor two ids uses up a read", async () => {
    const s = await scene({ contentRead: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) });
    const upload = await pdfUpload(s.ctx, s.n.id, s.alice.id, [{ number: 1, source: "text_layer", text: "attached" }]);
    expect((await readAttachment(s.ctx.app, s.asAlice, { upload_id: upload })).structuredContent).toEqual({ code: "invalid_body", message: "`upload_id` needs `note_id`: the id of the note the file is attached to." });
    expect((await readAttachment(s.ctx.app, s.asAlice, { upload_id: upload, space_item_id: s.own })).structuredContent).toEqual({ code: "invalid_body", message: ONE_FILE });
    expect((await readAttachment(s.ctx.app, s.asAlice, { space_item_id: s.own })).isError).toBeUndefined();
    expect((await readAttachment(s.ctx.app, s.asAlice, { space_item_id: s.own })).structuredContent!.code).toBe("too_many_requests");
  });
});

describe("read_note_attachment registration", () => {
  it("registered only when configured", async () => {
    for (const collab of [true, false]) {
      const plain = collab ? await buildCollabTestApp() : await buildTestApp();
      const me = await seedUser(plain.db);
      const { token } = await seedTokenForUser(plain.db, me.id, "notes:read");
      expect((await toolsOf(plain.app, { token })).map(t => t.name)).not.toContain("read_note_attachment");
      const r = await call(plain.app, { token }, "read_note_attachment", { note_id: randomUUID(), upload_id: randomUUID() });
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain("Tool read_note_attachment not found");
    }
  });

  it("registered without collab when configured, after read_note_image, for tokens; description and output notes are verbatim", async () => {
    for (const collab of [false, true]) {
      const ctx = await configured({ collab });
      const me = await seedUser(ctx.db);
      const { token } = await seedTokenForUser(ctx.db, me.id, "notes:read");
      const names = (await toolsOf(ctx.app, { token })).map(t => t.name);
      expect(names.indexOf("read_note_attachment")).toBe(names.indexOf("read_note_image") + 1);
      const tool = (await toolsOf(ctx.app, { token })).find(t => t.name === "read_note_attachment")!;
      expect(tool.description).toBe(DESCRIPTION);
      expect("annotations" in tool).toBe(false);
      const part = tool.outputSchema.properties.part.properties;
      expect(part.machineRecognized.description).toBe("Recognised by OCR from a scanned page; it may contain errors.");
      expect(part.notRecognized.description).toBe("This page has no text layer and was not recognised; `text` is empty.");
      expect(part.source.description).toContain("`text_layer`, `ocr` or `none`");
      expect(tool.outputSchema.properties.nextSectionId.description).toBe(
        "The next part's id. While `truncated` is true, read the rest of this part with `nextOffset` first."
      );
      expect(tool.inputSchema.properties.upload_id.description).toContain("/api/uploads/<id>");
      expect(tool.inputSchema.properties.space_item_id.description).toBe(
        "A library file's id, `itemId` in list_note_references and list_space_items. Give this or `upload_id`, not both."
      );
      expect(tool.inputSchema.properties.note_id.description).toBe(
        "The id of the note the file is attached to or referenced by. Required with `upload_id`; not needed for a library file you can read as a member."
      );
      expect("required" in tool.inputSchema).toBe(false);
      expect(Object.keys(tool.outputSchema.properties.attachment.properties)).toEqual(["uploadId", "spaceItemId", "name", "mimeType", "status", "parts", "truncated"]);
      expect(tool.outputSchema.properties.attachment.required).toEqual(["name", "mimeType", "status", "parts"]);
      const sessionLnr = (await toolsOf(ctx.app, { cookie: (await cookieOf(me.id))[SESSION_COOKIE]! })).find(t => t.name === "list_note_references")!;
      expect(sessionLnr.description).toContain(
        "No tool on this connection downloads a referenced file; read_note_attachment reads the text the site extracted from one, with its `itemId` as `space_item_id`."
      );
      const plain = collab ? await buildCollabTestApp() : await buildTestApp();
      const plainUser = await seedUser(plain.db);
      const lnrOf = async (app: FastifyInstance, auth: Auth) => (await toolsOf(app, auth)).find(t => t.name === "list_note_references")!.description;
      expect(await lnrOf(ctx.app, { token })).toBe(await lnrOf(plain.app, { token: (await seedTokenForUser(plain.db, plainUser.id, "notes:read")).token }));
      expect(await lnrOf(plain.app, { cookie: (await cookieOf(plainUser.id))[SESSION_COOKIE]! })).toContain("No tool on this connection returns the contents of a referenced file.");
    }
  });
});

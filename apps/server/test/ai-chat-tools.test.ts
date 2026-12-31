import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ChatToolDisplay } from "@knotebook/shared";
import { createChatToolExecutor } from "../src/ai/chat/executor.js";
import type { ChatToolOutcome } from "../src/ai/chat/loop.js";
import { refusalContent, SECTION_ID_INVALID_MESSAGE, unknownToolMessage } from "../src/ai/chat/strings.js";
import { CHAT_TOOL_NAMES, sectionsResult, type ChatToolLimits } from "../src/ai/chat/tools.js";
import { noopCollabHooks } from "../src/collab/hooks.js";
import { publicUrlIssuer } from "../src/config.js";
import type { Db } from "../src/db/index.js";
import { aiConversationReferences, aiConversations, groupMembers, noteReferences, notes, noteShares, spaceItems } from "../src/db/schema.js";
import type { Limiters } from "../src/http/limiters.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { truncateText } from "../src/mcp/limits.js";
import { buildMcpToolCtx } from "../src/mcp/session-ctx.js";
import { INTERNAL_MESSAGE } from "../src/mcp/tool-result.js";
import { listNoteReferencesTool } from "../src/mcp/tools/list-note-references.js";
import { listNotes } from "../src/mcp/tools/list-notes.js";
import { readNoteAttachment } from "../src/mcp/tools/read-note-attachment.js";
import { readNoteOutline } from "../src/mcp/tools/read-note-outline.js";
import { readNoteSection } from "../src/mcp/tools/read-note-section.js";
import { searchNotes } from "../src/mcp/tools/search-notes.js";
import { NoteWriteService } from "../src/notes/editing/write-service.js";
import type { McpRouteDeps } from "../src/routes/mcp.js";
import { seedUpload } from "./copy-helpers.js";
import { getContent, seedTokenForUser } from "./editing-helpers.js";
import { PDF, insertLibraryFile, seedExtraction, seedItemExtraction } from "./extraction-helpers.js";
import { seedGroup, seedNote, seedShare, seedUser, type SeededUser } from "./group-helpers.js";
import { buildCollabTestApp, freshLimiters, testConfig, testEditingRuntime } from "./helpers.js";
import { startFakeExtractor } from "./helpers/fake-extractor.js";
import { referenceItem, seedLibraryFileWithText } from "./reference-text-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import type { Blk } from "./search-doc.js";
import { recordedStrings } from "./unit/chat-upstream-fake.js";

const LIMITS: ChatToolLimits = { searchLimit: 10, listNotesLimit: 5, listChars: 8_000 };
const BUDGET = { chars: 40_000, calls: 24 };
const NOTE_NOT_FOUND = "No note with that id. It may not exist, it may not be shared with you, or it may belong to a group you aren't in.";

const H = ["h1aaaaaaaa", "h2bbbbbbbb", "h3cccccccc"];
const FOUR_SECTIONS: Blk[] = [
  { id: "p0", text: "Intro before any heading." },
  { id: H[0], type: "heading", level: 2, text: "First" },
  { id: "p1", text: "Body of the first section." },
  { id: H[1], type: "heading", level: 2, text: "Second" },
  { id: "p2", text: "Body of the second section." },
  { id: H[2], type: "heading", level: 2, text: "Third" },
  { id: "p3", text: "Body of the third section." },
];
const SECTION_IDS = ["_top", ...H];

async function scene(opts: { contentReadLimit?: number; extractor?: boolean; limits?: Partial<ChatToolLimits> } = {}) {
  const contentRead = new FixedWindowLimiter({ limit: opts.contentReadLimit ?? 1_000, windowMs: 60_000 });
  const consume = vi.spyOn(contentRead, "consume");
  // The site-adjustable limiters aren't in freshLimiters; built here so the app and the chat context hold the same instances.
  const roomy = () => new FixedWindowLimiter({ limit: 1_000, windowMs: 60_000 });
  const limiters = freshLimiters({ contentRead, edit: roomy(), tokenWrite: roomy(), search: roomy(), upload: roomy() }) as Limiters;
  let config = testConfig;
  if (opts.extractor) {
    const fake = await startFakeExtractor();
    onTestFinished(async () => {
      await fake.close();
    });
    config = { ...testConfig, extractor: { url: fake.url, secret: fake.secret } };
  }
  const ctx = await buildCollabTestApp({ config, limiters });
  if (opts.extractor) await ctx.app.extraction.health()!.checkNow();
  const deps: McpRouteDeps = {
    db: ctx.db,
    config,
    collab: ctx.collab,
    editing: testEditingRuntime,
    limiters: { contentRead, edit: limiters.edit, tokenWrite: limiters.tokenWrite, search: limiters.search, upload: limiters.upload, folder: limiters.folder, comment: limiters.comment },
    writes: new NoteWriteService({ db: ctx.db, collab: ctx.collab, editing: testEditingRuntime, versions: ctx.collab.versions }),
    collabHooks: noopCollabHooks,
    uploadsDir: ctx.uploadsDir,
    storageLockTimeoutMs: 5_000,
    versions: ctx.collab.versions,
  };
  const owner = await seedUser(ctx.db);
  const asker = await seedUser(ctx.db);
  const [blank] = await ctx.db.insert(aiConversations).values({ userId: asker.id }).returning({ id: aiConversations.id });
  const as = (u: SeededUser, conversationId = blank!.id) => {
    const mcp = buildMcpToolCtx(ctx.app, deps, publicUrlIssuer(config.publicUrl), { log: ctx.app.log, userId: u.id, userHandle: u.handle, tokenId: null, authKind: "session", tokenScope: null });
    const exec = createChatToolExecutor({ ctx: mcp, limits: { ...LIMITS, ...opts.limits }, hasExtractor: opts.extractor === true, conversationId, scope: null, itemIds: new Set() });
    const run = (name: string, args: unknown, signal: AbortSignal = new AbortController().signal) => exec.run(name, args, BUDGET, signal);
    return { mcp, exec, run };
  };
  const readsBy = (userId: string) => consume.mock.calls.filter(c => c[0] === userId).length;
  return { ctx, as, readsBy, owner, asker };
}

type Ok = Extract<ChatToolOutcome, { kind: "ok" }>;
function ok(o: ChatToolOutcome): Ok {
  expect(o.kind, JSON.stringify(o)).toBe("ok");
  return o as Ok;
}
const body = (o: ChatToolOutcome) => JSON.parse(ok(o).content) as Record<string, unknown>;
const structured = (r: CallToolResult) => {
  expect(r.isError, JSON.stringify(r)).toBeUndefined();
  return r.structuredContent as Record<string, unknown>;
};
const without = (o: Record<string, unknown>, ...keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const failed = (reason: string): ChatToolDisplay => ({ kind: "failed", reason }) as ChatToolDisplay;
const unshare = (s: { ctx: { db: Db } }, noteId: string, userId: string) => s.ctx.db.delete(noteShares).where(and(eq(noteShares.noteId, noteId), eq(noteShares.userId, userId)));

describe("a fixed allow-list", () => {
  it("names outside the six are never offered, and the attachment tool only with an extractor", async () => {
    const s = await scene();
    const { exec } = s.as(s.asker);
    for (const name of ["create_note", "edit_note", "delete_note", "list_trash", "read_note_image", "list_space_items", "read_comments", "list_folders", "list_notifications", "create_transfer_token", "open_notes_as_files", "post_comment"]) {
      expect(exec.has(name), name).toBe(false);
    }
    expect(exec.has("read_note_attachment")).toBe(false);
    for (const name of CHAT_TOOL_NAMES.filter(n => n !== "read_note_attachment")) expect(exec.has(name), name).toBe(true);
  });
});

describe("reads run as the asking user's session", () => {
  it("own, group and shared notes are read; someone else's private note and a trashed note are not_found, saying nothing about them", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const own = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Own", FOUR_SECTIONS);
    const g = await seedGroup(s.ctx.db, "G", [{ userId: s.asker.id, role: "member" }]);
    const inGroup = await seedIndexedNote(s.ctx.db, { groupId: g.id }, "Group note", FOUR_SECTIONS);
    const shared = await seedIndexedNote(s.ctx.db, { ownerId: s.owner.id }, "Shared", FOUR_SECTIONS);
    await seedShare(s.ctx.db, shared.id, s.asker.id, "viewer");
    const secret = await seedIndexedNote(s.ctx.db, { ownerId: s.owner.id }, "Secret title", FOUR_SECTIONS);
    const trashed = await seedIndexedNote(s.ctx.db, { ownerId: s.owner.id }, "Trashed", FOUR_SECTIONS);
    await seedShare(s.ctx.db, trashed.id, s.asker.id, "viewer");
    await s.ctx.db.update(notes).set({ deletedAt: new Date(), deletedBy: s.owner.id }).where(eq(notes.id, trashed.id));

    for (const n of [own, inGroup, shared]) expect(ok(await run("read_note_outline", { note_id: n.id })).display).toEqual({ kind: "outline", noteId: n.id, title: (await s.ctx.db.select({ t: notes.title }).from(notes).where(eq(notes.id, n.id)))[0]!.t });
    for (const n of [secret, trashed]) {
      for (const [name, args] of [
        ["read_note_outline", { note_id: n.id }],
        ["read_note_section", { note_id: n.id, section_ids: ["_top"] }],
        ["list_note_references", { note_id: n.id }],
      ] as const) {
        const out = await run(name, args);
        expect(out).toEqual({ kind: "refused", content: refusalContent("not_found", NOTE_NOT_FOUND), display: failed("not_found"), ...(name === "read_note_section" ? { calls: 1 } : {}) });
      }
    }
  });

  it("a group the asker left between two calls: the second is not_found", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const g = await seedGroup(s.ctx.db, "G", [{ userId: s.asker.id, role: "member" }]);
    const n = await seedIndexedNote(s.ctx.db, { groupId: g.id }, "Group note", FOUR_SECTIONS);
    ok(await run("read_note_section", { note_id: n.id, section_ids: ["_top"] }));
    await s.ctx.db.delete(groupMembers).where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, s.asker.id)));
    expect(await run("read_note_section", { note_id: n.id, section_ids: ["_top"] })).toEqual({ kind: "refused", content: refusalContent("not_found", NOTE_NOT_FOUND), display: failed("not_found"), calls: 1 });
  });

  it("a file in a note the asker can't read is not_found, with no file name or title in the result or the step row", async () => {
    const s = await scene({ extractor: true });
    const { run } = s.as(s.asker);
    const mine = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Mine", FOUR_SECTIONS);
    const secret = await seedIndexedNote(s.ctx.db, { ownerId: s.owner.id }, "Secret title", FOUR_SECTIONS);
    const theirs = await seedUpload(s.ctx.db, s.ctx.uploadsDir, secret.id, s.owner.id, Buffer.from("%PDF-1.4\n"), { mime: PDF, fileName: "secret-plan.pdf" });
    await seedExtraction(s.ctx.db, theirs, { status: "pending" });
    for (const note_id of [mine.id, secret.id]) {
      const out = await run("read_note_attachment", { note_id, upload_id: theirs });
      expect(out, note_id).toEqual({ kind: "refused", content: expect.stringContaining('"code":"not_found"'), display: failed("not_found") });
      expect(JSON.stringify(out)).not.toMatch(/secret-plan|Secret title/);
    }
  });

  it("each call authorizes again: a share removed between two calls makes the second not_found", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.owner.id }, "Shared", FOUR_SECTIONS);
    await seedShare(s.ctx.db, n.id, s.asker.id, "viewer");
    ok(await run("read_note_outline", { note_id: n.id }));
    await unshare(s, n.id, s.asker.id);
    expect(await run("read_note_outline", { note_id: n.id })).toMatchObject({ kind: "refused", display: failed("not_found") });
  });

  it("reads share the REST read limiter: two reads, then too_many_requests, and REST is refused too", async () => {
    const s = await scene({ contentReadLimit: 2 });
    const { run } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Own", FOUR_SECTIONS);
    ok(await run("read_note_outline", { note_id: n.id }));
    ok(await run("read_note_section", { note_id: n.id, section_ids: ["_top"] }));
    expect(await run("read_note_outline", { note_id: n.id })).toMatchObject({ kind: "refused", display: failed("too_many_requests") });
    const { token } = await seedTokenForUser(s.ctx.db, s.asker.id, "notes:read");
    expect((await getContent(s.ctx.app, n.id, token)).statusCode).toBe(429);
  });
});

describe("results match the MCP tools, less the fields the chat drops", () => {
  it("search_notes, list_notes, read_note_outline, read_note_section and list_note_references", async () => {
    const s = await scene();
    const { run, mcp } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Zebrafinch notes", [...FOUR_SECTIONS, { id: "p4", text: "zebrafinch song" }]);
    const other = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Other", FOUR_SECTIONS);
    await s.ctx.db.insert(noteReferences).values({ noteId: n.id, targetNoteId: other.id });

    const search = body(await run("search_notes", { query: "zebrafinch" }));
    expect(search).toEqual(structured(await searchNotes({ query: "zebrafinch", limit: LIMITS.searchLimit }, mcp)));
    expect((search.notes as unknown[]).length).toBeGreaterThan(0);

    expect(body(await run("list_notes", {}))).toEqual(structured(await listNotes({ limit: LIMITS.listNotesLimit }, mcp)));

    expect(body(await run("read_note_outline", { note_id: n.id }))).toEqual(without(structured(await readNoteOutline({ note_id: n.id }, mcp)), "titleFingerprint", "knowledgeFields"));

    const sections = body(await run("read_note_section", { note_id: n.id, section_ids: [H[0], H[2]] }));
    const mcpSections = await Promise.all([H[0], H[2]].map(async id => structured(await readNoteSection({ note_id: n.id, section_id: id }, mcp))));
    expect(sections.sections).toEqual(mcpSections.map(m => ({ ...without(m.section as Record<string, unknown>, "fingerprint"), truncated: m.truncated, nextOffset: m.nextOffset })));
    expect(sections.lastEdited).toEqual(mcpSections[0]!.lastEdited);

    const listed = structured(await listNoteReferencesTool({ note_id: n.id }, mcp));
    expect(listed.references).toHaveLength(1);
    expect(body(await run("list_note_references", { note_id: n.id }))).toEqual({
      ...listed,
      references: (listed.references as Array<Record<string, unknown>>).map(r => without(r, "referenceId")),
    });
  });

  it("read_note_attachment, and a file not extracted yet shows as an unreadable attachment", async () => {
    const s = await scene({ extractor: true });
    const { run, mcp, exec } = s.as(s.asker);
    expect(exec.has("read_note_attachment")).toBe(true);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "With a file", FOUR_SECTIONS);
    const done = await seedUpload(s.ctx.db, s.ctx.uploadsDir, n.id, s.asker.id, Buffer.from("%PDF-1.4\n"), { mime: PDF, fileName: "report.pdf" });
    await seedExtraction(s.ctx.db, done, { status: "done", segments: [{ number: 1, source: "text_layer", text: "alpha" }] });
    const out = await run("read_note_attachment", { note_id: n.id, upload_id: done });
    expect(JSON.parse(ok(out).content)).toEqual({ ...structured(await readNoteAttachment({ note_id: n.id, upload_id: done }, mcp)), note: "Cite this file in plain text, never as a link: (report.pdf, page 1)." });
    expect(ok(out).display).toEqual({ kind: "attachment", noteId: n.id, title: "With a file", fileName: "report.pdf", readable: true });
    expect(ok(out).sourceNoteId).toBe(n.id);

    expect(ok(out).fileId).toBe(done);

    const pending = await seedUpload(s.ctx.db, s.ctx.uploadsDir, n.id, s.asker.id, Buffer.from("%PDF-1.4\n"), { mime: PDF, fileName: "later.pdf" });
    await seedExtraction(s.ctx.db, pending, { status: "pending" });
    expect(await run("read_note_attachment", { note_id: n.id, upload_id: `/api/uploads/${pending}` })).toEqual({
      kind: "refused",
      content: refusalContent("not_extracted", "The text of this file has not been extracted yet."),
      display: { kind: "attachment", noteId: n.id, title: "With a file", fileName: "later.pdf", readable: false, reason: "pending" },
      fileId: pending,
    });
  });
});

describe("library files", () => {
  const THROUGH_NOTE_NOT_FOUND = "No extracted text with that id. The file may not exist, may not be of a type the site reads text from, or may not be one you can read through this note.";
  const CONVERSATION_NOT_FOUND = "No extracted text with that id. The file may not exist, may not be of a type the site reads text from, or may not be in this conversation's references.";
  const ONE_FILE = "Give either `upload_id` or `space_item_id`, not both.";
  const UPLOAD_NEEDS_NOTE = "`upload_id` needs `note_id`: the id of the note the file is attached to.";
  const PENDING = "The text of this file has not been extracted yet.";

  /** alice is a member of G; her note N in G references F (G's library, two pages); P is a file of alice's personal library. */
  async function libraryScene(opts: { contentReadLimit?: number } = {}) {
    const s = await scene({ extractor: true, ...opts });
    const alice = s.asker, bob = s.owner;
    const g = await seedGroup(s.ctx.db, "G", [{ userId: alice.id, role: "member" }]);
    const n = await seedIndexedNote(s.ctx.db, { groupId: g.id }, "Field notes", FOUR_SECTIONS);
    const f = await seedLibraryFileWithText(s.ctx.db, { groupId: g.id }, [{ number: 1, text: "first page" }, { number: 2, text: "second page" }], { fileName: "survey.pdf" });
    await referenceItem(s.ctx.db, n.id, f);
    const p = await seedLibraryFileWithText(s.ctx.db, { ownerId: alice.id }, [{ number: 1, text: "personal page" }], { fileName: "mine.pdf" });
    // Written directly: these rows stand for references however they were added, including ones the adding route would refuse.
    const conversation = async (itemIds: string[] = []) => {
      const [c] = await s.ctx.db.insert(aiConversations).values({ userId: alice.id }).returning({ id: aiConversations.id });
      if (itemIds.length > 0) await s.ctx.db.insert(aiConversationReferences).values(itemIds.map(targetItemId => ({ conversationId: c!.id, targetItemId })));
      return c!.id;
    };
    return { ...s, alice, bob, g, n, f, p, conversation };
  }
  const notFoundInConversation = { kind: "refused", content: refusalContent("not_found", CONVERSATION_NOT_FOUND), display: failed("not_found") };

  it("through a note that references it: the MCP result, a reference_file step row with the note, and the note as the source", async () => {
    const s = await libraryScene();
    const { run, mcp } = s.as(s.alice);
    const out = ok(await run("read_note_attachment", { note_id: s.n.id, space_item_id: s.f }));
    const sent = JSON.parse(out.content) as Record<string, unknown>;
    expect(sent).toEqual({ ...structured(await readNoteAttachment({ note_id: s.n.id, space_item_id: s.f }, mcp)), note: "Cite this file in plain text, never as a link: (survey.pdf, page 1)." });
    expect(sent).toEqual({
      attachment: { spaceItemId: s.f, name: "survey.pdf", mimeType: PDF, status: "done", parts: 2 },
      part: { id: "p1", kind: "page", number: 1, format: "text", source: "text_layer", text: "first page" },
      truncated: false,
      nextOffset: null,
      nextSectionId: "p2",
      note: "Cite this file in plain text, never as a link: (survey.pdf, page 1).",
    });
    expect(out.fileRead).toEqual({ parts: 2, cut: false, read: [{ id: "p1", from: 0, to: 10, end: true, noText: false }] });
    expect(out.display).toEqual({ kind: "reference_file", noteId: s.n.id, title: "Field notes", fileName: "survey.pdf", readable: true });
    expect(out.sourceNoteId).toBe(s.n.id);
    expect(body(await run("read_note_attachment", { note_id: s.n.id, space_item_id: s.f, section_id: "p2" }))).toMatchObject({ part: { id: "p2", text: "second page" }, nextSectionId: null });
  });

  it("several parts at once, through a note or from the conversation's references: one step row, a read charged for each part, and what was read of each", async () => {
    const s = await libraryScene();
    const long = await seedLibraryFileWithText(s.ctx.db, { ownerId: s.alice.id }, [{ number: 1, text: "short" }, { number: 2, text: "y".repeat(4_500) }, { number: 3, text: "", source: "none" }], { fileName: "long.pdf", status: "partial" });
    const { run } = s.as(s.alice, await s.conversation([long]));
    const through = ok(await run("read_note_attachment", { note_id: s.n.id, space_item_id: s.f, section_ids: ["p1", "p2"] }));
    expect((JSON.parse(through.content) as { parts: Array<{ text: string }> }).parts.map(p => p.text)).toEqual(["first page", "second page"]);
    expect(through).toMatchObject({ calls: 2, sourceNoteId: s.n.id, fileId: s.f, display: { kind: "reference_file", noteId: s.n.id, fileName: "survey.pdf", readable: true } });
    expect(s.readsBy(s.alice.id)).toBe(2);
    const own = ok(await run("read_note_attachment", { space_item_id: long, section_ids: ["p1", "p2", "p3", "p9"] }));
    const before = s.readsBy(s.alice.id);
    const pages = Array.from({ length: 200 }, (_, i) => `p${i + 1}`);
    const whole = ok(await run("read_note_attachment", { space_item_id: long, section_ids: pages }));
    // The file ends at its third part; the ones after it aren't looked up.
    expect(whole.calls).toBe(3);
    expect(s.readsBy(s.alice.id) - before).toBe(3);
    expect(JSON.parse(whole.content)).not.toHaveProperty("notSent");
    expect(await run("read_note_attachment", { space_item_id: long, section_ids: [...pages, "p201"] })).toMatchObject({ kind: "refused", display: failed("invalid_arguments") });
    expect(own.fileRead).toEqual({
      parts: 3,
      cut: true,
      read: [
        { id: "p1", from: 0, to: 5, end: true, noText: false },
        { id: "p2", from: 0, to: 4_000, end: false, noText: false },
        { id: "p3", from: 0, to: 0, end: true, noText: true },
      ],
    });
    expect("sourceNoteId" in own).toBe(false);
    expect(ok(await run("read_note_attachment", { space_item_id: long, section_id: "p2", offset: 4_000 })).fileRead!.read).toEqual([{ id: "p2", from: 4_000, to: 4_500, end: true, noText: false }]);
  });

  it("several parts of a file that can't be read are refused as one is", async () => {
    const s = await libraryScene();
    const { run } = s.as(s.alice, await s.conversation());
    expect(await run("read_note_attachment", { space_item_id: s.p, section_ids: ["p1", "p2"] })).toMatchObject(notFoundInConversation);
    const pending = await insertLibraryFile(s.ctx.db, { groupId: s.g.id }, { fileName: "new.pdf" });
    await referenceItem(s.ctx.db, s.n.id, pending);
    const one = await run("read_note_attachment", { note_id: s.n.id, space_item_id: pending });
    const several = await run("read_note_attachment", { note_id: s.n.id, space_item_id: pending, section_ids: ["p1", "p2"] });
    expect(several).toEqual({ ...one, calls: 1 });
  });

  it("through a note that doesn't reference it: not_found with the MCP sentence, no file name", async () => {
    const s = await libraryScene();
    const { run } = s.as(s.alice);
    const other = await seedIndexedNote(s.ctx.db, { groupId: s.g.id }, "Other", FOUR_SECTIONS);
    const out = await run("read_note_attachment", { note_id: other.id, space_item_id: s.f });
    expect(out).toEqual({ kind: "refused", content: refusalContent("not_found", THROUGH_NOTE_NOT_FOUND), display: failed("not_found") });
    expect(JSON.stringify(out)).not.toContain("survey");
  });

  it("from this conversation's references, with only space_item_id: read, a step row with no note, and no source", async () => {
    const s = await libraryScene();
    const c = await s.conversation([s.p, s.f]);
    const { run } = s.as(s.alice, c);
    const out = ok(await run("read_note_attachment", { space_item_id: s.p }));
    expect(JSON.parse(out.content)).toEqual({
      attachment: { spaceItemId: s.p, name: "mine.pdf", mimeType: PDF, status: "done", parts: 1 },
      part: { id: "p1", kind: "page", number: 1, format: "text", source: "text_layer", text: "personal page" },
      truncated: false,
      nextOffset: null,
      nextSectionId: null,
      note: "Cite this file in plain text, never as a link: (mine.pdf, page 1).",
    });
    expect(out.display).toEqual({ kind: "reference_file", noteId: null, title: null, fileName: "mine.pdf", readable: true });
    expect("sourceNoteId" in out).toBe(false);
    expect(s.readsBy(s.alice.id)).toBe(1);
    expect(body(await run("read_note_attachment", { space_item_id: s.p.toUpperCase() })).attachment).toMatchObject({ spaceItemId: s.p });
    // A group library the asker is a member of passes the membership check too.
    expect(body(await run("read_note_attachment", { space_item_id: s.f, section_id: "p2" })).part).toMatchObject({ text: "second page" });
  });

  it("a file in another of the asker's conversations is not_found through this one, with no read charged, and read through that one", async () => {
    const s = await libraryScene();
    const c = await s.conversation();
    const d = await s.conversation([s.p]);
    expect(await s.as(s.alice, c).run("read_note_attachment", { space_item_id: s.p })).toEqual(notFoundInConversation);
    expect(s.readsBy(s.alice.id)).toBe(0);
    expect(body(await s.as(s.alice, d).run("read_note_attachment", { space_item_id: s.p })).part).toMatchObject({ text: "personal page" });
  });

  it("a file of the asker's own library outside the conversation's references, a guessed id, and a file in another of the asker's conversations: the same not_found, no read charged", async () => {
    const s = await libraryScene();
    const c = await s.conversation();
    await s.conversation([s.f]);
    const outs = [
      await s.as(s.alice, c).run("read_note_attachment", { space_item_id: s.p }),
      await s.as(s.alice, c).run("read_note_attachment", { space_item_id: randomUUID() }),
      await s.as(s.alice, c).run("read_note_attachment", { space_item_id: s.f }),
    ];
    for (const out of outs) expect(out).toEqual(notFoundInConversation);
    expect(s.readsBy(s.alice.id)).toBe(0);
  });

  it("a reference row to someone else's personal file is not_found by the membership check, extracted or not, saying nothing about it", async () => {
    const s = await libraryScene();
    const theirs = await seedLibraryFileWithText(s.ctx.db, { ownerId: s.bob.id }, [{ number: 1, text: "their page" }], { fileName: "theirs.pdf" });
    const theirsLater = await insertLibraryFile(s.ctx.db, { ownerId: s.bob.id }, { fileName: "theirs-later.pdf" });
    const c = await s.conversation([theirs, theirsLater]);
    const { run } = s.as(s.alice, c);
    for (const id of [theirs, theirsLater]) {
      const out = await run("read_note_attachment", { space_item_id: id });
      expect(out, id).toEqual(notFoundInConversation);
      expect(JSON.stringify(out)).not.toMatch(/theirs|their page/);
    }
  });

  it("a group file in the conversation's references is not_found once the asker leaves the group, and so is a file deleted from the library", async () => {
    const s = await libraryScene();
    const c = await s.conversation([s.f, s.p]);
    const { run } = s.as(s.alice, c);
    ok(await run("read_note_attachment", { space_item_id: s.f }));
    await s.ctx.db.delete(groupMembers).where(and(eq(groupMembers.groupId, s.g.id), eq(groupMembers.userId, s.alice.id)));
    const out = await run("read_note_attachment", { space_item_id: s.f });
    expect(out).toEqual(notFoundInConversation);
    expect(JSON.stringify(out)).not.toContain("survey");
    await s.ctx.db.delete(spaceItems).where(eq(spaceItems.id, s.p));
    expect(await run("read_note_attachment", { space_item_id: s.p })).toEqual(notFoundInConversation);
  });

  it("a link's id is not_found; a file not extracted yet is not_extracted with a reference_file row that can't be read", async () => {
    const s = await libraryScene();
    const [link] = await s.ctx.db.insert(spaceItems).values({ ownerId: s.alice.id, kind: "link", url: "https://example.com/a", title: "a" }).returning({ id: spaceItems.id });
    const later = await insertLibraryFile(s.ctx.db, { ownerId: s.alice.id }, { fileName: "later.pdf" });
    await seedItemExtraction(s.ctx.db, later, { status: "pending" });
    const unnamed = await insertLibraryFile(s.ctx.db, { ownerId: s.alice.id }, { fileName: null });
    const c = await s.conversation([link!.id, later, unnamed]);
    const { run } = s.as(s.alice, c);
    expect(await run("read_note_attachment", { space_item_id: link!.id })).toEqual(notFoundInConversation);
    const pending = (fileId: string, fileName: string, noteId: string | null, title: string | null) => ({
      kind: "refused",
      content: refusalContent("not_extracted", PENDING),
      display: { kind: "reference_file", noteId, title, fileName, readable: false, reason: "pending" },
      fileId,
    });
    expect(await run("read_note_attachment", { space_item_id: later })).toEqual(pending(later, "later.pdf", null, null));
    expect(await run("read_note_attachment", { space_item_id: unnamed })).toEqual(pending(unnamed, `${unnamed}.pdf`, null, null));

    const groupLater = await insertLibraryFile(s.ctx.db, { groupId: s.g.id }, { fileName: "group-later.pdf" });
    await referenceItem(s.ctx.db, s.n.id, groupLater);
    expect(await run("read_note_attachment", { note_id: s.n.id, space_item_id: groupLater })).toEqual(pending(groupLater, "group-later.pdf", s.n.id, "Field notes"));
  });

  it("both ids, neither, and upload_id without note_id are invalid_arguments with fixed sentences, nothing read", async () => {
    const s = await libraryScene();
    const c = await s.conversation([s.p]);
    const { run } = s.as(s.alice, c);
    const upload = await seedUpload(s.ctx.db, s.ctx.uploadsDir, s.n.id, s.alice.id, Buffer.from("%PDF-1.4\n"), { mime: PDF, fileName: "attached.pdf" });
    await seedExtraction(s.ctx.db, upload, { status: "done", segments: [{ number: 1, source: "text_layer", text: "attached" }] });
    const refusedWith = (message: string) => ({ kind: "refused", content: refusalContent("invalid_arguments", message), display: failed("invalid_arguments") });
    for (const args of [{ note_id: s.n.id, upload_id: upload, space_item_id: s.f }, { upload_id: upload, space_item_id: s.p }, { note_id: s.n.id }, {}]) {
      expect(await run("read_note_attachment", args), JSON.stringify(args)).toEqual(refusedWith(ONE_FILE));
    }
    expect(await run("read_note_attachment", { upload_id: upload })).toEqual(refusedWith(UPLOAD_NEEDS_NOTE));
    expect(s.readsBy(s.alice.id)).toBe(0);
    expect(body(await run("read_note_attachment", { note_id: s.n.id, upload_id: upload })).part).toMatchObject({ text: "attached" });
  });

  it("a file of the conversation's references draws on the read limiter: one read, then too_many_requests", async () => {
    const s = await libraryScene({ contentReadLimit: 1 });
    const c = await s.conversation([s.p]);
    const { run } = s.as(s.alice, c);
    ok(await run("read_note_attachment", { space_item_id: s.p }));
    expect(await run("read_note_attachment", { space_item_id: s.p })).toEqual({
      kind: "refused",
      content: refusalContent("too_many_requests", "Too many note reads right now. Wait a moment before reading more."),
      display: failed("too_many_requests"),
    });
  });

  it("a page longer than what is left of the question's reading budget is budget_exhausted, either way", async () => {
    const s = await libraryScene();
    const c = await s.conversation([s.p]);
    const { exec } = s.as(s.alice, c);
    const short = { chars: 50, calls: 24 };
    expect(await exec.run("read_note_attachment", { space_item_id: s.p }, short, new AbortController().signal)).toEqual({ kind: "budget_exhausted" });
    expect(await exec.run("read_note_attachment", { note_id: s.n.id, space_item_id: s.f }, short, new AbortController().signal)).toEqual({ kind: "budget_exhausted" });
  });

  it("a page longer than what the step may still bring back is held back, not out of reach", async () => {
    const s = await libraryScene();
    const full = await seedLibraryFileWithText(s.ctx.db, { ownerId: s.alice.id }, [{ number: 1, text: "x".repeat(4_000) }], { fileName: "full.pdf" });
    const { exec } = s.as(s.alice, await s.conversation([full]));
    const page = (stepChars: number) => exec.run("read_note_attachment", { space_item_id: full, section_id: "p1" }, { ...BUDGET, stepChars }, new AbortController().signal);
    expect(await page(4_000)).toEqual({ kind: "held_back", asked: { of: full, read: [], notSent: ["p1"] } });
    expect((await page(6_000)).kind).toBe("ok");
  });
});

describe("a note list cut to fit", () => {
  const TITLES = ["季度規劃會議紀錄與後續追蹤事項".repeat(20), 'A "quoted" title '.repeat(20), "Short"];
  type Page = { notes: Array<{ id: string }>; nextCursor: string | null; pageCutShort?: true };
  const page = (o: ChatToolOutcome) => JSON.parse(ok(o).content) as Page;

  async function longList(count: number, limits: Partial<ChatToolLimits>) {
    const s = await scene({ limits });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const n = await seedNote(s.ctx.db, { ownerId: s.asker.id }, { title: `${i} ${TITLES[i % TITLES.length]}` });
      // Three timestamps for all the notes, and inside each group microseconds that the sort key drops.
      const at = `2026-01-0${1 + (i % 3)}T00:00:00.123${String(i).padStart(3, "0")}Z`;
      await s.ctx.db.update(notes).set({ updatedAt: sql`${at}::timestamptz` }).where(eq(notes.id, n.id));
      ids.push(n.id);
    }
    const signal = new AbortController().signal;
    const { exec, mcp } = s.as(s.asker);
    return { ids, mcp, list: (args: Record<string, unknown>, chars = BUDGET.chars) => exec.run("list_notes", args, { ...BUDGET, chars }, signal) };
  }

  it.each([
    ["characters per list", 8_000, 30, undefined],
    ["characters left for the question", 200_000, 50, 3_000],
    ["a limit that ends some pages first", 8_000, 18, undefined],
  ])("following nextCursor gives every note once, in the order of the uncut list (%s)", async (_n, listChars, listNotesLimit, chars) => {
    const { ids, mcp, list } = await longList(45, { listChars, listNotesLimit });
    const expected = (structured(await listNotes({ limit: 100 }, mcp)) as unknown as Page).notes.map(n => n.id);
    expect([...expected].sort()).toEqual([...ids].sort());
    const seen: string[] = [];
    let cursor: string | null = null;
    let cuts = 0;
    do {
      const content = ok(await list(cursor === null ? {} : { cursor }, chars)).content;
      expect(content.length).toBeLessThanOrEqual(chars ?? listChars);
      const p = JSON.parse(content) as Page;
      expect(p.notes.length).toBeGreaterThan(0);
      if (p.pageCutShort) {
        cuts += 1;
        expect(p.nextCursor).not.toBeNull();
        expect(p.notes.length).toBeLessThan(listNotesLimit);
      }
      seen.push(...p.notes.map(n => n.id));
      cursor = p.nextCursor;
    } while (cursor !== null && seen.length <= ids.length);
    expect(seen).toEqual(expected);
    expect(cuts).toBeGreaterThan(0);
  });

  it("at every size it is cut to, a page fits or not even one note does, also with ignored arguments in the result", async () => {
    const { list } = await longList(6, { listNotesLimit: 30 });
    const ignored = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`${i}${"x".repeat(39)}`, 1]));
    for (const args of [{}, ignored]) {
      let kept = 0;
      for (let chars = 200; chars <= 3_500; chars += 23) {
        const r = await list(args, chars);
        if (kept === 0 && r.kind === "budget_exhausted") continue;
        expect(ok(r).content.length, String(chars)).toBeLessThanOrEqual(chars);
        const n = page(r).notes.length;
        expect(n, String(chars)).toBeGreaterThanOrEqual(kept);
        kept = n;
      }
      expect(kept).toBeGreaterThan(3);
    }
    expect(await list({}, 200)).toEqual({ kind: "budget_exhausted" });
  });

  it("the MCP tool itself isn't cut at the chat's size", async () => {
    const { mcp } = await longList(45, {});
    const p = structured(await listNotes({}, mcp));
    expect(p.notes).toHaveLength(45);
    expect(p).not.toHaveProperty("pageCutShort");
    expect(p.nextCursor).toBeNull();
  });
});

describe("arguments the schema doesn't take", () => {
  it("without `limit`, search_notes and list_notes return at most the chat's limits", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    for (let i = 0; i <= LIMITS.searchLimit; i++) await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, `Kestrel ${i}`, [{ id: "p0", text: "kestrel" }]);
    const search = body(await run("search_notes", { query: "kestrel" }));
    expect(search.notes).toHaveLength(LIMITS.searchLimit);
    expect(search.truncated).toBe(true);
    expect(body(await run("list_notes", {})).notes).toHaveLength(LIMITS.listNotesLimit);
  });

  it("run() refuses a name it doesn't offer, reads nothing and creates nothing", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const before = (await s.ctx.db.select({ id: notes.id }).from(notes)).length;
    const NOTE = "5b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c90";
    for (const name of ["create_note", "edit_note", "__proto__", "constructor", "toString", "hasOwnProperty", "READ_NOTE_OUTLINE", " read_note_outline", "read_note_outline ", "read_note_attachment"]) {
      expect(await run(name, { title: "x", note_id: NOTE, content: "y" }), name).toEqual({ kind: "refused", content: refusalContent("unknown_tool", unknownToolMessage(name)), display: failed("unknown_tool") });
    }
    expect((await s.ctx.db.select({ id: notes.id }).from(notes)).length).toBe(before);
    expect(s.readsBy(s.asker.id)).toBe(0);
  });

  it("the search, list and references step rows count what was sent", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Heron notes", [{ id: "p0", text: "heron" }]);
    const other = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Other", FOUR_SECTIONS);
    const hidden = await seedIndexedNote(s.ctx.db, { ownerId: s.owner.id }, "Hidden", FOUR_SECTIONS);
    await s.ctx.db.insert(noteReferences).values([{ noteId: n.id, targetNoteId: other.id }, { noteId: n.id, targetNoteId: hidden.id }]);
    expect(ok(await run("search_notes", { query: "heron" })).display).toEqual({ kind: "search", query: "heron", count: 1 });
    expect(ok(await run("list_notes", {})).display).toEqual({ kind: "list", count: 2 });
    const refs = ok(await run("list_note_references", { note_id: n.id }));
    expect(refs.display).toEqual({ kind: "references", noteId: n.id, title: "Heron notes", notes: 1, files: 0, links: 0, inaccessible: 1, more: false });
    expect(JSON.stringify(refs.display)).not.toContain("Hidden");
  });
  it("an extra key is ignored and listed; a wrong type is invalid_arguments; an out-of-range limit gives zod's message", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Own", FOUR_SECTIONS);
    expect(ok(await run("read_note_outline", { note_id: n.id, limit: 10 })).content).toContain('"ignoredArguments":["limit"]');
    expect(await run("read_note_outline", { note_id: n.id, section_offset: "x" })).toMatchObject({ kind: "refused", display: failed("invalid_arguments") });
    expect(await run("search_notes", { query: "x", limit: 11 })).toEqual({ kind: "refused", content: recordedStrings().toolResults.invalid_arguments_schema, display: failed("invalid_arguments") });
  });

  const BAD_IDS = [["abbreviated", "ead5..."], ["empty", ""], ["65 characters", "a".repeat(65)], ["NUL", "a\u0000b"]] as const;
  it.each(BAD_IDS.flatMap(([label, id]) => [[label, "section_ids", id], [label, "section_id", id]] as const))("a %s id in `%s` is refused with the fixed sentence, nothing read", async (_label, form, id) => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Own", FOUR_SECTIONS);
    const args = form === "section_ids" ? { note_id: n.id, section_ids: [id] } : { note_id: n.id, section_id: id };
    const out = await run("read_note_section", args);
    expect(out).toEqual({ kind: "refused", content: refusalContent("invalid_arguments", SECTION_ID_INVALID_MESSAGE), display: failed("invalid_arguments") });
    expect(out.kind === "refused" && out.content).toBe('{"code":"invalid_arguments","message":"Not a section id. Copy each id from read_note_outline exactly as given, in full."}');
    expect(s.readsBy(s.asker.id)).toBe(0);
  });

  it.each([["ten digits", "0123456789"], ["64 characters", "a".repeat(64)]])("a well-formed id (%s) the note doesn't have is section_not_found", async (label, id) => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Own", FOUR_SECTIONS);
    const out = await run("read_note_section", { note_id: n.id, section_ids: [id] });
    const expected = sectionsResult({ noteId: n.id, sections: [{ id, code: "section_not_found" }] });
    expect(out).toEqual({ kind: "refused", content: expected, display: failed("section_not_found"), calls: 1 });
    if (label === "ten digits") {
      const r = recordedStrings().toolResults.section_not_found;
      const recordedNote = /\/notes\/([0-9a-f-]{36})#/.exec(r)![1]!;
      expect(expected).toBe(r.replace(/or (\/notes\/\S+) for _top/, "or [<note title>]($1) for _top").replaceAll(recordedNote, n.id).replaceAll("ead5...", id));
    }
  });
});

describe("the step row and multi-section reads on a real note", () => {
  it("one section, four sections and a missing section show as section, sections and failed; the title is cut at 200", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const title = "T".repeat(250);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, title, FOUR_SECTIONS);
    const cut = truncateText(title).text;
    expect(cut).toHaveLength(200);
    const one = ok(await run("read_note_section", { note_id: n.id, section_ids: [H[0]] }));
    expect(one.display).toEqual({ kind: "section", noteId: n.id, title: cut });
    expect(one.sourceNoteId).toBe(n.id);
    expect(ok(await run("read_note_section", { note_id: n.id, section_ids: SECTION_IDS })).display).toEqual({ kind: "sections", noteId: n.id, title: cut, count: 4 });
    expect(await run("read_note_section", { note_id: n.id, section_ids: ["zzzzzzzzzz"] })).toMatchObject({ kind: "refused", display: failed("section_not_found") });
  });

  it("four ids in one call: four sections in order, four reads counted and charged; after the share is removed, not_found with no sections", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.owner.id }, "Shared", FOUR_SECTIONS);
    await seedShare(s.ctx.db, n.id, s.asker.id, "viewer");
    const out = ok(await run("read_note_section", { note_id: n.id, section_ids: SECTION_IDS }));
    expect((JSON.parse(out.content).sections as Array<{ id: string; markdown: string }>).map(x => x.id)).toEqual(SECTION_IDS);
    expect(JSON.parse(out.content).sections[1].markdown).toContain("Body of the first section.");
    expect(out.calls).toBe(4);
    expect(s.readsBy(s.asker.id)).toBe(4);
    await unshare(s, n.id, s.asker.id);
    const after = await run("read_note_section", { note_id: n.id, section_ids: SECTION_IDS });
    expect(after).toEqual({ kind: "refused", content: refusalContent("not_found", NOTE_NOT_FOUND), display: failed("not_found"), calls: 1 });
  });
});

describe("no read after a stop", () => {
  it("an aborted signal rejects with AbortError and charges no read; the same call without it reads", async () => {
    const s = await scene();
    const { run } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Own", FOUR_SECTIONS);
    const stopped = new AbortController();
    stopped.abort();
    await expect(run("read_note_outline", { note_id: n.id }, stopped.signal)).rejects.toMatchObject({ name: "AbortError" });
    await expect(run("read_note_section", { note_id: n.id, section_ids: [H[0], H[1]] }, stopped.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(s.readsBy(s.asker.id)).toBe(0);
    ok(await run("read_note_outline", { note_id: n.id }));
    ok(await run("read_note_section", { note_id: n.id, section_ids: [H[0], H[1]] }));
    expect(s.readsBy(s.asker.id)).toBe(3);
  });
});

describe("a tool that throws", () => {
  it("the third section read throws: refused internal with the fixed sentence, three reads counted, one warn line without the message", async () => {
    const s = await scene();
    const { mcp } = s.as(s.asker);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Own", FOUR_SECTIONS);
    let runs = 0;
    const editing = new Proxy(testEditingRuntime, {
      get(t, k) {
        if (k === "runDoc") return (...a: Parameters<typeof t.runDoc>) => (++runs === 3 ? Promise.reject(new Error("MARKER-7f3a section text")) : t.runDoc(...a));
        const v = Reflect.get(t, k, t) as unknown;
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const warn = vi.fn();
    const exec = createChatToolExecutor({ ctx: { ...mcp, editing, log: { warn } as unknown as typeof mcp.log }, limits: LIMITS, hasExtractor: false, conversationId: randomUUID(), scope: null, itemIds: new Set() });
    const out = await exec.run("read_note_section", { note_id: n.id, section_ids: SECTION_IDS }, BUDGET, new AbortController().signal);
    expect(out).toEqual({ kind: "refused", content: refusalContent("internal", INTERNAL_MESSAGE), display: failed("internal"), calls: 3 });
    expect(s.readsBy(s.asker.id)).toBe(3);
    expect(warn.mock.calls).toEqual([[{ tool: "read_note_section", code: null, constraint: null, name: "Error" }, "AI chat tool threw"]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("MARKER-7f3a");
  });
});

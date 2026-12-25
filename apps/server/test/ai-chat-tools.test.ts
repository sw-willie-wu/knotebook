import { describe, expect, it, onTestFinished, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ChatToolDisplay } from "@knotebook/shared";
import { createChatToolExecutor } from "../src/ai/chat/executor.js";
import type { ChatToolOutcome } from "../src/ai/chat/loop.js";
import { refusalContent, SECTION_ID_INVALID_MESSAGE, unknownToolMessage } from "../src/ai/chat/strings.js";
import { CHAT_TOOL_NAMES, sectionsResult, type ChatToolLimits } from "../src/ai/chat/tools.js";
import { noopCollabHooks } from "../src/collab/hooks.js";
import { publicUrlIssuer } from "../src/config.js";
import type { Db } from "../src/db/index.js";
import { groupMembers, noteReferences, notes, noteShares } from "../src/db/schema.js";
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
import { PDF, seedExtraction } from "./extraction-helpers.js";
import { seedGroup, seedShare, seedUser, type SeededUser } from "./group-helpers.js";
import { buildCollabTestApp, freshLimiters, testConfig, testEditingRuntime } from "./helpers.js";
import { startFakeExtractor } from "./helpers/fake-extractor.js";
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

async function scene(opts: { contentReadLimit?: number; extractor?: boolean } = {}) {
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
  const as = (u: SeededUser) => {
    const mcp = buildMcpToolCtx(ctx.app, deps, publicUrlIssuer(config.publicUrl), { log: ctx.app.log, userId: u.id, userHandle: u.handle, tokenId: null, authKind: "session", tokenScope: null });
    const exec = createChatToolExecutor({ ctx: mcp, limits: LIMITS, hasExtractor: opts.extractor === true });
    const run = (name: string, args: unknown, signal: AbortSignal = new AbortController().signal) => exec.run(name, args, BUDGET, signal);
    return { mcp, exec, run };
  };
  const readsBy = (userId: string) => consume.mock.calls.filter(c => c[0] === userId).length;
  const owner = await seedUser(ctx.db);
  const asker = await seedUser(ctx.db);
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

    expect(body(await run("list_note_references", { note_id: n.id }))).toEqual(structured(await listNoteReferencesTool({ note_id: n.id }, mcp)));
  });

  it("read_note_attachment, and a file not extracted yet shows as an unreadable attachment", async () => {
    const s = await scene({ extractor: true });
    const { run, mcp, exec } = s.as(s.asker);
    expect(exec.has("read_note_attachment")).toBe(true);
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "With a file", FOUR_SECTIONS);
    const done = await seedUpload(s.ctx.db, s.ctx.uploadsDir, n.id, s.asker.id, Buffer.from("%PDF-1.4\n"), { mime: PDF, fileName: "report.pdf" });
    await seedExtraction(s.ctx.db, done, { status: "done", segments: [{ number: 1, source: "text_layer", text: "alpha" }] });
    const out = await run("read_note_attachment", { note_id: n.id, upload_id: done });
    expect(JSON.parse(ok(out).content)).toEqual(structured(await readNoteAttachment({ note_id: n.id, upload_id: done }, mcp)));
    expect(ok(out).display).toEqual({ kind: "attachment", noteId: n.id, title: "With a file", fileName: "report.pdf", readable: true });
    expect(ok(out).sourceNoteId).toBe(n.id);

    const pending = await seedUpload(s.ctx.db, s.ctx.uploadsDir, n.id, s.asker.id, Buffer.from("%PDF-1.4\n"), { mime: PDF, fileName: "later.pdf" });
    await seedExtraction(s.ctx.db, pending, { status: "pending" });
    expect(await run("read_note_attachment", { note_id: n.id, upload_id: `/api/uploads/${pending}` })).toEqual({
      kind: "refused",
      content: refusalContent("not_extracted", "The text of this file has not been extracted yet."),
      display: { kind: "attachment", noteId: n.id, title: "With a file", fileName: "later.pdf", readable: false, reason: "pending" },
    });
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
      expect(expected).toBe(r.replaceAll(recordedNote, n.id).replaceAll("ead5...", id));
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
    const exec = createChatToolExecutor({ ctx: { ...mcp, editing, log: { warn } as unknown as typeof mcp.log }, limits: LIMITS, hasExtractor: false });
    const out = await exec.run("read_note_section", { note_id: n.id, section_ids: SECTION_IDS }, BUDGET, new AbortController().signal);
    expect(out).toEqual({ kind: "refused", content: refusalContent("internal", INTERNAL_MESSAGE), display: failed("internal"), calls: 3 });
    expect(s.readsBy(s.asker.id)).toBe(3);
    expect(warn.mock.calls).toEqual([[{ tool: "read_note_section", code: null, constraint: null, name: "Error" }, "AI chat tool threw"]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("MARKER-7f3a");
  });
});

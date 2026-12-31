import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { FRAME_HTML_MAX_BYTES } from "@knotebook/shared";
import { noteAiEdits, noteStates, noteVersions, notes } from "../src/db/schema.js";
import { loadNoteDoc } from "../src/notes/editing/read.js";
import { EditorSession } from "../src/notes/editing/session.js";
import { NoteWriteService } from "../src/notes/editing/write-service.js";
import { FRAME_TOO_LARGE_MESSAGE } from "../src/http/parse-errors.js";
import { bulkPut, callTool, downloadNote, editBody, issueBulkDirect, seedBlocks } from "./bulk-transfer-helpers.js";
import { bearer, docText, seedTokenForUser, waitFor } from "./editing-helpers.js";
import { seedNote, seedUser } from "./group-helpers.js";
import { buildCollabTestApp, testEditingRuntime, type CollabTestCtx } from "./helpers.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's generic triple
type AnyBlock = any;
const PASSWORD = "correct-horse-battery";
const frame = (html: string, height?: number) => ({ type: "frame", props: height === undefined ? { html } : { html, height } });
const SOURCE = '<div style="color:red">hello</div>\n<svg width="40" height="40"><circle cx="20" cy="20" r="18"/></svg>';
const fence = (source: string) => "```frame\n" + source + "\n```\n";
const OVER = "x".repeat(FRAME_HTML_MAX_BYTES + 1);

async function scene() {
  const ctx = await buildCollabTestApp();
  const u = await seedUser(ctx.db);
  const pat = await seedTokenForUser(ctx.db, u.id, "notes:read notes:write");
  return { ctx, u, pat, token: pat.token };
}
async function blocksOf(ctx: CollabTestCtx, noteId: string): Promise<AnyBlock[]> {
  const { doc } = await loadNoteDoc({ db: ctx.db, collab: ctx.collab }, noteId);
  const es = await EditorSession.open(testEditingRuntime, doc);
  try {
    return es.editor.document;
  } finally {
    es.close();
  }
}
const framesOf = async (ctx: CollabTestCtx, noteId: string): Promise<Array<[string, number]>> =>
  (await blocksOf(ctx, noteId)).filter(b => b.type === "frame").map(b => [b.props.html, b.props.height]);
const stateB64 = async (ctx: CollabTestCtx, noteId: string) => {
  const [r] = await ctx.db.select({ y: noteStates.ydoc }).from(noteStates).where(eq(noteStates.noteId, noteId));
  return r ? Buffer.from(r.y).toString("base64") : null;
};
const countNotes = async (ctx: CollabTestCtx) => (await ctx.db.select({ id: notes.id }).from(notes)).length;
const editCount = async (ctx: CollabTestCtx, noteId: string) => (await ctx.db.select().from(noteAiEdits).where(eq(noteAiEdits.noteId, noteId))).length;

describe("frame fences over MCP and REST", () => {
  it("MCP create_note with a frame fence, then read_note_section returns it byte-identical", async () => {
    const s = await scene();
    const created = await callTool(s.ctx.app, s.token, "create_note", { title: "T", content: `intro\n\n${fence(SOURCE)}` });
    expect(created.isError, JSON.stringify(created)).toBeUndefined();
    const noteId = (created.structuredContent as { note: { id: string } }).note.id;
    const read = await callTool(s.ctx.app, s.token, "read_note_section", { note_id: noteId, section_id: "_top" });
    expect((read.structuredContent as { section: { markdown: string } }).section.markdown).toBe(`intro\n\n${fence(SOURCE)}`);
    expect(await framesOf(s.ctx, noteId)).toEqual([[SOURCE, 320]]);
  });

  it("MCP edit_note over the cap returns the frame_too_large text and writes nothing", async () => {
    const s = await scene();
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    await seedBlocks(s.ctx.db, note.id, [{ type: "paragraph", content: "plain" }]);
    const beforeState = await stateB64(s.ctx, note.id);
    const [beforeRow] = await s.ctx.db.select({ v: notes.updatedAt }).from(notes).where(eq(notes.id, note.id));
    const beforeVersions = (await s.ctx.db.select().from(noteVersions).where(eq(noteVersions.noteId, note.id))).length;
    const beforeEdits = await editCount(s.ctx, note.id);

    for (const markdown of [fence(OVER), `before\n\n${fence(OVER)}`, `<div data-content-type="frame" data-html="${OVER}"></div>`]) {
      const r = await callTool(s.ctx.app, s.token, "edit_note", { note_id: note.id, op: "append", markdown });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "unsupported_block", message: FRAME_TOO_LARGE_MESSAGE });
      expect(r.structuredContent.message).toBe("An HTML frame (a ```frame fence) in that markdown is over the 131,072-byte limit for one frame, so nothing was written.");
    }
    const notesBefore = await countNotes(s.ctx);
    const created = await callTool(s.ctx.app, s.token, "create_note", { title: "B", content: fence(OVER) });
    expect(created.isError).toBe(true);
    expect(await countNotes(s.ctx)).toBe(notesBefore);
    expect(created.structuredContent).toMatchObject({ code: "unsupported_block", message: FRAME_TOO_LARGE_MESSAGE });

    expect(await stateB64(s.ctx, note.id)).toBe(beforeState);
    expect((await s.ctx.db.select({ v: notes.updatedAt }).from(notes).where(eq(notes.id, note.id)))[0]).toEqual(beforeRow);
    expect((await s.ctx.db.select().from(noteVersions).where(eq(noteVersions.noteId, note.id))).length).toBe(beforeVersions);
    expect(await editCount(s.ctx, note.id)).toBe(beforeEdits);
  });

  it("POST /api/notes/:id/edits over the cap is 400 unsupported_block", async () => {
    const s = await scene();
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    await seedBlocks(s.ctx.db, note.id, [{ type: "paragraph", content: "plain" }]);
    const beforeState = await stateB64(s.ctx, note.id);
    const r = await s.ctx.app.inject({ method: "POST", url: `/api/notes/${note.id}/edits`, headers: bearer(s.token), payload: { op: "append", markdown: fence(OVER) } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatchObject({ code: "unsupported_block", message: FRAME_TOO_LARGE_MESSAGE });
    expect(await stateB64(s.ctx, note.id)).toBe(beforeState);

    const notesBefore = await countNotes(s.ctx);
    const created = await s.ctx.app.inject({ method: "POST", url: "/api/notes", headers: bearer(s.token), payload: { title: "N", content: fence(OVER) } });
    expect(created.statusCode).toBe(400);
    expect(await countNotes(s.ctx)).toBe(notesBefore);
    expect(created.json().error).toMatchObject({ code: "unsupported_block", message: FRAME_TOO_LARGE_MESSAGE });
  });

  it("edit_note replace_section keeps a frame's height, whether its source changed or not", async () => {
    const s = await scene();
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    await seedBlocks(s.ctx.db, note.id, [frame(SOURCE, 500), { type: "paragraph", content: "after" }]);
    const top = async () => (await callTool(s.ctx.app, s.token, "read_note_section", { note_id: note.id, section_id: "_top" })).structuredContent as { section: { markdown: string; fingerprint: string } };

    const t1 = await top();
    expect(t1.section.markdown).toContain(fence(SOURCE));
    const same = await callTool(s.ctx.app, s.token, "edit_note", { note_id: note.id, op: "replace_section", section_id: "_top", markdown: t1.section.markdown.replace("after", "after, edited"), if_match: t1.section.fingerprint });
    expect(same.isError, JSON.stringify(same)).toBeUndefined();
    expect(await framesOf(s.ctx, note.id)).toEqual([[SOURCE, 500]]);

    const t2 = await top();
    const changed = await callTool(s.ctx.app, s.token, "edit_note", { note_id: note.id, op: "replace_section", section_id: "_top", markdown: t2.section.markdown.replace("hello", "hello again"), if_match: t2.section.fingerprint });
    expect(changed.isError, JSON.stringify(changed)).toBeUndefined();
    expect(await framesOf(s.ctx, note.id)).toEqual([[SOURCE.replace("hello", "hello again"), 500]]);
  });
});

describe("height comments", () => {
  const at = (height: number, body: string) => `<!-- height: ${height} -->\n<p>${body}</p>`;

  it("create_note and edit_note give a frame the height its source asks for, and read it back with the comment", async () => {
    const s = await scene();
    const created = await callTool(s.ctx.app, s.token, "create_note", { title: "T", content: `intro\n\n${fence(at(500, "one"))}` });
    expect(created.isError, JSON.stringify(created)).toBeUndefined();
    const noteId = (created.structuredContent as { note: { id: string } }).note.id;
    const appended = await callTool(s.ctx.app, s.token, "edit_note", { note_id: noteId, op: "append", markdown: `${fence(at(9000, "two"))}\n${fence("<!-- height: tall --><p>three</p>")}` });
    expect(appended.isError, JSON.stringify(appended)).toBeUndefined();
    expect(await framesOf(s.ctx, noteId)).toEqual([[at(500, "one"), 500], [at(9000, "two"), 2000], ["<!-- height: tall --><p>three</p>", 320]]);
    const read = await callTool(s.ctx.app, s.token, "read_note_section", { note_id: noteId, section_id: "_top" });
    expect((read.structuredContent as { section: { markdown: string } }).section.markdown).toContain(fence(at(500, "one")));
  });

  it("edit_note keeps a dragged height until the number changes", async () => {
    const s = await scene();
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    await seedBlocks(s.ctx.db, note.id, [frame(at(500, "one"), 700), { type: "paragraph", content: "after" }]);
    const rewrite = async (from: string, to: string) => {
      const top = (await callTool(s.ctx.app, s.token, "read_note_section", { note_id: note.id, section_id: "_top" })).structuredContent as { section: { markdown: string; fingerprint: string } };
      expect(top.section.markdown).toContain(from);
      const r = await callTool(s.ctx.app, s.token, "edit_note", { note_id: note.id, op: "replace_section", section_id: "_top", markdown: top.section.markdown.replace(from, to), if_match: top.section.fingerprint });
      expect(r.isError, JSON.stringify(r)).toBeUndefined();
      return framesOf(s.ctx, note.id);
    };
    expect(await rewrite("after", "after, edited")).toEqual([[at(500, "one"), 700]]);
    expect(await rewrite("one", "two")).toEqual([[at(500, "two"), 700]]);
    expect(await rewrite("height: 500", "height: 600")).toEqual([[at(600, "two"), 600]]);
  });

  it("edit_note keeps a dragged height without a comment, and gives an inserted or added frame none of it", async () => {
    const s = await scene();
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    await seedBlocks(s.ctx.db, note.id, [frame("<p>one</p>", 700), { type: "paragraph", content: "after" }]);
    const edit = async (op: "replace_section" | "insert_after", change: (md: string) => string) => {
      const top = (await callTool(s.ctx.app, s.token, "read_note_section", { note_id: note.id, section_id: "_top" })).structuredContent as { section: { markdown: string; fingerprint: string } };
      const r = await callTool(s.ctx.app, s.token, "edit_note", { note_id: note.id, op, section_id: "_top", markdown: change(top.section.markdown), if_match: top.section.fingerprint });
      expect(r.isError, JSON.stringify(r)).toBeUndefined();
      return framesOf(s.ctx, note.id);
    };
    expect(await edit("replace_section", md => md.replace("one", "two"))).toEqual([["<p>two</p>", 700]]);
    expect(await edit("insert_after", () => fence("<p>three</p>"))).toEqual([["<p>two</p>", 700], ["<p>three</p>", 320]]);
    expect(await edit("replace_section", md => `${fence("<p>zero</p>")}\n\n${md}`)).toEqual([["<p>zero</p>", 320], ["<p>two</p>", 700], ["<p>three</p>", 320]]);
  });

  it("a file write-back follows the same rules, and a new file takes the height", async () => {
    const s = await scene();
    const bulk = await issueBulkDirect(s.ctx.db, s.pat.tokenId, { access: "write" });
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    await seedBlocks(s.ctx.db, note.id, [frame(at(500, "one"), 700), { type: "paragraph", content: "keep" }]);
    const put = async (from: string, to: string) => {
      const d = await downloadNote(s.ctx.app, bulk.token, note.id);
      const r = await bulkPut(s.ctx.app, bulk.token, editBody(d.text, b => b.replace(from, to)));
      expect(r.statusCode, r.body).toBe(200);
      return framesOf(s.ctx, note.id);
    };
    expect(await put("one", "two")).toEqual([[at(500, "two"), 700]]);
    expect(await put("height: 500", "height: 600")).toEqual([[at(600, "two"), 600]]);

    const created = await bulkPut(s.ctx.app, bulk.token, `---\nknotebook: 1\ntitle: "Brand new"\n---\n${fence(at(450, "new"))}`);
    expect(created.statusCode, created.body).toBeLessThan(300);
    const [row] = await s.ctx.db.select({ id: notes.id }).from(notes).where(eq(notes.title, "Brand new"));
    expect(await framesOf(s.ctx, row!.id)).toEqual([[at(450, "new"), 450]]);
  });
});

describe("frame heights through a file write-back", () => {
  it("transfer write-back with a frame keeps it and its height when unchanged", async () => {
    const s = await scene();
    const bulk = await issueBulkDirect(s.ctx.db, s.pat.tokenId, { access: "write" });
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    // Editing the list item rewrites its whole top-level block, nested frame included, so the frame is inserted anew (the file lists it after the item).
    await seedBlocks(s.ctx.db, note.id, [
      { type: "paragraph", content: "keep" },
      { type: "bulletListItem", content: "item", children: [frame(SOURCE, 500)] },
    ]);
    const d = await downloadNote(s.ctx.app, bulk.token, note.id);
    expect(d.body).toContain(fence(SOURCE));

    const r = await bulkPut(s.ctx.app, bulk.token, editBody(d.text, b => b.replace("item", "item edited")));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ result: "applied" });
    const blocks = await blocksOf(s.ctx, note.id);
    expect(blocks[1].content[0].text).toBe("item edited");
    expect(blocks.filter((b: AnyBlock) => b.type === "frame").map((b: AnyBlock) => [b.props.html, b.props.height])).toEqual([[SOURCE, 500]]);
  });

  it("transfer write-back takes a height only from the blocks it rewrites", async () => {
    const s = await scene();
    const bulk = await issueBulkDirect(s.ctx.db, s.pat.tokenId, { access: "write" });
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    await seedBlocks(s.ctx.db, note.id, [
      frame("<p>w</p>", 500),
      { type: "paragraph", content: "keep" },
      { type: "heading", content: "Second" },
      { type: "bulletListItem", content: "item", children: [frame("<p>w</p>", 700)] },
    ]);
    const d = await downloadNote(s.ctx.app, bulk.token, note.id);
    const r = await bulkPut(s.ctx.app, bulk.token, editBody(d.text, b => b.replace("item", "item edited")));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ result: "applied" });
    const blocks = await blocksOf(s.ctx, note.id);
    expect(blocks.filter((b: AnyBlock) => b.type === "frame").map((b: AnyBlock) => [b.props.html, b.props.height])).toEqual([["<p>w</p>", 500], ["<p>w</p>", 700]]);
  });

  it("transfer new file with an over-cap frame is rejected and no note is created", async () => {
    const s = await scene();
    const bulk = await issueBulkDirect(s.ctx.db, s.pat.tokenId, { access: "write" });
    const notesBefore = await countNotes(s.ctx);
    const r = await bulkPut(s.ctx.app, bulk.token, `---\nknotebook: 1\ntitle: "Brand new"\n---\n${fence(OVER)}`);
    expect(r.statusCode, r.body).toBe(400);
    expect(r.json().error).toMatchObject({ code: "unsupported_block", message: FRAME_TOO_LARGE_MESSAGE });
    expect(await countNotes(s.ctx)).toBe(notesBefore);
  });

  it("transfer write-back over the cap is 400 and writes nothing", async () => {
    const s = await scene();
    const bulk = await issueBulkDirect(s.ctx.db, s.pat.tokenId, { access: "write" });
    const note = await seedNote(s.ctx.db, { ownerId: s.u.id }, { title: "T" });
    await seedBlocks(s.ctx.db, note.id, [{ type: "paragraph", content: "first" }]);
    const d = await downloadNote(s.ctx.app, bulk.token, note.id);
    const before = await stateB64(s.ctx, note.id);
    const r = await bulkPut(s.ctx.app, bulk.token, editBody(d.text, b => `${b.trimEnd()}\n\n${fence(OVER)}`));
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatchObject({ code: "unsupported_block", message: FRAME_TOO_LARGE_MESSAGE });
    expect(await stateB64(s.ctx, note.id)).toBe(before);
  });
});

describe("frame heights across a version restore", () => {
  it.each([
    ["without a comment", SOURCE],
    ["with a height comment", `<!-- height: 500 -->${SOURCE}`],
  ])("version restore brings back the version's height, not the current one (%s)", async (_label, source) => {
    const ctx = await buildCollabTestApp();
    const u = await ctx.createUser({ email: "a@example.com", password: PASSWORD });
    const note = await ctx.createNote(u.id);
    const session = await ctx.loginAs("a@example.com", PASSWORD);
    const writes = new NoteWriteService({ db: ctx.db, collab: ctx.collab, editing: testEditingRuntime, versions: ctx.collab.versions });
    const client = await session.connect(note.id);
    const live = () => ctx.collab.hocuspocus.documents.get(note.id)!;
    const edit = async (fn: (ed: EditorSession["editor"]) => void, sentinel: string) => {
      const es = await EditorSession.open(testEditingRuntime, client.doc);
      try {
        fn(es.editor);
      } finally {
        es.close();
      }
      await waitFor(`server received (${sentinel})`, 5_000, () => docText(live()).includes(sentinel));
    };
    const heightNow = () => framesOf(ctx, note.id);

    await edit(ed => ed.replaceBlocks(ed.document, [frame(source, 500) as never]), "hello");
    const v1 = await writes.saveVersion(ctx.app.log, { noteId: note.id, userId: u.id, name: "one" });
    await edit(ed => ed.updateBlock(ed.document[0]!, { type: "frame", props: { height: 900 } } as never), "hello");
    for (let i = 0; i < 100 && (await heightNow())[0]?.[1] !== 900; i++) await new Promise(r => setTimeout(r, 50));
    expect(await heightNow()).toEqual([[source, 900]]);
    const v2 = await writes.saveVersion(ctx.app.log, { noteId: note.id, userId: u.id, name: "two" });
    if (!v1.ok || !v2.ok) throw new Error("save failed");

    const out = await writes.applyVersion(ctx.app.log, { noteId: note.id, seq: v1.row.seq, versionId: v1.row.id, userId: u.id, discardUnsaved: false });
    expect(out).toMatchObject({ ok: true });
    expect(await heightNow()).toEqual([[source, 500]]);
    client.disconnect();
  });
});

/** #779: changes to a note given as places among its blocks, written by the server for the person. */
import { describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import * as Y from "yjs";
import { YDOC_FRAGMENT, topLevelBlocks } from "@knotebook/shared";
import { CHAT_AGENT_LABEL } from "../src/ai/chat/notes/content.js";
import type { AnyPartialBlock, EditTarget, PlannedEdit } from "../src/ai/edits/types.js";
import { noteAiEdits } from "../src/db/schema.js";
import { topLevelFingerprints } from "../src/notes/editing/fingerprint.js";
import { loadNoteDoc } from "../src/notes/editing/read.js";
import { EditorSession } from "../src/notes/editing/session.js";
import { NoteWriteService } from "../src/notes/editing/write-service.js";
import { waitFor } from "./editing-helpers.js";
import { buildCollabTestApp, testEditingRuntime } from "./helpers.js";

const PASSWORD = "correct-horse-battery";
const H = (id: string, content: string): AnyPartialBlock => ({ id, type: "heading", props: { level: 1 }, content });
const P = (id: string, content: string): AnyPartialBlock => ({ id, type: "paragraph", content });
const text = (content: string): AnyPartialBlock => ({ type: "paragraph", content });
const NOTE = [H("hA", "Alpha"), P("p1", "one"), P("p2", "two"), P("p3", "three"), P("p4", "four"), H("hB", "Beta"), P("p5", "five")];

async function setup(blocks: AnyPartialBlock[] | null, opts: { noteMaxBytes?: () => number } = {}) {
  let merges = 0;
  let onFirstMerge: (() => Promise<void>) | null = null;
  const ctx = await buildCollabTestApp();
  const u = await ctx.createUser({ email: "alice@example.com", password: PASSWORD });
  const note = await ctx.createNote(u.id);
  const writes = new NoteWriteService({
    db: ctx.db, collab: ctx.collab, editing: testEditingRuntime, versions: ctx.collab.versions, ...opts,
    testHooks: {
      beforeMerge: async () => {
        merges++;
        const run = onFirstMerge;
        onFirstMerge = null;
        await run?.();
      },
    },
  });
  const client = await (await ctx.loginAs("alice@example.com", PASSWORD)).connect(note.id);
  const live = () => ctx.collab.hocuspocus.documents.get(note.id)!;
  const bytes = (doc: Y.Doc) => Buffer.from(Y.encodeStateVector(doc)).toString("hex") + Buffer.from(Y.encodeSnapshot(Y.snapshot(doc))).toString("hex");
  /** Someone typing in a browser; returns once the server has it. */
  const human = async (fn: (ed: EditorSession["editor"]) => void) => {
    const s = await EditorSession.open(testEditingRuntime, client.doc);
    try {
      fn(s.editor);
    } finally {
      s.close();
    }
    await waitFor("the server has the browser's change", 5_000, () => bytes(live()) === bytes(client.doc));
  };
  if (blocks !== null) await human(ed => void ed.replaceBlocks(ed.document, blocks as never));
  const doc = async () => (await loadNoteDoc({ db: ctx.db, collab: ctx.collab }, note.id)).doc;
  const top = async () => topLevelFingerprints((await doc()).getXmlFragment(YDOC_FRAGMENT));
  const texts = async () => topLevelBlocks((await doc()).getXmlFragment(YDOC_FRAGMENT)).map(c => c.toString().replace(/<[^>]*>/g, ""));
  const state = async () => Buffer.from(Y.encodeStateAsUpdate(await doc())).toString("hex");
  const over = async (kind: "rewrite" | "delete", ids: string[], write: AnyPartialBlock[] = []): Promise<PlannedEdit> => {
    const now = await top();
    return { target: { kind, ids, fps: ids.map(id => now.fps[now.ids.indexOf(id)]!) }, blocks: write, leftOut: 0 };
  };
  const apply = (edit: PlannedEdit) => writes.applyPlannedEdit(ctx.app.log, { noteId: note.id, userId: u.id, agentLabel: CHAT_AGENT_LABEL, edit });
  const applied = async (edit: PlannedEdit): Promise<string> => {
    const out = await apply(edit);
    if (!out.ok) throw new Error(`not written: ${JSON.stringify(out)}`);
    return out.result.editId;
  };
  const revert = async (editId: string) => {
    const out = await writes.revert(ctx.app.log, { noteId: note.id, editId, userId: u.id, userHandle: "alice", tokenId: null });
    if (!out.ok) throw new Error(`not reverted: ${JSON.stringify(out)}`);
  };
  const rows = () => ctx.db.select().from(noteAiEdits).where(eq(noteAiEdits.noteId, note.id)).orderBy(asc(noteAiEdits.createdAt));
  /** The place no longer matches: nothing is written and nothing is recorded. */
  const expectChanged = async (edit: PlannedEdit) => {
    const [before, count] = [await state(), (await rows()).length];
    expect(await apply(edit)).toEqual({ ok: false, kind: "apply", code: "target_changed" });
    expect(await state()).toBe(before);
    expect(await rows()).toHaveLength(count);
  };
  return { ctx, u, note, client, human, top, texts, state, over, apply, applied, revert, rows, expectChanged, merges: () => merges, duringFirstMerge: (fn: () => Promise<void>) => { onFirstMerge = fn; merges = 0; } };
}
const insert = (prevId: string | null, nextId: string | null, ...blocks: AnyPartialBlock[]): PlannedEdit => ({ target: { kind: "insert", prevId, nextId } satisfies EditTarget, blocks, leftOut: 0 });

describe("applyPlannedEdit", () => {
  it("three places of one section, applied in every order and reverted from the last: each is written, with one record each", async () => {
    const s = await setup(NOTE);
    const before = await s.top();
    const places = [await s.over("rewrite", ["p1"], [text("ONE")]), insert("p2", "p3", text("between")), await s.over("delete", ["p4"])];
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      const count = (await s.rows()).length;
      const ids: string[] = [];
      for (const i of order) ids.push(await s.applied(places[i]!));
      expect(await s.texts(), order.join()).toEqual(["Alpha", "ONE", "two", "between", "three", "Beta", "five"]);
      const added = (await s.rows()).slice(count);
      expect(added.map(r => r.id)).toEqual(ids);
      expect(added.map(r => r.op)).toEqual(order.map(i => ["replace_section", "insert_after", "delete_section"][i]));
      for (const r of added) expect(r).toMatchObject({ userId: s.u.id, tokenId: null, agentLabel: "AI-chat", sectionId: null });
      for (const id of ids.reverse()) await s.revert(id);
      expect(await s.top(), order.join()).toEqual(before);
    }
  });

  it("two neighbouring blocks, one place each: both orders of applying, both orders of reverting", async () => {
    const s = await setup(NOTE);
    const before = await s.top();
    const places = [await s.over("rewrite", ["p1"], [text("ONE")]), await s.over("rewrite", ["p2"], [text("TWO")])];
    for (const order of [[0, 1], [1, 0]]) {
      for (const lastFirst of [true, false]) {
        const ids: string[] = [];
        for (const i of order) ids.push(await s.applied(places[i]!));
        expect((await s.texts()).slice(0, 4)).toEqual(["Alpha", "ONE", "TWO", "three"]);
        for (const id of lastFirst ? ids.reverse() : ids) await s.revert(id);
        expect(await s.top()).toEqual(before);
      }
    }
  });

  it("a block of the place was changed, or one was put between its blocks: target_changed", async () => {
    const s = await setup(NOTE);
    const edit = await s.over("rewrite", ["p1", "p2"], [text("both")]);
    const between = insert("p1", "p2", text("new"));
    await s.human(ed => void ed.insertBlocks([P("x", "mine")], "p1", "after"));
    await s.expectChanged(edit);
    await s.expectChanged(between);
    await s.human(ed => void ed.removeBlocks(["x"]));
    await s.human(ed => void ed.updateBlock("p2", { content: "two, changed" }));
    await s.expectChanged(edit);
    await s.applied(between);
    expect((await s.texts()).slice(0, 4)).toEqual(["Alpha", "one", "new", "two, changed"]);
  });

  it("inserts at the start and at the end", async () => {
    const s = await setup(NOTE);
    const before = await s.top();
    const first = await s.applied(insert(null, "hA", text("first")));
    const last = await s.applied(insert("p5", null, text("last")));
    expect(await s.texts()).toEqual(["first", "Alpha", "one", "two", "three", "four", "Beta", "five", "last"]);
    await s.revert(last);
    await s.revert(first);
    expect(await s.top()).toEqual(before);
  });

  it("inserts into a note that was never opened, and into one with a single empty paragraph", async () => {
    const never = await setup(null);
    const id = await never.applied(insert(null, null, H("new", "Title"), text("body")));
    expect(await never.texts()).toEqual(["Title", "body"]);
    await never.expectChanged(insert(null, null, text("again")));
    await never.revert(id);
    expect(await never.texts()).toEqual([""]);

    const blank = await setup([P("blank", "")]);
    const before = await blank.top();
    const edit = await blank.applied(insert(null, null, H("new", "Title"), text("body")));
    expect(await blank.texts()).toEqual(["Title", "body"]);
    await blank.revert(edit);
    expect(await blank.top()).toEqual(before);
  });

  it("deletes every block, at once and one by one", async () => {
    const s = await setup([P("p1", "one"), P("p2", "two")]);
    const before = await s.top();
    const all = await s.applied(await s.over("delete", ["p1", "p2"]));
    expect(await s.texts()).toEqual([""]);
    await s.revert(all);
    expect(await s.top()).toEqual(before);

    const [one, two] = [await s.over("delete", ["p1"]), await s.over("delete", ["p2"])];
    const ids = [await s.applied(one), await s.applied(two)];
    expect(await s.texts()).toEqual([""]);
    for (const id of ids.reverse()) await s.revert(id);
    expect(await s.top()).toEqual(before);
  });

  it("a rewrite with nothing to write is a delete, so it can be reverted", async () => {
    const s = await setup(NOTE);
    const before = await s.top();
    for (const ids of [["p1"], before.ids]) {
      const id = await s.applied(await s.over("rewrite", ids, []));
      expect((await s.rows()).at(-1)).toMatchObject({ op: "delete_section" });
      await s.revert(id);
      expect(await s.top()).toEqual(before);
    }
  });

  it("columns as the place: rewritten, inserted after, deleted", async () => {
    const columns = (id: string, left: string): AnyPartialBlock => ({
      id, type: "columnList", children: [
        { type: "column", props: { width: 1 }, children: [{ type: "paragraph", content: left }] },
        { type: "column", props: { width: 1 }, children: [{ type: "paragraph", content: "right" }] },
      ],
    } as AnyPartialBlock);
    const s = await setup([P("p1", "one"), columns("row", "left"), P("p2", "two")]);
    const before = await s.top();
    expect(before.ids).toEqual(["p1", "row", "p2"]);
    for (const [edit, want] of [
      [await s.over("rewrite", ["row"], [columns("row2", "LEFT")]), ["one", "LEFTright", "two"]],
      [insert("row", "p2", text("new")), ["one", "leftright", "new", "two"]],
      [await s.over("delete", ["row"]), ["one", "two"]],
    ] as Array<[PlannedEdit, string[]]>) {
      const id = await s.applied(edit);
      expect(await s.texts()).toEqual(want);
      await s.revert(id);
      expect(await s.top()).toEqual(before);
    }
  });

  it("someone changes the place while it is being written: not written; a change elsewhere in the section is kept, without starting over", async () => {
    const s = await setup(NOTE);
    const rewrite = await s.over("rewrite", ["p1"], [text("ONE")]);
    s.duringFirstMerge(() => s.human(ed => void ed.updateBlock("p1", { content: "one, mine" })));
    expect(await s.apply(rewrite)).toEqual({ ok: false, kind: "apply", code: "target_changed" });
    expect((await s.texts()).slice(0, 3)).toEqual(["Alpha", "one, mine", "two"]);

    // The insert needs the block it goes after, though it doesn't change it.
    s.duringFirstMerge(() => s.human(ed => void ed.removeBlocks(["p1"])));
    expect(await s.apply(insert("p1", "p2", text("new")))).toEqual({ ok: false, kind: "apply", code: "target_changed" });
    expect((await s.texts()).slice(0, 2)).toEqual(["Alpha", "two"]);
    expect(await s.rows()).toHaveLength(0);

    const other = await s.over("rewrite", ["p2"], [text("TWO")]);
    s.duringFirstMerge(() => s.human(ed => void ed.updateBlock("p4", { content: "four, mine" })));
    await s.applied(other);
    expect(s.merges()).toBe(1);
    expect(await s.texts()).toEqual(["Alpha", "TWO", "three", "four, mine", "Beta", "five"]);
  });

  it("typing into an empty note while the insert is being written: not written", async () => {
    const s = await setup([P("blank", "")]);
    s.duringFirstMerge(() => s.human(ed => void ed.updateBlock("blank", { content: "mine" })));
    expect(await s.apply(insert(null, null, text("new")))).toEqual({ ok: false, kind: "apply", code: "target_changed" });
    expect(await s.texts()).toEqual(["mine"]);
  });

  it("the same insert sent twice at once is written once", async () => {
    const s = await setup(NOTE);
    const edit = insert("p1", "p2", text("new"));
    const out = await Promise.all([s.apply(edit), s.apply(edit)]);
    expect(out.map(o => (o.ok ? "ok" : o.kind === "apply" ? o.code : o.kind))).toEqual(["ok", "target_changed"]);
    expect((await s.texts()).filter(t => t === "new")).toHaveLength(1);
    expect(await s.rows()).toHaveLength(1);
  });

  it("over the size limit: too_large, nothing written", async () => {
    let limit = Number.MAX_SAFE_INTEGER;
    const s = await setup(NOTE, { noteMaxBytes: () => limit });
    const before = await s.state();
    limit = before.length / 2 + 1_000;
    expect(await s.apply(insert("p1", "p2", text("x".repeat(5_000))))).toEqual({ ok: false, kind: "too_large", limitBytes: limit });
    expect(await s.state()).toBe(before);
    expect(await s.rows()).toHaveLength(0);
    await s.applied(insert("p1", "p2", text("short")));
  });
});

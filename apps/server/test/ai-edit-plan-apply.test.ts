/** #779: random changes to random notes, planned from Markdown, then written and reverted place by place on the live document. */
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import { DEFAULT_KNOWLEDGE_FIELD_VIEW, YDOC_FRAGMENT, topLevelBlocks } from "@knotebook/shared";
import { CHAT_AGENT_LABEL } from "../src/ai/chat/notes/content.js";
import type { PlannedEdit } from "../src/ai/edits/types.js";
import { noteAiEdits } from "../src/db/schema.js";
import type { NoteEditRequest } from "../src/notes/editing/edit-plan.js";
import { outlineOf, topLevelFingerprints } from "../src/notes/editing/fingerprint.js";
import { loadNoteDoc } from "../src/notes/editing/read.js";
import { EditorSession } from "../src/notes/editing/session.js";
import { NoteWriteService } from "../src/notes/editing/write-service.js";
import { exportNoteForTransfer } from "../src/transfer/export-note.js";
import { waitFor } from "./editing-helpers.js";
import { buildCollabTestApp, testEditingRuntime, type CollabTestCtx } from "./helpers.js";

const PASSWORD = "correct-horse-battery";
const SEEDS = [1, 2, 3, 4];
const ROUNDS = 8;
const fields = DEFAULT_KNOWLEDGE_FIELD_VIEW;

type Blk = Record<string, unknown>;
const P = (content: string): Blk => ({ type: "paragraph", content });
const H = (content: string, level = 1): Blk => ({ type: "heading", props: { level }, content });
const COLUMNS = (left: Blk[], right: Blk[]): Blk => ({ type: "columnList", children: [left, right].map(children => ({ type: "column", children })) });

function randomOf(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const shuffled = <T>(xs: readonly T[]): T[] => xs.map(x => [next(), x] as const).sort((a, b) => a[0] - b[0]).map(x => x[1]);
  return { int, pick, shuffled };
}
type Random = ReturnType<typeof randomOf>;

function randomNote(r: Random): Blk[] {
  let n = 0;
  const w = () => `w${++n}z`;
  const list = (type: string): Blk[] => Array.from({ length: 2 + r.int(2) }, () => ({ type, content: `${w()} ${w()}` }));
  const kinds: Array<() => Blk[]> = [
    () => [P(`${w()} ${w()}. ${w()}`)],
    () => [P(w()), P(`${w()} ${w()}`)],
    () => [P(`${w()} ${w()}\n${w()}\n${w()}`)],
    () => [{ type: "quote", content: `${w()}\n${w()} ${w()}` }],
    () => list("bulletListItem"),
    () => list("numberedListItem"),
    () => list("checkListItem"),
    () => [{ type: "bulletListItem", content: w(), children: [{ type: "bulletListItem", content: w(), children: [{ type: "numberedListItem", content: w() }] }] }],
    () => [{ type: "table", content: { type: "tableContent", rows: Array.from({ length: 3 }, () => ({ cells: [w(), w()] })) } }],
    () => [{ type: "codeBlock", props: { language: "js" }, content: `${w()} \\\n* ${w()}\n\n${w()}` }],
    () => [COLUMNS([P(w())], [P(w()), P(`${w()}\n${w()}`)])],
    () => [P("")],
    () => [H(w(), 2)],
  ];
  return [H("Top"), ...Array.from({ length: 5 + r.int(5) }, () => r.pick(kinds)()).flat(), P(w())];
}

function randomEdits(r: Random, lines: readonly string[], sectionId: string): NoteEditRequest[] {
  const replace = (find: string, markdown: string): NoteEditRequest => ({ sectionId, action: "replace_text", find, markdown });
  const edits = r.shuffled(lines.filter(l => /w\d+z/.test(l))).slice(0, 1 + r.int(4)).map((line, i) => {
    const word = r.pick(line.match(/w\d+z/g)!);
    const text = line.replace(/\\$/, "");
    return r.pick([
      () => replace(word, `new${i}`),
      () => replace(word, `new${i}`),
      () => replace(line, ""),
      () => replace(word, `${word}\n\nnew${i}`),
      () => replace(text, `* new${i}\n* more${i}`),
      () => replace(text, `## new${i}`),
      () => replace(text, `${text}\n\n\`\`\`js\nnew${i}\n\`\`\``),
      () => replace(text, `new${i}\\\nmore${i}`),
    ])();
  });
  return r.int(3) === 0 ? [...edits, { sectionId, action: "add", markdown: "added\n\n1. last" }] : edits;
}

const withoutIds = (xml: string) => xml.replace(/ id="[^"]*"/g, "");
const idsIn = (blocks: readonly unknown[]): string[] => (blocks as { id?: string; children?: unknown[] }[]).flatMap(b => [...(b.id === undefined ? [] : [b.id]), ...idsIn(b.children ?? [])]);
const inEditor = async <T>(doc: Y.Doc, fn: (ed: EditorSession["editor"]) => T): Promise<T> => {
  const s = await EditorSession.open(testEditingRuntime, doc);
  try {
    return fn(s.editor);
  } finally {
    s.close();
  }
};
const xmlOf = (doc: Y.Doc) => topLevelBlocks(doc.getXmlFragment(YDOC_FRAGMENT)).map(b => b.toString());

let ctx: CollabTestCtx;
let userId: string;
let writes: NoteWriteService;
beforeAll(async () => {
  ctx = await buildCollabTestApp();
  userId = (await ctx.createUser({ email: "alice@example.com", password: PASSWORD })).id;
  writes = new NoteWriteService({ db: ctx.db, collab: ctx.collab, editing: testEditingRuntime, versions: ctx.collab.versions });
});

async function open(blocks: readonly Blk[] | null) {
  const note = await ctx.createNote(userId);
  const client = await (await ctx.loginAs("alice@example.com", PASSWORD)).connect(note.id);
  const bytes = (doc: Y.Doc) => Buffer.from(Y.encodeStateVector(doc)).toString("hex") + Buffer.from(Y.encodeSnapshot(Y.snapshot(doc))).toString("hex");
  /** Someone typing in a browser; returns once the server has it. */
  const human = async (fn: (ed: EditorSession["editor"]) => void) => {
    await inEditor(client.doc, fn);
    await waitFor("the server has the browser's change", 5_000, () => bytes(ctx.collab.hocuspocus.documents.get(note.id)!) === bytes(client.doc));
  };
  if (blocks !== null) await human(ed => void ed.replaceBlocks(ed.document, blocks as never));
  const doc = async () => (await loadNoteDoc({ db: ctx.db, collab: ctx.collab }, note.id)).doc;
  const copy = async () => {
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.encodeStateAsUpdate(await doc()));
    return d;
  };
  const top = async () => {
    const d = await doc();
    const xml = xmlOf(d);
    return topLevelFingerprints(d.getXmlFragment(YDOC_FRAGMENT)).ids.map((id, i) => ({ id: id!, xml: xml[i]! }));
  };
  const state = async () => Buffer.from(Y.encodeStateAsUpdate(await doc())).toString("hex");
  const lines = async () => (await exportNoteForTransfer(testEditingRuntime, await copy(), new Map(), { fields })).lines;
  const sectionId = async (heading: string) => outlineOf((await doc()).getXmlFragment(YDOC_FRAGMENT)).outline.find(s => s.heading === heading)!.sectionId;
  const plan = async (edits: NoteEditRequest[]) => {
    const r = await testEditingRuntime.runDoc(userId, {
      kind: "editPlan", state: Y.encodeStateAsUpdate(await doc()), owner: userId, edits, groupId: null, candidates: [], siteOrigin: "http://localhost", budgetMs: 60_000, fields,
    });
    if (r === "too_complex") throw new Error("too complex");
    return r;
  };
  const apply = (edit: PlannedEdit) => writes.applyPlannedEdit(ctx.app.log, { noteId: note.id, userId, agentLabel: CHAT_AGENT_LABEL, edit });
  const applied = async (edit: PlannedEdit): Promise<string> => {
    const out = await apply(edit);
    if (!out.ok) throw new Error(`not written: ${JSON.stringify(out)} ${JSON.stringify(edit)}`);
    return out.result.editId;
  };
  const revert = async (editId: string) => {
    const out = await writes.revert(ctx.app.log, { noteId: note.id, editId, userId, userHandle: "alice", tokenId: null });
    if (!out.ok) throw new Error(`not reverted: ${JSON.stringify(out)}`);
  };
  const recorded = async () => (await ctx.db.select({ id: noteAiEdits.id }).from(noteAiEdits).where(eq(noteAiEdits.noteId, note.id))).length;
  /** Nothing is written and nothing is recorded. */
  const expectChanged = async (edit: PlannedEdit) => {
    const before = [await state(), await recorded()];
    expect(await apply(edit)).toEqual({ ok: false, kind: "apply", code: "target_changed" });
    expect([await state(), await recorded()]).toEqual(before);
  };
  return { human, copy, top, lines, sectionId, plan, applied, revert, recorded, expectChanged, close: () => client.provider.destroy() };
}
type Shown = { id: string | null; xml: string };

/** What the note should show with `edits` written: each block kept as it is, or the planned blocks in its place. */
async function expectedWith(before: readonly Shown[], edits: readonly PlannedEdit[]): Promise<Shown[]> {
  let out = [...before];
  for (const { target, blocks } of edits) {
    const scratch = new Y.Doc();
    if (blocks.length > 0) await inEditor(scratch, ed => void ed.replaceBlocks(ed.document, blocks as never));
    const written = blocks.length === 0 ? [] : xmlOf(scratch).map(xml => ({ id: null, xml: withoutIds(xml) }));
    const at = target.kind === "insert" ? (target.prevId === null ? 0 : out.findIndex(b => b.id === target.prevId) + 1) : out.findIndex(b => b.id === target.ids[0]);
    out = [...out.slice(0, at), ...written, ...out.slice(at + (target.kind === "insert" ? 0 : target.ids.length))];
  }
  return out;
}
const matches = (now: readonly { id: string; xml: string }[], want: readonly Shown[]) =>
  expect(now.map((b, i) => (want[i]?.id === null ? withoutIds(b.xml) : b.xml))).toEqual(want.map(b => b.xml));

function expectFreshIds(edits: readonly PlannedEdit[], existing: readonly string[]) {
  const fresh = edits.flatMap(e => idsIn(e.blocks));
  expect(new Set([...fresh, ...existing]).size).toBe(fresh.length + existing.length);
  for (const e of edits) expect(e.blocks.length > 0).toBe(e.target.kind !== "delete");
}

describe("planned changes written to the note", () => {
  it.each(SEEDS)("random notes and changes, seed %i: the note shows what was planned, and reverting gives back the original", async seed => {
    const r = randomOf(seed);
    let places = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const s = await open(randomNote(r));
      const planned = await s.plan(randomEdits(r, await s.lines(), await s.sectionId("Top")));
      if (!planned.ok) {
        expect(planned.code).toBe("refused");
        s.close();
        continue;
      }
      const edits = r.int(4) === 0 ? planned.unsplit : planned.edits;
      expectFreshIds(edits, await inEditor(await s.copy(), ed => idsIn(ed.document)));

      const original = await s.top();
      const targeted = new Set(edits.flatMap(e => (e.target.kind === "insert" ? [] : e.target.ids)));
      const other = original.filter((b, i) => i > 0 && !targeted.has(b.id) && /^<blockcontainer[^>]*><paragraph/i.test(b.xml)).at(r.int(3));
      const order = r.shuffled(edits).slice(0, r.int(4) === 0 ? Math.ceil(edits.length / 2) : edits.length);
      const written: string[] = [];
      let before: Shown[] = original;
      for (const [i, edit] of order.entries()) {
        if (i === order.length >> 1 && other !== undefined) {
          await s.human(ed => void ed.updateBlock(other.id, { type: "paragraph", content: "typed by someone else" } as never));
          const typed = (await s.top()).find(b => b.id === other.id)!;
          before = before.map(b => (b.id === other.id ? typed : b));
        }
        written.push(await s.applied(edit));
        await s.expectChanged(edit);
      }
      places += written.length;
      expect(await s.recorded()).toBe(written.length);
      matches(await s.top(), await expectedWith(before, order));
      const ids = await inEditor(await s.copy(), ed => idsIn(ed.document));
      expect(new Set(ids).size).toBe(ids.length);

      for (const id of round % 2 === 0 ? written.reverse() : r.shuffled(written)) await s.revert(id);
      expect(await s.top()).toEqual(before);
      s.close();
    }
    expect(places).toBeGreaterThan(ROUNDS);
  }, 60_000);

  it("someone changes one place: only that one is not written", async () => {
    const s = await open([H("Top"), P("one"), P("two"), P("three"), P("four")]);
    const sectionId = await s.sectionId("Top");
    const planned = await s.plan(["one", "two", "four"].map(find => ({ sectionId, action: "replace_text", find, markdown: find.toUpperCase() })));
    if (!planned.ok) throw new Error(JSON.stringify(planned));
    expect(planned.edits).toHaveLength(3);
    const two = (await s.top())[2]!;
    await s.human(ed => void ed.updateBlock(two.id, { content: "two, mine" }));
    await s.applied(planned.edits[0]!);
    await s.expectChanged(planned.edits[1]!);
    await s.applied(planned.edits[2]!);
    expect(await s.lines()).toEqual(["# Top", "", "ONE", "", "two, mine", "", "three", "", "FOUR"]);
    s.close();
  });

  it("an empty note is filled, a note is replaced as a whole, and one is emptied", async () => {
    for (const blocks of [null, [P("")]]) {
      const s = await open(blocks);
      const planned = await s.plan([{ sectionId: "_top", action: "add", markdown: "# New\n\nbody\\\nmore" }]);
      if (!planned.ok) throw new Error(JSON.stringify(planned));
      expect(planned.edits.map(e => e.target)).toEqual([{ kind: "insert", prevId: null, nextId: null }]);
      const id = await s.applied(planned.edits[0]!);
      expect(await s.lines()).toEqual(["# New", "", "body\\", "more"]);
      await s.expectChanged(planned.edits[0]!);
      await s.revert(id);
      expect((await s.top()).map(b => b.xml.replace(/<[^>]*>/g, ""))).toEqual([""]);
      s.close();
    }

    for (const [markdown, want] of [["Other\n\n* a\n* b", ["Other", "", "* a", "* b"]], ["", []]] as const) {
      const s = await open([H("Top"), P("one\ntwo"), { type: "bulletListItem", content: "item", children: [P("nested")] }]);
      const original = await s.top();
      const sectionId = await s.sectionId("Top");
      const fingerprint = outlineOf((await s.copy()).getXmlFragment(YDOC_FRAGMENT)).outline.find(o => o.sectionId === sectionId)!.fingerprint;
      const planned = await s.plan([{ sectionId, action: "replace_section", markdown, fingerprint }]);
      if (!planned.ok) throw new Error(JSON.stringify(planned));
      const ids: string[] = [];
      for (const edit of planned.edits) ids.push(await s.applied(edit));
      expect(await s.lines()).toEqual(want);
      for (const id of ids.reverse()) await s.revert(id);
      expect(await s.top()).toEqual(original);
      s.close();
    }
  });
});

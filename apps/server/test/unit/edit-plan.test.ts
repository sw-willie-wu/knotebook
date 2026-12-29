import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { DEFAULT_KNOWLEDGE_FIELD_VIEW, YDOC_FRAGMENT } from "@knotebook/shared";
import type { EditTarget, PlannedEdit } from "../../src/ai/edits/types.js";
import type { VisibleNoteTarget } from "../../src/notes/editing/candidates.js";
import type { AskFn } from "../../src/notes/editing/doc-jobs.js";
import type { EditPlanResult, EditTargetResult, NoteEditRequest } from "../../src/notes/editing/edit-plan.js";
import { outlineOf, topLevelSnapshot } from "../../src/notes/editing/fingerprint.js";
import { readNoteContentFromDoc } from "../../src/notes/editing/read.js";
import { EditingRuntime } from "../../src/notes/editing/runtime.js";
import { exportNoteForTransfer } from "../../src/transfer/export-note.js";
import { SHAPE_LINK_TARGET, SHAPE_TITLES, TRANSFER_SHAPES } from "./fixtures/transfer-shapes.js";
import { TEST_SITE, docWith, topOf, withEditor } from "./fixtures/transfer-sync.js";

const rt = new EditingRuntime({ baseUrl: `${TEST_SITE}/` });
rt.installGlobals();
const fields = DEFAULT_KNOWLEDGE_FIELD_VIEW;

type Blk = Record<string, unknown>;
const P = (t: string): Blk => ({ type: "paragraph", content: t });
const E = (): Blk => ({ type: "paragraph" });
const H = (t: string, level = 1, props: Blk = {}): Blk => ({ type: "heading", content: t, props: { level, ...props } });
const B = (t: string): Blk => ({ type: "bulletListItem", content: t });
const N = (t: string): Blk => ({ type: "numberedListItem", content: t });
const CODE = (t: string): Blk => ({ type: "codeBlock", props: { language: "js" }, content: t });
const IMG = (url: string): Blk => ({ type: "image", props: { url } });
const FRAME = (html: string): Blk => ({ type: "frame", props: { html } });
const OUT = "https://example.com/a.png";
const UPLOAD = "/api/uploads/11111111-1111-4111-8111-111111111111";

const ask: AskFn = async q => {
  if (q.kind === "titles") return [...SHAPE_TITLES];
  if (q.kind === "members") return { idOf: [], handleOf: [] };
  throw new Error(`unexpected ask ${q.kind}`);
};
const candidates: VisibleNoteTarget[] = [{ id: SHAPE_LINK_TARGET, title: SHAPE_TITLES.get(SHAPE_LINK_TARGET)!, slug: "other-note", groupId: null, ownerHandle: "alice" }];

const frag = (doc: Y.Doc) => doc.getXmlFragment(YDOC_FRAGMENT);
const sectionOf = (doc: Y.Doc, heading: string) => outlineOf(frag(doc)).outline.find(s => s.heading === heading)!;
type Ask = Omit<NoteEditRequest, "sectionId"> & { in: string };
async function planOf(doc: Y.Doc, asks: Ask[], over: { groupId?: string; candidates?: VisibleNoteTarget[] } = {}): Promise<EditPlanResult> {
  const edits = asks.map(({ in: heading, ...e }) => ({ ...e, sectionId: sectionOf(doc, heading)?.sectionId ?? heading }));
  const state = Y.encodeStateAsUpdate(doc);
  const r = await rt.runDoc("alice", { kind: "editPlan", state, owner: "alice", edits, groupId: null, candidates, siteOrigin: TEST_SITE, budgetMs: 60_000, fields, ...over }, { ask });
  if (r === "too_complex") throw new Error("too complex");
  return r;
}
const textOf = (v: unknown): string => {
  if (Array.isArray(v)) return v.map(textOf).join("");
  if (v === null || typeof v !== "object") return "";
  const o = v as Blk;
  return o.type === "text" ? String(o.text) : textOf(o.content) + textOf(o.children);
};
/** `rewrite A|B -> X|Y`: the texts of the blocks replaced and of the ones written. */
function shown(doc: Y.Doc, edits: PlannedEdit[]): string[] {
  const top = new Map(topOf(doc).map(b => [b.id, b.text === "" ? `(${b.type})` : b.text]));
  const name = (id: string | null) => (id === null ? "-" : top.get(id)!);
  return edits.map(({ target: t, blocks }) => {
    const wrote = blocks.map(b => textOf(b.content) || `(${b.type})`).join("|");
    if (t.kind === "insert") return `insert ${name(t.prevId)}^${name(t.nextId)} -> ${wrote}`;
    return t.kind === "delete" ? `delete ${t.ids.map(name).join("|")}` : `rewrite ${t.ids.map(name).join("|")} -> ${wrote}`;
  });
}
const done = (r: EditPlanResult) => {
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  return r;
};
async function edited(blocks: Blk[], asks: Ask[]) {
  const doc = await docWith(rt, blocks);
  const before = Y.encodeStateAsUpdate(doc);
  const r = done(await planOf(doc, asks));
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  const snap = topLevelSnapshot(frag(doc));
  for (const e of [...r.edits, ...r.unsplit]) {
    if (e.target.kind !== "insert") expect(e.target.fps).toEqual(e.target.ids.map(id => snap.fps[snap.ids.indexOf(id)]));
  }
  return { doc, r, edits: shown(doc, r.edits), unsplit: shown(doc, r.unsplit), leftOut: r.leftOut };
}
async function refused(blocks: Blk[], asks: Ask[]) {
  const doc = await docWith(rt, blocks);
  const r = await planOf(doc, asks);
  if (r.ok || r.code !== "refused") throw new Error(`not refused: ${JSON.stringify(r)}`);
  return { doc, problems: r.problems };
}
const codes = (problems: Array<{ index: number | null; code: string }>) => problems.map(p => [p.index, p.code]);

describe("a section read on its own is the same text as its lines in the whole export", () => {
  const goldens = JSON.parse(readFileSync(new URL("../../../../packages/shared/test-fixtures/note-markdown-goldens.json", import.meta.url), "utf8")) as { cases: Array<{ id: string; blocks: Blk[] }> };
  const linesOf = (text: string[]) => text.join("\n").replace(/^(?:[ \t]*\n)+|\s+$/g, "").split("\n").map(l => l.trimEnd());
  async function compare(blocks: Blk[]): Promise<Array<[string[], string[]]>> {
    const doc = await docWith(rt, blocks);
    const ex = await exportNoteForTransfer(rt, doc, SHAPE_TITLES, { fields });
    const segments = ex.segments!;
    const pairs: Array<[string[], string[]]> = [];
    for (const s of outlineOf(frag(doc)).outline) {
      if (s.blockIds.length === 0) continue;
      const first = segments.find(g => g.ids[0] === s.blockIds[0])!;
      const last = segments.find(g => g.ids.at(-1) === s.blockIds.at(-1))!;
      const read = await readNoteContentFromDoc(rt, doc, s.sectionId, SHAPE_TITLES, undefined, fields);
      if (typeof read === "string" || !("section" in read)) throw new Error("unexpected read shape");
      pairs.push([linesOf(read.section.markdown.split("\n")), linesOf(ex.lines.slice(first.start, last.start + last.count))]);
    }
    return pairs;
  }
  const knowledge = H("Known", 2, { knowledgeId: "22222222-2222-4222-8222-222222222222", knowledgeStatus: "verified" });

  it.each([
    ...TRANSFER_SHAPES.map(s => [s.name, s.blocks] as const),
    ...goldens.cases.map(c => [c.id, c.blocks] as const),
    ["a heading with knowledge", [knowledge, P("fact")]] as const,
    ["paragraphs that start with spaces", [P("a"), P("\u3000\u3000b"), P("\u00a0c"), P("    d")]] as const,
  ])("%s: before the first heading, between two headings and at the end", async (_name, blocks) => {
    const all = [...(await compare([...blocks, H("One"), P("x")])), ...(await compare([H("Zero"), ...blocks, H("One"), P("x")])), ...(await compare([H("Zero"), ...blocks]))];
    expect(all.length).toBeGreaterThanOrEqual(4);
    for (const [section, whole] of all) expect(section).toEqual(whole);
  });
});

describe("editPlan: where edits go", () => {
  const note = [P("intro"), H("One"), P("a1"), P("a2"), P("a3"), H("Two"), P("b1"), H("Sub", 2), P("b2")];

  it("two paragraphs apart are two places; nothing else is in them", async () => {
    const { edits, unsplit } = await edited(note, [
      { in: "One", action: "replace_text", find: "a1", markdown: "A1" },
      { in: "One", action: "replace_text", find: "a3", markdown: "A3" },
    ]);
    expect(edits).toEqual(["rewrite a1 -> A1", "rewrite a3 -> A3"]);
    expect(unsplit).toEqual(edits);
  });
  it("neighbouring paragraphs are a place each, and one place in `unsplit`", async () => {
    const { edits, unsplit } = await edited(note, [{ in: "One", action: "replace_text", find: "a1\n\na2", markdown: "A1\n\nA2" }]);
    expect(edits).toEqual(["rewrite a1 -> A1", "rewrite a2 -> A2"]);
    expect(unsplit).toEqual(["rewrite a1|a2 -> A1|A2"]);
  });
  it("neighbouring list items stay one place, a paragraph beside them is its own", async () => {
    const list = [H("One"), B("x"), B("y"), P("z")];
    expect((await edited(list, [{ in: "One", action: "replace_text", find: "* x\n* y", markdown: "* X\n* Y" }])).edits).toEqual(["rewrite x|y -> X|Y"]);
    expect((await edited(list, [{ in: "One", action: "replace_text", find: "* x\n* y\n\nz", markdown: "* X\n* Y\n\nZ" }])).edits).toEqual(["rewrite x|y -> X|Y", "rewrite z -> Z"]);
  });
  it("neighbouring paragraphs with another number of blocks, or another type, stay one place", async () => {
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "a1\n\na2", markdown: "A1\n\nnew\n\nA2" }])).edits).toEqual(["rewrite a1|a2 -> A1|new|A2"]);
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "a1\n\na2", markdown: "A1\n\n> A2" }])).edits).toEqual(["rewrite a1|a2 -> A1|A2"]);
  });
  it("a block of a split region that would be written as it is has no place", async () => {
    const { edits, unsplit } = await edited([H("One"), P("a1"), { type: "paragraph", content: [{ type: "text", text: "b", styles: { bold: true } }] }, P("a3")], [{ in: "One", action: "replace_text", find: "a1\n\n**b**\n\na3", markdown: "A1\n\n__b__\n\nA3" }]);
    expect(edits).toEqual(["rewrite a1 -> A1", "rewrite a3 -> A3"]);
    expect(unsplit).toEqual(edits);
  });
  it("replacing a whole section touches only what differs", async () => {
    const doc = await docWith(rt, note);
    const fingerprint = sectionOf(doc, "One").fingerprint;
    const r = done(await planOf(doc, [{ in: "One", action: "replace_section", markdown: "# One\n\na1\n\nA2\n\na3", fingerprint }]));
    expect(shown(doc, r.edits)).toEqual(["rewrite a2 -> A2"]);
    expect(done(await planOf(doc, [{ in: "One", action: "replace_section", markdown: "# One\n\na1\n\na2\n\na3\n", fingerprint }]))).toEqual({ ok: true, edits: [], unsplit: [], leftOut: 0 });
  });
  it("replacing a section keeps the empty paragraphs at its end and an equal text elsewhere", async () => {
    const doc = await docWith(rt, [H("One"), P("same"), P("x"), E(), H("Two"), P("same"), P("x")]);
    const r = done(await planOf(doc, [{ in: "One", action: "replace_section", markdown: "# One\n\nx\n\nsame", fingerprint: sectionOf(doc, "One").fingerprint }]));
    const ids = sectionOf(doc, "One").blockIds;
    expect(r.edits.map(e => e.target)).toMatchObject([{ kind: "delete", ids: [ids[1]] }, { kind: "insert", prevId: ids[2], nextId: ids[3] }]);
  });
  it("empty text deletes the section with its subheadings, the find text, or the whole note", async () => {
    const doc = await docWith(rt, note);
    const r = done(await planOf(doc, [{ in: "Two", action: "replace_section", markdown: "", fingerprint: sectionOf(doc, "Two").fingerprint }]));
    expect(shown(doc, r.edits)).toEqual(["delete Two|b1|Sub|b2"]);
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "a2", markdown: "" }])).edits).toEqual(["delete a2"]);
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "2", markdown: "" }])).edits).toEqual(["rewrite a2 -> a"]);
    expect((await edited([P("a"), P("b")], [{ in: "", action: "replace_text", find: "a\n\nb", markdown: "" }])).edits).toEqual(["delete a|b"]);
  });
  describe("rows without a header and a separator line", () => {
    const table = { type: "table", content: { type: "tableContent", rows: [{ cells: ["h", "k"] }, { cells: ["r1", "s1"] }] } };
    const add = (markdown: string): Ask[] => [{ in: "One", action: "add", markdown }];

    it.each([
      ["one row below a table", [table], "| r2 | s2 |"],
      ["several, with blank lines around them", [table], "\n| r2 | s2 |\n| r3 | s3 |\n"],
      ["without spaces, below a table", [table], "|r2|s2|"],
      ["where there is no table", [P("a")], "| r2 | s2 |"],
    ])("%s: refused, with the section's text", async (_what, blocks, markdown) => {
      const { problems } = await refused([H("One"), ...blocks], add(markdown));
      expect(codes(problems)).toEqual([[0, "table_rows_only"]]);
      expect(problems[0]!.current).toContain("# One");
    });

    it.each([
      ["a whole table", "| a | b |\n| --- | --- |\n| 1 | 2 |", "table"],
      ["a whole table without spaces", "|a|b|\n|:-|-:|\n|1|2|", "table"],
      ["rows in a code block", "```\n| a | b |\n```", "codeBlock"],
      ["text with a bar in it", "Use a | b here", "paragraph"],
      ["text before a line like a row", "As in\n| a | b |", "paragraph"],
    ])("%s goes in, also below a table", async (_what, markdown, type) => {
      const { r } = await edited([H("One"), table], add(markdown));
      expect(r.edits[0]!.blocks[0]!.type).toBe(type);
    });

    it("text between bars goes in where there is no table", async () => {
      expect((await edited([H("One"), P("a")], add("|x| + |y|"))).edits).toEqual(["insert a^- -> |x| + |y|"]);
    });

    it("the way the refusal names puts the row into the table", async () => {
      const row = "| r1         | s1         |";
      const { r } = await edited([H("One"), table], [{ in: "One", action: "replace_text", find: row, markdown: `${row}\n| r2 | s2 |` }]);
      expect(r.edits.map(e => [e.target.kind, e.blocks.map(b => b.type)])).toEqual([["rewrite", ["table"]]]);
      expect(JSON.stringify(r.edits[0]!.blocks)).toContain("s2");
    });
  });

  it("deleting a line inside a table or a list doesn't split it", async () => {
    const table = { type: "table", content: { type: "tableContent", rows: [{ cells: ["h"] }, { cells: ["r1"] }, { cells: ["r2"] }] } };
    const { r } = await edited([H("One"), table], [{ in: "One", action: "replace_text", find: "| r1         |", markdown: "" }]);
    expect(r.edits).toHaveLength(1);
    expect(r.edits[0]!.blocks.map(b => b.type)).toEqual(["table"]);
    expect((await edited([H("One"), B("x"), B("y"), B("z")], [{ in: "One", action: "replace_text", find: "* y", markdown: "" }])).edits).toEqual(["delete y"]);
  });
  it("`add` goes after the section's subheadings, before the next heading", async () => {
    expect((await edited(note, [{ in: "One", action: "add", markdown: "new" }])).edits).toEqual(["insert a3^Two -> new"]);
    expect((await edited(note, [{ in: "Two", action: "add", markdown: "new" }])).edits).toEqual(["insert b2^- -> new"]);
    expect((await edited(note, [{ in: "", action: "add", markdown: "new" }])).edits).toEqual(["insert intro^One -> new"]);
  });
  it("`add` with a single heading at the highest level goes to the end of the note", async () => {
    expect((await edited([H("Title"), P("a"), H("S1", 2), P("b"), H("S2", 2), P("c")], [{ in: "Title", action: "add", markdown: "## S3\n\nd" }])).edits).toEqual(["insert c^- -> S3|d"]);
  });
  it("`add` before a heading that starts the note, to an empty note, and twice in one place", async () => {
    expect((await edited([H("One"), P("a")], [{ in: "", action: "add", markdown: "new" }])).edits).toEqual(["insert -^One -> new"]);
    const two: Ask[] = [{ in: "", action: "add", markdown: "x" }, { in: "", action: "add", markdown: "y" }];
    expect((await edited([E()], two)).edits).toEqual(["insert -^- -> x|y"]);
    expect(shown(new Y.Doc(), done(await planOf(new Y.Doc(), two.map(e => ({ ...e, in: "_top" })))).edits)).toEqual(["insert -^- -> x|y"]);
    expect((await edited(note, two.map(e => ({ ...e, in: "One" })))).edits).toEqual(["insert a3^Two -> x|y"]);
  });
  it("an insert beside empty paragraphs names the blocks right next to it", async () => {
    const doc = await docWith(rt, [H("One"), P("a"), E(), E(), H("Two"), P("b")]);
    const ids = topOf(doc).map(b => b.id);
    const r = done(await planOf(doc, [{ in: "One", action: "add", markdown: "new" }]));
    expect(r.edits.map(e => e.target)).toEqual([{ kind: "insert", prevId: ids[3], nextId: ids[4] }]);
    const between = done(await planOf(doc, [{ in: "One", action: "replace_text", find: "a", markdown: "a\n\nnew" }]));
    expect(between.edits.map(e => e.target)).toEqual([{ kind: "insert", prevId: ids[1], nextId: ids[2] }]);
  });
  it("an insert beside the empty paragraphs at either end of the note names those, not the end", async () => {
    const doc = await docWith(rt, [E(), H("One"), P("a"), E()]);
    const ids = topOf(doc).map(b => b.id);
    const r = done(await planOf(doc, [{ in: "", action: "add", markdown: "x" }, { in: "One", action: "add", markdown: "y" }]));
    expect(r.edits.map(e => e.target)).toEqual([{ kind: "insert", prevId: ids[0], nextId: ids[1] }, { kind: "insert", prevId: ids[2], nextId: ids[3] }]);
  });
  it("the same request gives the same places and content", async () => {
    const doc = await docWith(rt, note);
    const asks: Ask[] = [{ in: "One", action: "replace_text", find: "a1\n\na2", markdown: "A1\n\nA2" }, { in: "Two", action: "add", markdown: "new" }];
    const plain = async () => JSON.stringify(done(await planOf(doc, asks)), (k, v) => (k === "id" ? undefined : (v as unknown)));
    expect(await plain()).toBe(await plain());
  });
  it("knowledge on a heading: an edit below it leaves it alone, a changed comment is a place", async () => {
    const note = [H("Known", 1, { knowledgeId: "22222222-2222-4222-8222-222222222222", knowledgeStatus: "verified" }), P("fact"), P("more")];
    expect((await edited(note, [{ in: "Known", action: "replace_text", find: "fact", markdown: "Fact" }])).edits).toEqual(["rewrite fact -> Fact"]);
    const { edits, r } = await edited(note, [{ in: "Known", action: "replace_text", find: "verified", markdown: "draft" }]);
    expect(edits).toEqual(["rewrite Known -> Known"]);
    expect(r.edits[0]!.blocks[0]!.props).toMatchObject({ knowledgeId: "22222222-2222-4222-8222-222222222222", knowledgeStatus: "draft" });
  });
  it("a changed numbered item keeps its list's numbering and links stay links", async () => {
    const wiki = [{ type: "wikilink", props: { targetNoteId: SHAPE_LINK_TARGET, snapshotTitle: "Old" } }];
    const { edits, r } = await edited([H("One"), N("a"), N("b"), N("c"), { type: "paragraph", content: wiki }], [{ in: "One", action: "replace_text", find: "2. b", markdown: "2. B" }]);
    expect(edits).toEqual(["rewrite b -> B"]);
    expect((r.edits[0]!.blocks[0]!.props as Blk).start).toBeUndefined();
  });
});

describe("editPlan: text put around, inside and out of blocks", () => {
  const four = [H("One"), P("npm a"), P("npm b"), P("npm c"), P("npm d")];
  const all = "npm a\n\nnpm b\n\nnpm c\n\nnpm d";
  const types = (r: { edits: PlannedEdit[] }) => r.edits.map(e => [e.target.kind, e.target.kind === "insert" ? 0 : e.target.ids.length, ...e.blocks.map(b => b.type)]);
  it("paragraphs put inside a code block, in one edit or by its two ends, become that block", async () => {
    const one = await edited(four, [{ in: "One", action: "replace_text", find: all, markdown: `\`\`\`sh\n${all}\n\`\`\`` }]);
    expect(types(one.r)).toEqual([["rewrite", 4, "codeBlock"]]);
    expect(textOf(one.r.edits[0]!.blocks)).toBe(all);
    const ends = await edited(four, [
      { in: "One", action: "replace_text", find: "npm b", markdown: "~~~sh\nnpm b" },
      { in: "One", action: "replace_text", find: "npm d", markdown: "npm d\n~~~" },
    ]);
    expect(types(ends.r)).toEqual([["rewrite", 3, "codeBlock"]]);
  });
  it("a code block made longer takes the paragraphs below it in", async () => {
    const { r } = await edited([H("One"), CODE("x"), P("a"), P("b"), P("c")], [
      { in: "One", action: "replace_text", find: "x\n\`\`\`", markdown: "x" },
      { in: "One", action: "replace_text", find: "b", markdown: "b\n\`\`\`" },
    ]);
    expect(types(r)).toEqual([["rewrite", 3, "codeBlock"]]);
  });
  it("paragraphs put inside columns or a toggle become that block; ones after it are left alone", async () => {
    const columns = `<div data-kb-columns style="display:flex;gap:16px">\n<div data-kb-column style="flex:1">\n\nnpm a\n\n</div>\n<div data-kb-column style="flex:1">\n\nnpm b\n\n</div>\n</div>`;
    expect(types((await edited(four, [{ in: "One", action: "replace_text", find: "npm a\n\nnpm b", markdown: columns }])).r)).toEqual([["rewrite", 2, "columnList"]]);
    const toggle = "<details><summary>More</summary>\n\nnpm a\n\nnpm b\n\n</details>";
    expect(types((await edited(four, [{ in: "One", action: "replace_text", find: "npm a\n\nnpm b", markdown: toggle }])).r)).toEqual([["rewrite", 2, "toggleListItem"]]);
  });
  it("paragraphs put inside a quote become that quote", async () => {
    const { r } = await edited(four, [{ in: "One", action: "replace_text", find: "npm a\n\nnpm b", markdown: "<blockquote>\n\nnpm a\n\nnpm b\n\n</blockquote>" }]);
    expect(types(r)).toEqual([["rewrite", 2, "quote"]]);
  });
  it("list items right below the ones put inside a toggle stay list items", async () => {
    const { r } = await edited([H("One"), B("a"), B("b"), B("c")], [{ in: "One", action: "replace_text", find: "* a", markdown: "<details><summary>More</summary>\n\n* a\n\n</details>" }]);
    expect(types(r)).toEqual([["rewrite", 1, "toggleListItem"]]);
    const code = await edited([H("One"), CODE("a\nb")], [{ in: "One", action: "replace_text", find: "a", markdown: "<b>a</b>" }]);
    expect(code.edits).toEqual(["rewrite a\nb -> <b>a</b>\nb"]);
  });
  it("text beside existing code blocks and columns doesn't touch them", async () => {
    const columns = { type: "columnList", children: [{ type: "column", children: [P("l")] }, { type: "column", children: [P("r")] }] };
    const note = [H("One"), CODE("x\n\ny"), P("a"), columns, P("b"), CODE("z")];
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "\na\n", markdown: "A\n\n\`\`\`js\nnew\n\`\`\`" }])).edits).toEqual(["rewrite a -> A|new"]);
  });
  it("within a line, a space, a line break or a blank line stays what it is", async () => {
    const text = async (t: string, find: string, markdown: string) => (await edited([H("One"), P(t)], [{ in: "One", action: "replace_text", find, markdown }])).edits;
    expect(await text("foo-bar", "-", " ")).toEqual(["rewrite foo-bar -> foo bar"]);
    expect(await text("First. Second.", " Second.", "\n\nSecond.")).toEqual(["rewrite First. Second. -> First.|Second."]);
    expect(await text("First. Second.", "First. ", "First.\n\n")).toEqual(["rewrite First. Second. -> First.|Second."]);
    expect(await text("First. Second.", ". ", "\n\n")).toEqual(["rewrite First. Second. -> First|Second."]);
    expect(await text("First. Second.", " Second.", "\nSecond.")).toEqual(["rewrite First. Second. -> First.\nSecond."]);
    expect(await text("First. Second.", "First.", "1st.\n")).toEqual(["rewrite First. Second. -> 1st. Second."]);
  });
  it("a line break whose paragraph now ends there is taken out, and what comes after stays apart", async () => {
    const shape = async (block: Blk, ...asks: [string, string][]) =>
      (await edited([H("One"), block, P("x")], asks.map(([find, markdown]) => ({ in: "One", action: "replace_text", find, markdown }) as const))).r.edits
        .flatMap(e => e.blocks)
        .map(b => `${b.type}:${b.type === "table" ? "" : textOf([b])}`);
    const two = P("Items:\nA, B");
    const items = "paragraph:Items:";
    expect(await shape(two, ["A, B", "* A\n* B"])).toEqual([items, "bulletListItem:A", "bulletListItem:B"]);
    expect(await shape(two, ["A, B", "1. A\n2. B"])).toEqual([items, "numberedListItem:A", "numberedListItem:B"]);
    expect(await shape(two, ["A, B", "- [ ] A"])).toEqual([items, "checkListItem:A"]);
    expect(await shape(two, ["A, B", "```js\nA\n```"])).toEqual([items, "codeBlock:A"]);
    expect(await shape(two, ["A, B", "| A | B |\n| - | - |\n| 1 | 2 |"])).toEqual([items, "table:"]);
    expect(await shape(two, ["A, B", "## A"])).toEqual([items, "heading:A"]);
    expect(await shape(two, ["A, B", "<details><summary>A</summary>\n\nB\n\n</details>"])).toEqual([items, "toggleListItem:AB"]);
    expect(await shape(two, ["A, B", "> A"])).toEqual([items, "quote:A"]);
    expect(await shape(two, ["A, B", "---"])).toEqual([items, "divider:"]);
    expect(await shape(two, ["A, B", "\n\nNew"])).toEqual([items, "paragraph:New"]);
    const three = P("Items:\nA, B\nend");
    const end = "paragraph:end";
    expect(await shape(three, ["A, B", "* A\n* B"])).toEqual([items, "bulletListItem:A", "bulletListItem:B", end]);
    expect(await shape(three, ["A, B", "```js\nA\n```"])).toEqual([items, "codeBlock:A", end]);
    expect(await shape(three, ["A, B", "| A | B |\n| - | - |\n| 1 | 2 |"])).toEqual([items, "table:", end]);
    expect(await shape(three, ["A, B", "## A"])).toEqual([items, "heading:A", end]);
    expect(await shape(three, ["A, B", "<details><summary>A</summary>\n\nB\n\n</details>"])).toEqual([items, "toggleListItem:AB", end]);
    expect(await shape(three, ["A, B", "> A"])).toEqual([items, "quote:A", end]);
    expect(await shape(three, ["A, B", "<p>A</p>"])).toEqual([items, "paragraph:A", end]);
    expect(await shape(three, ["A, B", "* A\\\n  B"])).toEqual([items, "bulletListItem:AB", end]);
    expect(await shape(three, ["A, B", "---"])).toEqual([items, "divider:", end]);
    expect(await shape(three, ["A, B", "New\n\n"])).toEqual(["paragraph:Items:\nNew", end]);
    expect(await shape(three, ["A, B", ""])).toEqual(["paragraph:Items:\nend"]);
    expect(await shape(three, ["Items:", "List:"], ["A, B", "* A"])).toEqual(["paragraph:List:", "bulletListItem:A", end]);
    expect(await shape(P("Items:\n\nA, B"), ["A, B", "* A"])).toEqual([items, "bulletListItem:A"]);
    const quote: Blk = { type: "quote", content: "l1\nl2" };
    expect(await shape(quote, ["l2", ""])).toEqual(["quote:l1"]);
    expect(await shape(quote, ["> l2", "* A"])).toEqual(["quote:l1", "bulletListItem:A"]);
    expect(await shape(quote, ["> l2", "out"])).toEqual(["quote:l1\nout"]);
    expect(await shape(quote, ["l2", "## A"])).toEqual(["quote:l1", "quote:A"]);
    expect(await shape({ type: "quote", content: "l1\nl2\nl3" }, ["l2", "## A"])).toEqual(["quote:l1", "quote:A", "quote:l3"]);
    expect(await shape(quote, ["l2", "* A"])).toEqual(["quote:l1\nA"]);
    expect(await shape(quote, ["l2", "<p>A</p>"])).toEqual(["quote:l1", "quote:A"]);
  });
  it("a line break that still has a line of its paragraph below it stays", async () => {
    const text = async (block: Blk, find: string, markdown: string) => (await edited([H("One"), block], [{ in: "One", action: "replace_text", find, markdown }])).r.edits.map(e => [e.blocks.length, textOf(e.blocks)]);
    expect(await text(P("a\nb\nc"), "b", "B")).toEqual([[1, "a\nB\nc"]]);
    expect(await text(P("a\nb"), "b", "-")).toEqual([[1, "a\n-"]]);
    expect(await text(P("a\n\n* b\n| c |\n---\nd"), "d", "D")).toEqual([[1, "a\n\n* b\n| c |\n---\nD"]]);
    expect(await text({ type: "quote", content: "a\nb" }, "> b", "> B")).toEqual([[1, "a\nB"]]);
    expect(await text(CODE("a \\\n* b\nc \\\n\nd"), "* b", "- B")).toEqual([[1, "a \\\n- B\nc \\\n\nd"]]);
    expect(await text(P("a\nb"), "a\\", '<span style="color:red">a</span>')).toEqual([[1, "a\nb"]]);
    expect(await text(P("| a |\nb\nc"), "b", "B")).toEqual([[1, "| a |\nB\nc"]]);
  });
  it("deleting the last lines of a paragraph, quote or list item leaves no backslash", async () => {
    const del = async (blocks: Blk[], ...finds: string[]) => (await edited([H("One"), ...blocks], finds.map(find => ({ in: "One", action: "replace_text", find, markdown: "" }) as const))).edits;
    expect(await del([P("l1\nl2")], "l2")).toEqual(["rewrite l1l2 -> l1"]);
    expect(await del([{ type: "quote", content: "l1\nl2" }, P("x")], "> l2")).toEqual(["rewrite l1l2 -> l1"]);
    expect(await del([B("l1\nl2"), B("x")], "<br>l2")).toEqual(["rewrite l1l2 -> l1"]);
    expect(await del([P("l1\nl2\nl3")], "l2\\")).toEqual(["rewrite l1l2l3 -> l1\nl3"]);
    expect(await del([P("l1\nl2\nl3")], "l2\\", "l3")).toEqual(["rewrite l1l2l3 -> l1"]);
    expect(await del([P("l1\nl2")], "l1\\", "l2")).toEqual(["delete l1l2"]);
    expect(await del([CODE("a \\\nb")], "b")).toEqual(["rewrite a \\\nb -> a \\"]);
  });
});

describe("editPlan: paragraphs a replaced section would lose", () => {
  const [ROWS, WATER, TOOLS] = ["Tomatoes grow along the southern fence.", "Water every morning before breakfast.", "Return borrowed shovels to the shed."];
  const NOTE = [H("May"), P(ROWS), P(WATER), H("June"), P(TOOLS)];
  const lostBy = async (...asks: Ask[]) => {
    const doc = await docWith(rt, NOTE);
    return done(await planOf(doc, asks.map(a => ({ ...a, fingerprint: sectionOf(doc, a.in).fingerprint })))).lost;
  };
  const may = (markdown: string): Ask => ({ in: "May", action: "replace_section", markdown });

  it("are told with the edit, and the plan is made all the same", async () => {
    expect(await lostBy({ in: "June", action: "add", markdown: "New." }, may(`# May\n\n${ROWS}`))).toEqual([{ index: 1, paragraphs: [WATER] }]);
  });

  it("not when nothing is lost, the section is deleted, or another edit of the note puts them elsewhere", async () => {
    expect(await lostBy(may(`# May\n\n${ROWS}\n\nWater every evening.`))).toBeUndefined();
    expect(await lostBy(may(" \n"))).toBeUndefined();
    expect(await lostBy(may(`# May\n\n${ROWS}`), { in: "June", action: "add", markdown: WATER })).toBeUndefined();
  });

  it("not for the other actions", async () => {
    expect(await lostBy({ in: "May", action: "replace_text", find: WATER, markdown: "" })).toBeUndefined();
  });
});

describe("editPlan: finding the text", () => {
  it("a line break at either end of it is the end of a line", async () => {
    const note = [H("One"), P("category"), P("cat"), P("bobcat")];
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "\ncat\n", markdown: "dog" }])).edits).toEqual(["rewrite cat -> dog"]);
    expect(codes((await refused([H("One"), P("category")], [{ in: "One", action: "replace_text", find: "cat\n", markdown: "x" }])).problems)).toEqual([[0, "not_found"]]);
    expect(codes((await refused([H("One"), P("bobcat")], [{ in: "One", action: "replace_text", find: "\ncat", markdown: "x" }])).problems)).toEqual([[0, "not_found"]]);
  });
  const note = [H("One"), P("cat and cat"), P("category"), P("line one\nline two"), H("Two"), P("cat")];
  it("found twice, not at all, or not in this section", async () => {
    const { doc, problems } = await refused(note, [
      { in: "One", action: "replace_text", find: "cat and", markdown: "x" },
      { in: "One", action: "replace_text", find: "cat", markdown: "x" },
      { in: "One", action: "replace_text", find: "dog", markdown: "x" },
      { in: "nowhere", action: "add", markdown: "x" },
      { in: "Two", action: "replace_text", find: "category", markdown: "x" },
      { in: "One", action: "replace_text", find: " \n", markdown: "x" },
    ]);
    expect(codes(problems)).toEqual([[1, "ambiguous"], [2, "not_found"], [3, "section_not_found"], [4, "not_found"], [5, "not_found"]]);
    expect(problems[0]).toMatchObject({ current: "# One\n\ncat and cat\n\ncategory\n\nline one\\\nline two", fingerprint: sectionOf(doc, "One").fingerprint });
    expect(problems[2]!.current).toBeUndefined();
  });
  it("ignores blank lines around it and spaces at line ends, but not in the middle of a word", async () => {
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "\n\ncategory\n\n", markdown: "\ndog\n" }])).edits).toEqual(["rewrite category -> dog"]);
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "cat and cat  \r\n\r\ncategory \t", markdown: "dog" }])).edits).toEqual(["rewrite cat and cat|category -> dog"]);
    expect(codes((await refused([H("One"), P("category")], [{ in: "One", action: "replace_text", find: "cat ", markdown: "x" }])).problems)).toEqual([[0, "not_found"]]);
  });
  it("finds a text whose line has spaces at the end that were left out", async () => {
    const { r } = await edited([H("One"), CODE("x  \ny")], [{ in: "One", action: "replace_text", find: "x\ny", markdown: "z" }]);
    expect(r.edits.map(e => textOf(e.blocks))).toEqual(["z"]);
  });
  it("edits that overlap are refused; ones that touch are not", async () => {
    const overlap = await refused(note, [
      { in: "One", action: "replace_text", find: "and cat", markdown: "x" },
      { in: "One", action: "replace_text", find: "cat and", markdown: "y" },
    ]);
    expect(codes(overlap.problems)).toEqual([[0, "overlap"]]);
    const touching = await edited([H("One"), P("abcd")], [
      { in: "One", action: "replace_text", find: "cd", markdown: "CD" },
      { in: "One", action: "replace_text", find: "ab", markdown: "AB" },
    ]);
    expect(touching.edits).toEqual(["rewrite abcd -> ABCD"]);
  });
  it("replacing a section without having read it, or as it no longer is, is `changed` and says how it is now", async () => {
    for (const fingerprint of [undefined, "0000000000000000"]) {
      const { doc, problems } = await refused(note, [{ in: "Two", action: "replace_section", markdown: "x", ...(fingerprint ? { fingerprint } : {}) }]);
      expect(problems).toEqual([{ index: 0, code: "changed", current: "# Two\n\ncat", fingerprint: sectionOf(doc, "Two").fingerprint }]);
    }
  });
});

describe("editPlan: notes and content it can't take", () => {
  it("a code fence that is never closed, and a colour that isn't supported", async () => {
    const fence = await refused([H("One"), P("a"), P("b")], [{ in: "One", action: "replace_text", find: "a", markdown: "```js\nx" }]);
    expect(fence.problems).toEqual([{ index: null, code: "unclosed_fence", fence: "```" }]);
    const colour = await refused([H("One"), P("a")], [{ in: "One", action: "add", markdown: '<span style="color:tomato">x</span>' }]);
    expect(codes(colour.problems)).toEqual([[null, "unsupported_color"]]);
  });
  it("a note whose blocks can't be lined up with its text", async () => {
    const doc = await docWith(rt, [H("One"), P("a"), P("b")]);
    const group = frag(doc).get(0) as Y.XmlElement;
    (group.get(2) as Y.XmlElement).setAttribute("id", topOf(doc)[1]!.id);
    expect(await planOf(doc, [{ in: "One", action: "add", markdown: "x" }])).toEqual({ ok: false, code: "not_editable" });
  });
  it("no time left for parsing is too complex", async () => {
    const doc = await docWith(rt, [P("a")]);
    const r = await rt.runDoc("alice", { kind: "editPlan", state: Y.encodeStateAsUpdate(doc), owner: "alice", edits: [{ sectionId: "_top", action: "add", markdown: "x" }], groupId: null, candidates, siteOrigin: TEST_SITE, budgetMs: 0, fields }, { ask });
    expect(r).toEqual({ ok: false, code: "too_complex" });
  });
});

describe("editPlan: paragraphs that start with spaces", () => {
  it.each([["a space", " "], ["four spaces", "    "], ["two ideographic spaces", "\u3000\u3000"], ["a no-break space", "\u00a0"]])("%s: the note can be edited, and the paragraph is left alone", async (_name, lead) => {
    const note = [H("One"), P("a"), P(`${lead}mid`), P("b")];
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "b", markdown: "B" }])).edits).toEqual(["rewrite b -> B"]);
    expect((await edited(note, [{ in: "One", action: "replace_text", find: "a", markdown: "A" }])).edits).toEqual(["rewrite a -> A"]);
  });
  it("changing the paragraph keeps ideographic and no-break spaces; plain ones are lost or become one", async () => {
    for (const [lead, left] of [["\u3000\u3000", "\u3000\u3000"], ["\u00a0", "\u00a0"], [" ", ""], ["    ", " "]] as const) {
      const { r } = await edited([H("One"), P("a"), P(`${lead}mid`), P("b")], [{ in: "One", action: "replace_text", find: "mid", markdown: "new" }]);
      expect(r.edits.map(e => textOf(e.blocks))).toEqual([`${left}new`]);
    }
  });
});

describe("editPlan: content from outside", () => {
  it("a new outside image is taken out and counted; a place with nothing else is dropped", async () => {
    const note = [H("One"), P("a"), P("b")];
    const one = await edited(note, [{ in: "One", action: "add", markdown: `text\n\n![x](${OUT})` }]);
    expect([one.edits, one.leftOut, one.r.edits[0]!.leftOut]).toEqual([["insert b^- -> text"], 1, 1]);
    const only = await edited(note, [{ in: "One", action: "add", markdown: `![x](${OUT})` }]);
    expect([only.edits, only.unsplit, only.leftOut]).toEqual([[], [], 1]);
    const instead = await edited(note, [{ in: "One", action: "replace_text", find: "a", markdown: `![x](${OUT})` }]);
    expect([instead.edits, instead.leftOut]).toEqual([[], 1]);
    const beside = await edited(note, [{ in: "One", action: "replace_text", find: "a", markdown: `a\n\n![x](${OUT})` }]);
    expect([beside.edits, beside.leftOut]).toEqual([[], 1]);
    const split = await edited(note.concat(IMG(UPLOAD), P("c")), [{ in: "One", action: "replace_text", find: `![](${UPLOAD})\n\nc`, markdown: `![](${OUT})\n\nC` }]);
    expect([split.edits, split.unsplit, split.leftOut]).toEqual([["rewrite c -> C"], ["rewrite c -> C"], 1]);
  });
  it("a paragraph that is as it was once the outside image is taken out of its place has no place", async () => {
    const note = [H("One"), { type: "paragraph", content: [{ type: "text", text: "b", styles: { bold: true } }] }];
    const { edits, leftOut } = await edited(note, [{ in: "One", action: "replace_text", find: "**b**", markdown: `__b__\n\n![](${OUT})` }]);
    expect([edits, leftOut]).toEqual([[], 1]);
  });
  it("an outside image of the note stays when its text is rewritten or it moves to another section", async () => {
    const note = [H("One"), P("a"), IMG(OUT), H("Two"), P("b")];
    const { r } = await edited(note, [
      { in: "One", action: "replace_text", find: `![](${OUT})`, markdown: "" },
      { in: "Two", action: "add", markdown: `![](${OUT})` },
    ]);
    expect(r.leftOut).toBe(0);
    expect(r.edits.map(e => [e.target.kind, e.blocks.map(b => (b.props as Blk).url)])).toEqual([["delete", []], ["insert", [OUT]]]);
  });
  it("a frame and a loading diagram of the note stay, new ones become code", async () => {
    const loading = "graph TD\n  A[<img src='https://example.com/x.png'>]";
    const note = [H("One"), FRAME("<p>old</p>"), { type: "mermaid", props: { code: loading } }, P("a")];
    const doc = await docWith(rt, note);
    const markdown = (await exportNoteForTransfer(rt, doc, new Map(), { fields })).lines.join("\n");
    const [frame, diagram] = [markdown.slice(markdown.indexOf("\n\n") + 2, markdown.indexOf("```mermaid")).trim(), markdown.slice(markdown.indexOf("```mermaid"), markdown.lastIndexOf("a")).trim()];
    const added = done(await planOf(doc, [{ in: "One", action: "add", markdown: [frame, frame.replaceAll("old", "new"), diagram, diagram.replaceAll("x.png", "y.png")].join("\n\n") }]));
    expect(added.edits.flatMap(e => e.blocks.map(b => b.type))).toEqual(["frame", "codeBlock", "mermaid", "codeBlock"]);
    expect(added.leftOut).toBe(0);
  });
});

describe("editPlan: links to notes", () => {
  const GONE = "00000000-0000-4000-8000-00000000dead";
  const PRIVATE = "00000000-0000-4000-8000-00000000beef";
  const G = "aaaaaaaa-1111-4111-8111-111111111111";
  const [OWN, TEAM] = ["5b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c90", "7b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c92"];
  const readable: VisibleNoteTarget[] = [
    { id: OWN, title: "Own | plan", slug: "own-plan", groupId: null, ownerHandle: "alice" },
    { id: TEAM, title: "Team plan", slug: "team-plan", groupId: G, ownerHandle: null },
  ];
  const wiki = (id: string, title: string): Blk => ({ type: "wikilink", props: { targetNoteId: id, snapshotTitle: title, label: "" } });
  const T = (text: string): Blk => ({ type: "text", text, styles: {} });
  const inlineOf = (v: unknown): string => {
    if (Array.isArray(v)) return v.map(inlineOf).join("");
    if (v === null || typeof v !== "object") return "";
    const o = v as Blk;
    if (o.type === "text") return String(o.text);
    if (o.type === "link") return `<${inlineOf(o.content)}|${String(o.href)}>`;
    if (o.type === "wikilink") return `<${String((o.props as Blk).snapshotTitle)}|${String((o.props as Blk).targetNoteId)}>`;
    return inlineOf(o.content) + inlineOf(o.children);
  };
  async function written(blocks: Blk[], edit: Omit<Ask, "in">, groupId?: string) {
    const r = done(await planOf(await docWith(rt, [H("One"), ...blocks]), [{ in: "One", ...edit }], { candidates: readable, ...(groupId === undefined ? {} : { groupId }) }));
    return r.edits.flatMap(e => (e.target.kind === "delete" ? ["(delete)"] : e.blocks.map(b => inlineOf(b))));
  }
  const instead = (find: string, markdown: string) => ({ action: "replace_text" as const, find, markdown });

  it.each<[string, string, string]>([
    ["a link to a missing note keeps its text", `See [the survey](/notes/${GONE}#b-1) now.`, "See the survey now."],
    ["a bare address of a missing note goes", `See this (/notes/${GONE}).`, "See this."],
    ["a bare address gets the title", `See /notes/${OWN}`, `See <Own | plan|${OWN}>`],
    ["one by owner and slug too", "See /n/alice/own-plan now", `See <Own | plan|${OWN}> now`],
  ])("%s", async (_what, markdown, expected) => {
    expect(await written([P("a"), P("b")], instead("a", markdown))).toEqual([expected]);
    expect(await written([P("a"), P("b")], { action: "add", markdown })).toEqual([expected]);
    expect(await written([E()], { action: "add", markdown })).toEqual([expected]);
  });

  it("in a group's note, only that group's notes get their title; no id or slug of another is left", async () => {
    const markdown = `See /notes/${OWN}, ${TEST_SITE}/n/alice/own-plan and /g/${G}/team-plan`;
    const [text] = await written([P("a")], instead("a", markdown), G);
    expect(text).toContain(`<Team plan|${TEAM}>`);
    expect(text).not.toMatch(new RegExp(`Own|own-plan|${OWN}`));
  });

  it("a link that the note already had stays, wherever the new text puts it", async () => {
    const note = [{ type: "paragraph", content: [T("Read "), wiki(PRIVATE, "Budget"), T(" first.")] }, P("Next")];
    const link = `[Budget](/notes/${PRIVATE})`;
    const kept = `<Budget|/notes/${PRIVATE}>`;
    expect(await written(note, instead(`Read ${link} first.`, `Read ${link} before [x](/notes/${GONE}).`), G)).toEqual([`Read ${kept} before x.`]);
    expect(await written(note, instead("Next", `As in ${link}`))).toEqual([`As in ${kept}`]);
    expect(await written(note, instead(" first", " last"))).toEqual([`Read ${kept} last.`]);
    // Only the title that the note shows may be told, not that a bare address could be opened.
    expect(await written(note, instead("Next", `As in /notes/${PRIVATE}`))).toEqual(["As in"]);
  });

  it("a link in a coloured paragraph, which is read as HTML, counts as one the note had", async () => {
    const note = [{ type: "paragraph", props: { textColor: "red" }, content: [T("Read "), wiki(PRIVATE, "Budget")] }, P("Next")];
    expect(await written(note, instead("Next", `As in [Budget](/notes/${PRIVATE})`))).toEqual([`As in <Budget|/notes/${PRIVATE}>`]);
  });

  it("a bare address that the note already had stays bare, in a group too", async () => {
    const note = [P(`Read /notes/${OWN} and /notes/${GONE} first.`), P("b")];
    expect(await written(note, instead(`Read /notes/${OWN} and /notes/${GONE} first.`, `Read /notes/${OWN} and /notes/${GONE} last.`), G)).toEqual([`Read /notes/${OWN} and /notes/${GONE} last.`]);
    expect(await written(note, instead("first", "last"), G)).toEqual([`Read /notes/${OWN} and /notes/${GONE} last.`]);
  });

  it("closes the hole with the text around the edit, and escapes a title in a table that is already there", async () => {
    expect(await written([P("Go there now.")], instead("there ", `/notes/${GONE} `))).toEqual(["Go now."]);
    expect(await written([P("Go there.")], instead(" there", ` /notes/${GONE}`))).toEqual(["Go."]);
    const table = { type: "table", content: { type: "tableContent", rows: [{ cells: ["a", "b"] }, { cells: ["left", "right"] }] } };
    const r = done(await planOf(await docWith(rt, [H("One"), table]), [{ in: "One", ...instead("left", `/notes/${OWN}`) }], { candidates: readable }));
    const rows = (r.edits[0]!.blocks[0]!.content as { rows: Array<{ cells: unknown[] }> }).rows;
    expect(rows[1]!.cells.map(inlineOf)).toEqual([`<Own | plan|${OWN}>`, "right"]);
  });

  it("leaves code alone, also when only the edit is inside the code block", async () => {
    expect(await written([P("a")], instead("a", `Call \`/notes/${GONE}\``))).toEqual([`Call /notes/${GONE}`]);
    expect(await written([CODE("x\n\ny\nz"), P("a")], instead("y", `get("/notes/${GONE}") [y](/notes/${GONE})`))).toEqual([`x\n\nget("/notes/${GONE}") [y](/notes/${GONE})\nz`]);
  });

  it("text that was nothing but such links changes nothing, and deletes nothing", async () => {
    const fake = `/notes/${GONE}`;
    expect(await written([P("a"), P("b")], instead("a", fake))).toEqual([]);
    expect(await written([B("a"), B("b")], instead("* a", `* ${fake}`))).toEqual([]);
    expect(await written([P("a"), P("b")], { action: "add", markdown: fake })).toEqual([]);
    expect(await written([E()], { action: "add", markdown: fake })).toEqual([]);
    expect(await written([P("a"), P("b")], instead("a", `a ${fake}`))).toEqual([]);
    expect(await written([P("a"), P("b")], { action: "add", markdown: `c\n\n${fake}` })).toEqual(["c"]);
    expect(await written([P("a"), P("b")], instead("a", `c\n\n${fake}`))).toEqual(["c"]);
    expect(await written([P("a"), P("b")], instead("b", `b\n\n${fake}`))).toEqual([]);
    const empty = await rt.runDoc("alice", { kind: "editPlan", state: Y.encodeStateAsUpdate(new Y.Doc()), owner: "alice", edits: [{ sectionId: "_top", action: "add", markdown: fake }], groupId: null, candidates: readable, siteOrigin: TEST_SITE, budgetMs: 60_000, fields }, { ask });
    expect(empty).toEqual({ ok: true, edits: [], unsplit: [], leftOut: 0 });
  });
});

describe("editTarget", () => {
  const targetOf = async (doc: Y.Doc, target: EditTarget): Promise<EditTargetResult> => {
    const r = await rt.runDoc("alice", { kind: "editTarget", state: Y.encodeStateAsUpdate(doc), target, fields }, { ask });
    if (r === "too_complex") throw new Error("too complex");
    return r;
  };
  async function scene(blocks: Blk[] = [P("a"), P("b"), P("c"), P("d"), IMG(OUT)]) {
    const doc = await docWith(rt, blocks);
    const { ids, fps } = topLevelSnapshot(frag(doc));
    const rewrite = (from: number, to: number): EditTarget => ({ kind: "rewrite", ids: ids.slice(from, to), fps: fps.slice(from, to) });
    return { doc, ids, rewrite, now: () => topLevelSnapshot(frag(doc)) };
  }
  it("nothing changed: the same target and its text", async () => {
    const s = await scene();
    const r = await targetOf(s.doc, s.rewrite(1, 3));
    expect(r).toMatchObject({ ok: true, changed: false, target: s.rewrite(1, 3) });
    expect(r.ok && r.markdown.trim()).toBe("b\n\nc");
    expect(r.ok && [...r.keep.media]).toEqual([OUT]);
  });
  it("the same blocks with changed text are a changed target", async () => {
    const s = await scene();
    const target = s.rewrite(1, 2);
    await withEditor(rt, s.doc, ed => void ed.updateBlock(s.ids[1]!, { content: "B" }));
    expect(await targetOf(s.doc, target)).toMatchObject({ ok: true, changed: true, target: { ids: [s.ids[1]], fps: [s.now().fps[1]] } });
  });
  it("changed text, a block put in between and one deleted: from the first to the last one left", async () => {
    const s = await scene();
    const target = s.rewrite(0, 3);
    await withEditor(rt, s.doc, ed => {
      ed.updateBlock(s.ids[0]!, { content: "A" });
      ed.insertBlocks([P("new")] as never, s.ids[0]!, "after");
      ed.removeBlocks([s.ids[2]!]);
    });
    const { ids, fps } = s.now();
    const r = await targetOf(s.doc, target);
    expect(r).toMatchObject({ ok: true, changed: true, target: { kind: "rewrite", ids: ids.slice(0, 3), fps: fps.slice(0, 3) } });
    expect(r.ok && r.markdown.trim()).toBe("A\n\nnew\n\nb");
  });
  it("an insert follows the side that is left, and `gone` when none is", async () => {
    const s = await scene();
    const [a, b, c, d] = s.ids as [string, string, string, string];
    expect(await targetOf(s.doc, { kind: "insert", prevId: a, nextId: b })).toMatchObject({ changed: false, markdown: "" });
    await withEditor(rt, s.doc, ed => ed.removeBlocks([b]));
    expect(await targetOf(s.doc, { kind: "insert", prevId: a, nextId: b })).toMatchObject({ changed: true, target: { kind: "insert", prevId: a, nextId: c } });
    expect(await targetOf(s.doc, { kind: "insert", prevId: b, nextId: d })).toMatchObject({ changed: true, target: { kind: "insert", prevId: c, nextId: d } });
    expect(await targetOf(s.doc, { kind: "insert", prevId: null, nextId: b })).toEqual({ ok: false, code: "gone" });
    expect(await targetOf(s.doc, { kind: "insert", prevId: null, nextId: null })).toEqual({ ok: false, code: "gone" });
    expect(await targetOf(s.doc, { kind: "delete", ids: [b], fps: ["x"] })).toEqual({ ok: false, code: "gone" });
  });
  it("an empty note is still where its first text goes", async () => {
    const target: EditTarget = { kind: "insert", prevId: null, nextId: null };
    expect(await targetOf(new Y.Doc(), target)).toMatchObject({ ok: true, changed: false, target });
    expect(await targetOf((await scene([E()])).doc, target)).toMatchObject({ ok: true, changed: false, target });
  });
});

// Golden for the read-path markdown: the same blocks read out byte-identically on server and web.
// Inputs are always written into the editor first and `ed.document` (the full blocks, the same shape as the real read path) is serialized: the data-* order of external HTML follows the key order of props.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { EditingRuntime } from "../../src/notes/editing/runtime.js";
import { EditorSession } from "../../src/notes/editing/session.js";
import { parseMarkdownForNote } from "../../src/notes/editing/markdown.js";
import { COLUMNS_OPEN_TAG, blocksToNoteMarkdown, columnOpenTag } from "@knotebook/shared";

const rt = new EditingRuntime({ baseUrl: "http://localhost/" }); rt.installGlobals();
type Ed = EditorSession["editor"];

// Same as editing-colors.test.ts: every open is `try/finally close()` (lease invariant).
const withSession = async <T>(fn: (ed: Ed) => T, doc = new Y.Doc()): Promise<T> => {
  const s = await EditorSession.open(rt, doc);
  try {
    return fn(s.editor);
  } finally {
    s.close();
  }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple
type AnyBlocks = any[];
const docWith = async (blocks: AnyBlocks): Promise<Y.Doc> => {
  const doc = new Y.Doc();
  await withSession(ed => {
    ed.replaceBlocks(ed.document, blocks);
  }, doc);
  return doc;
};

const ROUND_TRIPS = ["exact", "text", "skip", "reject:unsupported_columns", "reject:unsupported_size"] as const;
type GoldenCase = { id: string; roundTrip: (typeof ROUND_TRIPS)[number]; note?: string; blocks: AnyBlocks; markdown: string };
const goldens = JSON.parse(readFileSync(new URL("../../../../packages/shared/test-fixtures/note-markdown-goldens.json", import.meta.url), "utf8")) as { cases: GoldenCase[] };
const byId = (id: string): GoldenCase => {
  const c = goldens.cases.find(x => x.id === id);
  if (!c) throw new Error(`no golden ${id}`);
  return c;
};
const count = (s: string, sub: string) => s.split(sub).length - 1;

describe("note-markdown goldens (read-out)", () => {
  it("ids are unique and roundTrip is a known value", () => {
    const ids = goldens.cases.map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of goldens.cases) expect(ROUND_TRIPS, c.id).toContain(c.roundTrip);
  });

  it.each(goldens.cases.map(c => [c.id, c] as const))("%s", async (_id, c) => {
    const doc = await docWith(c.blocks);
    const md = await withSession(ed => blocksToNoteMarkdown(ed, ed.document), doc);
    expect(md, `${c.id} 實際：${JSON.stringify(md)}`).toBe(c.markdown);
  });

  // The markdown shape of columns rows: a row's markdown = the outer line + each column (open tag, blank line, the column content serialized alone, blank line, </div>) + </div>.
  it.each(["G1-cols-3", "G1-cols-4", "G1-cols-mixed"])("columns: %s is assembled from column contents serialized alone", async id => {
    const c = byId(id);
    const doc = await docWith(c.blocks);
    const expected = await withSession(ed => {
      const lines = [COLUMNS_OPEN_TAG];
      for (const col of ed.document[0].children) {
        lines.push(columnOpenTag(col.props.width as number), "");
        const inner = blocksToNoteMarkdown(ed, col.children).replace(/\n+$/, "");
        if (inner !== "") lines.push(inner, "");
        lines.push("</div>");
      }
      lines.push("</div>");
      return lines.join("\n") + "\n";
    }, doc);
    expect(expected).toBe(c.markdown);
  });

  it.each<[string, (md: string) => void]>([
    ["G1-cols-empty", md => expect(md).toContain('<div data-kb-column style="flex:1">\n\n</div>\n</div>')],
    ["G1-cols-5", md => expect(count(md, "<div data-kb-column ")).toBe(5)],
    ["G1-row-in-column", md => {
      expect(count(md, "data-kb-columns")).toBe(1);
      expect(count(md, "<div data-kb-column ")).toBe(2);
      expect(md).toContain('<p data-background-color="yellow">y</p>');
    }],
    ["G1-row-under-paragraph", md => expect(md).not.toContain("data-kb-")],
    ["G2-img-in-toggle-heading", md => {
      expect(md.trimEnd()).not.toContain("\n");
      expect(md).toContain('<figure><img alt="n" src="/api/uploads/00000000-0000-4000-8000-000000000001" width="300"></figure>');
      expect(md).not.toMatch(/data-preview-width|data-name/);
    }],
    ["G3-table-colwidth", md => {
      const [first, ...rest] = md.split("</tr>");
      expect(first).toContain('colwidth="120"');
      expect(first).toContain('colwidth="240"');
      expect(rest.join("")).not.toContain("colwidth");
      expect(md).not.toMatch(/colgroup|tbody/);
    }],
    ["G3-table-colspan-partial", md => expect(md).toContain('colspan="2" colwidth="120,"')],
    ["G3-table-colored-merged", md => expect(count(md, 'colwidth=","')).toBe(2)],
  ])("rule assertion: %s", (id, check) => check(byId(id).markdown));

  it("G0-control: only a table with column widths turns into HTML, the other paragraphs are identical to G0-plain character for character", () => {
    const plain = byId("G0-plain").markdown.split("\n\n");
    const ctl = byId("G0-control").markdown.split("\n\n");
    const ti = plain.findIndex(s => s.startsWith("| h1"));
    expect(ti).toBeGreaterThan(-1);
    expect(ctl).toHaveLength(plain.length);
    expect(ctl[ti]).toMatch(/^<table>/);
    expect(ctl.filter((_, i) => i !== ti)).toEqual(plain.filter((_, i) => i !== ti));
  });

  // NaN column widths saved via MCP round trips since #222 (JSON can't write NaN, so it is built in code).
  it("G3-nan-legacy: an existing NaN column width reads as an empty paragraph, identical to G3-table-colored-merged character for character", async () => {
    const base = byId("G3-table-colored-merged");
    const blocks = structuredClone(base.blocks);
    blocks[0].content.columnWidths = [NaN, NaN, undefined];
    const doc = await docWith(blocks);
    const [html, md] = await withSession(ed => [ed.blocksToHTMLLossy(ed.document), blocksToNoteMarkdown(ed, ed.document)], doc);
    expect(html).toContain('colwidth="NaN,NaN"');
    expect(md).not.toContain("NaN");
    expect(count(md, 'colwidth=","')).toBe(2);
    expect(md).toBe(base.markdown);
  });

  // A collaborator's client can write any value into the prop (BlockNote does not coerce it): the headless schema exports it like the web's.
  it.each([["a number", 42], ["an object", { a: 1 }]])("a math block whose tex is %s reads out as an empty ```math fence", async (_what, tex) => {
    const doc = await docWith([{ id: "m", type: "math", props: { tex } }]);
    const [stored, md] = await withSession(ed => [ed.document[0].props.tex, blocksToNoteMarkdown(ed, ed.document)] as const, doc);
    expect(stored, "precondition: the stored prop is still not a string").toEqual(tex);
    expect(md).toBe("```math\n```\n");
  });
});

// round-trip: each golden's markdown is written back as-is (parseMarkdownForNote, candidates always [], consistent with the read side not converting) -> written into a new document -> read again.
const ORIGIN = "http://localhost";
/** Block JSON without ids. */
const shape = (blocks: unknown): string => JSON.stringify(blocks, (k, v) => (k === "id" ? undefined : v));
const writeBack = (md: string) => withSession(ed => parseMarkdownForNote(ed, md, [], ORIGIN));
/** blocks are written into a new document through the real editor, then the read-back markdown and `ed.document` are returned. */
const readBack = async (blocks: AnyBlocks) => withSession(ed => [blocksToNoteMarkdown(ed, ed.document), ed.document] as const, await docWith(blocks));
const accepted = (id: string, r: Awaited<ReturnType<typeof writeBack>>): AnyBlocks => {
  if ("error" in r) throw new Error(`${id} 寫回被拒：${r.error}`);
  return r.blocks;
};

describe("note-markdown goldens (written back as-is, round trip)", () => {
  it.each(goldens.cases.map(c => [c.id, c] as const))("RT %s", async (_id, c) => {
    const r = await writeBack(c.markdown);
    if (c.roundTrip.startsWith("reject:")) {
      expect(r).toEqual({ error: c.roundTrip.slice("reject:".length) });
      return;
    }
    const [md2, doc2] = await readBack(accepted(c.id, r));
    if (c.roundTrip === "skip") {
      // Flattening kinds (invalid structure, merged cells of a pipe table) needn't equal the original, but converge after one write-back: md2 written back and read again is still md2
      const [md3] = await readBack(accepted(`${c.id}（第二輪）`, await writeBack(md2)));
      expect(md3, `${c.id} 第二輪：${JSON.stringify(md3)}`).toBe(md2);
      return;
    }
    expect(md2, `${c.id} 再讀：${JSON.stringify(md2)}`).toBe(c.markdown);
    if (c.roundTrip === "exact") {
      const [, docOrig] = await readBack(c.blocks);
      expect(shape(doc2)).toBe(shape(docOrig));
    }
  });

  it("RT G3-nan-legacy: reading an existing NaN column width and writing it back as-is is accepted, and the re-read markdown and structure equal G3-table-colored-merged", async () => {
    const base = byId("G3-table-colored-merged");
    const blocks = structuredClone(base.blocks);
    blocks[0].content.columnWidths = [NaN, NaN, undefined];
    const [md1] = await readBack(blocks);
    const [md2, doc2] = await readBack(accepted("G3-nan-legacy", await writeBack(md1)));
    expect(md2).toBe(base.markdown);
    const [, docBase] = await readBack(base.blocks);
    expect(shape(doc2)).toBe(shape(docBase));
  });

  it("RT G2-img-escape: the written-back name, caption and url equal the originals character for character", async () => {
    const c = byId("G2-img-escape");
    const p = accepted(c.id, await writeBack(c.markdown))[0].props;
    const o = c.blocks[0].props;
    expect([p.name, p.caption, p.url]).toEqual([o.name, o.caption, o.url]);
  });
});

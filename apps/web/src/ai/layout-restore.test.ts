import { describe, expect, it } from "vitest";
import {
  CONTINUE_WRITING_ACTION_ID,
  INLINE_IMAGE_DEFAULT_WIDTH,
  INSTRUCT_ACTION_ID,
  REWRITE_ACTION_ID,
  SUMMARIZE_ACTION_ID,
  findStructureError,
} from "@knotebook/shared";
import { createTestEditor, type AnyEditor } from "@/test/ai-host";
import { CB, H, IMG, P, integrity, mountEditor, row, withChildren, type PartialBlockLike } from "@/test/columns-fixtures";
import { captureAnchor } from "./anchor";
import { applyAiResult, parseAiResult, revertAiResult } from "./apply";
import { layoutLost, layoutNoticeOf, restoreLayout, type LayoutBlock } from "./layout-restore";

const U1 = "/api/uploads/11111111-1111-4111-8111-111111111111";
const U2 = "/api/uploads/22222222-2222-4222-8222-222222222222";
const REWRITE = { actionId: REWRITE_ACTION_ID };

function setup(doc: PartialBlockLike[]): { editor: AnyEditor; original: LayoutBlock[] } {
  const editor = createTestEditor(doc);
  return { editor, original: editor.document as LayoutBlock[] };
}

function parse(editor: AnyEditor, markdown: string): LayoutBlock[] {
  const parsed = parseAiResult(editor, markdown, { notes: [], placement: "top", replaced: editor.document });
  if ("empty" in parsed || "invalid" in parsed) throw new Error(`parse failed: ${JSON.stringify(parsed)}`);
  return parsed.blocks as LayoutBlock[];
}

type Shaped = { type: string; content?: unknown; props?: Record<string, unknown>; children?: Shaped[] };
function shapeOf(b: Shaped): string {
  if (b.type === "columnList") return `ROW[${(b.children ?? []).map(shapeOf).join(" | ")}]`;
  if (b.type === "column") return `COL${b.props?.width}(${(b.children ?? []).map(shapeOf).join(",")})`;
  const text = Array.isArray(b.content) && b.content.length ? ":" + b.content.map((c: { text?: string }) => c.text).join("") : "";
  const kids = b.children && b.children.length ? "{" + b.children.map(shapeOf).join(",") + "}" : "";
  return `${b.type}${text}${kids}`;
}
const shape = (blocks: readonly LayoutBlock[]) => blocks.map(shapeOf).join("  ");

const table = (id: string, columnWidths: (number | undefined)[] | undefined, cells: unknown[][] = [["a", "b"]]): PartialBlockLike =>
  ({
    id,
    type: "table",
    content: { type: "tableContent", ...(columnWidths ? { columnWidths } : {}), rows: cells.map((c) => ({ cells: c })) },
  }) as unknown as PartialBlockLike;
const cellImg = (url: string, width: number) => [{ type: "inlineImage", props: { url, name: "c", width } }];
const widthsOf = (b: LayoutBlock | undefined) => (b?.content as { columnWidths: unknown[] }).columnWidths;
const cellImgWidth = (b: LayoutBlock | undefined) =>
  ((b?.content as { rows: { cells: { content: { props: { width: number } }[] }[] }[] }).rows[0]!.cells[0]!.content[0]!.props.width);

describe("parser facts the restore relies on", () => {
  it("an image or video written without a width parses with no previewWidth; a cell <img> without one gets the inline default; a table without colwidth has only empty column widths", () => {
    const { editor } = setup([P("x")]);
    const blocks = parse(editor, `![a](${U1})\n\n<video src="${U1}"></video>\n\n| a | b |\n| - | - |\n| <img src="${U1}"> | d |`);
    expect(blocks.map((b) => b.type)).toEqual(["image", "video", "table"]);
    expect(blocks[0]!.props).not.toHaveProperty("previewWidth");
    expect(blocks[1]!.props).not.toHaveProperty("previewWidth");
    expect(widthsOf(blocks[2])).toEqual([undefined, undefined]);
    const img = (blocks[2]!.content as { rows: { cells: { content: { props: { width: number } }[] }[] }[] }).rows[1]!.cells[0]!.content[0]!;
    expect(img.props.width).toBe(INLINE_IMAGE_DEFAULT_WIDTH);
  });
});

describe("restoreLayout: widths", () => {
  it("image and video with the original's url and no width take the original width; the n-th copy of a url takes the n-th original's", () => {
    const { editor, original } = setup([
      IMG("a", 300),
      { id: "v", type: "video", props: { url: U2, previewWidth: 640 } },
      { id: "b", type: "image", props: { url: "/api/uploads/xb", previewWidth: 120 } },
      { id: "b2", type: "image", props: { url: "/api/uploads/xb", previewWidth: 220 } },
    ]);
    const result = parse(editor, `![a](/api/uploads/xa)\n\n<video src="${U2}"></video>\n\n![b](/api/uploads/xb)\n\n![b](/api/uploads/xb)\n\n![c](/api/uploads/xc)`);
    const out = restoreLayout(original, result, REWRITE);
    expect(out.rewrapped).toBe(false);
    expect(out.blocks.map((b) => b.props?.previewWidth)).toEqual([300, 640, 120, 220, undefined]);
    expect(result[0]!.props).not.toHaveProperty("previewWidth"); // input untouched
  });

  it("a width the model wrote is kept", () => {
    const { editor, original } = setup([IMG("a", 300)]);
    const result = parse(editor, `<figure><img alt="a" src="/api/uploads/xa" width="500"></figure>`);
    expect(restoreLayout(original, result, REWRITE).blocks[0]!.props?.previewWidth).toBe(500);
  });

  it("cell image: the parser's default width takes the original's width; an original at the default or a width the model wrote is left", () => {
    const { editor, original } = setup([table("t1", undefined, [[cellImg(U1, 90), cellImg(U2, INLINE_IMAGE_DEFAULT_WIDTH)]])]);
    const restored = restoreLayout(original, parse(editor, `| <img src="${U1}"> | <img src="${U2}" width="200"> |\n| - | - |\n| x | y |`), REWRITE).blocks;
    expect(cellImgWidth(restored[0])).toBe(90);
    const rows = (restored[0]!.content as { rows: { cells: { content: { props: { width: number } }[] }[] }[] }).rows;
    expect(rows[0]!.cells[1]!.content[0]!.props.width).toBe(200);
    const atDefault = restoreLayout(original, parse(editor, `| <img src="${U2}"> | b |\n| - | - |\n| x | y |`), REWRITE).blocks;
    expect(cellImgWidth(atDefault[0])).toBe(INLINE_IMAGE_DEFAULT_WIDTH);
    const written = restoreLayout(original, parse(editor, `| <img src="${U1}" width="200"> | b |\n| - | - |\n| x | y |`), REWRITE).blocks;
    expect(cellImgWidth(written[0])).toBe(200);
  });

  it("tables pair by order: same table count and column count and no widths in the result -> original widths; widths the model wrote are kept", () => {
    const { editor, original } = setup([table("t1", [120, 200]), P("x"), table("t2", [80, 90, 100], [["a", "b", "c"]])]);
    const out = restoreLayout(original, parse(editor, `| a | b |\n| - | - |\n\nx\n\n| a | b | c |\n| - | - | - |`), REWRITE).blocks;
    expect(widthsOf(out[0])).toEqual([120, 200]);
    expect(widthsOf(out[2])).toEqual([80, 90, 100]);
    const written = restoreLayout(original, parse(editor, `<table><tr><td colwidth="300">a</td><td>b</td></tr></table>\n\nx\n\n| a | b | c |\n| - | - | - |`), REWRITE).blocks;
    expect(widthsOf(written[0])).toEqual([300, undefined]);
  });

  it("tables: a different table count or column count leaves the result's tables without widths", () => {
    const { editor, original } = setup([table("t1", [120, 200]), table("t2", [80, 90])]);
    const fewer = restoreLayout(original, parse(editor, `| a | b |\n| - | - |`), REWRITE).blocks;
    expect(widthsOf(fewer[0])).toEqual([undefined, undefined]);
    const cols = restoreLayout(original, parse(editor, `| a | b | c |\n| - | - | - |\n\n| a | b |\n| - | - |`), REWRITE).blocks;
    expect(widthsOf(cols[0])).toEqual([undefined, undefined, undefined]);
    expect(widthsOf(cols[1])).toEqual([80, 90]);
  });

  it("fractional or out-of-range stored widths are restored rounded and clamped, so the result passes the write check", () => {
    const { editor, original } = setup([
      IMG("a", 312.5),
      { id: "v", type: "video", props: { url: U2, previewWidth: 5000 } },
      table("t1", [120.5, undefined], [[cellImg(U1, 90.4), "b"]]),
    ]);
    const out = restoreLayout(original, parse(editor, `![a](/api/uploads/xa)\n\n<video src="${U2}"></video>\n\n| <img src="${U1}"> | b |\n| - | - |`), REWRITE).blocks;
    expect(out[0]!.props?.previewWidth).toBe(313);
    expect(out[1]!.props?.previewWidth).toBe(4000);
    expect(widthsOf(out[2])).toEqual([121, undefined]);
    expect(cellImgWidth(out[2])).toBe(90);
    expect(findStructureError(out, "top", "http://localhost/")).toBeNull();
  });

  it("the same url once with and once without a width: each copy takes its own original's, and nothing counts as lost", () => {
    const { editor, original } = setup([IMG("a", 300), { id: "a2", type: "image", props: { url: "/api/uploads/xa", name: "a" } }]);
    const out = restoreLayout(original, parse(editor, "![a](/api/uploads/xa)\n\n![a](/api/uploads/xa)"), REWRITE);
    expect(out.blocks.map((b) => b.props?.previewWidth)).toEqual([300, undefined]);
    expect(layoutLost(original, out.blocks)).toBe(false);
  });
});

describe("restoreLayout: re-wrapping columns", () => {
  const TWO = () => [P("x", "x"), row([[P("a", "a1")], [P("b", "b1"), P("q", "q1")]], "r", [1, 1.5]), P("z", "z")];

  it("result without columns whose blocks line up with the original's: rebuilt with the original widths and row / column ids", () => {
    const { editor, original } = setup(TWO());
    const result = parse(editor, "X\n\nA\n\nB\n\nQ\n\nZ");
    const out = restoreLayout(original, result, REWRITE);
    expect(out.rewrapped).toBe(true);
    expect(shape(out.blocks)).toBe("paragraph:X  ROW[COL1(paragraph:A) | COL1.5(paragraph:B,paragraph:Q)]  paragraph:Z");
    expect(out.blocks[1]!.id).toBe("r");
    expect(out.blocks[1]!.children!.map((c) => c.id)).toEqual(["rc0", "rc1"]);
    expect(out.blocks[1]!.children![1]!.children![0]).toBe(result[2]); // the result's own block, not a copy of the original
  });

  it("works for any action other than Summarize and Continue writing (Instruct too)", () => {
    const { editor, original } = setup(TWO());
    expect(restoreLayout(original, parse(editor, "X\n\nA\n\nB\n\nQ\n\nZ"), { actionId: INSTRUCT_ACTION_ID }).rewrapped).toBe(true);
    expect(restoreLayout(original, parse(editor, "X\n\nA\n\nB\n\nQ\n\nZ"), { actionId: "custom-action" }).rewrapped).toBe(true);
  });

  it("count mismatch (a block merged or added) -> unchanged", () => {
    const { editor, original } = setup(TWO());
    for (const md of ["X\n\nA B\n\nQ\n\nZ", "X\n\nA\n\nB\n\nQ\n\nZ\n\nmore"]) {
      const result = parse(editor, md);
      const out = restoreLayout(original, result, REWRITE);
      expect(out.rewrapped).toBe(false);
      expect(out.blocks).toBe(result);
    }
  });

  it("type mismatch -> unchanged: heading vs paragraph, another list type, code vs paragraph, an image with another src", () => {
    const cases: [PartialBlockLike[], string][] = [
      [[H("t", "h"), row([[P("a", "a1")], [P("b", "b1")]], "r")], "T\n\nA\n\nB"],
      [[row([[{ id: "l", type: "bulletListItem", content: "a" }], [P("b", "b1")]], "r")], "1. A\n\nB"],
      [[row([[CB("c", "x")], [P("b", "b1")]], "r")], "A\n\nB"],
      [[row([[IMG("i", 200)], [P("b", "b1")]], "r")], "![i](/api/uploads/other)\n\nB"],
    ];
    for (const [doc, md] of cases) {
      const { editor, original } = setup(doc);
      expect(restoreLayout(original, parse(editor, md), REWRITE).rewrapped).toBe(false);
    }
  });

  it("matching heading, list item, code, table and image (same src) are re-wrapped", () => {
    const { editor, original } = setup([
      row([[H("t", "h"), { id: "l", type: "bulletListItem", content: "a" }], [CB("c", "x"), table("t1", [100, 100]), IMG("i", 200)]], "r"),
    ]);
    const out = restoreLayout(original, parse(editor, "# T\n\n- A\n\n```\ny\n```\n\n| a | b |\n| - | - |\n\n![i](/api/uploads/xi)"), REWRITE);
    expect(out.rewrapped).toBe(true);
    expect(shape(out.blocks)).toBe("ROW[COL1(heading:T,bulletListItem:A) | COL1(codeBlock:y,table,image)]");
    const col2 = out.blocks[0]!.children![1]!.children!;
    expect(widthsOf(col2[1])).toEqual([100, 100]);
    expect(col2[2]!.props?.previewWidth).toBe(200);
  });

  it("empty paragraphs are not slots, at the top level or in a column", () => {
    const { editor, original } = setup([P("", "e0"), row([[P("a", "a1"), P("", "e1")], [P("b", "b1")]], "r"), P("", "e2")]);
    const out = restoreLayout(original, parse(editor, "A\n\nB"), REWRITE);
    expect(out.rewrapped).toBe(true);
    expect(shape(out.blocks)).toBe("ROW[COL1(paragraph:A) | COL1(paragraph:B)]");
  });

  it("a column with no slots keeps one empty paragraph (its own, same id)", () => {
    const { editor, original } = setup([row([[P("a", "a1")], [P("", "e1"), P("", "e2")]], "r")]);
    const out = restoreLayout(original, parse(editor, "A"), REWRITE);
    expect(out.rewrapped).toBe(true);
    expect(shape(out.blocks)).toBe("ROW[COL1(paragraph:A) | COL1(paragraph)]");
    expect(out.blocks[0]!.children![1]!.children!.map((b) => b.id)).toEqual(["e1"]);
  });

  it("nested children: an original's indented blocks are not slots; the result's indented blocks go along with their parent", () => {
    const { editor, original } = setup([row([[withChildren(P("p", "p1"), [P("c", "c1")])], [P("b", "b1")]], "r")]);
    const flat = restoreLayout(original, parse(editor, "P\n\nB"), REWRITE);
    expect(flat.rewrapped).toBe(true);
    expect(shape(flat.blocks)).toBe("ROW[COL1(paragraph:P) | COL1(paragraph:B)]");
    const { editor: e2, original: o2 } = setup([row([[{ id: "l", type: "bulletListItem", content: "p" }], [P("b", "b1")]], "r")]);
    const nested = restoreLayout(o2, parse(e2, "- P\n  - C\n\nB"), REWRITE);
    expect(nested.rewrapped).toBe(true);
    expect(shape(nested.blocks)).toBe("ROW[COL1(bulletListItem:P{bulletListItem:C}) | COL1(paragraph:B)]");
  });

  it("a heading carrying knowledge is never moved into a column", () => {
    const { original } = setup([row([[H("t", "h")], [P("b", "b1")]], "r")]);
    const result: LayoutBlock[] = [
      { id: "n1", type: "heading", props: { level: 1, knowledgeId: "kn-1" }, content: [{ type: "text", text: "T", styles: {} }], children: [] },
      { id: "n2", type: "paragraph", props: {}, content: [{ type: "text", text: "B", styles: {} }], children: [] },
    ];
    expect(restoreLayout(original, result, REWRITE).rewrapped).toBe(false);
  });

  it("a heading carrying knowledge outside a column still lets the row be rebuilt", () => {
    const { original } = setup([{ id: "h", type: "heading", props: { level: 1, knowledgeId: "kn-1" }, content: "T" } as PartialBlockLike, row([[P("a", "a1")], [P("b", "b1")]], "r")]);
    const result: LayoutBlock[] = [
      { id: "n1", type: "heading", props: { level: 1, knowledgeId: "kn-1" }, content: [{ type: "text", text: "T", styles: {} }], children: [] },
      { id: "n2", type: "paragraph", props: {}, content: [{ type: "text", text: "A", styles: {} }], children: [] },
      { id: "n3", type: "paragraph", props: {}, content: [{ type: "text", text: "B", styles: {} }], children: [] },
    ];
    const out = restoreLayout(original, result, REWRITE);
    expect(out.rewrapped).toBe(true);
    expect(out.blocks[0]).toBe(result[0]);
  });

  it("Summarize and Continue writing never re-wrap, but widths are still restored", () => {
    const { editor, original } = setup([row([[IMG("a", 300)], [P("b", "b1")]], "r")]);
    for (const actionId of [SUMMARIZE_ACTION_ID, CONTINUE_WRITING_ACTION_ID]) {
      const out = restoreLayout(original, parse(editor, "![a](/api/uploads/xa)\n\nB"), { actionId });
      expect(out.rewrapped).toBe(false);
      expect(shape(out.blocks)).toBe("image  paragraph:B");
      expect(out.blocks[0]!.props?.previewWidth).toBe(300);
    }
  });

  it("a rebuilt row that reuses the original ids applies and reverts cleanly in a collaborative editor (no duplicate or missing ids)", () => {
    const host = mountEditor(TWO(), { collab: true });
    try {
      const { editor } = host;
      const original = editor.document.filter((b) => b.id === "r") as LayoutBlock[];
      const out = restoreLayout(original, parse(editor, "A\n\nB\n\nQ"), REWRITE);
      expect(out.rewrapped).toBe(true);
      const anchor = captureAnchor(editor, "note-1", ["r"]);
      const prepared = { blocks: out.blocks as never[], unboundCount: 0, ignoredKnowledge: [], leftOut: 0 };
      const applied = applyAiResult(editor, anchor, prepared);
      if (!applied.ok) throw new Error(applied.reason);
      expect(applied.insertedIds).toEqual(["r"]);
      expect(shapeOf(editor.document[1] as Shaped)).toBe("ROW[COL1(paragraph:A) | COL1.5(paragraph:B,paragraph:Q)]");
      expect(integrity(editor)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });
      expect(revertAiResult(editor, captureAnchor(editor, "note-1", applied.insertedIds), applied.replacedSnapshot)).toBe("ok");
      expect(shape(editor.document as LayoutBlock[])).toBe("paragraph:x  ROW[COL1(paragraph:a) | COL1.5(paragraph:b,paragraph:q)]  paragraph:z");
      expect(integrity(editor)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });
    } finally {
      host.destroy();
    }
  });

  it("a result that keeps a row is never re-wrapped", () => {
    const { editor, original } = setup([P("x", "x"), row([[P("a", "a1")], [P("b", "b1")]], "r")]);
    const result = parse(editor, `<div data-kb-columns style="display:flex;gap:16px">\n<div data-kb-column style="flex:1">\n\nA\n\n</div>\n<div data-kb-column style="flex:1">\n\nB\n\n</div>\n</div>`);
    expect(restoreLayout(original, result, REWRITE).rewrapped).toBe(false);
  });
});

describe("layoutNoticeOf", () => {
  it("kept -> null; re-wrapped -> restored; widths-only restore -> null", () => {
    const { editor, original } = setup([row([[IMG("a", 300)], [P("b", "b1")]], "r", [1, 2])]);
    expect(layoutNoticeOf(original, original, false)).toBeNull();
    const rewrapped = restoreLayout(original, parse(editor, "![a](/api/uploads/xa)\n\nB"), REWRITE);
    expect(layoutNoticeOf(original, rewrapped.blocks, rewrapped.rewrapped)).toBe("restored");
    const { editor: e2, original: o2 } = setup([IMG("a", 300), table("t", [100, 120])]);
    const widthsOnly = restoreLayout(o2, parse(e2, "![a](/api/uploads/xa)\n\n| a | b |\n| - | - |"), REWRITE);
    expect(widthsOnly.rewrapped).toBe(false);
    expect(layoutNoticeOf(o2, widthsOnly.blocks, widthsOnly.rewrapped)).toBeNull();
  });

  it("lost: fewer rows, fewer columns, fewer sized tables, an original image or cell image shown without its width", () => {
    const { editor, original } = setup([row([[P("a", "a1")], [P("b", "b1")], [P("c", "c1")]], "r")]);
    expect(layoutNoticeOf(original, parse(editor, "A"), false)).toBe("lost");
    const twoCols = parse(editor, `<div data-kb-columns style="display:flex;gap:16px">\n<div data-kb-column style="flex:1">\n\nA\n\n</div>\n<div data-kb-column style="flex:1">\n\nB\n\n</div>\n</div>`);
    expect(layoutNoticeOf(original, twoCols, false)).toBe("lost");
    const { editor: e4, original: o4 } = setup([row([[P("a", "a1")], [P("b", "b1")]], "r"), row([[P("c", "c1")], [P("d", "d1")]], "s")]);
    const col = (t: string) => `<div data-kb-column style="flex:1">\n\n${t}\n\n</div>`;
    const oneRow = parse(e4, `<div data-kb-columns style="display:flex;gap:16px">\n${["A", "B", "C", "D"].map(col).join("\n")}\n</div>`);
    expect(layoutNoticeOf(o4, oneRow, false)).toBe("lost"); // two rows merged into one, same column count
    const { editor: e2, original: o2 } = setup([table("t", [100, 120]), IMG("a", 300), table("t2", undefined, [[cellImg(U1, 90), "b"]])]);
    expect(layoutLost(o2, parse(e2, `| a | b |\n| - | - |\n\n<figure><img src="/api/uploads/xa" width="300"></figure>\n\n<table><tr><td><img src="${U1}" width="90"></td><td>b</td></tr></table>`))).toBe(true);
    expect(layoutLost(o2, parse(e2, `<table><tr><td colwidth="100">a</td><td>b</td></tr></table>\n\n![a](/api/uploads/xa)\n\n<table><tr><td><img src="${U1}" width="90"></td><td>b</td></tr></table>`))).toBe(true);
    expect(layoutLost(o2, parse(e2, `<table><tr><td colwidth="100">a</td><td>b</td></tr></table>\n\n<figure><img src="/api/uploads/xa" width="300"></figure>\n\n| <img src="${U1}"> | b |\n| - | - |`))).toBe(true);
    expect(layoutLost(o2, parse(e2, `<table><tr><td colwidth="100">a</td><td>b</td></tr></table>\n\n<figure><img src="/api/uploads/xa" width="300"></figure>\n\n<table><tr><td><img src="${U1}" width="90"></td><td>b</td></tr></table>`))).toBe(false);
    expect(layoutLost(o2, parse(e2, "only text"))).toBe(false); // the sized table is gone altogether, which the preview shows
  });

  it("an element the result drops altogether is not a lost size, for images, cell images and tables alike; one that stays without its size is", () => {
    const { editor: e1, original: o1 } = setup([IMG("a", 300), P("x")]);
    expect(layoutLost(o1, parse(e1, "an image dropped altogether"))).toBe(false);
    expect(layoutLost(o1, parse(e1, "![a](/api/uploads/xa)"))).toBe(true);
    const { editor: e2, original: o2 } = setup([table("t", undefined, [[cellImg(U1, 90), "b"]])]);
    expect(layoutLost(o2, parse(e2, `| <img src="${U1}"> | b |\n| - | - |`))).toBe(true); // the image stays, its size is gone
    expect(layoutLost(o2, parse(e2, "| a | b |\n| - | - |"))).toBe(false); // the cell image is gone altogether
    expect(layoutLost(o2, parse(e2, "no table any more"))).toBe(false);
    const { editor: e3, original: o3 } = setup([table("t", [100, 120])]);
    expect(layoutLost(o3, parse(e3, "no table any more"))).toBe(false);
    expect(layoutLost(o3, parse(e3, "| a | b |\n| - | - |"))).toBe(true);
    const { editor: e5, original: o5 } = setup([IMG("a", 300), { id: "a2", type: "image", props: { url: "/api/uploads/xa", name: "a" } }]);
    expect(layoutLost(o5, parse(e5, '<figure><img src="/api/uploads/xa" width="300"></figure>'))).toBe(false);
  });

  it("a cell image stored a fraction away from the default width is not lost when the result comes back at the default", () => {
    for (const stored of [159.6, 160.2]) {
      const { editor, original } = setup([table("t", undefined, [[cellImg(U1, stored), "b"]])]);
      const out = restoreLayout(original, parse(editor, `| <img src="${U1}"> | b |\n| - | - |`), REWRITE);
      expect(cellImgWidth(out.blocks[0]), String(stored)).toBe(INLINE_IMAGE_DEFAULT_WIDTH);
      expect(layoutLost(original, out.blocks), String(stored)).toBe(false);
    }
    const { editor, original } = setup([table("t", undefined, [[cellImg(U1, 161.2), "b"]])]);
    expect(layoutLost(original, parse(editor, `| <img src="${U1}"> | b |\n| - | - |`))).toBe(true);
  });

  it("original column widths that are zero, negative or not finite are restored as no width, so the result passes the write check", () => {
    const { editor, original } = setup([table("t1", [120, 0, -5, Number.NaN, Number.POSITIVE_INFINITY], [["a", "b", "c", "d", "e"]])]);
    const out = restoreLayout(original, parse(editor, "| a | b | c | d | e |\n| - | - | - | - | - |"), REWRITE).blocks;
    expect(widthsOf(out[0])).toEqual([120, undefined, undefined, undefined, undefined]);
    expect(findStructureError(out, "top", "http://localhost/")).toBeNull();
  });
});

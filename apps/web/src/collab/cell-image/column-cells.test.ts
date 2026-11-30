import { afterEach, describe, expect, it } from "vitest";
import { mountEditor, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImagePositions, cellImageUrl } from "@/test/cell-image-fixtures";
import { cellAt, cellsInColumn, columnWidthOf } from "./column-cells";
import type { PMNode } from "./node-view";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

type Cell = string | { text?: string; image?: boolean; colspan?: number; rowspan?: number };

function table(rows: Cell[][], columnWidths?: (number | undefined)[]): PartialBlockLike {
  const cell = (c: Cell) => {
    const spec = typeof c === "string" ? { text: c } : c;
    const content: unknown[] = [];
    if (spec.text) content.push({ type: "text", text: spec.text, styles: {} });
    if (spec.image) content.push({ type: "inlineImage", props: { url: cellImageUrl(1), width: 100 } });
    const props: Record<string, number> = {};
    if (spec.colspan) props.colspan = spec.colspan;
    if (spec.rowspan) props.rowspan = spec.rowspan;
    return { type: "tableCell", content, props };
  };
  return {
    type: "table",
    content: { type: "tableContent", ...(columnWidths ? { columnWidths } : {}), rows: rows.map((cells) => ({ cells: cells.map(cell) })) },
  } as PartialBlockLike;
}

function setup(blocks: PartialBlockLike[]) {
  const mounted = mountEditor(blocks);
  cleanups.push(() => mounted.destroy());
  const editor = mounted.editor;
  const doc = editor.prosemirrorState.doc as unknown as PMNode;
  let tablePos = -1;
  doc.descendants((node, pos) => {
    if (tablePos === -1 && node.type.name === "table") tablePos = pos;
  });
  return { editor, doc, tablePos, table: doc.nodeAt(tablePos)! };
}

const texts = (slots: { node: PMNode }[]) => slots.map((s) => s.node.textContent);

function textPos(editor: AnyEditor, text: string): number {
  let at = -1;
  editor.prosemirrorState.doc.descendants((node, pos) => {
    if (at === -1 && node.isText && node.text === text) at = pos;
  });
  return at;
}

describe("table column cells", () => {
  it("CC1 a 3x3 table without merged cells: column 1 is the three cells in its column, top to bottom", () => {
    const { doc, table: t, tablePos, editor } = setup([
      table([
        ["a1", "b1", "c1"],
        ["a2", "b2", "c2"],
        ["a3", "b3", "c3"],
      ]),
    ]);
    const column = cellsInColumn(t, tablePos, 1);
    expect(texts(column)).toEqual(["b1", "b2", "b3"]);
    for (const slot of column) {
      expect(doc.nodeAt(slot.pos)).toBe(slot.node);
      expect(slot.colStart).toBe(1);
      expect(slot.colspan).toBe(1);
    }
    const hit = cellAt(doc, textPos(editor, "c2"));
    expect(hit?.tablePos).toBe(tablePos);
    expect(hit?.cell.node.textContent).toBe("c2");
    expect(hit?.cell.colStart).toBe(2);
    expect(cellAt(doc, 0)).toBeNull();
  });

  it("CC2 a colspan=2 cell in the first row and a rowspan=2 cell in the second: column starts and column cells follow the merged grid", () => {
    const { doc, table: t, tablePos, editor } = setup([
      table([
        [{ text: "A", colspan: 2, image: true }, "B"],
        [{ text: "C", rowspan: 2 }, "D", "E"],
        ["F", "G"],
      ]),
    ]);
    expect(texts(cellsInColumn(t, tablePos, 0))).toEqual(["A", "C"]);
    expect(texts(cellsInColumn(t, tablePos, 1))).toEqual(["A", "D", "F"]);
    expect(texts(cellsInColumn(t, tablePos, 2))).toEqual(["B", "E", "G"]);
    const f = cellAt(doc, textPos(editor, "F"))!.cell;
    expect([f.colStart, f.colspan]).toEqual([1, 1]);
    const image = cellAt(doc, cellImagePositions(editor)[0]!)!.cell;
    expect(image.node.textContent).toBe("A");
    expect([image.colStart, image.colspan]).toEqual([0, 2]);
  });

  it("CC3 a merged cell without widths (colwidth ','): both its columns have no width; a sized table reports each column's own segment", () => {
    const unsized = setup([table([[{ text: "A", colspan: 2 }], ["x", "y"]])]);
    const merged = unsized.table.child(0).child(0);
    expect(merged.attrs.colwidth).toHaveLength(2);
    const td = unsized.editor.prosemirrorView!.nodeDOM(unsized.tablePos + 2) as HTMLElement;
    expect(td.tagName).toBe("TD");
    expect(td.getAttribute("colwidth")).toBe(",");
    expect(columnWidthOf(unsized.table, 0)).toBeNull();
    expect(columnWidthOf(unsized.table, 1)).toBeNull();
    const sized = setup([table([[{ text: "A", colspan: 2 }, "B", "C"], ["w", "x", "y", "z"]], [120, 100, 80, undefined])]);
    expect(columnWidthOf(sized.table, 0)).toBe(120);
    expect(columnWidthOf(sized.table, 1)).toBe(100);
    expect(columnWidthOf(sized.table, 2)).toBe(80);
    expect(columnWidthOf(sized.table, 3)).toBeNull();
    expect(columnWidthOf(sized.table, 4)).toBeNull();
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view and nodes directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it } from "vitest";
import { P, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImageCollabPair, cellImagePositions, cellImageUrl } from "@/test/cell-image-fixtures";
import { commitCellImageResize } from "./resize";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const text = (t: string) => [{ type: "text", text: t, styles: {} }];
const TABLE = {
  id: "t",
  type: "table",
  content: {
    type: "tableContent",
    columnWidths: [200, 150],
    rows: [{ cells: [[{ type: "inlineImage", props: { url: cellImageUrl(1) } }], text("b1")] }, { cells: [text("a2"), text("b2")] }],
  },
} as PartialBlockLike;

function cellText(editor: AnyEditor, row: number, col: number): string {
  let table: any = null;
  editor.prosemirrorState.doc.descendants((node: any) => {
    if (!table && node.type.name === "table") table = node;
  });
  return table.child(row).child(col).textContent;
}

const colwidthsOfColumn0 = (editor: AnyEditor) => {
  const out: unknown[] = [];
  editor.prosemirrorState.doc.descendants((node: any) => {
    if (node.type.name === "tableRow") out.push(node.child(0).attrs.colwidth);
  });
  return out;
};

describe("cell image resize in collaboration", () => {
  it("CR-CO1 a resize that widens a column, released while the other client types in another cell of that column, keeps the typed text and converges", async () => {
    const { a, b, sync, destroy } = await cellImageCollabPair([P("x"), TABLE]);
    cleanups.push(destroy);
    expect(cellText(b, 1, 0)).toBe("a2");

    const at = cellImagePositions(a)[0]!;
    commitCellImageResize(a, at, 260, 22);
    let typeAt = -1;
    b.prosemirrorState.doc.descendants((node: any, pos: number) => {
      if (typeAt === -1 && node.isText && node.text === "a2") typeAt = pos + 2;
    });
    const view = b.prosemirrorView!;
    view.dispatch(view.state.tr.insertText("BB", typeAt));
    await sync();

    expect(cellText(a, 1, 0)).toBe("a2BB");
    expect(cellText(b, 1, 0)).toBe("a2BB");
    expect(a.prosemirrorState.doc.nodeAt(cellImagePositions(a)[0]!)!.attrs.width).toBe(260);
    expect(colwidthsOfColumn0(a)).toEqual([[282], [282]]);
    expect(JSON.stringify(b.prosemirrorState.doc.toJSON())).toBe(JSON.stringify(a.prosemirrorState.doc.toJSON()));
  });
});

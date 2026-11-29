import { afterEach, describe, expect, it } from "vitest";
import { INLINE_IMAGE_TYPE } from "@knotebook/shared";
import { P, integrity, textPos, textSelection, type AnyEditor } from "@/test/columns-fixtures";
import { cellImageCollabPair, cellImageUrl, tableWithImages } from "@/test/cell-image-fixtures";
import { insertInlineImages } from "./insert";

let destroy: (() => void) | undefined;
afterEach(() => {
  destroy?.();
  destroy = undefined;
});

const typeAt = (editor: AnyEditor, pos: number, text: string) => {
  const view = editor.prosemirrorView!;
  view.dispatch(view.state.tr.setSelection(textSelection(editor, pos) as never));
  view.dispatch(view.state.tr.insertText(text, pos, pos));
};

/** Every table cell as a list of its text and `img:<url>` items, from the ProseMirror document. */
const cellsOf = (editor: AnyEditor): string[][] => {
  const out: string[][] = [];
  editor.prosemirrorView!.state.doc.descendants((node) => {
    if (node.type.name !== "tableParagraph") return true;
    const items: string[] = [];
    node.forEach((c) => void items.push(c.isText ? c.text! : `img:${String(c.attrs.url)}:${String(c.attrs.width)}`));
    out.push(items);
    return false;
  });
  return out;
};

describe("two clients inserting a cell image", () => {
  it("CN-CO1 one inserts an image mid-cell while the other types in the same cell and in another cell", async () => {
    const pair = await cellImageCollabPair([P("top", "p1"), tableWithImages([["xy", "pq"]], "t1"), P("end", "p2")]);
    destroy = pair.destroy;
    const { a, b, sync } = pair;
    const img = cellImageUrl(1);

    expect(insertInlineImages(a, textPos(a, "xy", 1), [{ url: img, name: "pic", width: 160 }])).toBe(true);
    typeAt(b, textPos(b, "xy", 2), "Q");
    typeAt(b, textPos(b, "xyQ", 0), "H");
    typeAt(b, textPos(b, "pq", 0), "R");
    await sync();

    // The insert splits the cell's Y text in two, so a character typed at the old end of the text lands in the left piece, before the image.
    const expected = [["HxQ", `img:${img}:160`, "y"], ["Rpq"]];
    expect(cellsOf(a)).toEqual(expected);
    expect(cellsOf(b)).toEqual(expected);
    expect(a.document).toEqual(b.document);
    const typed = a.prosemirrorView!.state.doc;
    let images = 0;
    typed.descendants((n) => void (n.type.name === INLINE_IMAGE_TYPE && images++));
    expect(images).toBe(1);
    expect(integrity(a)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });
    expect(integrity(b)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any -- tests read PM nodes directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it } from "vitest";
import { P, mountEditor, textPos, textSelection, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImageUrl, tableWithImages } from "@/test/cell-image-fixtures";
import { insertInlineImages, isInTableParagraph } from "./insert";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup(blocks: PartialBlockLike[]): AnyEditor {
  const mounted = mountEditor(blocks);
  cleanups.push(() => mounted.destroy());
  return mounted.editor;
}

const select = (editor: AnyEditor, anchor: number, head = anchor) => {
  const view = editor.prosemirrorView!;
  view.dispatch(view.state.tr.setSelection(textSelection(editor, anchor, head) as any));
};

/** The first table cell's inline content as `text` / `img:<url>:<width>:<name>:<uploadKey>`. */
function firstCell(editor: AnyEditor): string[] {
  let cell: any;
  editor.prosemirrorState.doc.descendants((node: any) => {
    if (!cell && node.type.name === "tableParagraph") cell = node;
    return !cell;
  });
  const out: string[] = [];
  cell.forEach((child: any) => out.push(child.isText ? child.text : `img:${child.attrs.url}:${child.attrs.width}:${child.attrs.name}:${child.attrs.uploadKey}`));
  return out;
}

const docJson = (editor: AnyEditor) => JSON.stringify(editor.prosemirrorState.doc.toJSON());

describe("insertInlineImages", () => {
  it("IN1 with the caret in a table cell, two images go in at the caret in order with defaults filled, and the caret ends up after the second", () => {
    const editor = setup([tableWithImages([["ab", "x"]]), P("after")]);
    select(editor, textPos(editor, "ab", 1));
    const u1 = cellImageUrl(1);
    const u2 = cellImageUrl(2);
    expect(insertInlineImages(editor, null, [{ url: u1 }, { url: u2, name: "two.png", width: 90, uploadKey: "k2" }])).toBe(true);
    expect(firstCell(editor)).toEqual(["a", `img:${u1}:160::`, `img:${u2}:90:two.png:k2`, "b"]);
    const sel = editor.prosemirrorState.selection as any;
    expect(sel.node).toBeUndefined();
    expect(sel.empty).toBe(true);
    expect(sel.$from.nodeBefore?.attrs.url).toBe(u2);
    expect(sel.$from.nodeAfter?.text).toBe("b");
  });

  it("IN2 with the caret in a top-level paragraph, nothing is inserted and the document is unchanged", () => {
    const editor = setup([tableWithImages([["ab"]]), P("after")]);
    select(editor, textPos(editor, "after", 2));
    const before = docJson(editor);
    expect(insertInlineImages(editor, null, [{ url: cellImageUrl(1) }])).toBe(false);
    expect(docJson(editor)).toBe(before);
  });

  it("IN3 selected text in a cell is replaced by the images", () => {
    const editor = setup([tableWithImages([["abcd"]])]);
    select(editor, textPos(editor, "abcd", 1), textPos(editor, "abcd", 3));
    expect(insertInlineImages(editor, null, [{ url: cellImageUrl(1) }])).toBe(true);
    expect(firstCell(editor)).toEqual(["a", `img:${cellImageUrl(1)}:160::`, "d"]);
  });

  it("IN4 an explicit position is used instead of the selection, and a position outside a table cell inserts nothing", () => {
    const editor = setup([tableWithImages([["ab"]]), P("after")]);
    select(editor, textPos(editor, "after", 1));
    expect(insertInlineImages(editor, textPos(editor, "ab", 2), [{ url: cellImageUrl(1) }])).toBe(true);
    expect(firstCell(editor)).toEqual(["ab", `img:${cellImageUrl(1)}:160::`]);
    const sel = editor.prosemirrorState.selection as any;
    expect(sel.empty).toBe(true);
    expect(sel.$from.parent.type.name).toBe("tableParagraph");
    expect(sel.$from.nodeBefore?.attrs.url).toBe(cellImageUrl(1));
    const before = docJson(editor);
    expect(insertInlineImages(editor, textPos(editor, "after", 1), [{ url: cellImageUrl(2) }])).toBe(false);
    expect(docJson(editor)).toBe(before);
  });

  it("IN5 a selection that runs from a cell into another cell inserts nothing", () => {
    const editor = setup([tableWithImages([["ab", "cd"]])]);
    select(editor, textPos(editor, "ab", 1), textPos(editor, "cd", 1));
    const before = docJson(editor);
    expect(insertInlineImages(editor, null, [{ url: cellImageUrl(1) }])).toBe(false);
    expect(docJson(editor)).toBe(before);
  });
});

describe("isInTableParagraph", () => {
  it("IN6 is true only when the parent is a tableParagraph", () => {
    expect(isInTableParagraph({ parent: { type: { name: "tableParagraph" } } })).toBe(true);
    expect(isInTableParagraph({ parent: { type: { name: "paragraph" } } })).toBe(false);
  });
});

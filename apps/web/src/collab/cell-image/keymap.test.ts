/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view and selection directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it } from "vitest";
import { INLINE_IMAGE_TYPE } from "@knotebook/shared";
import { P, mountEditor, pressKey, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImagePositions, cellImageUrl, selectCellImage, tableWithImages } from "@/test/cell-image-fixtures";
import { createCellImageKeymapExtension } from "./keymap";

// Keys are real keydown events (pressKey), not commands.keyboardShortcut().

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const U = cellImageUrl(1);

function mount(blocks: PartialBlockLike[]): AnyEditor {
  const m = mountEditor(blocks, { extensions: [createCellImageKeymapExtension()] });
  cleanups.push(m.destroy);
  return m.editor;
}

function setSelection(editor: AnyEditor, json: { type: "text"; anchor: number; head: number }): void {
  const view = editor.prosemirrorView! as any;
  let base = view.state.selection.constructor;
  for (let p = Object.getPrototypeOf(base); p && p !== Function.prototype; p = Object.getPrototypeOf(base)) base = p;
  view.dispatch(view.state.tr.setSelection(base.fromJSON(view.state.doc, json)));
}
const caretAt = (editor: AnyEditor, pos: number) => setSelection(editor, { type: "text", anchor: pos, head: pos });

/** Each table paragraph as text, an image written as `[img]`, cells joined by ` | `. */
function cells(editor: AnyEditor): string {
  const out: string[] = [];
  editor.prosemirrorState.doc.descendants((node) => {
    if (node.type.name !== "tableParagraph") return true;
    let s = "";
    node.forEach((child) => {
      s += child.type.name === INLINE_IMAGE_TYPE ? "[img]" : (child.text ?? `<${child.type.name}>`);
    });
    out.push(s);
    return false;
  });
  return out.join(" | ");
}

// Browser default input: when no plugin takes over handleTextInput, insert as plain text.
const typeText = (editor: AnyEditor, text: string) => {
  const view = editor.prosemirrorView!;
  const { from, to } = view.state.selection;
  const deflt = () => view.state.tr.insertText(text, from, to);
  if (!view.someProp("handleTextInput", (f) => f(view, from, to, text, deflt))) view.dispatch(deflt());
};

const caret = (editor: AnyEditor) => {
  const sel = editor.prosemirrorState.selection;
  return { empty: sel.empty, parent: sel.$from.parent.type.name, before: sel.$from.nodeBefore?.text ?? null, after: sel.$from.nodeAfter?.text ?? null };
};

const A_IMG_B = () => [P("x", "x1"), tableWithImages([[["a", { url: U, width: 200 }, "b"], "c"]])];

describe("cell image keymap", () => {
  it("KB1 Backspace with the caret right after a cell image deletes the image and leaves the caret between the neighbouring characters", () => {
    const editor = mount(A_IMG_B());
    const pos = cellImagePositions(editor)[0]!;
    caretAt(editor, pos + 1);
    expect(caret(editor).after).toBe("b");
    expect(pressKey(editor, "Backspace")).toBe(true);
    expect(cells(editor)).toBe("ab | c");
    expect(caret(editor)).toEqual({ empty: true, parent: "tableParagraph", before: "a", after: "b" });
  });

  it("KB2 Delete with the caret right before a cell image deletes the image and leaves the caret between the neighbouring characters", () => {
    const editor = mount(A_IMG_B());
    const pos = cellImagePositions(editor)[0]!;
    caretAt(editor, pos);
    expect(caret(editor).before).toBe("a");
    expect(pressKey(editor, "Delete")).toBe(true);
    expect(cells(editor)).toBe("ab | c");
    expect(caret(editor)).toEqual({ empty: true, parent: "tableParagraph", before: "a", after: "b" });
  });

  it.each(["Backspace", "Delete"])("KB3 %s with the cell image selected deletes it", (key) => {
    const editor = mount(A_IMG_B());
    selectCellImage(editor, cellImagePositions(editor)[0]!);
    expect((editor.prosemirrorState.selection as any).node?.type.name).toBe(INLINE_IMAGE_TYPE);
    expect(pressKey(editor, key)).toBe(true);
    expect(cells(editor)).toBe("ab | c");
  });

  it("KB4 Backspace on a text selection spanning a cell image deletes the image with the text", () => {
    const editor = mount([P("x", "x1"), tableWithImages([[["pa", { url: U, width: 200 }, "bq"], "c"]])]);
    const pos = cellImagePositions(editor)[0]!;
    setSelection(editor, { type: "text", anchor: pos - 1, head: pos + 2 });
    expect(pressKey(editor, "Backspace")).toBe(true);
    expect(cells(editor)).toBe("pq | c");
  });

  it("KB9 Backspace on a text selection that starts right after a cell image deletes only the selected text", () => {
    const editor = mount([P("x", "x1"), tableWithImages([[["p", { url: U, width: 200 }, "abc"], "c"]])]);
    const pos = cellImagePositions(editor)[0]!;
    setSelection(editor, { type: "text", anchor: pos + 1, head: pos + 3 });
    expect(pressKey(editor, "Backspace")).toBe(true);
    expect(cells(editor)).toBe("p[img]c | c");
  });

  it("KB5 Backspace right after a wikilink in a top-level paragraph is not taken by the cell image keymap", () => {
    const editor = mount([
      { id: "w", type: "paragraph", content: ["see ", { type: "wikilink", props: { targetNoteId: "00000000-0000-4000-8000-000000000001", snapshotTitle: "Plan" } }, " end"] } as PartialBlockLike,
    ]);
    let after = -1;
    editor.prosemirrorState.doc.descendants((node, p) => {
      if (node.type.name === "wikilink") after = p + node.nodeSize;
    });
    caretAt(editor, after);
    expect(editor.prosemirrorState.selection.$from.nodeBefore?.type.name).toBe("wikilink");
    const before = editor.prosemirrorState.doc.toJSON();
    expect(pressKey(editor, "Backspace")).toBe(false);
    expect(editor.prosemirrorState.doc.toJSON()).toEqual(before);
  });

  it("KB7 Backspace right after a wikilink inside a table cell is not taken either", () => {
    const editor = mount([
      P("x", "x1"),
      {
        type: "table",
        content: { type: "tableContent", rows: [{ cells: [["a", { type: "wikilink", props: { targetNoteId: "00000000-0000-4000-8000-000000000001", snapshotTitle: "Plan" } }, "b"]] }] },
      } as PartialBlockLike,
    ]);
    let after = -1;
    editor.prosemirrorState.doc.descendants((node, p) => {
      if (node.type.name === "wikilink") after = p + node.nodeSize;
    });
    caretAt(editor, after);
    expect(editor.prosemirrorState.selection.$from.parent.type.name).toBe("tableParagraph");
    expect(editor.prosemirrorState.selection.$from.nodeBefore?.type.name).toBe("wikilink");
    const before = editor.prosemirrorState.doc.toJSON();
    expect(pressKey(editor, "Backspace")).toBe(false);
    expect(editor.prosemirrorState.doc.toJSON()).toEqual(before);
  });

  it("KB8 an image in a top-level paragraph is not deleted by the keymap", () => {
    const editor = mount([{ id: "p", type: "paragraph", content: ["a", { type: INLINE_IMAGE_TYPE, props: { url: U, width: 200 } }, "b"] } as PartialBlockLike]);
    const pos = cellImagePositions(editor)[0]!;
    expect(editor.prosemirrorState.doc.resolve(pos).parent.type.name).toBe("paragraph");
    caretAt(editor, pos + 1);
    const before = editor.prosemirrorState.doc.toJSON();
    expect(pressKey(editor, "Backspace")).toBe(false);
    expect(editor.prosemirrorState.doc.toJSON()).toEqual(before);
  });

  it("KB6 typing with the caret after an image at the end of a cell puts the text in that cell and keeps the image", () => {
    const editor = mount([P("x", "x1"), tableWithImages([[["a", { url: U, width: 200 }], "c"]])]);
    const pos = cellImagePositions(editor)[0]!;
    caretAt(editor, pos + 1);
    expect(caret(editor)).toMatchObject({ parent: "tableParagraph", after: null });
    typeText(editor, "xy");
    expect(cells(editor)).toBe("a[img]xy | c");
    expect(cellImagePositions(editor)).toEqual([pos]);
  });
});

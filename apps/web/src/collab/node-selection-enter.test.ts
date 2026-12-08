import { afterEach, describe, expect, it } from "vitest";
import { IMG, P, blockPos, integrity, mountEditor, pressKey, row, shape, withChildren, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { selectCellImage } from "@/test/cell-image-fixtures";
import { collabUndoManager } from "@/collab/undo";
import { createColumnEdgeKeymapExtension } from "./columns/edge-keymap";
import { createNodeSelectionEnterExtension } from "./node-selection-enter";

// `selectCellImage` builds a NodeSelection at any position: at a block's start it selects the whole blockContainer, as a
// core ⋮⋮ drag start or a second Ctrl+click does.

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function mount(content: PartialBlockLike[], collab = false): AnyEditor {
  const m = mountEditor(content, {
    extensions: (editorRef) => [createColumnEdgeKeymapExtension({ editorRef }), createNodeSelectionEnterExtension({ editorRef })],
    collab,
  });
  cleanups.push(m.destroy);
  return m.editor;
}

const caretBlock = (editor: AnyEditor) => {
  const { selection } = editor.prosemirrorView!.state;
  return { empty: selection.empty, type: selection.$from.parent.type.name, text: selection.$from.parent.textContent };
};

describe("Enter with a whole block selected", () => {
  it("block in a column: an empty paragraph goes after it in that column, with the caret in it", () => {
    const editor = mount([P("x", "x0"), row([[P("a", "a1")], [P("b", "b1")]], "r"), P("z", "z9")]);
    selectCellImage(editor, blockPos(editor, "a1"));
    expect(editor.prosemirrorView!.state.selection.toJSON()).toMatchObject({ type: "node" });
    expect(pressKey(editor, "Enter")).toBe(true);
    expect(integrity(editor).valid).toBe(true);
    expect(shape(editor)).toBe("paragraph:x  ROW[COL(paragraph:a,paragraph) | COL(paragraph:b)]  paragraph:z");
    expect(caretBlock(editor)).toEqual({ empty: true, type: "paragraph", text: "" });
    expect(editor.getTextCursorPosition().prevBlock?.id).toBe("a1");
  });

  it("top-level block: an empty paragraph goes right after it", () => {
    const editor = mount([P("x", "x0"), P("a", "a1"), P("z", "z9")]);
    selectCellImage(editor, blockPos(editor, "a1"));
    expect(pressKey(editor, "Enter")).toBe(true);
    expect(shape(editor)).toBe("paragraph:x  paragraph:a  paragraph  paragraph:z");
    expect(editor.getTextCursorPosition().prevBlock?.id).toBe("a1");
  });

  it("block with nested blocks: the paragraph goes after the block and its nested blocks, at the block's level", () => {
    const editor = mount([withChildren(P("a", "a1"), [P("c", "c1")]), P("z", "z9")]);
    selectCellImage(editor, blockPos(editor, "a1"));
    expect(pressKey(editor, "Enter")).toBe(true);
    expect(shape(editor)).toBe("paragraph:a{paragraph:c}  paragraph  paragraph:z");
  });

  it("control: image content selected in a column still goes to core, which adds the paragraph in that column", () => {
    const editor = mount([P("x", "x0"), row([[IMG("i1")], [P("b", "b1")]], "r"), P("z", "z9")]);
    selectCellImage(editor, blockPos(editor, "i1") + 1);
    expect(editor.prosemirrorView!.state.selection.toJSON()).toMatchObject({ type: "node" });
    expect(pressKey(editor, "Enter")).toBe(true);
    expect(shape(editor)).toBe("paragraph:x  ROW[COL(image,paragraph) | COL(paragraph:b)]  paragraph:z");
  });

  it("collab: one Ctrl+Z removes only the new paragraph, even right after typing", () => {
    const editor = mount([P("x", "x0"), row([[P("a", "a1")], [P("b", "b1")]], "r"), P("z", "z9")], true);
    expect(collabUndoManager(editor)).toBeTruthy();
    editor.setTextCursorPosition("z9", "end");
    const view = editor.prosemirrorView!;
    view.dispatch(view.state.tr.insertText("!"));
    selectCellImage(editor, blockPos(editor, "a1"));
    expect(pressKey(editor, "Enter")).toBe(true);
    expect(shape(editor)).toBe("paragraph:x  ROW[COL(paragraph:a,paragraph) | COL(paragraph:b)]  paragraph:z!");
    pressKey(editor, "z", { ctrlKey: true });
    expect(shape(editor)).toBe("paragraph:x  ROW[COL(paragraph:a) | COL(paragraph:b)]  paragraph:z!");
  });
});

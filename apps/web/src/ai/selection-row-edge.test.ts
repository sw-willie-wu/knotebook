import { afterEach, describe, expect, it } from "vitest";
import { IMG, P, mountEditor, row, textPos, textSelection, withChildren, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { expandAnchorForColumns } from "./apply";
import { selectionInsideAnchor, trimEdgeBlocks } from "./selection";

// The blocks the AI box works on for a selection that only touches a block at its edge: the same steps as `AiSession.open()`.

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function mount(content: PartialBlockLike[]): AnyEditor {
  const m = mountEditor(content);
  cleanups.push(m.destroy);
  return m.editor;
}

const ROW_DOC = () => [P("xx", "x0"), row([[P("aa", "a1")], [P("bb", "b1")]], "r"), P("zz", "z9")];

function select(editor: AnyEditor, from: number, to: number): void {
  const view = editor.prosemirrorView!;
  view.dispatch(view.state.tr.setSelection(textSelection(editor, from, to) as never));
}

function anchorFor(editor: AnyEditor, from: number, to: number): string[] {
  select(editor, from, to);
  const blocks = editor.getSelection()!.blocks;
  return expandAnchorForColumns(editor, editor.transact((tr) => trimEdgeBlocks(tr, blocks)));
}

describe("AI anchor for a selection touching a row's edge", () => {
  it("ending at the very start of the row's first column works on the paragraph above only", () => {
    const editor = mount(ROW_DOC());
    expect(anchorFor(editor, textPos(editor, "xx", 0), textPos(editor, "aa", 0))).toEqual(["x0"]);
  });

  it("starting at the very end of the row's last column works on the paragraph below only", () => {
    const editor = mount(ROW_DOC());
    expect(anchorFor(editor, textPos(editor, "bb", 2), textPos(editor, "zz", 2))).toEqual(["z9"]);
  });

  it("control: reaching one character into the row works on the whole row", () => {
    const editor = mount(ROW_DOC());
    expect(anchorFor(editor, textPos(editor, "xx", 0), textPos(editor, "aa", 1))).toEqual(["x0", "r"]);
    expect(anchorFor(editor, textPos(editor, "bb", 1), textPos(editor, "zz", 2))).toEqual(["r", "z9"]);
  });
});

describe("AI anchor for a selection touching a paragraph's edge", () => {
  const DOC = () => [P("xx", "x0"), P("yy", "y0"), P("zz", "z9")];

  it("ending at the very start of the next paragraph leaves that paragraph out", () => {
    const editor = mount(DOC());
    expect(anchorFor(editor, textPos(editor, "xx", 0), textPos(editor, "yy", 0))).toEqual(["x0"]);
  });

  it("starting at the very end of a paragraph leaves that paragraph out", () => {
    const editor = mount(DOC());
    expect(anchorFor(editor, textPos(editor, "xx", 2), textPos(editor, "zz", 1))).toEqual(["y0", "z9"]);
  });

  it("a selection of only the boundary between two paragraphs keeps one block", () => {
    const editor = mount(DOC());
    expect(anchorFor(editor, textPos(editor, "xx", 2), textPos(editor, "yy", 0))).toEqual(["x0"]);
  });

  it("starting at the end of a block's own text keeps the block when its nested block is selected", () => {
    const editor = mount([withChildren(P("pp", "p0"), [P("cc", "c1")]), P("zz", "z9")]);
    expect(anchorFor(editor, textPos(editor, "pp", 2), textPos(editor, "zz", 1))).toEqual(["p0", "z9"]);
  });
});

describe("selectionInsideAnchor and an edge-only block", () => {
  it("a selection that only touches the block after the anchor is inside; one character into it is not", () => {
    const editor = mount(ROW_DOC());
    select(editor, textPos(editor, "xx", 0), textPos(editor, "aa", 0));
    expect(editor.transact((tr) => selectionInsideAnchor(tr, ["x0"]))).toBe(true);
    select(editor, textPos(editor, "xx", 0), textPos(editor, "aa", 1));
    expect(editor.transact((tr) => selectionInsideAnchor(tr, ["x0"]))).toBe(false);
  });

  it("a selection that only touches the block before the anchor is inside; one character into it is not", () => {
    const editor = mount(ROW_DOC());
    select(editor, textPos(editor, "bb", 2), textPos(editor, "zz", 2));
    expect(editor.transact((tr) => selectionInsideAnchor(tr, ["z9"]))).toBe(true);
    select(editor, textPos(editor, "bb", 1), textPos(editor, "zz", 2));
    expect(editor.transact((tr) => selectionInsideAnchor(tr, ["z9"]))).toBe(false);
  });

  it("a selection across an image block to the start of the next paragraph is not inside the paragraph before the image", () => {
    const editor = mount([P("xx", "x0"), IMG("i1"), P("zz", "z9")]);
    select(editor, textPos(editor, "xx", 0), textPos(editor, "zz", 0));
    expect(editor.transact((tr) => selectionInsideAnchor(tr, ["x0"]))).toBe(false);
    expect(anchorFor(editor, textPos(editor, "xx", 0), textPos(editor, "zz", 0))).toEqual(["x0", "i1"]);
  });
});

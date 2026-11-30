/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import { YDOC_FRAGMENT } from "@knotebook/shared";
import { noteSchema } from "@/collab/schema";
import type { EditorRef } from "@/components/wikilink/menu";
import { createFakeDataTransfer } from "@/test/drag-fixtures";
import { P, blockPos, integrity, row, shape, startBlockDrag, textPos, textSelection, withChildren, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImagePositions, selectCellImage, tableWithImages } from "@/test/cell-image-fixtures";
import { findNodeById } from "@/collab/columns/position";
import * as pasteRuleModule from "@/collab/columns/paste-rule";
import { cellImagesLeavingCells } from "./leave-cell";
import { collabUndoManager } from "@/collab/undo";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", () => ({ toast: toastMock }));
const { buildNoteEditorOptions } = await import("@/components/NoteEditor");

interface Mounted {
  editor: AnyEditor;
  view: any;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.restoreAllMocks();
  toastMock.mockReset();
});

function seededDoc(content: PartialBlockLike[]): Y.Doc {
  const doc = new Y.Doc();
  const seed = BlockNoteEditor.create({ schema: noteSchema, initialContent: content }) as AnyEditor;
  blocksToYXmlFragment(seed, seed.document, doc.getXmlFragment(YDOC_FRAGMENT));
  return doc;
}

function mount(content: PartialBlockLike[]): Mounted {
  const doc = seededDoc(content);
  const editorRef: EditorRef = { current: null };
  const editor = BlockNoteEditor.create(
    buildNoteEditorOptions({
      doc,
      provider: { awareness: null } as never,
      user: { id: "u1", name: "Ann" },
      language: "en",
      translate: (k) => k,
      editorRef,
      noteId: "n",
      siteLinks: { current: null },
    }),
  ) as unknown as AnyEditor;
  editorRef.current = editor;
  const container = document.createElement("div");
  document.body.appendChild(container);
  editor.mount(container);
  cleanups.push(() => {
    editor.unmount();
    container.remove();
    doc.destroy();
  });
  return { editor, view: editor.prosemirrorView };
}

const U = "/api/uploads/x1";
const U2 = "/api/uploads/x2";
const PIC = { url: U, name: "pic", width: 200 };
const TBL = (image: object = PIC) => tableWithImages([[["b", image, "c"], "q"]], "tb");
const DOC = (image?: object) => [P("zzzz", "p1"), TBL(image), P("end", "e1")];

type Item = string | Record<string, unknown>;
function inlineItems(content: readonly any[]): Item[] {
  return content.map((x) => {
    if (x.type === "text") return x.text;
    if (x.type === "link") return { link: x.href, text: x.content.map((t: any) => t.text).join("") };
    return { [x.type]: { ...x.props } };
  });
}
function summarize(blocks: readonly any[]): Item[] {
  return blocks.map((b) => {
    const kids = b.children?.length ? { children: summarize(b.children) } : {};
    if (b.type === "table") return { table: b.content.rows.map((r: any) => r.cells.map((c: any) => inlineItems(c.content ?? []))), ...kids };
    if (b.type === "image") return { image: { url: b.props.url, name: b.props.name, previewWidth: b.props.previewWidth }, ...kids };
    return { [b.type]: inlineItems(b.content ?? []), ...kids };
  });
}
const summary = (m: Mounted) => summarize(m.editor.document);
const cellImg = (props: object = PIC) => ({ inlineImage: { uploadKey: "", ...props } });
const TABLE_AS_IS = { table: [[["b", cellImg(), "c"], ["q"]]] };
const TABLE_WITHOUT_IMAGE = { table: [[["bc"], ["q"]]] };

/** Every inlineImage outside a `tableParagraph`. */
function strayImages(m: Mounted): string[] {
  const out: string[] = [];
  m.view.state.doc.descendants((node: any, _pos: number, parent: any) => {
    if (node.type.name === "inlineImage" && parent.type.name !== "tableParagraph") out.push(parent.type.name);
  });
  return out;
}

function caret(m: Mounted, pos: number): void {
  m.view.dispatch(m.view.state.tr.setSelection(textSelection(m.editor, pos)));
}
function select(m: Mounted, from: number, to: number): void {
  m.view.dispatch(m.view.state.tr.setSelection(textSelection(m.editor, from, to)));
}
function selectNode(m: Mounted, pos: number): void {
  let base = m.view.state.selection.constructor;
  for (let p = Object.getPrototypeOf(base); p && p !== Function.prototype; p = Object.getPrototypeOf(base)) base = p;
  m.view.dispatch(m.view.state.tr.setSelection(base.fromJSON(m.view.state.doc, { type: "node", anchor: pos })));
}
function nodePos(m: Mounted, type: string): number {
  let pos = -1;
  m.view.state.doc.descendants((n: any, p: number) => {
    if (pos === -1 && n.type.name === type) pos = p;
    return pos === -1;
  });
  return pos;
}

function copy(m: Mounted): Record<string, string> {
  const store = createFakeDataTransfer([], { store: true });
  const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: store });
  m.view.dom.dispatchEvent(event);
  return Object.fromEntries(store.types.map((t) => [t, store.getData(t)]));
}
function paste(m: Mounted, data: Record<string, string>): void {
  const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { types: Object.keys(data), items: [], files: [], getData: (t: string) => data[t] ?? "" } });
  m.view.dom.dispatchEvent(event);
}
function copySelectedCellImage(m: Mounted): Record<string, string> {
  selectCellImage(m.editor, cellImagePositions(m.editor)[0]!);
  return copy(m);
}

// The point is inside the mocked root box and away from its left edge, where a block drop would build columns.
function dragEvent(type: "dragstart" | "drop", dataTransfer: unknown, ctrlKey: boolean): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  Object.defineProperty(event, "clientX", { value: 300 });
  Object.defineProperty(event, "clientY", { value: 150 });
  Object.defineProperty(event, "ctrlKey", { value: ctrlKey });
  Object.defineProperty(event, "altKey", { value: false });
  return event;
}

/** PM's own node drag: a selected cell image's `<img>` is the drag source, then a drop at `target` (`posAtCoords`). */
function dragCellImage(m: Mounted, target: (m: Mounted) => number, ctrlKey = false): void {
  const pos = cellImagePositions(m.editor)[0]!;
  selectCellImage(m.editor, pos);
  const img = (m.view.nodeDOM(pos) as HTMLElement).querySelector("img")!;
  const dataTransfer = createFakeDataTransfer([], { store: true });
  m.view.posAtCoords = () => ({ pos, inside: pos });
  img.dispatchEvent(dragEvent("dragstart", dataTransfer, ctrlKey));
  expect(m.view.dragging?.slice.content.firstChild.type.name).toBe("inlineImage");
  const at = target(m);
  m.view.posAtCoords = () => ({ pos: at, inside: -1 });
  m.view.dom.dispatchEvent(dragEvent("drop", dataTransfer, ctrlKey));
}

// The root `.bn-block-group` encloses every test coordinate, so core's SideMenu doesn't reroute the drop as a synthetic event.
function mockEditorBox(m: Mounted): void {
  const original = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.classList.contains("bn-block-group") && this.parentElement === m.view.dom) return new DOMRect(0, 0, 1000, 1000);
    return original.call(this);
  });
}

const midZzzz = (m: Mounted) => textPos(m.editor, "zzzz", 2);
const inQ = (m: Mounted) => textPos(m.editor, "q", 1);

describe("a single cell image pasted outside a cell becomes an image block", () => {
  it("LC1 a selected cell image copied and pasted into a top-level paragraph gives an image block with its url, name and width", () => {
    for (const [where, at, expected] of [
      ["end", (m: Mounted) => textPos(m.editor, "zzzz", 4), [{ paragraph: ["zzzz"] }, { image: { url: U, name: "pic", previewWidth: 200 } }]],
      ["middle", midZzzz, [{ paragraph: ["zz"] }, { image: { url: U, name: "pic", previewWidth: 200 } }, { paragraph: ["zz"] }]],
    ] as const) {
      const m = mount(DOC());
      const data = copySelectedCellImage(m);
      expect(data["blocknote/html"]).toContain('data-inline-content-type="inlineImage"');
      caret(m, at(m));
      paste(m, data);
      expect(summary(m), where).toEqual([...expected, TABLE_AS_IS, { paragraph: ["end"] }]);
      expect(strayImages(m)).toEqual([]);
      expect(integrity(m.editor)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });
    }
  });
});

describe("cell images mixed with text become links outside a cell", () => {
  const copyCellText = (m: Mounted) => {
    const from = textPos(m.editor, "b", 0);
    select(m, from, from + 3);
    return copy(m);
  };

  it("LC2 b[image]c copied from a cell and pasted into a paragraph gives b, a link to the image url and c", () => {
    const m = mount(DOC());
    const data = copyCellText(m);
    caret(m, midZzzz(m));
    paste(m, data);
    expect(summary(m)).toEqual([{ paragraph: ["zzb", { link: U, text: "pic" }, "czz"] }, TABLE_AS_IS, { paragraph: ["end"] }]);
    expect(strayImages(m)).toEqual([]);
  });

  it("LC3 with no name the link text is the last segment of the url", () => {
    for (const [url, label] of [
      [U, "x1"],
      ["https://cdn.example.com/a/photo.png?v=2#top", "photo.png"],
    ] as const) {
      const m = mount(DOC({ url, name: "", width: 200 }));
      const data = copyCellText(m);
      caret(m, midZzzz(m));
      paste(m, data);
      expect(summary(m)[0]).toEqual({ paragraph: ["zzb", { link: url, text: label }, "czz"] });
      expect(strayImages(m)).toEqual([]);
    }
  });
});

describe("tables in the slice keep their cell images", () => {
  it("LC4 a whole table copied and pasted at top level keeps the table and its image", () => {
    const m = mount(DOC());
    selectNode(m, nodePos(m, "table"));
    const data = copy(m);
    caret(m, textPos(m.editor, "end", 3));
    paste(m, data);
    expect(summary(m)).toEqual([{ paragraph: ["zzzz"] }, TABLE_AS_IS, { paragraph: ["end"] }, TABLE_AS_IS]);
  });

  it("LC5 a table dragged by its handle keeps its image", () => {
    const m = mount(DOC());
    mockEditorBox(m);
    const { dataTransfer } = startBlockDrag(m.editor, "tb");
    expect(m.view.dragging?.slice.content.toString()).toContain("tableParagraph");
    const at = textPos(m.editor, "end", 3);
    m.view.posAtCoords = () => ({ pos: at, inside: -1 });
    m.view.dom.dispatchEvent(dragEvent("drop", dataTransfer, false));
    m.editor.domElement!.parentElement!.dispatchEvent(new Event("dragend", { bubbles: true }));
    expect(summary(m)).toEqual([{ paragraph: ["zzzz"] }, { paragraph: ["end"] }, TABLE_AS_IS]);
  });

  it("LC6 a selection from a paragraph into a table, pasted into a paragraph: the table's image stays, the paragraph's image becomes a link", () => {
    const m = mount([
      { id: "p1", type: "paragraph", content: [{ type: "text", text: "zz", styles: {} }, { type: "inlineImage", props: { url: U2, name: "para", width: 90 } }, { type: "text", text: "yy", styles: {} }] },
      TBL(),
      P("end", "e1"),
    ] as PartialBlockLike[]);
    expect(strayImages(m)).toEqual(["paragraph"]);
    select(m, textPos(m.editor, "zz", 1), textPos(m.editor, "c", 1));
    const data = copy(m);
    caret(m, textPos(m.editor, "end", 2));
    paste(m, data);
    expect(summary(m)).toEqual([
      { paragraph: ["zz", cellImg({ url: U2, name: "para", width: 90 }), "yy"] },
      TABLE_AS_IS,
      { paragraph: ["enz", { link: U2, text: "para" }, "yy"] },
      { table: [[["b", cellImg(), "cd"]]] },
    ]);
    expect(strayImages(m)).toEqual(["paragraph"]);
  });
});

describe("dragging a selected cell image", () => {
  // PM places a dropped block at the block boundary nearest the drop point.
  it("LC7 out of the cell it becomes an image block at the drop point; into another cell it moves as a cell image", () => {
    const peek = vi.spyOn(pasteRuleModule, "peekDropPoint");
    const out = mount(DOC());
    const at = textPos(out.editor, "zzzz", 3);
    dragCellImage(out, () => at);
    expect(peek).toHaveReturnedWith(at);
    expect(summary(out)).toEqual([{ paragraph: ["zzzz"] }, { image: { url: U, name: "pic", previewWidth: 200 } }, TABLE_WITHOUT_IMAGE, { paragraph: ["end"] }]);
    expect(strayImages(out)).toEqual([]);
    expect(integrity(out.editor)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });

    const before = mount(DOC());
    dragCellImage(before, (m) => textPos(m.editor, "end", 1));
    expect(summary(before)).toEqual([{ paragraph: ["zzzz"] }, TABLE_WITHOUT_IMAGE, { image: { url: U, name: "pic", previewWidth: 200 } }, { paragraph: ["end"] }]);

    const other = mount(DOC());
    dragCellImage(other, inQ);
    expect(summary(other)).toEqual([{ paragraph: ["zzzz"] }, { table: [[["bc"], ["q", cellImg()]]] }, { paragraph: ["end"] }]);
  });

  it("LC11 a copy-drag keeps the original: into another cell both cells have the image, out of the cell an image block is added", () => {
    const other = mount(DOC());
    dragCellImage(other, inQ, true);
    expect(summary(other)).toEqual([{ paragraph: ["zzzz"] }, { table: [[["b", cellImg(), "c"], ["q", cellImg()]]] }, { paragraph: ["end"] }]);

    const out = mount(DOC());
    dragCellImage(out, (m) => textPos(m.editor, "end", 3), true);
    expect(summary(out)).toEqual([{ paragraph: ["zzzz"] }, TABLE_AS_IS, { paragraph: ["end"] }, { image: { url: U, name: "pic", previewWidth: 200 } }]);
  });

});

describe("dropped in the column gutter beside a table", () => {
  // [a|table]: row y 100-300, columns 0-288 and 312-600 (gutter 288-312); the second table fills y 100-200 of column 2, so a drop at
  // (305, 150) is moved to (456, 175), which `posAtCoords` puts inside that table's cell "xy".
  function mountGutter(): Mounted {
    const m = mount([P("zzzz", "p1"), TBL(), row([[P("a", "a1")], [tableWithImages([["xy", "w"]], "tb2")]], "r"), P("end", "e1")]);
    const boxes: Record<string, readonly [number, number, number, number]> = {
      "columnList:r": [0, 100, 600, 300],
      "column:rc0": [0, 100, 288, 300],
      "column:rc1": [312, 100, 600, 300],
      "blockOuter:a1": [0, 100, 288, 140],
      "blockOuter:tb2": [312, 100, 600, 200],
    };
    const original = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("bn-block-group") && this.parentElement === m.view.dom) return new DOMRect(0, 0, 1000, 1000);
      const box = boxes[`${this.getAttribute("data-node-type")}:${this.getAttribute("data-id")}`];
      return box ? new DOMRect(box[0], box[1], box[2] - box[0], box[3] - box[1]) : original.call(this);
    });
    return m;
  }

  function gutterDrop(m: Mounted, dataTransfer: unknown): void {
    const inXY = textPos(m.editor, "xy", 1);
    m.view.posAtCoords = ({ left }: { left: number; top: number }) => {
      if (left > 288 && left < 312) {
        const rowPos = blockPos(m.editor, "r");
        return { pos: rowPos + 1 + m.view.state.doc.nodeAt(rowPos).child(0).nodeSize, inside: -1 };
      }
      return { pos: left >= 312 ? inXY : textPos(m.editor, "a", 1), inside: -1 };
    };
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
    Object.defineProperty(drop, "clientX", { value: 305, configurable: true });
    Object.defineProperty(drop, "clientY", { value: 150, configurable: true });
    Object.defineProperty(drop, "ctrlKey", { value: false });
    Object.defineProperty(drop, "altKey", { value: false });
    m.view.dom.dispatchEvent(drop);
    expect([(drop as DragEvent).clientX, (drop as DragEvent).clientY], "precondition: the gutter drop was moved onto the table").toEqual([456, 175]);
  }

  const column2 = (m: Mounted) => (summary(m)[2] as any).children[1].children;

  it("LC20 a selected cell image becomes an image block next to that table, not an image in the cell the drop is moved onto", () => {
    const m = mountGutter();
    const pos = cellImagePositions(m.editor)[0]!;
    selectCellImage(m.editor, pos);
    const img = (m.view.nodeDOM(pos) as HTMLElement).querySelector("img")!;
    const dataTransfer = createFakeDataTransfer([], { store: true });
    m.view.posAtCoords = () => ({ pos, inside: pos });
    img.dispatchEvent(dragEvent("dragstart", dataTransfer, false));
    expect(m.view.dragging?.slice.content.firstChild.type.name).toBe("inlineImage");
    gutterDrop(m, dataTransfer);
    const tableXY = { table: [[["xy"], ["w"]]] };
    const image = { image: { url: U, name: "pic", previewWidth: 200 } };
    expect([[image, tableXY], [tableXY, image]]).toContainEqual(column2(m));
    expect(summary(m)[1]).toEqual(TABLE_WITHOUT_IMAGE);
    expect(cellImagePositions(m.editor)).toEqual([]);
    expect(strayImages(m)).toEqual([]);
  });

  it("LC21 a cell text selection with an image lands in that cell with its image, as text alone does", () => {
    const m = mountGutter();
    const from = textPos(m.editor, "b", 0);
    select(m, from, from + 3);
    const dataTransfer = createFakeDataTransfer([], { store: true });
    m.view.posAtCoords = () => ({ pos: from + 1, inside: -1 });
    m.view.dom.dispatchEvent(dragEvent("dragstart", dataTransfer, false));
    expect(m.view.dragging?.slice.content.toString()).toContain("tableParagraph");
    gutterDrop(m, dataTransfer);
    expect(column2(m)).toEqual([{ table: [[["xb", cellImg(), "cy"], ["w"]]] }]);
    expect(summary(m)[1]).toEqual({ table: [[[], ["q"]]] });
    expect(strayImages(m)).toEqual([]);
  });

  it("LC22 once the gutter drop is over, a single cell image pasted into another cell stays a cell image", async () => {
    const m = mountGutter();
    const from = textPos(m.editor, "b", 0);
    select(m, from, from + 3);
    const dataTransfer = createFakeDataTransfer([], { store: true });
    m.view.posAtCoords = () => ({ pos: from + 1, inside: -1 });
    m.view.dom.dispatchEvent(dragEvent("dragstart", dataTransfer, false));
    gutterDrop(m, dataTransfer);
    expect(column2(m), "precondition: the moved drop put the image in the second table").toEqual([{ table: [[["xb", cellImg(), "cy"], ["w"]]] }]);
    await Promise.resolve();
    const data = copySelectedCellImage(m);
    caret(m, textPos(m.editor, "w", 1));
    paste(m, data);
    expect(column2(m)).toEqual([{ table: [[["xb", cellImg(), "cy"], ["w", cellImg()]]] }]);
    expect(strayImages(m)).toEqual([]);
  });
});

describe("undo steps around dragging a selected cell image", () => {
  it("LC19 a paste right before the drag and an edit right after it are separate undo steps", async () => {
    const m = mount(DOC());
    const undo = collabUndoManager(m.editor)!;
    caret(m, textPos(m.editor, "zzzz", 4));
    const start = undo.undoStack.length;
    paste(m, { "text/plain": "P" });
    dragCellImage(m, inQ);
    expect(summary(m)).toEqual([{ paragraph: ["zzzzP"] }, { table: [[["bc"], ["q", cellImg()]]] }, { paragraph: ["end"] }]);
    // A real edit can't come in the drop's own task.
    await Promise.resolve();
    m.editor.transact((tr) => void tr.insertText("E", textPos(m.editor, "end", 3)));
    expect(undo.undoStack.length).toBe(start + 3);

    undo.undo();
    expect(summary(m)).toEqual([{ paragraph: ["zzzzP"] }, { table: [[["bc"], ["q", cellImg()]]] }, { paragraph: ["end"] }]);
    undo.undo();
    expect(summary(m)).toEqual([{ paragraph: ["zzzzP"] }, TABLE_AS_IS, { paragraph: ["end"] }]);
    undo.undo();
    expect(summary(m)).toEqual([{ paragraph: ["zzzz"] }, TABLE_AS_IS, { paragraph: ["end"] }]);
  });
});

describe("dragging a text selection inside a cell", () => {
  /** PM's text drag: the drag starts inside the selection, so the slice is `selection.content()`. */
  function dragSelection(m: Mounted, from: number, to: number, target: number, ctrlKey = false): void {
    select(m, from, to);
    const dataTransfer = createFakeDataTransfer([], { store: true });
    m.view.posAtCoords = () => ({ pos: from + 1, inside: -1 });
    m.view.dom.dispatchEvent(dragEvent("dragstart", dataTransfer, ctrlKey));
    expect(m.view.dragging?.slice.content.toString()).toContain("tableParagraph");
    m.view.posAtCoords = () => ({ pos: target, inside: -1 });
    m.view.dom.dispatchEvent(dragEvent("drop", dataTransfer, ctrlKey));
  }
  const bToC = (m: Mounted): [number, number] => {
    const from = textPos(m.editor, "b", 0);
    return [from, from + 3];
  };

  it("LC15 b[image]c dragged out to a paragraph lands as b, a link and c; a copy-drag keeps the cell as is", () => {
    const moved = mount(DOC());
    dragSelection(moved, ...bToC(moved), midZzzz(moved));
    expect(summary(moved)).toEqual([{ paragraph: ["zzb", { link: U, text: "pic" }, "czz"] }, { table: [[[], ["q"]]] }, { paragraph: ["end"] }]);
    expect(strayImages(moved)).toEqual([]);

    const copied = mount(DOC());
    dragSelection(copied, ...bToC(copied), midZzzz(copied), true);
    expect(summary(copied)).toEqual([{ paragraph: ["zzb", { link: U, text: "pic" }, "czz"] }, TABLE_AS_IS, { paragraph: ["end"] }]);
    expect(strayImages(copied)).toEqual([]);
  });

  it("LC16 the image alone selected as text and dragged out becomes an image block; dragged into another cell it moves as a cell image", () => {
    const out = mount(DOC());
    const at = cellImagePositions(out.editor)[0]!;
    dragSelection(out, at, at + 1, textPos(out.editor, "zzzz", 3));
    expect(summary(out)).toEqual([{ paragraph: ["zzzz"] }, { image: { url: U, name: "pic", previewWidth: 200 } }, TABLE_WITHOUT_IMAGE, { paragraph: ["end"] }]);
    expect(strayImages(out)).toEqual([]);

    const other = mount(DOC());
    dragSelection(other, ...bToC(other), inQ(other));
    expect(summary(other)).toEqual([{ paragraph: ["zzzz"] }, { table: [[[], ["qb", cellImg(), "c"]]] }, { paragraph: ["end"] }]);
  });

  it("LC17 a cell text selection without images is handed back as the same slice", () => {
    const m = mount(DOC());
    const from = textPos(m.editor, "q", 0);
    select(m, from, from + 1);
    const slice = m.view.state.selection.content();
    expect(slice.content.toString()).toContain("tableParagraph");
    caret(m, midZzzz(m));
    expect(cellImagesLeavingCells(slice, m.view)).toBe(slice);
  });

  it("LC18 a text selection across two cells is handed back as the same slice, the image staying in its cell", () => {
    const m = mount(DOC());
    select(m, textPos(m.editor, "b", 0), textPos(m.editor, "q", 1));
    const slice = m.view.state.selection.content();
    expect(slice.content.toString()).toContain('tableParagraph("q")');
    caret(m, midZzzz(m));
    expect(cellImagesLeavingCells(slice, m.view)).toBe(slice);
  });
});

describe("a drop from outside the editor", () => {
  // What a selected cell image dragged out of another tab of the site carries.
  const IMG_HTML = `<img data-inline-content-type="inlineImage" src="${U}" width="200" alt="pic">`;
  function externalDrop(m: Mounted, at: number): void {
    const dataTransfer = createFakeDataTransfer([], { store: true });
    dataTransfer.setData("text/html", IMG_HTML);
    m.view.posAtCoords = () => ({ pos: at, inside: -1 });
    m.view.dom.dispatchEvent(dragEvent("drop", dataTransfer, false));
  }

  it("LC13 the target follows the drop point, not the caret", () => {
    const out = mount(DOC());
    caret(out, inQ(out));
    externalDrop(out, textPos(out.editor, "zzzz", 3));
    expect(strayImages(out)).toEqual([]);
    expect(summary(out)).toEqual([{ paragraph: ["zzzz"] }, { image: { url: U, name: "pic", previewWidth: 200 } }, TABLE_AS_IS, { paragraph: ["end"] }]);

    const into = mount(DOC());
    caret(into, textPos(into.editor, "zzzz", 2));
    externalDrop(into, inQ(into));
    expect(summary(into)).toEqual([{ paragraph: ["zzzz"] }, { table: [[["b", cellImg(), "c"], ["q", cellImg()]]] }, { paragraph: ["end"] }]);
  });
});

describe("not converted", () => {
  it("LC8 placeholders (empty url) are left alone, alone or among text", () => {
    const m = mount([
      { id: "p1", type: "paragraph", content: [{ type: "text", text: "zz", styles: {} }, { type: "inlineImage", props: { url: "", uploadKey: "k", width: 160 } }, { type: "text", text: "yy", styles: {} }] },
      P("end", "e1"),
    ] as PartialBlockLike[]);
    caret(m, textPos(m.editor, "end", 1));
    const at = cellImagePositions(m.editor)[0]!;
    selectNode(m, at);
    const single = m.view.state.selection.content();
    caret(m, textPos(m.editor, "end", 1));
    expect(single.content.firstChild.type.name).toBe("inlineImage");
    expect(cellImagesLeavingCells(single, m.view)).toBe(single);
    const p1 = findNodeById(m.view.state.doc, "p1", "blockContainer")!;
    const mixed = m.view.state.doc.slice(p1.pos + 2, p1.pos + p1.node.nodeSize - 2);
    expect(mixed.content.toString()).toContain("inlineImage");
    expect(cellImagesLeavingCells(mixed, m.view)).toBe(mixed);
  });

  it("LC9 pasted back into the same cell or another cell, a cell image stays a cell image", () => {
    const same = mount(DOC());
    const data = copySelectedCellImage(same);
    caret(same, textPos(same.editor, "c", 1));
    paste(same, data);
    expect(summary(same)).toEqual([{ paragraph: ["zzzz"] }, { table: [[["b", cellImg(), "c", cellImg()], ["q"]]] }, { paragraph: ["end"] }]);

    const other = mount(DOC());
    const from = textPos(other.editor, "b", 0);
    select(other, from, from + 3);
    const text = copy(other);
    caret(other, inQ(other));
    paste(other, text);
    expect(summary(other)).toEqual([{ paragraph: ["zzzz"] }, { table: [[["b", cellImg(), "c"], ["qb", cellImg(), "c"]]] }, { paragraph: ["end"] }]);
  });
});

describe("the columns paste rule after this one", () => {
  it("LC12 a row dragged to a child block's text is still flattened: this rule leaves the drop point for the columns rule", () => {
    const m = mount([P("x", "x0"), row([[P("a", "a1")], [P("b", "b1")]], "r1"), withChildren(P("p", "p0"), [P("k", "k1")]), P("z", "z9")]);
    mockEditorBox(m);
    const doc = m.view.state.doc;
    const r1 = findNodeById(doc, "r1", "columnList")!;
    m.view.dragging = { slice: doc.slice(r1.pos, r1.pos + r1.node.nodeSize), move: false };
    const at = blockPos(m.editor, "k1") + 2;
    m.view.posAtCoords = () => ({ pos: at, inside: -1 });
    // Core's file drop handler swallows a drop whose dataTransfer has none of the types it knows.
    const dataTransfer = createFakeDataTransfer([], { store: true });
    dataTransfer.setData("text/html", "<p>a</p>");
    m.view.dom.dispatchEvent(dragEvent("drop", dataTransfer, true));
    expect(integrity(m.editor).nestedRows).toBe(0);
    expect(shape(m.editor)).toBe("paragraph:x  ROW[COL(paragraph:a) | COL(paragraph:b)]  paragraph:p{paragraph:a,paragraph:b,paragraph:k}  paragraph:z");
  });

  // The caret sits in a cell, so falling back to it would keep the image; core leaves the slice alone because it holds a table.
  it("LC14 a dragged row and table with an image outside a cell: this rule sees the drop point before the columns rule takes it", () => {
    const stray = { id: "a1", type: "paragraph", content: [{ type: "text", text: "a", styles: {} }, { type: "inlineImage", props: { url: U2, name: "para", width: 90 } }] };
    const m = mount([P("x", "x0"), row([[stray as PartialBlockLike], [P("b", "b1")]], "r1"), TBL(), P("z", "z9")]);
    mockEditorBox(m);
    const doc = m.view.state.doc;
    const r1 = findNodeById(doc, "r1", "columnList")!;
    const tb = findNodeById(doc, "tb", "blockContainer")!;
    m.view.dragging = { slice: doc.slice(r1.pos, tb.pos + tb.node.nodeSize), move: false };
    caret(m, inQ(m));
    const at = blockPos(m.editor, "z9");
    m.view.posAtCoords = () => ({ pos: at, inside: -1 });
    const dataTransfer = createFakeDataTransfer([], { store: true });
    dataTransfer.setData("text/html", "<p>a</p>");
    m.view.dom.dispatchEvent(dragEvent("drop", dataTransfer, true));
    expect(strayImages(m)).toEqual(["paragraph"]);
    const [, , , copied, copiedTable] = summary(m);
    expect(copied).toEqual({ columnList: [], children: [{ column: [], children: [{ paragraph: ["a", { link: U2, text: "para" }] }] }, { column: [], children: [{ paragraph: ["b"] }] }] });
    expect(copiedTable).toEqual(TABLE_AS_IS);
  });
});

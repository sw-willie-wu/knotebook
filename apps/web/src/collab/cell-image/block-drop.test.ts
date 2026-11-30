/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment, withCollaboration } from "@blocknote/core/yjs";
import { YDOC_FRAGMENT } from "@knotebook/shared";
import { noteSchema } from "@/collab/schema";
import { collabUndoManager, keepCollabUndoAlive } from "@/collab/undo";
import type { EditorRef } from "@/components/wikilink/menu";
import { IMG, P, blockPos, integrity, pressKey, row, shape, startBlockDrag, textPos, withChildren, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { tableWithImages } from "@/test/cell-image-fixtures";
import { edgeTargetAt } from "@/collab/columns/drag-geometry";
import { draggedBlocksOf } from "@/collab/columns/drag-source";
import * as edgeDropModule from "@/collab/columns/edge-drop";
import * as blockDropModule from "./block-drop";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", () => ({ toast: toastMock }));
const { buildNoteEditorOptions } = await import("@/components/NoteEditor");

interface Mounted {
  editor: AnyEditor;
  view: any;
  container: HTMLElement;
  known: Set<string>;
  destroy(): void;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.restoreAllMocks();
  toastMock.mockReset();
});

function collectIds(blocks: readonly any[], out = new Set<string>()): Set<string> {
  for (const b of blocks) {
    out.add(b.id);
    collectIds(b.children ?? [], out);
  }
  return out;
}

function seededDoc(content: PartialBlockLike[]): Y.Doc {
  const doc = new Y.Doc();
  const seed = BlockNoteEditor.create({ schema: noteSchema, initialContent: content }) as AnyEditor;
  blocksToYXmlFragment(seed, seed.document, doc.getXmlFragment(YDOC_FRAGMENT));
  return doc;
}

// Content is written to the Y.Doc before mount, so it isn't on the undo stack.
function mount(content: PartialBlockLike[], doc: Y.Doc = seededDoc(content)): Mounted {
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
  const disarm = keepCollabUndoAlive(editor);
  let alive = true;
  const m: Mounted = {
    editor,
    view: editor.prosemirrorView,
    container,
    known: collectIds(editor.document),
    destroy() {
      if (!alive) return;
      alive = false;
      disarm();
      editor.unmount();
      container.remove();
      doc.destroy();
    },
  };
  cleanups.push(() => m.destroy());
  return m;
}

const normalized = (m: Mounted) => JSON.parse(JSON.stringify(m.editor.document), (key, value) => (key === "id" && !m.known.has(value) ? "?" : value));

type Box = readonly [left: number, top: number, right: number, bottom: number];

// The root `.bn-block-group` encloses every test coordinate, so core's SideMenu doesn't reroute the drop as a synthetic event.
// Other boxes are looked up by `<data-node-type>:<data-id>`.
function mockEditorBox(m: Mounted, boxes: Record<string, Box> = {}): void {
  const original = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.classList.contains("bn-block-group") && this.parentElement === m.view.dom) return new DOMRect(0, 0, 1000, 1000);
    const box = boxes[`${this.getAttribute("data-node-type")}:${this.getAttribute("data-id")}`];
    return box ? new DOMRect(box[0], box[1], box[2] - box[0], box[3] - box[1]) : original.call(this);
  });
}

/** `naturalWidth` / `complete` of the `<img>` inside block `id`; other images are not loaded. */
function mockLoadedImage(id: string, naturalWidth: number, complete = true): void {
  const mine = (img: HTMLImageElement) => img.closest("[data-id]")?.getAttribute("data-id") === id;
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockImplementation(function (this: HTMLImageElement) {
    return mine(this) ? naturalWidth : 0;
  });
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockImplementation(function (this: HTMLImageElement) {
    return complete && mine(this);
  });
}

function dragEvent(type: "dragover" | "drop", dataTransfer: unknown, ctrlKey: boolean, [x, y]: readonly [number, number] = [300, 150]): DragEvent {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  // Configurable like a native event's getters: the column gutter redirect redefines them.
  Object.defineProperty(event, "clientX", { value: x, configurable: true });
  Object.defineProperty(event, "clientY", { value: y, configurable: true });
  Object.defineProperty(event, "ctrlKey", { value: ctrlKey });
  Object.defineProperty(event, "altKey", { value: false });
  return event as DragEvent;
}

interface Gesture {
  drag: string;
  /** `posAtCoords` at the drop. */
  at: (m: Mounted) => number;
  range?: readonly [string, string];
  ctrlKey?: boolean;
  point?: readonly [number, number];
  boxes?: Record<string, Box>;
  beforeDrop?: (m: Mounted) => void;
  /** Runs between the drop and the dragend. */
  afterDrop?: (m: Mounted) => void;
}

/** A ⋮⋮ drag through core's real SideMenu dragstart, then a drop on `view.dom` and a dragend. */
function dragDrop(m: Mounted, g: Gesture): DragEvent {
  mockEditorBox(m, g.boxes);
  const { dataTransfer } = startBlockDrag(m.editor, g.drag, { range: g.range });
  const pos = g.at(m);
  m.view.posAtCoords = () => ({ pos, inside: -1 });
  g.beforeDrop?.(m);
  const event = dragEvent("drop", dataTransfer, !!g.ctrlKey, g.point);
  m.view.dom.dispatchEvent(event);
  g.afterDrop?.(m);
  m.editor.domElement!.parentElement!.dispatchEvent(new Event("dragend", { bubbles: true }));
  return event;
}

/** Text and inline images of every table cell paragraph, in document order. */
function cells(editor: AnyEditor): unknown[][] {
  const out: unknown[][] = [];
  editor.prosemirrorView!.state.doc.descendants((node) => {
    if (node.type.name !== "tableParagraph") return true;
    const items: unknown[] = [];
    node.forEach((child) => void items.push(child.isText ? child.text : { type: child.type.name, ...child.attrs }));
    out.push(items);
    return false;
  });
  return out;
}

const URL_I1 = "/api/uploads/xi1";
const cellImage = (width: number) => ({ type: "inlineImage", url: URL_I1, name: "i1", width, uploadKey: "" });
const TABLE = () => tableWithImages([["ab", "c2"]], "tb");
const TOP = () => [P("top", "t1"), IMG("i1"), TABLE(), P("end", "e1")];
const inCellAB = (m: Mounted) => textPos(m.editor, "ab", 1);
const inEnd = (m: Mounted) => textPos(m.editor, "end", 3);

function spies() {
  return { cell: vi.spyOn(blockDropModule, "cellImageDrop"), move: vi.spyOn(edgeDropModule, "blockMoveDrop") };
}

function expectOneRealCall(spy: ReturnType<typeof spies>["cell"], result: boolean): void {
  expect(spy).toHaveBeenCalledTimes(1);
  expect((spy.mock.calls[0]![2] as { synthetic?: boolean }).synthetic).not.toBe(true);
  expect(spy.mock.results[0]!.value).toBe(result);
}

/** A taken drop: `cellImageDrop` takes it, one undo step, and one Ctrl+Z restores the document. */
function takenDrop(m: Mounted, g: Gesture): { undo(): void } {
  const manager = collabUndoManager(m.editor)!;
  const before = m.editor.document;
  const stack = manager.undoStack.length;
  const s = spies();
  const event = dragDrop(m, g);
  expectOneRealCall(s.cell, true);
  expect(s.move).not.toHaveBeenCalled();
  expect(event.defaultPrevented).toBe(true);
  expect(m.view.dragging).toBeNull();
  expect(manager.undoStack.length).toBe(stack + 1);
  expect(integrity(m.editor)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });
  return {
    undo() {
      expect(pressKey(m.editor, "z", { ctrlKey: true })).toBe(true);
      expect(m.editor.document).toEqual(before);
    },
  };
}

/** Not taken: `cellImageDrop` returns false, and the result equals an editor whose `cellImageDrop` never takes over. */
function expectNotTaken(content: () => PartialBlockLike[], g: Gesture, after?: (m: Mounted, s: ReturnType<typeof spies>) => void): unknown {
  const m = mount(content());
  const s = spies();
  dragDrop(m, g);
  expectOneRealCall(s.cell, false);
  after?.(m, s);
  const got = normalized(m);
  m.destroy();
  vi.restoreAllMocks();

  const control = mount(content());
  vi.spyOn(blockDropModule, "cellImageDrop").mockReturnValue(false);
  dragDrop(control, g);
  expect(got).toEqual(normalized(control));
  return got;
}

describe("dragging an image block with the drag handle into a table cell", () => {
  it("BD1 a top-level image block dropped inside a cell's text becomes a 160px cell image there; the block is gone; one Ctrl+Z restores", () => {
    const m = mount(TOP());
    expect(document.activeElement, "precondition: the editor isn't focused").not.toBe(m.view.dom);
    let focusedAtDrop: Element | null = null;
    const drop = takenDrop(m, { drag: "i1", at: inCellAB, afterDrop: () => void (focusedAtDrop = document.activeElement) });
    expect(focusedAtDrop, "focused by the drop itself, before dragend").toBe(m.view.dom);
    expect(cells(m.editor)).toEqual([["a", cellImage(160), "b"], ["c2"]]);
    expect(shape(m.editor)).toBe("paragraph:top  table  paragraph:end");
    expect(m.editor.getBlock("i1")).toBeUndefined();
    const sel = m.view.state.selection;
    expect(sel.empty).toBe(true);
    expect(sel.$from.parent.type.name).toBe("tableParagraph");
    expect(sel.$from.nodeBefore?.type.name).toBe("inlineImage");
    drop.undo();
    expect(cells(m.editor)).toEqual([["ab"], ["c2"]]);
    // y-prosemirror restores the selection from before the drop on redo; it must not be a NodeSelection of whatever now sits where the block was.
    expect(pressKey(m.editor, "z", { ctrlKey: true, shiftKey: true })).toBe(true);
    expect(cells(m.editor)).toEqual([["a", cellImage(160), "b"], ["c2"]]);
    expect(m.view.state.selection.toJSON().type).toBe("text");
  });

  it("BD13 typing right before the drop stays its own undo step", () => {
    const m = mount(TOP());
    m.editor.setTextCursorPosition("t1", "end");
    m.view.dispatch(m.view.state.tr.insertText("Q"));
    takenDrop(m, { drag: "i1", at: inCellAB });
    expect(shape(m.editor)).toBe("paragraph:topQ  table  paragraph:end");
    expect(pressKey(m.editor, "z", { ctrlKey: true })).toBe(true);
    expect(shape(m.editor)).toBe("paragraph:topQ  image  table  paragraph:end");
    expect(cells(m.editor)).toEqual([["ab"], ["c2"]]);
  });

  it("BD2 an image block that is a column's only block leaves an empty paragraph and keeps the row", () => {
    const m = mount([P("top", "t1"), row([[IMG("i1")], [P("b", "b1")]], "r"), TABLE(), P("end", "e1")]);
    const drop = takenDrop(m, { drag: "i1", at: inCellAB });
    expect(shape(m.editor)).toBe("paragraph:top  ROW[COL(paragraph) | COL(paragraph:b)]  table  paragraph:end");
    expect(cells(m.editor)).toEqual([["a", cellImage(160), "b"], ["c2"]]);
    drop.undo();
    expect(shape(m.editor)).toBe("paragraph:top  ROW[COL(image) | COL(paragraph:b)]  table  paragraph:end");
  });

  it.each([
    [80, 80],
    [1000, 160],
    [10, 32],
  ])("BD3 a loaded image %ipx wide becomes a %ipx cell image (never wider than 160, never below the minimum size)", (natural, width) => {
    const m = mount(TOP());
    mockLoadedImage("i1", natural);
    takenDrop(m, { drag: "i1", at: inCellAB });
    expect(cells(m.editor)).toEqual([["a", cellImage(width), "b"], ["c2"]]);
  });

  it("BD3 an image that hasn't finished loading counts as unknown width: 160", () => {
    const m = mount(TOP());
    mockLoadedImage("i1", 80, false);
    takenDrop(m, { drag: "i1", at: inCellAB });
    expect(cells(m.editor)).toEqual([["a", cellImage(160), "b"], ["c2"]]);
  });

  it("BD14 dropping after a URL typed in the cell does not turn that URL into a link", () => {
    const m = mount([P("top", "t1"), IMG("i1"), tableWithImages([["https://example.com ", "c2"]], "tb"), P("end", "e1")]);
    takenDrop(m, { drag: "i1", at: (mm) => textPos(mm.editor, "https://example.com ", 20) });
    expect(cells(m.editor)).toEqual([["https://example.com ", cellImage(160)], ["c2"]]);
    const marks: string[] = [];
    m.view.state.doc.descendants((node: any) => void (node.isText && marks.push(...node.marks.map((mk: any) => mk.type.name))));
    expect(marks).toEqual([]);
  });

  it("BD9 an image with a caption goes into the cell without it; one Ctrl+Z brings the block and its caption back", () => {
    const m = mount([P("top", "t1"), { id: "i1", type: "image", props: { url: URL_I1, name: "i1", caption: "cap" } }, TABLE(), P("end", "e1")]);
    const drop = takenDrop(m, { drag: "i1", at: inCellAB });
    expect(cells(m.editor)).toEqual([["a", cellImage(160), "b"], ["c2"]]);
    expect(JSON.stringify(m.editor.document)).not.toContain("cap");
    drop.undo();
    expect((m.editor.getBlock("i1") as any).props.caption).toBe("cap");
  });
});

describe("cell text inside the column edge zone of a top-level table", () => {
  // The table spans x 0-600, so its right edge zone is 540-600; x 590 is on cell text and also a column edge.
  const EDGE = { point: [590, 150] as const, boxes: { "blockOuter:tb": [0, 100, 600, 200] as Box } };

  it("BD16 a drop on cell text inside the table's edge zone becomes a cell image, not a new row", () => {
    const m = mount(TOP());
    const edge = vi.spyOn(edgeDropModule, "edgeDrop");
    takenDrop(m, {
      drag: "i1",
      at: inCellAB,
      ...EDGE,
      beforeDrop: (mm) => {
        const event = dragEvent("drop", null, false, EDGE.point);
        expect(edgeTargetAt(mm.view, event, draggedBlocksOf(mm.view)), "precondition: the columns edge drop would also apply").toMatchObject({ kind: "newRow", side: "right" });
      },
    });
    expect(edge).not.toHaveBeenCalled();
    expect(shape(m.editor)).toBe("paragraph:top  table  paragraph:end");
    expect(cells(m.editor)).toEqual([["a", cellImage(160), "b"], ["c2"]]);
  });

  it("BD16 dragging over that point draws the inline cursor, not a vertical line", () => {
    const hook = vi.spyOn(blockDropModule, "computeCellAwareDropPosition");
    const m = mount(TOP());
    const pos = inCellAB(m);
    mockEditorBox(m, EDGE.boxes);
    Object.defineProperty(m.view.dom, "offsetParent", { get: () => m.container, configurable: true });
    const { dataTransfer } = startBlockDrag(m.editor, "i1");
    m.view.posAtCoords = () => ({ pos, inside: -1 });
    expect(edgeTargetAt(m.view, dragEvent("dragover", dataTransfer, false, EDGE.point), draggedBlocksOf(m.view)), "precondition").not.toBeNull();
    m.view.dom.dispatchEvent(dragEvent("dragover", dataTransfer, false, EDGE.point));
    expect(hook.mock.results.at(-1)?.value).toEqual({ pos, orientation: "inline" });
    const el = m.container.querySelector<HTMLElement>("[class*='prosemirror-dropcursor']");
    expect(el?.classList.contains("prosemirror-dropcursor-inline")).toBe(true);
    expect(m.container.querySelector(".prosemirror-dropcursor-vertical")).toBeNull();
  });
});

describe("drags that are not turned into a cell image behave as before", () => {
  it("BD4 a copy-drag (Ctrl held) into a cell is left to the default drop and keeps the original block", () => {
    expectNotTaken(TOP, { drag: "i1", at: inCellAB, ctrlKey: true }, (m, s) => {
      expect(s.move.mock.results.every((r) => r.value === false)).toBe(true);
      expect(m.editor.getBlock("i1")?.type).toBe("image");
      expect(cells(m.editor).flat().some((c) => typeof c === "object")).toBe(false);
    });
  });

  it("BD5 an image block with a child block is moved as a block", () => {
    const content = () => [P("top", "t1"), withChildren(IMG("i1"), [P("k", "k1")]), TABLE(), P("end", "e1")];
    expectNotTaken(content, { drag: "i1", at: inCellAB }, (m, s) => {
      expect(s.move.mock.results.at(-1)?.value).toBe(true);
      expect(cells(m.editor).flat().some((c) => typeof c === "object")).toBe(false);
      expect(m.editor.getBlock("i1")?.type).toBe("image");
    });
  });

  it("BD6 several dragged blocks including the image are moved as blocks", () => {
    const content = () => [P("top", "t1"), IMG("i1"), P("q", "q1"), TABLE(), P("end", "e1")];
    expectNotTaken(
      content,
      {
        drag: "i1",
        range: ["t1", "q1"],
        at: inCellAB,
        beforeDrop: (m) => expect(draggedBlocksOf(m.view)?.ids, "precondition: three blocks are dragged").toEqual(["t1", "i1", "q1"]),
      },
      (m, s) => {
        expect(s.move.mock.results.at(-1)?.value).toBe(true);
        expect(cells(m.editor).flat().some((c) => typeof c === "object")).toBe(false);
      },
    );
  });

  it("BD6 a drag record of two blocks whose first is the image has no cell target, while the image alone has one", () => {
    const m = mount([P("top", "t1"), IMG("i1"), P("q", "q1"), TABLE(), P("end", "e1")]);
    mockEditorBox(m);
    const { dataTransfer } = startBlockDrag(m.editor, "i1");
    const pos = inCellAB(m);
    m.view.posAtCoords = () => ({ pos, inside: -1 });
    const event = dragEvent("dragover", dataTransfer, false);
    const single = blockDropModule.cellImageDropTarget(m.view, event, { ids: ["i1"], kind: "node", hasRows: false }, m.editor);
    expect(single?.pos, "precondition").toBe(pos);
    expect(blockDropModule.cellImageDropTarget(m.view, event, { ids: ["i1", "q1"], kind: "multi", hasRows: false }, m.editor)).toBeNull();
  });

  it("BD7 a drop beside the table (in the next paragraph) is a block move", () => {
    expectNotTaken(TOP, { drag: "i1", at: inEnd }, (m, s) => {
      expect(s.move).toHaveBeenCalledTimes(1);
      expect(s.move.mock.results[0]!.value).toBe(true);
      expect(shape(m.editor)).toBe("paragraph:top  table  paragraph:end  image");
    });
  });

  it.each([
    ["an empty url", { url: "" }],
    ["the preview turned off", { url: URL_I1, showPreview: false }],
    ["a file: address", { url: "file:///C:/pics/a.png" }],
    ["a javascript: address", { url: "javascript:alert(1)" }],
  ])("BD10 an image block with %s is not turned into a cell image", (_label, props) => {
    const content = () => [P("top", "t1"), { id: "i1", type: "image", props: { name: "i1", ...props } } as PartialBlockLike, TABLE(), P("end", "e1")];
    expectNotTaken(content, { drag: "i1", at: inCellAB }, (m) => {
      expect(cells(m.editor).flat().some((c) => typeof c === "object")).toBe(false);
      expect(m.editor.getBlock("i1")?.type).toBe("image");
    });
  });

  it("BD10 an image block with a file: address has no cell drop target, so the drop cursor isn't inline over a cell either", () => {
    const m = mount([P("top", "t1"), { id: "i1", type: "image", props: { name: "i1", url: "file:///C:/pics/a.png" } } as PartialBlockLike, TABLE(), P("end", "e1")]);
    mockEditorBox(m);
    const { dataTransfer } = startBlockDrag(m.editor, "i1");
    const pos = inCellAB(m);
    m.view.posAtCoords = () => ({ pos, inside: -1 });
    const event = dragEvent("dragover", dataTransfer, false);
    expect(blockDropModule.cellImageDropTarget(m.view, event, draggedBlocksOf(m.view), m.editor)).toBeNull();
  });
});

describe("an image block dropped in the gutter beside a table in a column", () => {
  // [a|table]: row y 100-300, columns 0-288 and 312-600 (gutter 288-312); the table fills y 100-200 of column 2, so the gutter drop is moved to (456, 175).
  const content = () => [P("top", "t1"), IMG("i1"), row([[P("a", "a1")], [TABLE()]], "r"), P("end", "e1")];
  const GUTTER = [305, 150] as const;
  const boxes: Record<string, Box> = {
    "columnList:r": [0, 100, 600, 300],
    "column:rc0": [0, 100, 288, 300],
    "column:rc1": [312, 100, 600, 300],
    "blockOuter:a1": [0, 100, 288, 140],
    "blockOuter:tb": [312, 100, 600, 200],
  };

  // Between the columns -> the row's own position between them; anywhere in column 2 -> inside cell "ab".
  function posByCoords(m: Mounted): void {
    m.view.posAtCoords = ({ left }: { left: number; top: number }) => {
      if (left > 288 && left < 312) {
        const rowPos = blockPos(m.editor, "r");
        return { pos: rowPos + 1 + m.view.state.doc.nodeAt(rowPos).child(0).nodeSize, inside: -1 };
      }
      return { pos: left >= 312 ? inCellAB(m) : textPos(m.editor, "a", 1), inside: -1 };
    };
  }

  it("BD17 the drop goes before or after the table as a block, not into the cell the moved coordinates land on", () => {
    const got = expectNotTaken(content, { drag: "i1", at: inCellAB, point: GUTTER, boxes, beforeDrop: posByCoords }, (m, s) => {
      const event = s.cell.mock.calls[0]![2] as DragEvent;
      expect([event.clientX, event.clientY], "precondition: the gutter drop was moved onto the table").toEqual([456, 175]);
      expect(cells(m.editor).flat().some((c) => typeof c === "object")).toBe(false);
      expect(shape(m.editor)).toMatch(/^paragraph:top {2}ROW\[COL\(paragraph:a\) \| COL\((image,table|table,image)\)\] {2}paragraph:end$/);
      expect(m.editor.getBlock("i1")?.type).toBe("image");
    });
    expect(got).toBeTruthy();
  });

  it("BD17 dragging over the gutter draws no inline cursor", () => {
    const hook = vi.spyOn(blockDropModule, "computeCellAwareDropPosition");
    const m = mount(content());
    mockEditorBox(m, boxes);
    Object.defineProperty(m.view.dom, "offsetParent", { get: () => m.container, configurable: true });
    const { dataTransfer } = startBlockDrag(m.editor, "i1");
    posByCoords(m);
    m.view.dom.dispatchEvent(dragEvent("dragover", dataTransfer, false, GUTTER));
    expect(hook).toHaveBeenCalledTimes(1);
    expect((hook.mock.results[0]!.value as { orientation: string }).orientation).not.toBe("inline");
    expect(m.container.querySelector(".prosemirror-dropcursor-inline")).toBeNull();
  });
});

describe("collaboration", () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

  // An ordinary collab editor without the product's drop handlers.
  function plainEditor(doc: Y.Doc): AnyEditor {
    const editor = BlockNoteEditor.create(
      withCollaboration({
        schema: noteSchema,
        collaboration: { provider: { awareness: undefined }, fragment: doc.getXmlFragment(YDOC_FRAGMENT), user: { id: "alice", name: "alice", color: "hsl(0 65% 45%)" } },
      } as any),
    ) as any as AnyEditor;
    const el = document.createElement("div");
    document.body.appendChild(el);
    editor.mount(el);
    cleanups.push(() => {
      editor.unmount();
      el.remove();
      doc.destroy();
    });
    return editor;
  }

  it("BD15 a collaborator's typing in a block between the source and the table survives the drop", async () => {
    const content = [P("top", "t1"), IMG("i1"), P("mid", "m1"), TABLE(), P("end", "e1")];
    const d1 = seededDoc(content);
    const d2 = new Y.Doc();
    Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1));
    const alice = plainEditor(d1);
    const bob = mount(content, d2);
    await tick();
    alice.setTextCursorPosition("m1", "end");
    alice.prosemirrorView!.dispatch(alice.prosemirrorView!.state.tr.insertText("Q"));
    takenDrop(bob, { drag: "i1", at: inCellAB });
    Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1, Y.encodeStateVector(d2)));
    Y.applyUpdate(d1, Y.encodeStateAsUpdate(d2, Y.encodeStateVector(d1)));
    await tick();
    expect(shape(bob.editor)).toBe("paragraph:top  paragraph:midQ  table  paragraph:end");
    expect(shape(alice)).toBe(shape(bob.editor));
    expect(cells(alice)).toEqual([["a", cellImage(160), "b"], ["c2"]]);
    expect(cells(bob.editor)).toEqual(cells(alice));
  });
});

describe("other media blocks", () => {
  it("BD12 a video block dragged into a cell is not turned into a cell image", () => {
    const content = () => [P("top", "t1"), { id: "v1", type: "video", props: { url: "/api/uploads/xv1", name: "v1" } } as PartialBlockLike, TABLE(), P("end", "e1")];
    expectNotTaken(content, { drag: "v1", at: inCellAB }, (m) => {
      expect(cells(m.editor).flat().some((c) => typeof c === "object")).toBe(false);
      expect(m.editor.getBlock("v1")?.type).toBe("video");
    });
  });
});

describe("drop cursor while dragging an image block", () => {
  // Core's DropCursor attaches the line to `view.dom.offsetParent`, which jsdom doesn't have.
  function dragOver(m: Mounted, pos: number, ctrlKey = false, at?: { point: readonly [number, number]; boxes: Record<string, Box> }): void {
    mockEditorBox(m, at?.boxes);
    Object.defineProperty(m.view.dom, "offsetParent", { get: () => m.container, configurable: true });
    const { dataTransfer } = startBlockDrag(m.editor, "i1");
    m.view.posAtCoords = () => ({ pos, inside: -1 });
    m.view.dom.dispatchEvent(dragEvent("dragover", dataTransfer, ctrlKey, at?.point));
  }
  const cursor = (m: Mounted) => m.container.querySelector<HTMLElement>("[class*='prosemirror-dropcursor']");

  it("BD8 over a cell's text -> an inline cursor at the mouse position; elsewhere -> the column drop cursor's result", () => {
    const hook = vi.spyOn(blockDropModule, "computeCellAwareDropPosition");
    const inner = vi.spyOn(edgeDropModule, "computeDropPosition");
    const m = mount(TOP());
    const pos = inCellAB(m);
    dragOver(m, pos);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.results[0]!.value).toEqual({ pos, orientation: "inline" });
    expect(hook.mock.calls[0]![0].defaultPosition?.pos, "precondition: PM's drop point leaves the table").not.toBe(pos);
    expect(inner).not.toHaveBeenCalled();
    expect(cursor(m)?.classList.contains("prosemirror-dropcursor-inline")).toBe(true);

    hook.mockClear();
    dragOver(m, inEnd(m));
    expect(hook).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(hook.mock.results[0]!.value).toEqual(inner.mock.results[0]!.value);
    expect(cursor(m)?.classList.contains("prosemirror-dropcursor-inline")).toBe(false);
  });

  it("BD11 a copy-drag over a cell's text gets the column drop cursor's result", () => {
    const hook = vi.spyOn(blockDropModule, "computeCellAwareDropPosition");
    const inner = vi.spyOn(edgeDropModule, "computeDropPosition");
    const m = mount(TOP());
    dragOver(m, inCellAB(m), true);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(hook.mock.results[0]!.value).toEqual(inner.mock.results[0]!.value);
    expect((hook.mock.results[0]!.value as { orientation: string }).orientation).not.toBe("inline");
  });
});

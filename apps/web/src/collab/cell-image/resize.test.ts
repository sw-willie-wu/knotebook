/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view, input state and transactions directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it, vi } from "vitest";
import { collabUndoManager } from "@/collab/undo";
import { P, mountEditor, pressKey, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImageCss, cellImageDom, cellImagePositions, cellImageUrl, selectCellImage } from "@/test/cell-image-fixtures";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.restoreAllMocks();
});

const U = cellImageUrl(1);
const IMAGE = (props: Record<string, unknown> = {}) => ({ type: "inlineImage", props: { url: U, ...props } });

/** A cell is its text, its inline content, or inline content with a colspan. */
type Cell = string | unknown[] | { content: unknown[]; colspan?: number };

function table(rows: Cell[][], columnWidths?: (number | undefined)[], id = "t"): PartialBlockLike {
  const cell = (c: Cell) =>
    typeof c === "string"
      ? { type: "tableCell", content: [{ type: "text", text: c, styles: {} }] }
      : Array.isArray(c)
        ? { type: "tableCell", content: c }
        : { type: "tableCell", content: c.content, ...(c.colspan ? { props: { colspan: c.colspan } } : {}) };
  return {
    id,
    type: "table",
    content: { type: "tableContent", ...(columnWidths ? { columnWidths } : {}), rows: rows.map((cells) => ({ cells: cells.map(cell) })) },
  } as PartialBlockLike;
}

/**
 * jsdom has no layout: a cell image is drawn as wide as its inline width (or `shown`, as when a sized column shrinks it), and every cell has
 * 5px 10px padding and 1px borders (22px of chrome).
 */
function mockGeometry(shown?: number) {
  const rect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (!this.classList.contains("kb-cell-image")) return rect.call(this);
    return new DOMRect(0, 0, shown ?? (Number.parseFloat(this.style.width) || 0), 100);
  });
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element, pseudo?: string | null) => {
    const real = computed(el, pseudo);
    if (el.tagName !== "TD" && el.tagName !== "TH") return real;
    const chrome: Record<string, string> = { paddingLeft: "10px", paddingRight: "10px", borderLeftWidth: "1px", borderRightWidth: "1px" };
    return new Proxy(real, { get: (target, key) => (typeof key === "string" && key in chrome ? chrome[key] : Reflect.get(target, key)) });
  });
}

function setup(blocks: PartialBlockLike[], { collab = true, shown }: { collab?: boolean; shown?: number } = {}) {
  mockGeometry(shown);
  // A leading paragraph: a document that starts with a table makes y-prosemirror log a selection warning on mount.
  const mounted = mountEditor([P("x"), ...blocks], { collab });
  cleanups.push(() => mounted.destroy());
  const editor = mounted.editor;
  return { editor, view: editor.prosemirrorView! as any };
}

const firstImage = (editor: AnyEditor) => cellImagePositions(editor)[0]!;
const handleOf = (editor: AnyEditor, pos = firstImage(editor)) =>
  cellImageDom(editor, pos).querySelector<HTMLElement>('[data-kb-cell-image-part="handle"]')!;
const widthAt = (editor: AnyEditor, pos = firstImage(editor)) => editor.prosemirrorState.doc.nodeAt(pos)!.attrs.width as number;
const docJson = (editor: AnyEditor) => JSON.stringify(editor.prosemirrorState.doc.toJSON());

function tableNode(editor: AnyEditor) {
  let found: any = null;
  editor.prosemirrorState.doc.descendants((node: any) => {
    if (!found && node.type.name === "table") found = node;
  });
  return found;
}
/** `colwidth` of every cell, row by row. */
const colwidths = (editor: AnyEditor) => {
  const out: unknown[][] = [];
  tableNode(editor).forEach((row: any) => {
    const line: unknown[] = [];
    row.forEach((cell: any) => line.push(cell.attrs.colwidth ? [...cell.attrs.colwidth].map((w) => w ?? null) : null));
    out.push(line);
  });
  return out;
};

function pointer(type: string, target: EventTarget, clientX: number, pointerId = 1): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientX", { value: clientX });
  Object.defineProperty(event, "clientY", { value: 5 });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  Object.defineProperty(event, "button", { value: 0 });
  target.dispatchEvent(event);
  return event;
}

function drag(handle: HTMLElement, dx: number): Event {
  const down = pointer("pointerdown", handle, 100);
  pointer("pointermove", handle, 100 + dx);
  pointer("pointerup", handle, 100 + dx);
  return down;
}

function mouse(type: string, target: EventTarget): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "button", { value: 0 });
  Object.defineProperty(event, "clientX", { value: 5 });
  Object.defineProperty(event, "clientY", { value: 5 });
  target.dispatchEvent(event);
}

function countYUpdates(editor: AnyEditor): () => number {
  const doc = collabUndoManager(editor)!.doc;
  let n = 0;
  const on = () => n++;
  doc.on("update", on);
  cleanups.push(() => doc.off("update", on));
  return () => n;
}

function injectCss() {
  const style = document.createElement("style");
  style.textContent = cellImageCss();
  document.head.appendChild(style);
  cleanups.push(() => style.remove());
}

describe("cell image resize handle", () => {
  it("RS1 dragging the handle 100px right writes width 260 in one Y update and one undo step, and the press is cancelled and captured", () => {
    const capture = vi.spyOn(Element.prototype, "setPointerCapture").mockImplementation(() => {});
    const { editor } = setup([table([[[IMAGE()], "b"]])]);
    expect(widthAt(editor)).toBe(160);
    const updates = countYUpdates(editor);
    const manager = collabUndoManager(editor)!;
    const stack = manager.undoStack.length;
    const handle = handleOf(editor);
    expect(handle.parentElement).toBe(cellImageDom(editor, firstImage(editor)));
    const down = drag(handle, 100);
    expect(down.defaultPrevented).toBe(true);
    expect(capture).toHaveBeenCalledWith(1);
    expect(capture.mock.contexts[0]).toBe(handle);
    expect(widthAt(editor)).toBe(260);
    expect(cellImageDom(editor, firstImage(editor)).style.width).toBe("260px");
    expect(updates()).toBe(1);
    expect(manager.undoStack.length).toBe(stack + 1);
  });

  it("RS2 a press without movement (or with moves that round to no change) writes nothing, also on an image a sized column draws narrower than its width", () => {
    const plain = setup([table([[[IMAGE()], "b"]])]).editor;
    const before = docJson(plain);
    const updates = countYUpdates(plain);
    pointer("pointerdown", handleOf(plain), 100);
    pointer("pointerup", handleOf(plain), 100);
    expect(docJson(plain)).toBe(before);
    expect(updates()).toBe(0);
    cleanups.splice(0).reverse().forEach((c) => c());
    vi.restoreAllMocks();

    const shrunk = setup([table([[[IMAGE({ width: 400 })], "b"]], [200, 150])], { shown: 178 }).editor;
    const shrunkBefore = docJson(shrunk);
    pointer("pointerdown", handleOf(shrunk), 100);
    pointer("pointerup", handleOf(shrunk), 100);
    expect(docJson(shrunk)).toBe(shrunkBefore);
    pointer("pointerdown", handleOf(shrunk), 100);
    pointer("pointermove", handleOf(shrunk), 100);
    pointer("pointermove", handleOf(shrunk), 100.4);
    pointer("pointerup", handleOf(shrunk), 100.4);
    expect(docJson(shrunk)).toBe(shrunkBefore);
    expect(widthAt(shrunk)).toBe(400);
    cleanups.splice(0).reverse().forEach((c) => c());
    vi.restoreAllMocks();

    // A column at the core minimum (35) leaves 13px of content: the drawn width is below the 32 clamp.
    const tiny = setup([table([[[IMAGE({ width: 400 })], "b"]], [35, 150])], { shown: 13 }).editor;
    const tinyBefore = docJson(tiny);
    pointer("pointerdown", handleOf(tiny), 100);
    pointer("pointerup", handleOf(tiny), 100);
    expect(docJson(tiny)).toBe(tinyBefore);
    expect(widthAt(tiny)).toBe(400);
  });

  it("RS15 a widened column is capped at 4000 even when the image at 4000 plus the cell chrome is more", () => {
    const { editor } = setup([table([[[IMAGE({ width: 3990 })], "b1"], ["a2", "b2"]], [3990, 150])]);
    drag(handleOf(editor), 10);
    expect(widthAt(editor)).toBe(4000);
    expect(colwidths(editor)).toEqual([
      [[4000], [150]],
      [[4000], [150]],
    ]);
  });

  it("RS16 typing right before a resize stays its own undo step: one Ctrl+Z undoes only the resize, the next one the typing", () => {
    const { editor, view } = setup([table([[[IMAGE()], "b1"], ["a2", "b2"]], [200, 150])]);
    let at = -1;
    view.state.doc.descendants((node: any, pos: number) => {
      if (at === -1 && node.isText && node.text === "b1") at = pos + 2;
    });
    view.dispatch(view.state.tr.insertText("Q", at));
    drag(handleOf(editor), 100);
    expect(widthAt(editor)).toBe(260);
    expect(pressKey(editor, "z", { ctrlKey: true })).toBe(true);
    expect(widthAt(editor)).toBe(160);
    expect(colwidths(editor)[0]).toEqual([[200], [150]]);
    expect(editor.prosemirrorState.doc.textContent).toContain("b1Q");
    expect(pressKey(editor, "z", { ctrlKey: true })).toBe(true);
    expect(editor.prosemirrorState.doc.textContent).not.toContain("b1Q");
    expect(editor.prosemirrorState.doc.textContent).toContain("b1");
  });

  it("RS14 the drag starts from the drawn width: on an image a sized column draws at 178px, 10px right gives 188", () => {
    const { editor } = setup([table([[[IMAGE({ width: 400 })], "b"]], [200, 150])], { shown: 178 });
    drag(handleOf(editor), 10);
    expect(widthAt(editor)).toBe(188);
  });

  it("RS3 widening past a sized column widens every cell of that column to image width plus cell chrome; other columns stay; the preview moves the col first", () => {
    const { editor } = setup([
      table(
        [
          [[IMAGE()], "b1", "c1"],
          ["a2", "b2", "c2"],
          ["a3", "b3", "c3"],
        ],
        [200, 150, undefined],
      ),
    ]);
    const handle = handleOf(editor);
    const tableEl = handle.closest("table")!;
    const col0 = tableEl.querySelector<HTMLElement>(":scope > colgroup > col")!;
    expect(col0.style.width).toBe("200px");
    const minWidth = Number.parseFloat(tableEl.style.minWidth);
    expect(minWidth).toBeGreaterThan(350);
    const before = docJson(editor);
    pointer("pointerdown", handle, 100);
    pointer("pointermove", handle, 200);
    expect(col0.style.width).toBe("282px");
    expect(tableEl.style.minWidth).toBe(`${minWidth + 82}px`);
    expect(cellImageDom(editor, firstImage(editor)).style.width).toBe("260px");
    expect(docJson(editor)).toBe(before);
    pointer("pointerup", handle, 200);
    expect(widthAt(editor)).toBe(260);
    expect(colwidths(editor)).toEqual([
      [[282], [150], null],
      [[282], [150], null],
      [[282], [150], null],
    ]);
    expect(col0.style.width).toBe("282px");
  });

  it("RS4 a column without a width: only the image width is written", () => {
    const { editor } = setup([
      table([
        [[IMAGE()], "b1"],
        ["a2", "b2"],
      ]),
    ]);
    drag(handleOf(editor), 300);
    expect(widthAt(editor)).toBe(460);
    expect(colwidths(editor)).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it("RS5 a cell spanning two sized columns puts the shortfall on the last one; if either column has no width nothing is written to columns", () => {
    const merged = (widths: (number | undefined)[]) =>
      setup([
        table(
          [
            [{ content: [IMAGE()], colspan: 2 }, "c1"],
            ["a2", "b2", "c2"],
          ],
          widths,
        ),
      ]).editor;
    const sized = merged([120, 100, undefined]);
    drag(handleOf(sized), 140);
    expect(widthAt(sized)).toBe(300);
    expect(colwidths(sized)).toEqual([
      [[120, 202], null],
      [[120], [202], null],
    ]);
    cleanups.pop()!();
    const half = merged([120, undefined, undefined]);
    drag(handleOf(half), 140);
    expect(widthAt(half)).toBe(300);
    expect(colwidths(half)).toEqual([
      [[120, null], null],
      [[120], null, null],
    ]);
  });

  it("RS6 the release transaction is made of attribute steps only", () => {
    const { editor } = setup([table([[[IMAGE()], "b1"], ["a2", "b2"]], [200, 150])]);
    const trs: any[] = [];
    (editor as any)._tiptapEditor.on("transaction", ({ transaction }: any) => {
      if (transaction.docChanged) trs.push(transaction);
    });
    drag(handleOf(editor), 100);
    expect(trs).toHaveLength(1);
    const types = trs[0].steps.map((step: any) => step.toJSON().stepType);
    expect(types).toEqual(["attr", "attr", "attr"]);
  });

  it("RS7 the width is clamped to 32..4000", () => {
    const { editor } = setup([table([[[IMAGE()], "b"]])]);
    drag(handleOf(editor), -150);
    expect(widthAt(editor)).toBe(32);
    drag(handleOf(editor), 9000);
    expect(widthAt(editor)).toBe(4000);
  });

  it("RS8 the handle has no draggable ancestor; a mousedown on it is left alone by ProseMirror, unlike one on the selected img", () => {
    const { editor, view } = setup([table([[[IMAGE()], "b"]])], { collab: false });
    const pos = firstImage(editor);
    selectCellImage(editor, pos);
    const wrapper = cellImageDom(editor, pos);
    const handle = handleOf(editor);
    const img = wrapper.querySelector("img")!;
    const draggableAncestors = (el: Element) => {
      const out: Element[] = [];
      for (let at: Element | null = el; at && at !== view.dom; at = at.parentElement) if (at.getAttribute("draggable") === "true") out.push(at);
      return out;
    };
    expect(draggableAncestors(handle)).toEqual([]);
    expect(draggableAncestors(img)).toEqual([img]);

    view.posAtCoords = () => ({ pos, inside: pos });
    mouse("mousedown", handle);
    expect(view.input.mouseDown).toBeNull();
    expect(wrapper.hasAttribute("draggable")).toBe(false);
    mouse("mouseup", document);
    mouse("mousedown", img);
    expect(view.input.mouseDown !== null || wrapper.getAttribute("draggable") === "true").toBe(true);
    mouse("mouseup", document);
  });

  it("RS9 after a column is inserted left of the image, resizing widens the column the image is in now", () => {
    const { editor, view } = setup([table([[[IMAGE()], "b1"], ["a2", "b2"]], [200, 150])]);
    const dom = cellImageDom(editor, firstImage(editor));
    // Inserting cells row by row is what core's add-column command does underneath.
    const { schema } = view.state;
    const tr = view.state.tr;
    const rows: number[] = [];
    let tablePos = -1;
    view.state.doc.descendants((node: any, pos: number) => {
      if (node.type.name === "table") tablePos = pos;
      if (node.type.name === "tableRow") rows.push(pos);
    });
    expect(tablePos).toBeGreaterThan(-1);
    for (const rowPos of rows.reverse()) {
      tr.insert(rowPos + 1, schema.nodes.tableCell.create({ colwidth: [90] }, schema.nodes.tableParagraph.create(null, schema.text("n"))));
    }
    view.dispatch(tr);
    expect(colwidths(editor)).toEqual([
      [[90], [200], [150]],
      [[90], [200], [150]],
    ]);
    const pos = firstImage(editor);
    expect(cellImageDom(editor, pos)).toBe(dom);
    drag(handleOf(editor, pos), 100);
    expect(widthAt(editor, pos)).toBe(260);
    expect(colwidths(editor)).toEqual([
      [[90], [282], [150]],
      [[90], [282], [150]],
    ]);
  });

  it("RS10 one Ctrl+Z restores both the width and the widened column, one Ctrl+Y brings both back", () => {
    const { editor } = setup([table([[[IMAGE()], "b1"], ["a2", "b2"]], [200, 150])]);
    drag(handleOf(editor), 100);
    const after = docJson(editor);
    expect(widthAt(editor)).toBe(260);
    expect(pressKey(editor, "z", { ctrlKey: true })).toBe(true);
    expect(widthAt(editor)).toBe(160);
    expect(colwidths(editor)).toEqual([
      [[200], [150]],
      [[200], [150]],
    ]);
    expect(pressKey(editor, "y", { ctrlKey: true })).toBe(true);
    expect(widthAt(editor)).toBe(260);
    expect(colwidths(editor)).toEqual([
      [[282], [150]],
      [[282], [150]],
    ]);
    expect(docJson(editor)).toBe(after);
  });

  it("RS11 with the real index.css rules, read-only hides the handle and a drag on it writes nothing", () => {
    injectCss();
    const { editor } = setup([table([[[IMAGE()], "b"]])]);
    const pos = firstImage(editor);
    selectCellImage(editor, pos);
    const handle = handleOf(editor);
    expect(getComputedStyle(handle).display).toBe("block");
    editor.isEditable = false;
    expect(getComputedStyle(handle).display).toBe("none");
    const before = docJson(editor);
    const updates = countYUpdates(editor);
    const down = drag(handle, 100);
    expect(down.defaultPrevented).toBe(false);
    expect(docJson(editor)).toBe(before);
    expect(updates()).toBe(0);
    editor.isEditable = true;
    expect(getComputedStyle(handleOf(editor)).display).toBe("block");
  });

  it("RS12 a placeholder's handle exists but is hidden and inert; once the url is set in place the same node view's handle shows and resizes", () => {
    injectCss();
    const { editor } = setup([table([[[IMAGE({ url: "", uploadKey: "k" })], "b"]])]);
    const pos = firstImage(editor);
    selectCellImage(editor, pos);
    const wrapper = cellImageDom(editor, pos);
    const handle = handleOf(editor);
    expect(handle).not.toBeNull();
    expect(getComputedStyle(handle).display).toBe("none");
    const before = docJson(editor);
    const down = drag(handle, 100);
    expect(down.defaultPrevented).toBe(false);
    expect(docJson(editor)).toBe(before);

    editor.transact((tr) => tr.setNodeAttribute(pos, "url", U));
    expect(cellImageDom(editor, pos)).toBe(wrapper);
    expect(handleOf(editor, pos)).toBe(handle);
    expect(getComputedStyle(handle).display).toBe("block");
    drag(handle, 100);
    expect(widthAt(editor, pos)).toBe(260);
  });

  it("RS13 a cancelled pointer restores the preview widths and writes nothing", () => {
    const { editor } = setup([table([[[IMAGE()], "b1"], ["a2", "b2"]], [200, 150])]);
    const handle = handleOf(editor);
    const tableEl = handle.closest("table")!;
    const col0 = tableEl.querySelector<HTMLElement>(":scope > colgroup > col")!;
    const minWidth = tableEl.style.minWidth;
    const width = tableEl.style.width;
    const before = docJson(editor);
    pointer("pointerdown", handle, 100);
    pointer("pointermove", handle, 300);
    expect(col0.style.width).toBe("382px");
    expect(width).toBe("350px");
    expect(tableEl.style.width).toBe("532px");
    pointer("pointercancel", handle, 300);
    expect(col0.style.width).toBe("200px");
    expect(tableEl.style.minWidth).toBe(minWidth);
    expect(tableEl.style.width).toBe(width);
    expect(cellImageDom(editor, firstImage(editor)).style.width).toBe("160px");
    expect(docJson(editor)).toBe(before);
  });
});

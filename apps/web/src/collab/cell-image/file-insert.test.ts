/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view directly (types unavailable in apps/web) */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import i18n from "@/i18n";
import type { EditorRef } from "@/components/wikilink/menu";
import { bindUploadNote } from "@/collab/upload-block-status";
import { collabUndoManager } from "@/collab/undo";
import { createFakeDataTransfer } from "@/test/drag-fixtures";
import { FakeXhr, installFakeXhr } from "@/test/fake-xhr";
import { P, textPos, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImageDom, cellImagePositions, cellImageUrl, tableWithImages } from "@/test/cell-image-fixtures";
import { getUploadItems, resetUploadQueueForTest } from "@/uploads/upload-queue-store";
import type { PrecheckCtx } from "@/uploads/precheck";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", () => ({ toast: toastMock }));

// The write waits on the note's connection; these cases stop at the upload, so the connection never becomes writable.
vi.mock("@/collab/note-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/collab/note-connection")>()),
  isNoteOnScreen: () => true,
  acquireNoteConnection: () => ({
    doc: null,
    provider: {},
    getState: () => ({ phase: "connecting" }),
    isSynced: () => false,
    subscribe: () => () => {},
    whenWritable: () => new Promise(() => {}),
    hasEditor: () => false,
    release: () => {},
  }),
}));

const upload = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@/uploads/upload-file", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/uploads/upload-file")>();
  upload.start.mockImplementation(real.startCellImageUpload);
  return { ...real, startCellImageUpload: upload.start };
});

const { buildNoteEditorOptions } = await import("@/components/NoteEditor");
const { withCellImageFiles } = await import("./file-insert");
const { resetUploadRunnerForTest } = await import("@/uploads/upload-runner");

const MIB = 1_048_576;
const KEY = /^[0-9a-f]{32}$/;
const roomy = (): Promise<PrecheckCtx> => Promise.resolve({ maxUploadBytes: 10 * MIB, maxMediaUploadBytes: 100 * MIB, roomBytes: null });

const cleanups: (() => void)[] = [];
beforeEach(async () => {
  await i18n.changeLanguage("en");
  installFakeXhr();
  toastMock.mockClear();
  upload.start.mockClear();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  resetUploadRunnerForTest();
  resetUploadQueueForTest();
  vi.unstubAllGlobals();
});

const setup = (): PartialBlockLike[] => [P("top"), tableWithImages([["c1", "c2"]], "tbl")];

function mount(precheckCtx: () => Promise<PrecheckCtx> = roomy): { editor: AnyEditor; view: any } {
  const doc = new Y.Doc();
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
      precheckCtx,
    }),
  ) as unknown as AnyEditor;
  editorRef.current = editor;
  bindUploadNote(editor, "n");
  const container = document.createElement("div");
  document.body.appendChild(container);
  editor.mount(container);
  cleanups.push(() => {
    editor.unmount();
    container.remove();
    doc.destroy();
  });
  editor.replaceBlocks(editor.document, setup());
  const view = editor.prosemirrorView as any;
  // Inside the editor's box, so core's SideMenu doesn't re-dispatch the drop as a synthetic one.
  const original = Element.prototype.getBoundingClientRect;
  const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.classList.contains("bn-block-group") && this.parentElement === view.dom) return new DOMRect(0, 0, 1000, 1000);
    return original.call(this);
  });
  cleanups.push(() => rect.mockRestore());
  return { editor, view };
}

const png = (name = "shot.png") => new File([new Uint8Array([1])], name, { type: "image/png" });
const pdf = (name = "doc.pdf") => new File([new Uint8Array([1])], name, { type: "application/pdf" });

function transfer(files: File[], data: Record<string, string> = {}) {
  const dt = createFakeDataTransfer(["Files"], { store: true });
  for (const [type, value] of Object.entries(data)) dt.setData(type, value);
  dt.files = files;
  dt.items = files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f }));
  return dt;
}

function paste(view: any, dt: unknown): Event {
  const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: dt });
  view.dom.dispatchEvent(event);
  return event;
}

/** Records every drop that reaches the editor, so a case can check that exactly one real (non-synthetic) drop arrived. */
function drop(view: any, pos: number, dt: unknown): { event: Event; seen: boolean[] } {
  view.posAtCoords = () => ({ pos, inside: -1 });
  const seen: boolean[] = [];
  const record = (e: Event) => void seen.push((e as any).synthetic === true);
  view.dom.addEventListener("drop", record);
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dt });
  Object.defineProperty(event, "clientX", { value: 300 });
  Object.defineProperty(event, "clientY", { value: 150 });
  view.dom.dispatchEvent(event);
  view.dom.removeEventListener("drop", record);
  return { event, seen };
}

function select(view: any, json: Record<string, unknown>): void {
  let base = view.state.selection.constructor;
  for (let p = Object.getPrototypeOf(base); p && p !== Function.prototype; p = Object.getPrototypeOf(base)) base = p;
  view.dispatch(view.state.tr.setSelection(base.fromJSON(view.state.doc, json)));
}
const caretAt = (view: any, pos: number) => select(view, { type: "text", anchor: pos, head: pos });

const text = (s: string) => ({ type: "text", text: s, styles: {} });
const placeholder = (name: string) => ({ type: "inlineImage", props: { url: "", name, width: 160, uploadKey: expect.stringMatching(KEY) } });
const cells = (editor: AnyEditor) => {
  const table = editor.document.find((b) => b.type === "table") as any;
  return table.content.rows.map((r: any) => r.cells.map((c: any) => c.content));
};
const keysOf = (editor: AnyEditor): string[] => cellImagePositions(editor).map((pos) => editor.prosemirrorState.doc.nodeAt(pos)!.attrs.uploadKey as string);
const types = (editor: AnyEditor) => editor.document.map((b) => b.type);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("image files pasted into a table cell", () => {
  it("FI1 one PNG pasted in a cell becomes a placeholder named after the file, width 160, with a fresh key, and its upload starts with that key", async () => {
    const { editor, view } = mount();
    caretAt(view, textPos(editor, "c1", 2));
    const file = png();
    const event = paste(view, transfer([file]));

    expect(event.defaultPrevented).toBe(true);
    expect(cells(editor)).toEqual([[[text("c1"), placeholder("shot.png")], [text("c2")]]]);
    expect(types(editor)).toEqual(["paragraph", "table"]);
    const [key] = keysOf(editor);
    expect(upload.start).toHaveBeenCalledTimes(1);
    expect(upload.start).toHaveBeenCalledWith(expect.objectContaining({ noteId: "n" }), file, "tbl", key);
    await flush();
    expect(getUploadItems()).toMatchObject([{ noteId: "n", blockId: "tbl", inlineKey: key, fileName: "shot.png", status: "uploading" }]);
    expect(FakeXhr.instances).toHaveLength(1);
  });

  it("FI1 the upload is filed under the table's own block, also when the table is nested under another block", async () => {
    const { editor, view } = mount();
    editor.replaceBlocks(editor.document, [{ ...P("top"), children: [tableWithImages([["c1", "c2"]], "inner")] } as PartialBlockLike]);
    caretAt(view, textPos(editor, "c1", 2));
    paste(view, transfer([png()]));
    expect(upload.start).toHaveBeenCalledWith(expect.anything(), expect.anything(), "inner", keysOf(editor)[0]);
  });

  it("FI2 two images: two placeholders in order, the caret after the second, one undo step that removes both", () => {
    const { editor, view } = mount();
    caretAt(view, textPos(editor, "c1", 1));
    const undo = collabUndoManager(editor)!;
    const before = undo.undoStack.length;
    const a = png("a.png");
    const b = new File([new Uint8Array([1])], "b.jpg", { type: "image/jpeg" });
    paste(view, transfer([a, b]));

    expect(cells(editor)).toEqual([[[text("c"), placeholder("a.png"), placeholder("b.jpg"), text("1")], [text("c2")]]]);
    const keys = keysOf(editor);
    expect(new Set(keys).size).toBe(2);
    expect(upload.start.mock.calls.map((c) => [c[1], c[2], c[3]])).toEqual([
      [a, "tbl", keys[0]],
      [b, "tbl", keys[1]],
    ]);
    const sel = view.state.selection;
    expect(sel.empty).toBe(true);
    expect(sel.from).toBe(cellImagePositions(editor)[1]! + 1);
    expect(sel.$from.parent.type.name).toBe("tableParagraph");
    expect(undo.undoStack.length).toBe(before + 1);

    undo.undo();
    expect(cells(editor)).toEqual([[[text("c1")], [text("c2")]]]);
  });

  it("FI2 typing right before the paste stays when the paste is undone", () => {
    const { editor, view } = mount();
    caretAt(view, textPos(editor, "c1", 2));
    view.dispatch(view.state.tr.insertText("Q"));
    paste(view, transfer([png()]));
    collabUndoManager(editor)!.undo();
    expect(cells(editor)).toEqual([[[text("c1Q")], [text("c2")]]]);
  });

  it("FI2 selected text in the cell is replaced by the placeholder", () => {
    const { editor, view } = mount();
    const start = textPos(editor, "c1", 0);
    select(view, { type: "text", anchor: start, head: start + 1 });
    paste(view, transfer([png()]));
    expect(cells(editor)).toEqual([[[placeholder("shot.png"), text("1")], [text("c2")]]]);
  });

  it("FI3 a PNG with a PDF pasted in a cell is not taken: unchanged behaviour, both become blocks after the table", async () => {
    const { editor, view } = mount();
    caretAt(view, textPos(editor, "c1", 2));
    paste(view, transfer([png(), pdf()]));
    await flush();

    expect(upload.start).not.toHaveBeenCalled();
    expect(cellImagePositions(editor)).toEqual([]);
    expect(cells(editor)).toEqual([[[text("c1")], [text("c2")]]]);
    expect(types(editor)).toEqual(["paragraph", "table", "file", "image"]);
  });

  it("FI3 a PNG with a PDF dropped on a cell is not taken either", async () => {
    const { editor, view } = mount();
    drop(view, textPos(editor, "c1", 1), transfer([png(), pdf()]));
    await flush();

    expect(upload.start).not.toHaveBeenCalled();
    expect(cellImagePositions(editor)).toEqual([]);
    expect(cells(editor)).toEqual([[[text("c1")], [text("c2")]]]);
    expect(types(editor)).toEqual(["paragraph", "table", "file", "image"]);
  });

  it("FI10 an image file pasted into an ordinary paragraph leaves undo grouping alone: no extra boundary after the typing before it", async () => {
    const { editor, view } = mount();
    const undo = collabUndoManager(editor)!;
    undo.stopCapturing();
    caretAt(view, textPos(editor, "top", 3));
    view.dispatch(view.state.tr.insertText("x"));
    const stop = vi.spyOn(undo, "stopCapturing");
    cleanups.push(() => stop.mockRestore());
    paste(view, transfer([png()]));
    await flush();

    expect(stop).not.toHaveBeenCalled();
    expect(upload.start).not.toHaveBeenCalled();
    expect(types(editor)).toEqual(["paragraph", "image", "table"]);
    // The typing and BlockNote's image block share one capture window, so one undo removes both.
    undo.undo();
    expect(editor.document.map((b) => [b.type, Array.isArray(b.content) ? b.content.map((c: any) => c.text).join("") : ""])).toEqual([
      ["paragraph", "top"],
      ["table", ""],
    ]);
  });

  it("FI10 no undo boundary either for an image file dropped on an ordinary paragraph, or pasted over a selection leaving the cell", async () => {
    const { editor, view } = mount();
    editor.replaceBlocks(editor.document, [P("top"), tableWithImages([["c1", "c2"]], "tbl"), P("after")]);
    const stop = vi.spyOn(collabUndoManager(editor)!, "stopCapturing");
    cleanups.push(() => stop.mockRestore());

    drop(view, textPos(editor, "top", 1), transfer([png()]));
    await flush();
    expect(stop).not.toHaveBeenCalled();

    select(view, { type: "text", anchor: textPos(editor, "c1", 1), head: textPos(editor, "after", 2) });
    expect(view.state.selection.$from.parent.type.name).toBe("tableParagraph");
    paste(view, transfer([png()]));
    await flush();
    expect(stop).not.toHaveBeenCalled();
    expect(upload.start).not.toHaveBeenCalled();
    expect(cellImagePositions(editor)).toEqual([]);
  });

  it("FI4 a paste over a cell selection is not taken", async () => {
    const { editor, view } = mount();
    const cellPos: number[] = [];
    view.state.doc.descendants((n: any, p: number) => {
      if (n.type.name === "tableCell") cellPos.push(p);
    });
    select(view, { type: "cell", anchor: cellPos[0], head: cellPos[1] });
    expect(view.state.selection.toJSON().type).toBe("cell");
    paste(view, transfer([png()]));
    await flush();

    expect(upload.start).not.toHaveBeenCalled();
    expect(cellImagePositions(editor)).toEqual([]);
    expect(types(editor)).toEqual(["paragraph", "table", "image"]);
  });

  it("FI4 a paste while a cell image is selected is not taken either", async () => {
    const { editor, view } = mount();
    editor.replaceBlocks(editor.document, [P("top"), tableWithImages([[["c", { url: cellImageUrl(1), width: 100 }], "c2"]], "tbl")]);
    const [imagePos] = cellImagePositions(editor);
    select(view, { type: "node", anchor: imagePos });
    expect(view.state.selection.$from.parent.type.name).toBe("tableParagraph");
    paste(view, transfer([png()]));
    await flush();

    expect(upload.start).not.toHaveBeenCalled();
    expect(keysOf(editor)).toEqual([""]);
    expect(types(editor)).toEqual(["paragraph", "table", "image"]);
  });

  it("FI5 a data: image in the transfer is stopped by the media blocking first: its toast, no placeholder, no upload", () => {
    const { editor, view } = mount();
    caretAt(view, textPos(editor, "c1", 2));
    const before = JSON.stringify(editor.document);
    const event = paste(view, transfer([png()], { "text/html": '<img src="data:image/png;base64,iVBORw0KGgo=">' }));

    expect(event.defaultPrevented).toBe(true);
    expect(toastMock).toHaveBeenCalledWith({ title: "note.transferDataUrl" });
    expect(upload.start).not.toHaveBeenCalled();
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  it("FI5 the same transfer dropped on a cell is stopped by the media blocking too", () => {
    const { editor, view } = mount();
    const before = JSON.stringify(editor.document);
    const { event } = drop(view, textPos(editor, "c1", 1), transfer([png()], { "text/html": '<img src="data:image/png;base64,iVBORw0KGgo=">' }));

    expect(event.defaultPrevented).toBe(true);
    expect(toastMock).toHaveBeenCalledWith({ title: "note.transferDataUrl" });
    expect(upload.start).not.toHaveBeenCalled();
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  // Configurable like the prototype getter of a real event: the media blocking leaves only the files on it (#632).
  const narrowable = (event: Event, key: string, dt: unknown) => Object.defineProperty(event, key, { value: dt, configurable: true });

  it("FI8 image files pasted with a browser's text/html or a file name: placeholders and uploads, as for the files alone", () => {
    const { editor, view } = mount();
    caretAt(view, textPos(editor, "c1", 2));
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    narrowable(event, "clipboardData", transfer([png()], { "text/html": '<img src="https://img.example.test/a.png">', "text/plain": "shot.png" }));
    view.dom.dispatchEvent(event);

    expect(cells(editor)).toEqual([[[text("c1"), placeholder("shot.png")], [text("c2")]]]);
    expect(upload.start).toHaveBeenCalledTimes(1);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("FI8 the same files dropped on a cell with text/uri-list and text/html", () => {
    const { editor, view } = mount();
    view.posAtCoords = () => ({ pos: textPos(editor, "c1", 1), inside: -1 });
    const event = new Event("drop", { bubbles: true, cancelable: true });
    narrowable(event, "dataTransfer", transfer([png()], { "text/uri-list": "https://img.example.test/a.png", "text/html": '<img src="https://img.example.test/a.png">' }));
    Object.defineProperty(event, "clientX", { value: 300 });
    Object.defineProperty(event, "clientY", { value: 150 });
    view.dom.dispatchEvent(event);

    expect(cells(editor)).toEqual([[[text("c"), placeholder("shot.png"), text("1")], [text("c2")]]]);
    expect(upload.start).toHaveBeenCalledTimes(1);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("FI7 read-only: a paste in a cell and a drop on a cell are not taken", () => {
    const { editor, view } = mount();
    caretAt(view, textPos(editor, "c1", 2));
    editor.isEditable = false;
    paste(view, transfer([png()]));
    drop(view, textPos(editor, "c1", 1), transfer([png()]));

    expect(upload.start).not.toHaveBeenCalled();
    expect(cellImagePositions(editor)).toEqual([]);
    expect(types(editor)).toEqual(["paragraph", "table"]);
  });

  it("FI8 a refused pre-check keeps the placeholder, which shows the reason", async () => {
    const { editor, view } = mount(() => Promise.resolve({ maxUploadBytes: 10 * MIB, maxMediaUploadBytes: 100 * MIB, roomBytes: 0 }));
    caretAt(view, textPos(editor, "c1", 2));
    paste(view, transfer([png()]));
    await flush();

    const [key] = keysOf(editor);
    expect(cells(editor)).toEqual([[[text("c1"), placeholder("shot.png")], [text("c2")]]]);
    expect(getUploadItems()).toMatchObject([{ inlineKey: key, status: "failed", precheck: { reason: "noRoom" } }]);
    expect(FakeXhr.instances).toHaveLength(0);
    const status = cellImageDom(editor, cellImagePositions(editor)[0]!).querySelector<HTMLElement>('[data-kb-cell-image-part="status"]')!;
    expect(status.style.display).toBe("");
    expect(status.textContent).toContain("This file is 1 B; this space has 0 B left.");
  });
});

describe("image files dropped on a table cell from outside", () => {
  it("FI6 a PNG dropped on cell text becomes a placeholder at the drop point, with the caret after it", async () => {
    const { editor, view } = mount();
    caretAt(view, textPos(editor, "top", 3));
    expect(view.hasFocus()).toBe(false);
    const file = png();
    const { event, seen } = drop(view, textPos(editor, "c1", 1), transfer([file]));

    expect(seen).toEqual([false]);
    expect(view.hasFocus()).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(cells(editor)).toEqual([[[text("c"), placeholder("shot.png"), text("1")], [text("c2")]]]);
    expect(types(editor)).toEqual(["paragraph", "table"]);
    expect(upload.start).toHaveBeenCalledTimes(1);
    expect(upload.start).toHaveBeenCalledWith(expect.objectContaining({ noteId: "n" }), file, "tbl", keysOf(editor)[0]);
    const sel = view.state.selection;
    expect(sel.empty).toBe(true);
    expect(sel.from).toBe(cellImagePositions(editor)[0]! + 1);
    await flush();
    expect(getUploadItems()).toMatchObject([{ blockId: "tbl", inlineKey: keysOf(editor)[0], status: "uploading" }]);
  });

  it("FI6 a drop on a cell while an editor drag is under way is not taken, even with image files", async () => {
    const { editor, view } = mount();
    const from = textPos(editor, "top", 0);
    view.dragging = { slice: view.state.doc.slice(from, from + 1), move: false };
    drop(view, textPos(editor, "c1", 1), transfer([png()]));
    await flush();

    expect(upload.start).not.toHaveBeenCalled();
    expect(cellImagePositions(editor)).toEqual([]);
    expect(cells(editor)).toEqual([[[text("c1")], [text("c2")]]]);
  });

  it("FI6 a PNG dropped at top level is not taken: unchanged behaviour, an image block", async () => {
    const { editor, view } = mount();
    const { seen } = drop(view, textPos(editor, "top", 1), transfer([png()]));
    await flush();

    expect(seen).toEqual([false]);
    expect(upload.start).not.toHaveBeenCalled();
    expect(cellImagePositions(editor)).toEqual([]);
    expect(types(editor)).toEqual(["paragraph", "image", "table"]);
  });

  it("FI9 posAtCoords throwing leaves the drop to the existing handling", () => {
    const { editor, view } = mount();
    const inner = { paste: vi.fn<(view: unknown, e: ClipboardEvent) => boolean>(() => false), drop: vi.fn<(view: unknown, e: DragEvent) => boolean>(() => false) };
    const events = withCellImageFiles({ current: editor }, { noteId: "n", translate: (k) => k, precheckCtx: roomy }, inner);
    const fake = {
      editable: true,
      dragging: null,
      state: view.state,
      posAtCoords: () => {
        throw new Error("posAtCoords failed");
      },
    };
    const event = new Event("drop", { cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer([png()]) });

    expect(events.drop(fake, event as DragEvent)).toBe(false);
    expect(inner.drop).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
    expect(upload.start).not.toHaveBeenCalled();
  });
});

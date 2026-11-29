/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view directly (types unavailable in apps/web) */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { isSafeMediaUrl } from "@knotebook/shared";
import i18n from "@/i18n";
import type { EditorRef } from "@/components/wikilink/menu";
import { bindUploadNote } from "@/collab/upload-block-status";
import { collabUndoManager } from "@/collab/undo";
import { cellImagePanelState, closeCellImagePanel, openCellImagePanel } from "@/collab/cell-image/panel-store";
import { buildSlashMenuItems } from "@/components/slash-menu";
import { installFakeXhr } from "@/test/fake-xhr";
import { P, textPos, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImageCollabPair, tableWithImages } from "@/test/cell-image-fixtures";
import { resetUploadQueueForTest } from "@/uploads/upload-queue-store";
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
const { CellImagePanel } = await import("./CellImagePanel");
const { resetUploadRunnerForTest } = await import("@/uploads/upload-runner");

const MIB = 1_048_576;
const KEY = /^[0-9a-f]{32}$/;
const UPLOAD_ID = "00000000-0000-4000-8000-000000000001";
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
  act(() => closeCellImagePanel());
  resetUploadRunnerForTest();
  resetUploadQueueForTest();
  vi.unstubAllGlobals();
});

const setup = (): PartialBlockLike[] => [P("top"), tableWithImages([["c1", ""]], "tbl")];

function mount(): { editor: AnyEditor; view: any } {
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
      precheckCtx: roomy,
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
  return { editor, view: editor.prosemirrorView as any };
}

function renderPanel(editor: AnyEditor) {
  const result = render(<CellImagePanel editor={editor} noteId="n" precheckCtx={roomy} />);
  cleanups.push(() => result.unmount());
  return result;
}

function caretAt(view: any, pos: number): void {
  let base = view.state.selection.constructor;
  for (let p = Object.getPrototypeOf(base); p && p !== Function.prototype; p = Object.getPrototypeOf(base)) base = p;
  view.dispatch(view.state.tr.setSelection(base.fromJSON(view.state.doc, { type: "text", anchor: pos, head: pos })));
}

// Start of the empty second cell's paragraph.
function emptyCellPos(editor: AnyEditor): number {
  let pos = -1;
  editor.prosemirrorState.doc.descendants((node, p) => {
    if (pos === -1 && node.type.name === "tableParagraph" && node.content.size === 0) pos = p + 1;
  });
  if (pos === -1) throw new Error("no empty cell");
  return pos;
}

const text = (s: string) => ({ type: "text", text: s, styles: {} });
const image = (props: Record<string, unknown>) => ({ type: "inlineImage", props: { url: "", name: "", width: 160, uploadKey: "", ...props } });
const cells = (editor: AnyEditor) => {
  const table = editor.document.find((b) => b.type === "table") as any;
  return table.content.rows.map((r: any) => r.cells.map((c: any) => c.content));
};
const png = (name = "shot.png") => new File([new Uint8Array([1])], name, { type: "image/png" });
const dialog = () => screen.queryByRole("dialog", { name: "Add an image to this table cell" });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function openInCell(editor: AnyEditor, view: any, pos = textPos(editor, "c1", 2)): void {
  caretAt(view, pos);
  act(() => openCellImagePanel(editor));
}

function pickFile(file: File): void {
  const input = screen.getByLabelText("Choose an image file to upload") as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
}

function submitUrl(url: string, how: "click" | "enter" = "click"): void {
  fireEvent.click(screen.getByRole("tab", { name: "Embed link" }));
  const input = screen.getByLabelText("Link to embed");
  fireEvent.change(input, { target: { value: url } });
  if (how === "enter") fireEvent.keyDown(input, { key: "Enter" });
  else fireEvent.click(screen.getByRole("button", { name: "Embed" }));
}

describe("CellImagePanel", () => {
  it("CP1 the slash menu's Image item in a table cell opens the panel and leaves the document alone", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    caretAt(view, textPos(editor, "c1", 2));
    const before = JSON.stringify(editor.document);
    const item = buildSlashMenuItems(editor, (k) => k, () => {}).find((entry) => (entry as { key?: string }).key === "image")!;
    act(() => item.onItemClick());

    expect(dialog()).not.toBeNull();
    expect(dialog()!.hasAttribute("data-cell-image-panel")).toBe(true);
    expect(JSON.stringify(editor.document)).toBe(before);
    expect(document.activeElement).toBe(screen.getByLabelText("Choose an image file to upload"));
    expect(screen.getByLabelText("Choose an image file to upload").getAttribute("accept")).toBe("image/*");
    expect(screen.getByRole("tab", { name: "Upload" }).getAttribute("aria-selected")).toBe("true");
  });

  it("CP6 the slash menu's Image item in a top-level paragraph still inserts an image block, with no panel", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    caretAt(view, textPos(editor, "top", 3));
    const item = buildSlashMenuItems(editor, (k) => k, () => {}).find((entry) => (entry as { key?: string }).key === "image")!;
    act(() => item.onItemClick());

    expect(dialog()).toBeNull();
    expect(cellImagePanelState().open).toBe(false);
    expect(editor.document.map((b) => b.type)).toEqual(["paragraph", "image", "table"]);
  });

  it("CP2 choosing a file puts a placeholder where the caret was when the panel opened, starts its upload with that key, and closes the panel", async () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    // The caret moves elsewhere while the file chooser is open.
    caretAt(view, 3);
    const undo = collabUndoManager(editor)!;
    const before = undo.undoStack.length;
    const file = png();
    pickFile(file);

    expect(cells(editor)).toEqual([[[text("c1"), image({ name: "shot.png", uploadKey: expect.stringMatching(KEY) })], []]]);
    const key = (cells(editor)[0][0][1] as any).props.uploadKey as string;
    expect(upload.start).toHaveBeenCalledTimes(1);
    expect(upload.start).toHaveBeenCalledWith(expect.objectContaining({ noteId: "n", precheckCtx: roomy }), file, "tbl", key);
    expect(dialog()).toBeNull();
    expect(cellImagePanelState().open).toBe(false);
    expect(toastMock).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(view.dom);
    expect(undo.undoStack.length).toBe(before + 1);
    await flush();
  });

  it("CP2 the caret at the start of an empty cell: the placeholder goes into that cell", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view, emptyCellPos(editor));
    pickFile(png());
    expect(cells(editor)).toEqual([[[text("c1")], [image({ name: "shot.png", uploadKey: expect.stringMatching(KEY) })]]]);
  });

  it("CP2 a file that isn't an image is refused in the panel: nothing inserted, no upload, the panel stays open", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    const before = JSON.stringify(editor.document);
    pickFile(new File([new Uint8Array([1])], "doc.pdf", { type: "application/pdf" }));

    expect(screen.getByRole("alert").textContent).toBe("This file isn't an image, so it can't go in a table cell.");
    expect(JSON.stringify(editor.document)).toBe(before);
    expect(upload.start).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("CP3 a pasted https address becomes a cell image with name \"\" and width 160 (Enter submits too)", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    submitUrl("  https://x/a.png  ");
    expect(cells(editor)).toEqual([[[text("c1"), image({ url: "https://x/a.png" })], []]]);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(view.dom);
    expect(upload.start).not.toHaveBeenCalled();

    openInCell(editor, view, emptyCellPos(editor));
    submitUrl("https://x/b.png", "enter");
    expect(cells(editor)[0][1]).toEqual([image({ url: "https://x/b.png" })]);
  });

  it("CP3 the address goes where the caret was when the panel opened, not where the caret is now", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    caretAt(view, emptyCellPos(editor));
    submitUrl("https://x/a.png");
    expect(cells(editor)).toEqual([[[text("c1"), image({ url: "https://x/a.png" })], []]]);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("CP3 the address is its own undo step: typing just before it survives one undo", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    caretAt(view, textPos(editor, "c1", 2));
    editor._tiptapEditor.commands.insertContent("Q");
    act(() => openCellImagePanel(editor));
    submitUrl("https://x/a.png");
    expect(cells(editor)[0][0]).toEqual([text("c1Q"), image({ url: "https://x/a.png" })]);
    editor.undo();
    expect(cells(editor)[0][0]).toEqual([text("c1Q")]);
  });

  it("CP3 this site's own upload address is stored relative, another site's stays absolute, and both pass the write path's URL rule", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    submitUrl(`${window.location.origin}/api/uploads/${UPLOAD_ID}`);
    openInCell(editor, view, emptyCellPos(editor));
    submitUrl(`https://other.example/api/uploads/${UPLOAD_ID}`);

    const urls = cells(editor).flat(2).filter((n: any) => n.type === "inlineImage").map((n: any) => n.props.url as string);
    expect(urls).toEqual([`/api/uploads/${UPLOAD_ID}`, `https://other.example/api/uploads/${UPLOAD_ID}`]);
    for (const url of urls) expect(isSafeMediaUrl(url, document.baseURI)).toBe(true);
  });

  it.each(["javascript:alert(1)", "data:image/png;base64,AAAA", "a.png", `/api/uploads/${UPLOAD_ID}`, "ftp://x/a.png"])(
    "CP3 %s is refused with the link error and nothing is inserted",
    (url) => {
      const { editor, view } = mount();
      renderPanel(editor);
      openInCell(editor, view);
      const before = JSON.stringify(editor.document);
      submitUrl(url);

      expect(screen.getByRole("alert").textContent).toBe("Enter a valid http:// or https:// link.");
      expect(JSON.stringify(editor.document)).toBe(before);
      expect(dialog()).not.toBeNull();
    },
  );

  it("CP4 Esc closes the panel without inserting and gives the focus back to the editor", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    const before = JSON.stringify(editor.document);
    const pageKeys = vi.fn();
    window.addEventListener("keydown", pageKeys);
    cleanups.push(() => window.removeEventListener("keydown", pageKeys));
    fireEvent.keyDown(screen.getByLabelText("Choose an image file to upload"), { key: "Escape" });

    expect(dialog()).toBeNull();
    expect(JSON.stringify(editor.document)).toBe(before);
    expect(document.activeElement).toBe(view.dom);
    // Page-level Esc handlers (closing other panels) don't also see this Esc.
    expect(pageKeys).not.toHaveBeenCalled();
  });

  it("CP4 a press outside closes the panel without inserting; a press inside keeps it open", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    const before = JSON.stringify(editor.document);
    fireEvent.pointerDown(screen.getByRole("tab", { name: "Embed link" }));
    expect(dialog()).not.toBeNull();
    fireEvent.pointerDown(document.body);

    expect(dialog()).toBeNull();
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  it("CP5 the table deleted while the panel is open: choosing a file inserts nothing, starts no upload, closes the panel and says why", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    act(() => editor.transact(() => editor.removeBlocks(["tbl"])));
    pickFile(png());

    expect(editor.document.map((b) => b.type)).toEqual(["paragraph"]);
    expect(JSON.stringify(editor.document)).not.toContain("inlineImage");
    expect(upload.start).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith({ title: "The table cell is gone, so the image wasn't added." });
  });

  it("CP5 someone else deletes the table while the panel is open: the address isn't inserted and the notice shows", async () => {
    const pair = await cellImageCollabPair(setup());
    cleanups.push(pair.destroy);
    const { a, b } = pair;
    renderPanel(a);
    openInCell(a, a.prosemirrorView as any);
    b.removeBlocks(["tbl"]);
    await act(() => pair.sync());
    expect(a.document.map((block) => block.type)).toEqual(["paragraph"]);
    submitUrl("https://x/a.png");

    expect(JSON.stringify(a.document)).not.toContain("inlineImage");
    expect(dialog()).toBeNull();
    expect(toastMock).toHaveBeenCalledWith({ title: "The table cell is gone, so the image wasn't added." });
  });

  it.each(["file", "address"] as const)("CP5 someone else deletes the table while the panel is open: the chosen %s isn't put at the caret's new place in another table either", async (kind) => {
    const pair = await cellImageCollabPair([...setup(), tableWithImages([["d1"]], "tbl2")]);
    cleanups.push(pair.destroy);
    const { a, b } = pair;
    renderPanel(a);
    openInCell(a, a.prosemirrorView as any);
    caretAt(a.prosemirrorView as any, textPos(a, "d1", 1));
    b.removeBlocks(["tbl"]);
    await act(() => pair.sync());
    if (kind === "file") pickFile(png());
    else submitUrl("https://x/a.png");

    expect(JSON.stringify(a.document)).not.toContain("inlineImage");
    expect(upload.start).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith({ title: "The table cell is gone, so the image wasn't added." });
  });

  it("CP7 someone else types before the caret while the panel is open: the image still lands right after the caret's text", async () => {
    const pair = await cellImageCollabPair(setup());
    cleanups.push(pair.destroy);
    const { a, b } = pair;
    renderPanel(a);
    openInCell(a, a.prosemirrorView as any);
    b._tiptapEditor.commands.insertContentAt(textPos(b, "c1", 0), "zz");
    await act(() => pair.sync());
    submitUrl("https://x/a.png");

    expect(cells(a)).toEqual([[[text("zzc1"), image({ url: "https://x/a.png" })], []]]);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("CP8 the panel belongs to its editor: another editor's panel isn't drawn, and unmounting closes its own", () => {
    const { editor, view } = mount();
    const other = mount().editor;
    const mine = render(<CellImagePanel editor={other} noteId="n" precheckCtx={roomy} />);
    openInCell(editor, view);
    expect(dialog()).toBeNull();
    mine.unmount();
    expect(cellImagePanelState().open).toBe(true);

    const result = renderPanel(editor);
    expect(dialog()).not.toBeNull();
    result.unmount();
    expect(cellImagePanelState().open).toBe(false);
  });

  it("CP9 reopening starts on the Upload tab with an empty address", () => {
    const { editor, view } = mount();
    renderPanel(editor);
    openInCell(editor, view);
    fireEvent.click(screen.getByRole("tab", { name: "Embed link" }));
    fireEvent.change(screen.getByLabelText("Link to embed"), { target: { value: "https://x/a.png" } });
    // Opening again while it is open, as well as after a close.
    act(() => openCellImagePanel(editor));
    expect(screen.getByRole("tab", { name: "Upload" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Embed link" }));
    fireEvent.change(screen.getByLabelText("Link to embed"), { target: { value: "https://x/a.png" } });
    act(() => closeCellImagePanel());
    openInCell(editor, view);
    expect(screen.getByRole("tab", { name: "Upload" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Embed link" }));
    expect((screen.getByLabelText("Link to embed") as HTMLInputElement).value).toBe("");
  });

  it("CP10 strings resolve in zh-TW", async () => {
    await i18n.changeLanguage("zh-TW");
    expect(i18n.t("cellImage.positionGone")).toBe("表格格子已不在，圖片沒有放進去。");
    expect(i18n.t("cellImage.panelLabel")).toBe("在這個表格格子放圖片");
    await i18n.changeLanguage("en");
  });
});

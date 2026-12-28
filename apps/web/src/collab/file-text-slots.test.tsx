import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import type { FileTextStateDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { noteSchema } from "@/collab/schema";
import { collabUndoManager } from "@/collab/undo";
import { NoteEditorView } from "@/components/NoteEditor";
import { NoteFileLayer } from "@/components/file-text/NoteFileLayer";
import { DiffEditor } from "@/components/versions/VersionPreview";
import { ThemeProvider } from "@/theme";
import { blockPos, mountEditor, startBlockDrag, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { selectCellImage } from "@/test/cell-image-fixtures";
import { createFakeDataTransfer } from "@/test/drag-fixtures";
import { slotsOf } from "./file-text-slots";

const A = "00000000-0000-4000-8000-00000000000a";
const fileBlock = (props: Record<string, unknown> = {}, id = "f1"): PartialBlockLike => ({ id, type: "file", props: { url: `/api/uploads/${A}`, name: "plan.pdf", ...props } }) as PartialBlockLike;
const text = (content: string, id: string): PartialBlockLike => ({ id, type: "paragraph", content }) as PartialBlockLike;

let state: FileTextStateDto;
let requests: string[];
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  await i18n.changeLanguage("en");
  state = { state: "pending" };
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      requests.push(String(input));
      return Promise.resolve(new Response(JSON.stringify({ files: [{ uploadId: A, textState: state }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    }),
  );
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
});

function mount(blocks: PartialBlockLike[], collab = false) {
  const mounted = mountEditor(blocks, { collab });
  cleanups.push(mounted.destroy);
  return mounted;
}

async function withLayer(blocks: PartialBlockLike[], collab = false) {
  const mounted = mount(blocks, collab);
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <NoteFileLayer editor={mounted.editor} noteId="n1" container={mounted.container} />
    </QueryClientProvider>,
  );
  const mark = await within(mounted.container).findByRole("button", { name: i18n.t("fileText.pending") });
  return { ...mounted, client, mark };
}

const slotIn = (container: HTMLElement, id = "f1") => container.querySelector<HTMLElement>(`[data-id="${id}"] [data-file-text-slot]`);
const documentOf = (editor: AnyEditor) => JSON.stringify(editor.document);
const selectedNode = (editor: AnyEditor) => (editor.prosemirrorView!.state.selection as unknown as { node?: unknown }).node;
const collabDoc = (editor: AnyEditor) => collabUndoManager(editor)!.doc as Y.Doc;

describe("the slot of a file block", () => {
  it("sits right after the name and outside it, empty", async () => {
    const { editor, container } = mount([fileBlock({ url: `/api/uploads/${A.toUpperCase()}` })]);
    const slot = slotIn(container)!;
    expect(slot.previousElementSibling).toHaveClass("bn-file-name");
    expect(slot).toBeEmptyDOMElement();
    await Promise.resolve();
    expect(slotsOf(editor)).toEqual([expect.objectContaining({ el: slot, id: A, name: "plan.pdf" })]);
  });

  it.each([
    ["an image", { id: "f1", type: "image", props: { url: `/api/uploads/${A}`, name: "a.png", showPreview: false } }],
    ["audio", { id: "f1", type: "audio", props: { url: `/api/uploads/${A}`, name: "a.mp3", showPreview: false } }],
    ["a video", { id: "f1", type: "video", props: { url: `/api/uploads/${A}`, name: "a.mp4", showPreview: false } }],
    ["an address elsewhere", fileBlock({ url: `https://files.example/api/uploads/${A}` })],
    ["an address here that is no upload", fileBlock({ url: "/files/plan.pdf" })],
    ["a block without a file", fileBlock({ url: "" })],
  ])("%s has none", async (_label, block) => {
    const { editor, container } = mount([block as PartialBlockLike]);
    await Promise.resolve();
    expect(slotIn(container)).toBeNull();
    expect(slotsOf(editor)).toEqual([]);
  });

  it("one edit that draws a block again is one change, and a deleted block's slot is gone", async () => {
    const { editor } = mount([fileBlock(), text("end", "p1")]);
    await Promise.resolve();
    const { subscribeFileTextSlots } = await import("./file-text-slots");
    const changed = vi.fn();
    cleanups.push(subscribeFileTextSlots(editor, changed));
    editor.updateBlock("f1", { props: { name: "renamed.pdf" } } as never);
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(slotsOf(editor).map(({ name }) => name)).toEqual(["renamed.pdf"]);
    editor.removeBlocks(["f1"]);
    await Promise.resolve();
    expect(slotsOf(editor)).toEqual([]);
  });

  it("an editor without the layer, such as a version preview, shows no mark and sends no request", async () => {
    render(
      <ThemeProvider>
        <DiffEditor blocks={[fileBlock()] as never} marks={new Map()} />
      </ThemeProvider>,
    );
    await act(async () => {});
    const slot = slotIn(screen.getByTestId("diff-pane"));
    expect(slot).toBeEmptyDOMElement();
    expect(slot).toHaveClass("empty:hidden");
    expect(requests).toEqual([]);
  });
});

describe("the mark in a live note's file block", () => {
  it("stays on a renamed block, and a deleted block takes it away without an error", async () => {
    const errors = vi.spyOn(console, "error");
    const { editor, container } = await withLayer([fileBlock(), text("end", "p1")]);
    await act(async () => editor.updateBlock("f1", { props: { name: "renamed.pdf" } } as never));
    expect(container.querySelector(".bn-file-name")).toHaveTextContent("renamed.pdf");
    expect(within(slotIn(container)!).getByRole("button")).toBeInTheDocument();
    await act(async () => void editor.removeBlocks(["f1"]));
    expect(within(container).queryByRole("button", { name: i18n.t("fileText.pending") })).toBeNull();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("showing and changing it writes nothing: no document change, no shared update, no undo step", async () => {
    const { editor, container } = mount([text("start", "p0"), fileBlock()], true);
    const before = documentOf(editor);
    const updates = vi.fn();
    collabDoc(editor).on("update", updates);
    const edits = vi.fn();
    editor.onChange(edits);
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <NoteFileLayer editor={editor} noteId="n1" container={container} />
      </QueryClientProvider>,
    );
    await within(container).findByRole("button", { name: i18n.t("fileText.pending") });
    state = { state: "failed", reason: "encrypted" };
    await act(() => client.refetchQueries());
    await within(container).findByRole("button", { name: i18n.t("fileText.failed.encrypted") });
    state = { state: "done" };
    await act(() => client.refetchQueries());
    await vi.waitFor(() => expect(slotIn(container)).toBeEmptyDOMElement());
    expect(documentOf(editor)).toBe(before);
    expect(updates).not.toHaveBeenCalled();
    expect(edits).not.toHaveBeenCalled();
    expect(collabUndoManager(editor)!.undoStack).toHaveLength(0);
  });

  it("undo and redo of an edit work with it on screen, and it is still there after them", async () => {
    const { editor, container } = await withLayer([text("start", "p0"), fileBlock()], true);
    const name = () => container.querySelector(".bn-file-name")!.textContent;
    await act(async () => editor.updateBlock("f1", { props: { name: "renamed.pdf" } } as never));
    expect(name()).toBe("renamed.pdf");
    await act(async () => void editor.undo());
    expect(name()).toBe("plan.pdf");
    expect(within(slotIn(container)!).getByRole("button")).toBeInTheDocument();
    await act(async () => void editor.redo());
    expect(name()).toBe("renamed.pdf");
    expect(within(slotIn(container)!).getByRole("button")).toBeInTheDocument();
  });

  it("pressing it opens the sentence and neither selects nor changes the block", async () => {
    const { editor, mark } = await withLayer([text("start", "p0"), fileBlock()]);
    const before = documentOf(editor);
    // The view listens on its own element: nothing of the press may reach it.
    const reached = vi.fn();
    editor.prosemirrorView!.dom.addEventListener("mousedown", reached);
    expect(fireEvent.mouseDown(mark, { button: 0 })).toBe(false);
    fireEvent.mouseUp(mark, { button: 0 });
    fireEvent.click(mark, { button: 0 });
    expect(reached).not.toHaveBeenCalled();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(i18n.t("fileText.pending"));
    expect(selectedNode(editor)).toBeUndefined();
    expect(documentOf(editor)).toBe(before);
  });

  it("Space, Enter, Backspace and Delete on it leave the document alone with its block selected", async () => {
    const { editor, mark } = await withLayer([text("start", "p0"), fileBlock(), text("end", "p1")]);
    selectCellImage(editor, blockPos(editor, "f1") + 1);
    expect(selectedNode(editor)).toBeDefined();
    const before = documentOf(editor);
    act(() => mark.focus());
    for (const [key, charCode] of [
      [" ", 32],
      ["Enter", 13],
      ["Backspace", 0],
      ["Delete", 0],
    ] as const) {
      fireEvent.keyDown(mark, { key, keyCode: charCode });
      if (charCode !== 0) fireEvent.keyPress(mark, { key, charCode });
      expect(documentOf(editor), JSON.stringify(key)).toBe(before);
    }
  });

  it("in a read-only note it shows too, and shortcuts pressed on it reach the window; the document stays as it is", async () => {
    const { editor, container } = mount([text("start", "p0"), fileBlock(), text("end", "p1")]);
    editor.isEditable = false;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NoteFileLayer editor={editor} noteId="n1" container={container} />
      </QueryClientProvider>,
    );
    const mark = await within(container).findByRole("button", { name: i18n.t("fileText.pending") });
    const pressed = vi.fn();
    window.addEventListener("keydown", pressed);
    cleanups.push(() => window.removeEventListener("keydown", pressed));
    act(() => mark.focus());
    fireEvent.keyDown(mark, { key: "k", ctrlKey: true });
    expect(pressed).toHaveBeenCalledTimes(1);

    selectCellImage(editor, blockPos(editor, "f1") + 1);
    const before = documentOf(editor);
    const keys = () => {
      for (const [key, code] of [[" ", 32], ["Enter", 13], ["Backspace", 8], ["Delete", 46]] as const) {
        fireEvent.keyDown(mark, { key, keyCode: code });
        if (code === 32 || code === 13) fireEvent.keyPress(mark, { key, charCode: code });
        expect(documentOf(editor), JSON.stringify(key)).toBe(before);
      }
    };
    keys();

    // The icon stays while the note turns editable and back.
    pressed.mockClear();
    editor.isEditable = true;
    expect(mark).toBeInTheDocument();
    fireEvent.keyDown(mark, { key: "k", ctrlKey: true });
    keys();
    expect(pressed).not.toHaveBeenCalled();
    editor.isEditable = false;
    fireEvent.keyDown(mark, { key: "k", ctrlKey: true });
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it("is drawn again, and keeps its keys to itself, when the note view is rebuilt for editing", async () => {
    const editor = BlockNoteEditor.create({ schema: noteSchema, initialContent: [fileBlock(), text("end", "p1")] as never }) as AnyEditor;
    const items = () => Promise.resolve([]);
    const client = new QueryClient();
    const view = (editable: boolean) => (
      <QueryClientProvider client={client}>
        <NoteEditorView editor={editor} editable={editable} theme="light" noteId="n1" getItems={items} getSlashItems={items} />
        <NoteFileLayer editor={editor} noteId="n1" container={null} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(false));
    const mark = () => screen.findByRole("button", { name: i18n.t("fileText.pending") });
    const pressed = vi.fn();
    window.addEventListener("keydown", pressed);
    cleanups.push(() => window.removeEventListener("keydown", pressed));
    fireEvent.keyDown(await mark(), { key: "k", ctrlKey: true });
    expect(pressed).toHaveBeenCalledTimes(1);
    rerender(view(true));
    await act(async () => {});
    fireEvent.keyDown(await mark(), { key: "k", ctrlKey: true });
    expect(pressed).toHaveBeenCalledTimes(1);
    rerender(view(false));
    await act(async () => {});
    fireEvent.keyDown(await mark(), { key: "k", ctrlKey: true });
    expect(pressed).toHaveBeenCalledTimes(2);
  });

  it("copying, dragging and exporting the block carry the file and nothing of the mark", async () => {
    const { editor, mark } = await withLayer([text("start", "p0"), fileBlock(), text("end", "p1")]);
    const sentence = mark.getAttribute("aria-label")!;
    const clean = (data: string) => {
      expect(data).toContain(A);
      for (const trace of ["data-file-text", "loader-circle", "<button", sentence]) expect(data).not.toContain(trace);
    };

    selectCellImage(editor, blockPos(editor, "f1") + 1);
    const clipboard = createFakeDataTransfer([], { store: true });
    const copy = new ClipboardEvent("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copy, "clipboardData", { value: clipboard });
    editor.prosemirrorView!.dom.dispatchEvent(copy);
    clean(clipboard.getData("blocknote/html"));
    clean(clipboard.getData("text/html"));

    const { dataTransfer } = startBlockDrag(editor, "f1");
    clean(dataTransfer.getData("blocknote/html"));

    clean(editor.blocksToFullHTML(editor.document));
    clean(editor.blocksToHTMLLossy(editor.document));
    clean(editor.blocksToMarkdownLossy(editor.document));
  });
});

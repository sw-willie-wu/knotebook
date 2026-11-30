/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import type { EditorRef } from "@/components/wikilink/menu";
import { createFakeDataTransfer } from "@/test/drag-fixtures";
import { P, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { tableWithImages } from "@/test/cell-image-fixtures";
import { collabUndoManager } from "@/collab/undo";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", () => ({ toast: toastMock }));
const { buildNoteEditorOptions } = await import("@/components/NoteEditor");

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function mount(blocks: PartialBlockLike[]): AnyEditor {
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
  editor.replaceBlocks(editor.document, blocks);
  return editor;
}

const baseClass = (view: any) => {
  let base = view.state.selection.constructor;
  for (let p = Object.getPrototypeOf(base); p && p !== Function.prototype; p = Object.getPrototypeOf(base)) base = p;
  return base;
};

/** The clipboard of a real copy: one block is selected as a node (as the side menu does), several with select-all. */
function copiedBlocks(blocks: PartialBlockLike[]): Record<string, string> {
  const editor = mount(blocks.length > 1 ? blocks : [...blocks, P("after")]);
  const view = editor.prosemirrorView as any;
  let selection;
  if (blocks.length > 1) {
    selection = baseClass(view).fromJSON(view.state.doc, { type: "all" });
  } else {
    let first = -1;
    view.state.doc.descendants((n: any, p: number) => {
      if (first === -1 && n.type.name === "blockContainer") first = p;
      return first === -1;
    });
    selection = baseClass(view).fromJSON(view.state.doc, { type: "node", anchor: first });
  }
  view.dispatch(view.state.tr.setSelection(selection));
  const store = createFakeDataTransfer([], { store: true });
  const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: store });
  view.dom.dispatchEvent(event);
  return Object.fromEntries(store.types.map((t) => [t, store.getData(t)]));
}

function caretAfter(editor: AnyEditor, word: string): void {
  const view = editor.prosemirrorView as any;
  let pos = -1;
  view.state.doc.descendants((n: any, p: number) => {
    if (pos === -1 && n.isText && n.text.includes(word)) pos = p + n.text.indexOf(word) + word.length;
    return pos === -1;
  });
  view.dispatch(view.state.tr.setSelection(baseClass(view).fromJSON(view.state.doc, { type: "text", anchor: pos, head: pos })));
}

function paste(editor: AnyEditor, data: Record<string, string>): void {
  const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { types: Object.keys(data), items: [], files: [], getData: (t: string) => data[t] ?? "" } });
  editor.prosemirrorView!.dom.dispatchEvent(event);
}

const cells = (editor: AnyEditor) => {
  const table = editor.document.find((b) => b.type === "table") as any;
  return table.content.rows.map((r: any) => r.cells.map((c: any) => c.content));
};
const types = (editor: AnyEditor) => editor.document.map((b) => b.type);
const text = (s: string) => ({ type: "text", text: s, styles: {} });
const IMAGE = { type: "image", props: { url: "https://x/a.png", name: "shot.png", caption: "cap" } } as PartialBlockLike;
const SETUP = () => [P("top"), tableWithImages([["c1", "c2"]], "tbl")];

describe("an image block pasted into a table cell", () => {
  it("IB1 a copied image block pasted in a cell becomes a cell image with url, name and width 160, without its caption, as one undo step", () => {
    const clip = copiedBlocks([IMAGE]);
    const editor = mount(SETUP());
    caretAfter(editor, "c1");
    const undo = collabUndoManager(editor)!;
    const before = undo.undoStack.length;
    paste(editor, clip);
    expect(cells(editor)).toEqual([[[text("c1"), { type: "inlineImage", props: { url: "https://x/a.png", name: "shot.png", width: 160, uploadKey: "" } }], [text("c2")]]]);
    expect(JSON.stringify(editor.document)).not.toContain("cap");
    expect(types(editor)).toEqual(["paragraph", "table"]);
    expect(undo.undoStack.length).toBe(before + 1);
  });

  // Constants recorded from the behaviour before image blocks were converted on paste.
  it("IB2 an image block plus a paragraph pasted in a cell: unchanged behaviour (the image is dropped, the paragraph text joins the cell)", () => {
    const clip = copiedBlocks([IMAGE, P("p")]);
    const editor = mount(SETUP());
    caretAfter(editor, "c1");
    paste(editor, clip);
    expect(cells(editor)).toEqual([[[text("c1\np")], [text("c2")]]]);
    expect(types(editor)).toEqual(["paragraph", "table"]);
  });

  it("IB3 a copied image block pasted outside a cell: unchanged behaviour (an image block after the paragraph)", () => {
    const clip = copiedBlocks([IMAGE]);
    const editor = mount(SETUP());
    caretAfter(editor, "top");
    paste(editor, clip);
    expect(types(editor)).toEqual(["paragraph", "image", "table"]);
    expect(cells(editor)).toEqual([[[text("c1")], [text("c2")]]]);
  });

  it("IB4 a copied image block with an empty url pasted in a cell: unchanged behaviour (the cell stays as it was)", () => {
    const clip = copiedBlocks([{ type: "image", props: { url: "", name: "e" } } as PartialBlockLike]);
    const editor = mount(SETUP());
    caretAfter(editor, "c1");
    paste(editor, clip);
    expect(cells(editor)).toEqual([[[text("c1")], [text("c2")]]]);
    expect(types(editor)).toEqual(["paragraph", "table"]);
  });

  it("IB5 a selection from a cell to past the table can't take a cell image, so the paste goes the normal way instead of being dropped", () => {
    const clip = copiedBlocks([IMAGE]);
    const editor = mount([...SETUP(), P("after")]);
    const view = editor.prosemirrorView as any;
    const at = (word: string) => {
      let pos = -1;
      view.state.doc.descendants((n: any, p: number) => {
        if (pos === -1 && n.isText && n.text.includes(word)) pos = p + n.text.indexOf(word) + word.length;
        return pos === -1;
      });
      return pos;
    };
    view.dispatch(view.state.tr.setSelection(baseClass(view).fromJSON(view.state.doc, { type: "text", anchor: at("c1") - 1, head: at("aft") })));
    expect(view.state.selection.$from.parent.type.name).toBe("tableParagraph");
    paste(editor, clip);
    // Constant recorded from the behaviour before image blocks were converted on paste: the selection is replaced and the image dropped.
    expect(cells(editor)).toEqual([[[text("cer")]]]);
    expect(types(editor)).toEqual(["paragraph", "table"]);
  });

  it.each([
    ["file:///C:/pics/a.png"],
    ["javascript:alert(1)"],
  ])("IB6 a copied image block with the address %s pasted in a cell: unchanged behaviour (the cell stays as it was)", (url) => {
    const clip = copiedBlocks([{ type: "image", props: { url, name: "u" } } as PartialBlockLike]);
    expect(clip["blocknote/html"], "precondition: the copy carries the address").toContain(url.slice(0, url.indexOf(":") + 1));
    const editor = mount(SETUP());
    caretAfter(editor, "c1");
    paste(editor, clip);
    expect(cells(editor)).toEqual([[[text("c1")], [text("c2")]]]);
    expect(types(editor)).toEqual(["paragraph", "table"]);
  });

  it("IB7 a selection that can't take a cell image adds no undo boundary: across two cells, or from a cell to past the table", () => {
    const clip = copiedBlocks([IMAGE]);
    for (const [label, head] of [
      ["across two cells", "c2"],
      ["past the table", "aft"],
    ] as const) {
      const editor = mount([...SETUP(), P("after")]);
      const view = editor.prosemirrorView as any;
      const at = (word: string) => {
        let pos = -1;
        view.state.doc.descendants((n: any, p: number) => {
          if (pos === -1 && n.isText && n.text.includes(word)) pos = p + n.text.indexOf(word) + word.length;
          return pos === -1;
        });
        return pos;
      };
      view.dispatch(view.state.tr.setSelection(baseClass(view).fromJSON(view.state.doc, { type: "text", anchor: at("c1") - 1, head: at(head) })));
      expect(view.state.selection.$from.parent.type.name, label).toBe("tableParagraph");
      const stop = vi.spyOn(collabUndoManager(editor)!, "stopCapturing");
      paste(editor, clip);
      expect(stop, label).not.toHaveBeenCalled();
      stop.mockRestore();
      expect(JSON.stringify(editor.document), label).not.toContain("inlineImage");
    }
  });
});

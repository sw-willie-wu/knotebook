import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import * as Y from "yjs";
import { YDOC_FRAGMENT } from "@knotebook/shared";
import { collabUndoManager } from "./undo";
import { noteSchema } from "./schema";
import { createFrameFenceExtension } from "./frame-fence";
import { createMathFenceExtension } from "./math-fence";
import { createMermaidFenceExtension } from "./mermaid-fence";
import { consumeFrameEdit, peekFrameEdit } from "@/components/frame/auto-edit";
import { ThemeProvider } from "@/theme";
import { NoteEditorView } from "@/components/NoteEditor";
import { attachTestElementRenderer } from "@/test/element-renderer";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- ProseMirror view types can't be imported (see markdown-link.rule.test.tsx)
type AnyView = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple, repo convention
type AnyEditor = BlockNoteEditor<any, any, any>;

const editors: AnyEditor[] = [];

function mount(doc: Y.Doc, mountDom = true): AnyEditor {
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: noteSchema,
      collaboration: {
        provider: { awareness: undefined },
        fragment: doc.getXmlFragment(YDOC_FRAGMENT),
        user: { id: "u1", name: "User 1", color: "#123456" },
      },
      _tiptapOptions: { extensions: [createMermaidFenceExtension(), createMathFenceExtension(), createFrameFenceExtension()] },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- withCollaboration's option type requires the full schema triple
    } as any),
  ) as AnyEditor;
  editors.push(editor);
  if (!mountDom) return editor;
  const container = document.createElement("div");
  document.body.appendChild(container);
  editor.mount(container);
  attachTestElementRenderer(editor);
  return editor;
}

function typeChar(view: AnyView, ch: string): void {
  const { from, to } = view.state.selection;
  const handled = view.someProp("handleTextInput", (f: (v: AnyView, a: number, b: number, c: string) => boolean | void) => f(view, from, to, ch));
  if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
}
const typeString = (view: AnyView, s: string) => [...s].forEach((ch) => typeChar(view, ch));
const pressEnter = (view: AnyView) =>
  view.someProp("handleKeyDown", (f: (v: AnyView, e: KeyboardEvent) => boolean | void) => f(view, new KeyboardEvent("keydown", { key: "Enter" })));

const types = (editor: AnyEditor) => editor.document.map((b: { type: string }) => b.type);
const textOf = (b: { content?: unknown }) => (Array.isArray(b.content) ? b.content.map((n: { text?: string }) => n.text ?? "").join("") : "");

function noteWith(block: Record<string, unknown>): { editor: AnyEditor; view: AnyView } {
  const editor = mount(new Y.Doc());
  editor.replaceBlocks(editor.document, [block as never]);
  editor.setTextCursorPosition(editor.document[0]!, "end");
  return { editor, view: editor.prosemirrorView };
}
const emptyNote = () => noteWith({ type: "paragraph" });

const clearRequests = (editor: AnyEditor) => editor.document.forEach((b: { id: string }) => consumeFrameEdit(b.id));

afterEach(() => {
  for (const editor of editors.splice(0)) {
    try {
      editor.unmount();
    } catch {
      // never mounted
    }
  }
  document.body.innerHTML = "";
});

describe("typed frame fence", () => {
  it("typed frame fence becomes a frame and opens the source", () => {
    const { editor, view } = emptyNote();
    typeString(view, "```frame");
    pressEnter(view);
    expect(editor.document[0]!.type).toBe("frame");
    expect(editor.document[0]!.props).toMatchObject({ html: "" });
    expect(editor.document.filter((b: { type: string }) => b.type === "codeBlock")).toHaveLength(0);
    expect(peekFrameEdit(editor.document[0]!.id)).toBe(true);
    clearRequests(editor);
  });

  it("a space also converts it", () => {
    const { editor, view } = emptyNote();
    typeString(view, "```frame ");
    expect(editor.document[0]!.type).toBe("frame");
    clearRequests(editor);
  });

  it("FRAME in upper case converts too", () => {
    const first = emptyNote();
    typeString(first.view, "```Frame");
    pressEnter(first.view);
    expect(first.editor.document[0]!.type).toBe("frame");
    const second = emptyNote();
    typeString(second.view, "```FRAME ");
    expect(second.editor.document[0]!.type).toBe("frame");
    clearRequests(first.editor);
    clearRequests(second.editor);
  });

  it("puts the caret in a new paragraph after the frame, so typing does not replace it", () => {
    const { editor, view } = emptyNote();
    typeString(view, "```frame ");
    typeString(view, "abc");
    expect(types(editor)).toEqual(["frame", "paragraph"]);
    expect(textOf(editor.document[1]!)).toBe("abc");
    clearRequests(editor);
  });

  it("does not turn another fence language into a frame, nor a frame fence into another block", () => {
    const a = emptyNote();
    typeString(a.view, "```mermaid ");
    expect(types(a.editor)[0]).toBe("mermaid");
    const b = emptyNote();
    typeString(b.view, "```frame ");
    expect(types(b.editor)[0]).toBe("frame");
    clearRequests(a.editor);
    clearRequests(b.editor);
  });

  it.each(["html", "framed", "frame-foo", "iframe", "frames"])("```%s stays a code block", (language) => {
    const { editor, view } = emptyNote();
    typeString(view, "```" + language + " ");
    expect(editor.document[0]!.type).toBe("codeBlock");
    expect(editor.document.some((b: { type: string }) => b.type === "frame")).toBe(false);
  });

  it("a fence in a non-empty paragraph does not convert", () => {
    const { editor, view } = noteWith({ type: "paragraph", content: "intro " });
    typeString(view, "```frame ");
    expect(editor.document.some((b: { type: string }) => b.type === "frame")).toBe(false);
  });

  it("a code block switched to frame afterwards (language menu path) is left alone", () => {
    const { editor, view } = emptyNote();
    typeString(view, "```js ");
    editor.updateBlock(editor.document[0]!, { props: { language: "frame" } });
    typeString(view, "x");
    expect(editor.document[0]!.type).toBe("codeBlock");
  });

  it("a codeBlock(frame) created by a peer is not converted", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = mount(docA);
    const b = mount(docB);
    b.replaceBlocks(b.document, [{ type: "codeBlock", props: { language: "frame" } }]);
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
    expect(a.document.some((x: { type: string }) => x.type === "codeBlock")).toBe(true);
    expect(a.document.some((x: { type: string }) => x.type === "frame")).toBe(false);
  });

  it("keeps nested children and puts the caret in the first one", () => {
    const { editor, view } = noteWith({ type: "paragraph", children: [{ type: "paragraph", content: "child" }] });
    typeString(view, "```frame ");
    expect(types(editor)).toEqual(["frame"]);
    expect(editor.document[0]!.children.map((x: { content?: unknown }) => textOf(x))).toEqual(["child"]);
    clearRequests(editor);
  });

  it("the edit request goes to the new block, not to the first block of the note", () => {
    const { editor, view } = noteWith({ type: "paragraph", content: "first" });
    editor.insertBlocks([{ type: "paragraph" }], editor.document[0]!, "after");
    editor.setTextCursorPosition(editor.document[1]!, "end");
    const firstId = editor.document[0]!.id;
    const secondId = editor.document[1]!.id;
    typeString(view, "```frame");
    pressEnter(view);
    expect(types(editor).slice(0, 2)).toEqual(["paragraph", "frame"]);
    expect(peekFrameEdit(firstId)).toBe(false);
    expect(peekFrameEdit(secondId)).toBe(true);
    consumeFrameEdit(secondId);
  });

  it("is not made for a frame that arrives from a peer", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = mount(docA);
    const b = mount(docB);
    b.replaceBlocks(b.document, [{ type: "frame", props: { html: "<p>x</p>" } }]);
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
    expect(a.document.some((x: { type: string }) => x.type === "frame")).toBe(true);
    expect(a.document.some((x: { id: string }) => peekFrameEdit(x.id))).toBe(false);
  });

  it("a frame fence inside a column converts and stays in its column", () => {
    const { editor, view } = noteWith({
      type: "columnList",
      children: [
        { type: "column", children: [{ type: "paragraph", content: "```frame" }] },
        { type: "column", children: [{ type: "paragraph", content: "right" }] },
      ],
    });
    editor.setTextCursorPosition(editor.document[0]!.children[0]!.children[0]!, "end");
    typeString(view, " ");
    const col = editor.document[0]!.children[0]!;
    expect(col.children.map((x: { type: string }) => x.type)).toEqual(["frame", "paragraph"]);
    col.children.forEach((b: { id: string }) => consumeFrameEdit(b.id));
  });
});

describe("a typed frame fence is its own undo step", () => {
  function fastNote(): { editor: AnyEditor; view: AnyView; manager: Y.UndoManager } {
    const { editor, view } = emptyNote();
    const manager = collabUndoManager(editor)!;
    manager.captureTimeout = Number.POSITIVE_INFINITY;
    manager.stopCapturing();
    return { editor, view, manager };
  }

  it("one undo restores the typed text", () => {
    const { editor, view } = emptyNote();
    const manager = collabUndoManager(editor)!;
    manager.stopCapturing();
    typeString(view, "```frame");
    manager.stopCapturing();
    pressEnter(view);
    expect(editor.document[0]!.type).toBe("frame");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("```frame");
    clearRequests(editor);
  });

  it("```frame + Enter typed quickly: the first undo brings the typed text back, the second clears it, and redo replays both", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "```frame");
    pressEnter(view);
    expect(types(editor)).toEqual(["frame", "paragraph"]);

    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("```frame");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("");

    manager.redo();
    expect(textOf(editor.document[0]!)).toBe("```frame");
    manager.redo();
    expect(types(editor)).toEqual(["frame", "paragraph"]);
    clearRequests(editor);
  });

  it("```frame + space: the first undo brings the typed text back, without the space that triggered it", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "```frame ");
    expect(types(editor)[0]).toBe("frame");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("```frame");
    clearRequests(editor);
  });
});

describe("FrameBlock opens its source editor", () => {
  const getItems = async () => [];

  function mountView(): AnyEditor {
    const editor = mount(new Y.Doc(), false);
    render(
      <ThemeProvider>
        <NoteEditorView editor={editor} editable theme="light" noteId="n1" getItems={getItems} getSlashItems={getItems} />
      </ThemeProvider>,
    );
    return editor;
  }

  for (const [name, trigger] of [
    [
      "```frame + Enter",
      (view: AnyView) => {
        typeString(view, "```frame");
        pressEnter(view);
      },
    ],
    ["```frame + space", (view: AnyView) => typeString(view, "```frame ")],
  ] as const) {
    it(`focuses the textarea after ${name}, and Esc commits and hands focus back to the note`, async () => {
      const editor = mountView();
      act(() => {
        editor.replaceBlocks(editor.document, [{ type: "paragraph" }]);
        editor.setTextCursorPosition(editor.document[0]!, "start");
      });
      const view = editor.prosemirrorView;
      act(() => trigger(view));
      await waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
      const area = document.querySelector("textarea")!;
      expect(document.activeElement).toBe(area);
      fireEvent.change(area, { target: { value: "<p>hi</p>" } });
      fireEvent.keyDown(area, { key: "Escape" });
      expect(editor.document[0]!.props).toMatchObject({ html: "<p>hi</p>" });
      expect(document.querySelector("textarea")).toBeNull();
      expect(view.dom.contains(document.activeElement)).toBe(true);
    });
  }

  it("a frame that is already there (inserted, pasted or imported) does not open", () => {
    const editor = mountView();
    act(() => {
      editor.replaceBlocks(editor.document, [{ type: "frame", props: { html: "<p>x</p>" } }]);
    });
    expect(document.querySelector("textarea")).toBeNull();
  });
});

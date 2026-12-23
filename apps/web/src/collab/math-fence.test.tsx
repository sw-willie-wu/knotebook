import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import * as Y from "yjs";
import { YDOC_FRAGMENT, displayMathSource } from "@knotebook/shared";
import { collabUndoManager, keepCollabUndoAlive } from "./undo";
import { noteSchema } from "./schema";
import { createMathFenceExtension } from "./math-fence";
import { createMermaidFenceExtension } from "./mermaid-fence";
import { consumeMathEdit, peekMathEdit } from "@/components/math/auto-edit";
import { ThemeProvider } from "@/theme";
import { NoteEditorView } from "@/components/NoteEditor";
import { attachTestElementRenderer } from "@/test/element-renderer";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- ProseMirror view types can't be imported (see markdown-link.rule.test.tsx)
type AnyView = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple, repo convention
type AnyEditor = BlockNoteEditor<any, any, any>;

const editors: AnyEditor[] = [];

function mount(doc: Y.Doc, withExtension = true, mountDom = true): AnyEditor {
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: noteSchema,
      collaboration: {
        provider: { awareness: undefined },
        fragment: doc.getXmlFragment(YDOC_FRAGMENT),
        user: { id: "u1", name: "User 1", color: "#123456" },
      },
      // Both extensions, as in the app: the diagram one must not interfere with the formula one.
      _tiptapOptions: { extensions: withExtension ? [createMermaidFenceExtension(), createMathFenceExtension()] : [] },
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

// List items, code blocks and tables have Enter handlers that run before this extension's, so going through the editor never reaches it there.
const mathFenceKeyDown = (view: AnyView, event: KeyboardEvent): boolean =>
  (createMathFenceExtension().config.addProseMirrorPlugins as unknown as () => AnyView[]).call({})[0].props.handleKeyDown(view, event);

const types = (editor: AnyEditor) => editor.document.map((b: { type: string }) => b.type);
const textOf = (b: { content?: unknown }) => (Array.isArray(b.content) ? b.content.map((n: { text?: string }) => n.text ?? "").join("") : "");

function noteWith(block: Record<string, unknown>): { editor: AnyEditor; doc: Y.Doc; view: AnyView } {
  const doc = new Y.Doc();
  const editor = mount(doc);
  editor.replaceBlocks(editor.document, [block as never]);
  editor.setTextCursorPosition(editor.document[0]!, "end");
  return { editor, doc, view: editor.prosemirrorView };
}
const emptyNote = () => noteWith({ type: "paragraph" });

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

describe("typed math fence", () => {
  it("```math + Enter becomes a math block", () => {
    const { editor, view } = emptyNote();
    typeString(view, "```math");
    pressEnter(view);
    expect(editor.document[0]!.type).toBe("math");
    expect(editor.document[0]!.props).toMatchObject({ tex: "" });
    expect(editor.document.filter((b: { type: string }) => b.type === "codeBlock")).toHaveLength(0);
  });

  it("```math + space becomes a math block", () => {
    const { editor, view } = emptyNote();
    typeString(view, "```math ");
    expect(editor.document[0]!.type).toBe("math");
  });

  it("puts the caret in a new paragraph after the formula, so typing does not replace it", () => {
    const { editor, view } = emptyNote();
    typeString(view, "```math ");
    typeString(view, "abc");
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(textOf(editor.document[1]!)).toBe("abc");
  });

  it("does not turn a mermaid fence into a formula, nor a math fence into a diagram", () => {
    const a = emptyNote();
    typeString(a.view, "```mermaid ");
    expect(types(a.editor)[0]).toBe("mermaid");
    const b = emptyNote();
    typeString(b.view, "```math ");
    expect(types(b.editor)[0]).toBe("math");
  });

  it("```Math + Enter and ```MATH + space also become math blocks, like ```Mermaid (#590)", () => {
    const first = emptyNote();
    typeString(first.view, "```Math");
    pressEnter(first.view);
    expect(first.editor.document[0]!.type).toBe("math");

    const second = emptyNote();
    typeString(second.view, "```MATH ");
    expect(second.editor.document[0]!.type).toBe("math");
  });

  it.each(["latex", "tex", "LaTeX", "python", "mathematica", "maths", "mathx", "math-foo", "katex"])("```%s stays a code block", (language) => {
    const { editor, view } = emptyNote();
    typeString(view, "```" + language + " ");
    expect(editor.document[0]!.type).toBe("codeBlock");
    expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
  });

  it("a code block switched to math afterwards (language menu path) is left alone", () => {
    const { editor, view } = emptyNote();
    typeString(view, "```js ");
    editor.updateBlock(editor.document[0]!, { props: { language: "math" } });
    typeString(view, "x");
    expect(editor.document[0]!.type).toBe("codeBlock");
  });

  it("a codeBlock(math) created by a peer is not converted", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = mount(docA);
    const b = mount(docB, false);
    b.replaceBlocks(b.document, [{ type: "codeBlock", props: { language: "math" } }]);
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
    expect(a.document.some((x: { type: string }) => x.type === "codeBlock")).toBe(true);
    expect(a.document.some((x: { type: string }) => x.type === "math")).toBe(false);
  });

  it("a peer turning the block under the local caret into an empty math code block is not converted", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = mount(docA);
    a.replaceBlocks(a.document, [{ type: "paragraph" }]);
    const b = mount(docB, false);
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
    a.setTextCursorPosition(a.document[0]!, "start");
    const view = a.prosemirrorView;
    view.dispatch(view.state.tr.insertText("```math "));
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
    b.updateBlock(b.document[0]!, { type: "codeBlock", props: { language: "math" }, content: [] });
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
    expect(a.document[0]!.type).toBe("codeBlock");
  });

  it("an existing codeBlock(math) is not converted by typing in it", () => {
    const { editor, view } = noteWith({ type: "codeBlock", props: { language: "math" }, content: "x" });
    typeString(view, "y");
    expect(editor.document[0]!.type).toBe("codeBlock");
  });

  it("with typing and conversion in separate undo steps, one undo restores the typed fence text", () => {
    const { editor, view } = emptyNote();
    const manager = collabUndoManager(editor)!;
    manager.stopCapturing();
    typeString(view, "```math");
    manager.stopCapturing();
    pressEnter(view);
    expect(editor.document[0]!.type).toBe("math");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("```math");
  });

  it("keeps nested children and puts the caret in the first one", () => {
    const { editor, view } = noteWith({ type: "paragraph", children: [{ type: "paragraph", content: "child" }] });
    typeString(view, "```math ");
    expect(types(editor)).toEqual(["math"]);
    expect(editor.document[0]!.children.map((x: { content?: unknown }) => textOf(x))).toEqual(["child"]);
    typeString(view, "x");
    expect(textOf(editor.document[0]!.children[0]!)).toBe("xchild");
  });

  describe("request to open the source editor", () => {
    const requested = (editor: AnyEditor) => editor.document.filter((b: { type: string }) => b.type === "math").some((b: { id: string }) => peekMathEdit(b.id));
    const clear = (editor: AnyEditor) => editor.document.forEach((b: { id: string }) => consumeMathEdit(b.id));

    it("is made for the block the typed fence created", () => {
      const { editor, view } = emptyNote();
      typeString(view, "```math");
      pressEnter(view);
      expect(requested(editor)).toBe(true);
      clear(editor);
    });

    it("is not made for a formula that arrives from a peer", () => {
      const docA = new Y.Doc();
      const docB = new Y.Doc();
      const a = mount(docA);
      const b = mount(docB, false);
      b.replaceBlocks(b.document, [{ type: "math", props: { tex: "E=mc^2" } }]);
      Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
      expect(a.document.some((x: { type: string }) => x.type === "math")).toBe(true);
      expect(requested(a)).toBe(false);
    });

    it("is not made by /math style insertion", () => {
      const { editor } = emptyNote();
      editor.replaceBlocks(editor.document, [{ type: "math", props: { tex: "" } }]);
      expect(requested(editor)).toBe(false);
    });
  });
});

describe("typed $$", () => {
  it("$$ + Enter on an empty line opens a math block", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$");
    expect(editor.document[0]!.type).toBe("paragraph");
    expect(pressEnter(view)).toBe(true);
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(editor.document[0]!.props).toMatchObject({ tex: "" });
    editor.document.forEach((b: { id: string }) => consumeMathEdit(b.id));
  });

  it("$$ + space opens a math block and swallows the space", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$ ");
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(textOf(editor.document[1]!)).toBe("");
    editor.document.forEach((b: { id: string }) => consumeMathEdit(b.id));
  });

  it("the caret is after the formula, so typing does not replace it", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$ ");
    typeString(view, "abc");
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(textOf(editor.document[1]!)).toBe("abc");
    editor.document.forEach((b: { id: string }) => consumeMathEdit(b.id));
  });

  it("makes a request to open the source editor", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$");
    pressEnter(view);
    expect(peekMathEdit(editor.document[0]!.id)).toBe(true);
    consumeMathEdit(editor.document[0]!.id);
  });

  it("a real keydown event on the editor element reaches it before BlockNote's own Enter handling", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$");
    fireEvent.keyDown(view.dom, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(types(editor)).toEqual(["math", "paragraph"]);
    editor.document.forEach((x: { id: string }) => consumeMathEdit(x.id));
  });

  it("above a paragraph with text, the caret goes into that paragraph and no line is added: the source editor takes the next keystrokes", () => {
    const { editor, view } = noteWith({ type: "paragraph", content: "$$" });
    editor.insertBlocks([{ type: "paragraph", content: "after" }], editor.document[0]!, "after");
    editor.setTextCursorPosition(editor.document[0]!, "end");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph"]);
    const { $head } = view.state.selection;
    expect($head.parent.textContent).toBe("after");
    expect($head.parentOffset).toBe(0);
    editor.document.forEach((b: { id: string }) => consumeMathEdit(b.id));
  });

  it("the edit request goes to the new block, not to the first block of the note", () => {
    const { editor, view } = noteWith({ type: "paragraph", content: "first" });
    editor.insertBlocks([{ type: "paragraph" }], editor.document[0]!, "after");
    editor.setTextCursorPosition(editor.document[1]!, "end");
    const firstId = editor.document[0]!.id;
    const secondId = editor.document[1]!.id;
    typeString(view, "$$");
    pressEnter(view);
    expect(editor.document.map((b: { type: string }) => b.type).slice(0, 2)).toEqual(["paragraph", "math"]);
    expect(peekMathEdit(firstId)).toBe(false);
    expect(peekMathEdit(secondId)).toBe(true);
    consumeMathEdit(secondId);
  });

  it("keeps the block id of the paragraph it replaces", () => {
    const { editor, view } = emptyNote();
    const id = editor.document[0]!.id;
    typeString(view, "$$ ");
    expect(editor.document[0]!.id).toBe(id);
    consumeMathEdit(id);
  });

  it.each([
    ["Enter", (view: AnyView) => pressEnter(view)],
    ["space", (view: AnyView) => typeChar(view, " ")],
  ])("with typing and conversion in separate undo steps, one undo after %s restores the typed $$", (_name, trigger) => {
    const { editor, view } = emptyNote();
    const manager = collabUndoManager(editor)!;
    manager.stopCapturing();
    typeString(view, "$$");
    manager.stopCapturing();
    trigger(view);
    expect(editor.document[0]!.type).toBe("math");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$");
  });

  describe("does not trigger", () => {
    const key = (name: string) => (view: AnyView) => (name === "Enter" ? pressEnter(view) : typeChar(view, " "));
    for (const name of ["Enter", "space"]) {
      it(`when the line has other text before it (a $$) - ${name}`, () => {
        const { editor, view } = emptyNote();
        typeString(view, "a $$");
        key(name)(view);
        expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
      });

      it(`when the line has other text after it ($$x) - ${name}`, () => {
        const { editor, view } = emptyNote();
        typeString(view, "$$x");
        key(name)(view);
        expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
      });

      it(`for a single $ - ${name}`, () => {
        const { editor, view } = emptyNote();
        typeString(view, "$");
        key(name)(view);
        expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
      });

      it(`for three dollars - ${name}`, () => {
        const { editor, view } = emptyNote();
        typeString(view, "$$$");
        key(name)(view);
        expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
      });

      it(`when the caret is not at the end of the $$ - ${name}`, () => {
        const { editor, view } = emptyNote();
        typeString(view, "$$");
        editor.setTextCursorPosition(editor.document[0]!, "start");
        key(name)(view);
        expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
      });

      for (const [label, block] of [
        ["a heading", { type: "heading", props: { level: 2 }, content: "$$" }],
        ["a bullet list item", { type: "bulletListItem", content: "$$" }],
        ["a numbered list item", { type: "numberedListItem", content: "$$" }],
        ["a check list item", { type: "checkListItem", content: "$$" }],
        ["a code block", { type: "codeBlock", content: "$$" }],
        ["a quote", { type: "quote", content: "$$" }],
        [
          "a table cell",
          { type: "table", content: { type: "tableContent", rows: [{ cells: ["$$"] }] } },
        ],
      ] as const) {
        it(`inside ${label} - ${name}`, () => {
          const { editor, view } = noteWith(block as unknown as Record<string, unknown>);
          // Land the caret at the end of the `$$` whatever the block kind is.
          if (label === "a table cell") {
            const { doc } = view.state;
            let end = -1;
            doc.descendants((node: AnyView, pos: number) => {
              if (node.isText && node.text === "$$") end = pos + 2;
            });
            expect(end).toBeGreaterThan(0);
            view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, end)));
          }
          expect(view.state.selection.$head.parent.textContent).toBe("$$");
          expect(view.state.selection.$head.parentOffset).toBe(2);
          key(name)(view);
          expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
        });
      }
    }

    it("when a peer writes $$ into a paragraph: nothing happens until the local user presses a key", () => {
      const docA = new Y.Doc();
      const docB = new Y.Doc();
      const a = mount(docA);
      a.replaceBlocks(a.document, [{ type: "paragraph" }]);
      const b = mount(docB, false);
      Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
      b.updateBlock(b.document[0]!, { type: "paragraph", content: "$$" });
      Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
      expect(a.document.map((x: { type: string }) => x.type)).toEqual(["paragraph"]);
      expect(textOf(a.document[0]!)).toBe("$$");
    });

    it("when more text follows a caret that sits right after the $$ ($$x, caret after the dollars)", () => {
      const { editor, view } = noteWith({ type: "paragraph", content: "$$x" });
      const { doc } = view.state;
      let start = -1;
      doc.descendants((node: AnyView, pos: number) => {
        if (node.isText) start = pos;
      });
      view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(doc, start + 2)));
      expect(view.state.selection.$head.parentOffset).toBe(2);
      pressEnter(view);
      typeChar(view, " ");
      expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
    });

    it("when the whole $$ is selected: Enter and space replace the selection instead", () => {
      const { editor, view } = emptyNote();
      typeString(view, "$$");
      const { $head } = view.state.selection;
      const Sel = view.state.selection.constructor;
      view.dispatch(view.state.tr.setSelection(Sel.create(view.state.doc, $head.start(), $head.end())));
      expect(view.state.selection.empty).toBe(false);
      typeChar(view, " ");
      expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
      const second = emptyNote();
      typeString(second.view, "$$");
      const h = second.view.state.selection.$head;
      second.view.dispatch(second.view.state.tr.setSelection(second.view.state.selection.constructor.create(second.view.state.doc, h.start(), h.end())));
      pressEnter(second.view);
      expect(second.editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
    });

    it("when the typed space replaces a range rather than inserting at the caret", () => {
      const { editor, view } = emptyNote();
      typeString(view, "$$");
      const { from } = view.state.selection;
      view.someProp("handleTextInput", (f: (v: AnyView, a: number, b: number, c: string) => boolean | void) => f(view, from - 2, from, " "));
      expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
    });

    it.each(["ctrlKey", "metaKey", "altKey"])("Enter with %s held", (modifier) => {
      const { editor, view } = emptyNote();
      typeString(view, "$$");
      view.someProp("handleKeyDown", (f: (v: AnyView, e: KeyboardEvent) => boolean | void) => f(view, new KeyboardEvent("keydown", { key: "Enter", [modifier]: true })));
      expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
    });

    it("while an IME composition is running (Enter confirms the candidate)", () => {
      const { editor, view } = emptyNote();
      typeString(view, "$$");
      view.someProp("handleKeyDown", (f: (v: AnyView, e: KeyboardEvent) => boolean | void) =>
        f(view, new KeyboardEvent("keydown", { key: "Enter", isComposing: true })),
      );
      expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
    });

    it("Shift+Enter", () => {
      const { editor, view } = emptyNote();
      typeString(view, "$$");
      view.someProp("handleKeyDown", (f: (v: AnyView, e: KeyboardEvent) => boolean | void) =>
        f(view, new KeyboardEvent("keydown", { key: "Enter", shiftKey: true })),
      );
      expect(editor.document.some((b: { type: string }) => b.type === "math")).toBe(false);
    });
  });

  it("a $$ paragraph inside a column converts and stays in its column", () => {
    const { editor, view } = noteWith({
      type: "columnList",
      children: [
        { type: "column", children: [{ type: "paragraph", content: "$$" }] },
        { type: "column", children: [{ type: "paragraph", content: "right" }] },
      ],
    });
    const para = editor.document[0]!.children[0]!.children[0]!;
    editor.setTextCursorPosition(para, "end");
    typeString(view, " ");
    const col = editor.document[0]!.children[0]!;
    expect(col.children.map((x: { type: string }) => x.type)).toEqual(["math", "paragraph"]);
    editor.document[0]!.children[0]!.children.forEach((b: { id: string }) => consumeMathEdit(b.id));
  });
});

describe("typed $$…$$ formula (#689)", () => {
  const hasMath = (editor: AnyEditor) => editor.document.some((b: { type: string }) => b.type === "math");
  const caretAtEnd = (view: AnyView) => {
    const { $head, empty } = view.state.selection;
    return empty && $head.parentOffset === $head.parent.content.size;
  };

  it("$$x^2$$ + Enter makes a formula block with that source and swallows the Enter", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$x^2$$");
    expect(pressEnter(view)).toBe(true);
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(editor.document[0]!.props).toMatchObject({ tex: "x^2" });
    expect(textOf(editor.document[1]!)).toBe("");
  });

  it("does not ask to open the source editor: the formula is already written", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$x^2$$");
    pressEnter(view);
    expect(editor.document[0]!.type).toBe("math");
    expect(peekMathEdit(editor.document[0]!.id)).toBe(false);
  });

  it("the caret goes to the line after the formula, so typing continues there", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$x^2$$");
    pressEnter(view);
    typeString(view, "abc");
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(editor.document[0]!.props).toMatchObject({ tex: "x^2" });
    expect(textOf(editor.document[1]!)).toBe("abc");
  });

  // No source editor opens to take the next keystrokes, so Enter has to give a new line, as it does everywhere else.
  it.each([
    ["a paragraph with text", { type: "paragraph", content: "after" }, "paragraph", "after"],
    ["a heading", { type: "heading", props: { level: 2 }, content: "Head" }, "heading", "Head"],
  ])("with %s after it, a new empty line goes in between and typing goes there", (_name, next, nextType, nextText) => {
    const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$" });
    editor.insertBlocks([next as never], editor.document[0]!, "after");
    editor.setTextCursorPosition(editor.document[0]!, "end");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph", nextType]);
    expect(editor.document.map(textOf)).toEqual(["", "", nextText]);
    typeString(view, "Q");
    expect(editor.document.map(textOf)).toEqual(["", "Q", nextText]);
  });

  it.each([
    ["an empty heading", { type: "heading", props: { level: 2 } }, "heading"],
    ["an empty bullet list item", { type: "bulletListItem" }, "bulletListItem"],
  ])("with %s after it, a new empty paragraph still goes in between", (_name, next, nextType) => {
    const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$" });
    editor.insertBlocks([next as never], editor.document[0]!, "after");
    editor.setTextCursorPosition(editor.document[0]!, "end");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph", nextType]);
    typeString(view, "Q");
    expect(editor.document.map(textOf)).toEqual(["", "Q", ""]);
  });

  it("with an empty paragraph after it, that paragraph takes the caret and no second one is added", () => {
    const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$" });
    editor.insertBlocks([{ type: "paragraph" }, { type: "paragraph", content: "after" }], editor.document[0]!, "after");
    const emptyId = editor.document[1]!.id;
    editor.setTextCursorPosition(editor.document[0]!, "end");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph", "paragraph"]);
    typeString(view, "Q");
    expect(editor.document.map(textOf)).toEqual(["", "Q", "after"]);
    expect(editor.document[1]!.id).toBe(emptyId);
  });

  it("keeps the block id of the paragraph it replaces", () => {
    const { editor, view } = emptyNote();
    const id = editor.document[0]!.id;
    typeString(view, "$$x^2$$");
    pressEnter(view);
    expect(editor.document[0]!.type).toBe("math");
    expect(editor.document[0]!.id).toBe(id);
  });

  it("a real keydown event on the editor element reaches it before BlockNote's own Enter handling", () => {
    const { editor, view } = emptyNote();
    typeString(view, "$$x^2$$");
    fireEvent.keyDown(view.dom, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(types(editor)).toEqual(["math", "paragraph"]);
  });

  it.each([
    ["spaces inside the formula", "$$ a + b $$", "a + b"],
    ["a multi-character source", String.raw`$$\frac{1}{2}$$`, String.raw`\frac{1}{2}`],
    ["a space after the closing $$", "$$x^2$$ ", "x^2"],
    ["four spaces before the opening $$", "    $$x^2$$", "x^2"],
  ])("converts %s, with the source the paste would give", (_name, text, tex) => {
    const { editor, view } = noteWith({ type: "paragraph", content: text });
    pressEnter(view);
    expect(editor.document[0]!.type).toBe("math");
    expect(editor.document[0]!.props).toMatchObject({ tex });
  });

  it("keeps nested children and puts the caret in the first one", () => {
    const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$", children: [{ type: "paragraph", content: "child" }] });
    pressEnter(view);
    expect(types(editor)).toEqual(["math"]);
    expect(editor.document[0]!.children.map((x: { content?: unknown }) => textOf(x))).toEqual(["child"]);
    typeString(view, "x");
    expect(textOf(editor.document[0]!.children[0]!)).toBe("xchild");
  });

  it("a $$x^2$$ paragraph inside a column converts and stays in its column", () => {
    const { editor, view } = noteWith({
      type: "columnList",
      children: [
        { type: "column", children: [{ type: "paragraph", content: "$$x^2$$" }] },
        { type: "column", children: [{ type: "paragraph", content: "right" }] },
      ],
    });
    editor.setTextCursorPosition(editor.document[0]!.children[0]!.children[0]!, "end");
    pressEnter(view);
    const col = editor.document[0]!.children[0]!;
    expect(col.children.map((x: { type: string }) => x.type)).toEqual(["math", "paragraph"]);
    expect(col.children[0]!.props).toMatchObject({ tex: "x^2" });
  });

  it("a non-collaborative editor (no UndoManager) still converts", () => {
    const editor = BlockNoteEditor.create({
      schema: noteSchema,
      _tiptapOptions: { extensions: [createMermaidFenceExtension(), createMathFenceExtension()] },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema generic triple, as in `mount()`
    } as any) as AnyEditor;
    editors.push(editor);
    editor.mount(document.body.appendChild(document.createElement("div")));
    editor.replaceBlocks(editor.document, [{ type: "paragraph" }]);
    editor.setTextCursorPosition(editor.document[0]!, "start");
    const view = editor.prosemirrorView;
    typeString(view, "$$x^2$$");
    expect(pressEnter(view)).toBe(true);
    expect(types(editor)[0]).toBe("math");
  });

  describe("does not trigger", () => {
    it("on a space: the formula may still be being typed", () => {
      const { editor, view } = emptyNote();
      typeString(view, "$$x^2$$ ");
      expect(types(editor)).toEqual(["paragraph"]);
      expect(textOf(editor.document[0]!)).toBe("$$x^2$$ ");
    });

    it.each([
      ["a formula inside a sentence", "a $$x$$"],
      ["text after the formula", "$$x$$ b"],
      ["two formulas on one line", "$$a$$ and $$b$$"],
      ["an amount and dollars", "$5 and $$"],
      ["three dollars on each side", "$$$x$$$"],
      ["escaped dollars", String.raw`\$\$x\$\$`],
      ["an empty body", "$$$$"],
      ["a blank body", "$$   $$"],
      ["an unclosed formula", "$$x^2"],
      ["a single dollar on each side", "$x$"],
    ])("for %s (%s)", (_name, text) => {
      const { editor, view } = noteWith({ type: "paragraph", content: text });
      expect(caretAtEnd(view)).toBe(true);
      pressEnter(view);
      expect(hasMath(editor)).toBe(false);
    });

    it("for a formula with a formatted run", () => {
      const { editor, view } = noteWith({ type: "paragraph", content: [{ type: "text", text: "$$x^2$$", styles: { bold: true } }] });
      pressEnter(view);
      expect(hasMath(editor)).toBe(false);
    });

    it("for a formula split over a plain and a formatted run", () => {
      const { editor, view } = noteWith({
        type: "paragraph",
        content: [
          { type: "text", text: "$$x", styles: {} },
          { type: "text", text: "^2$$", styles: { italic: true } },
        ],
      });
      pressEnter(view);
      expect(hasMath(editor)).toBe(false);
    });

    it("for a paragraph of more than one line", () => {
      const { editor, view } = noteWith({ type: "paragraph", content: "$$\nx^2\n$$" });
      expect(view.state.selection.$head.parent.childCount).toBeGreaterThan(1);
      pressEnter(view);
      expect(hasMath(editor)).toBe(false);
    });

    it.each([
      ["at the start", 0],
      ["in the middle", 4],
      ["right before the closing $$", 5],
    ])("when the caret is not at the end (%s)", (_name, offset) => {
      const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$" });
      const start = view.state.selection.$head.start();
      view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, start + offset)));
      expect(view.state.selection.$head.parentOffset).toBe(offset);
      pressEnter(view);
      expect(hasMath(editor)).toBe(false);
    });

    it("when the text is selected", () => {
      const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$" });
      const { $head } = view.state.selection;
      view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, $head.start(), $head.end())));
      expect(view.state.selection.empty).toBe(false);
      pressEnter(view);
      expect(hasMath(editor)).toBe(false);
    });

    it.each(["shiftKey", "ctrlKey", "metaKey", "altKey"])("Enter with %s held", (modifier) => {
      const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$" });
      view.someProp("handleKeyDown", (f: (v: AnyView, e: KeyboardEvent) => boolean | void) => f(view, new KeyboardEvent("keydown", { key: "Enter", [modifier]: true })));
      expect(hasMath(editor)).toBe(false);
    });

    it("on Enter after a Shift+Enter line break, so Shift+Enter keeps the line as text", () => {
      const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$" });
      fireEvent.keyDown(view.dom, { key: "Enter", code: "Enter", keyCode: 13, shiftKey: true });
      expect(types(editor)).toEqual(["paragraph"]);
      expect(view.state.selection.$head.parent.childCount).toBe(2);
      typeString(view, "next");
      fireEvent.keyDown(view.dom, { key: "Enter", code: "Enter", keyCode: 13 });
      expect(hasMath(editor)).toBe(false);
    });

    it("while an IME composition is running (Enter confirms the candidate)", () => {
      const { editor, view } = noteWith({ type: "paragraph", content: "$$x^2$$" });
      view.someProp("handleKeyDown", (f: (v: AnyView, e: KeyboardEvent) => boolean | void) => f(view, new KeyboardEvent("keydown", { key: "Enter", isComposing: true })));
      expect(hasMath(editor)).toBe(false);
    });

    for (const [label, block] of [
      ["a heading", { type: "heading", props: { level: 2 }, content: "$$x^2$$" }],
      ["a bullet list item", { type: "bulletListItem", content: "$$x^2$$" }],
      ["a numbered list item", { type: "numberedListItem", content: "$$x^2$$" }],
      ["a check list item", { type: "checkListItem", content: "$$x^2$$" }],
      ["a code block", { type: "codeBlock", content: "$$x^2$$" }],
      ["a quote", { type: "quote", content: "$$x^2$$" }],
      ["a table cell", { type: "table", content: { type: "tableContent", rows: [{ cells: ["$$x^2$$"] }] } }],
    ] as const) {
      it(`inside ${label}`, () => {
        const { editor, view } = noteWith(block as unknown as Record<string, unknown>);
        if (label === "a table cell") {
          let end = -1;
          view.state.doc.descendants((node: AnyView, pos: number) => {
            if (node.isText && node.text === "$$x^2$$") end = pos + node.text.length;
          });
          expect(end).toBeGreaterThan(0);
          view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, end)));
        }
        expect(view.state.selection.$head.parent.textContent).toBe("$$x^2$$");
        expect(caretAtEnd(view)).toBe(true);
        expect(mathFenceKeyDown(view, new KeyboardEvent("keydown", { key: "Enter" }))).toBe(false);
        expect(hasMath(editor)).toBe(false);
        pressEnter(view);
        expect(hasMath(editor)).toBe(false);
      });
    }

    it("when a peer writes $$x^2$$ into a paragraph: nothing happens until the local user presses Enter", () => {
      const docA = new Y.Doc();
      const docB = new Y.Doc();
      const a = mount(docA);
      a.replaceBlocks(a.document, [{ type: "paragraph" }]);
      const b = mount(docB, false);
      Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
      b.updateBlock(b.document[0]!, { type: "paragraph", content: "$$x^2$$" });
      Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
      expect(types(a)).toEqual(["paragraph"]);
      expect(textOf(a.document[0]!)).toBe("$$x^2$$");
    });
  });

  // The text test is the paste's, so typing and pasting the same line can't disagree.
  it.each(["$$x^2$$", "  $$x^2$$  ", "$$ $$", "a $$x$$", "$$a$$ and $$b$$"])("agrees with the shared whole-paragraph rule for %j", (text) => {
    const { editor, view } = noteWith({ type: "paragraph", content: text });
    pressEnter(view);
    const tex = displayMathSource(text);
    if (tex === null) expect(hasMath(editor)).toBe(false);
    else expect(editor.document[0]!.props).toMatchObject({ tex });
  });
});

// Typed quickly, the fence and its conversion used to be one undo step (Yjs merges changes within `captureTimeout`), so one Ctrl+Z lost the typed text.
// `captureTimeout` is set to infinity so every change merges unless something stops capturing: the outcome doesn't depend on how fast the test runs.
describe("a typed math fence is its own undo step", () => {
  function fastNote(): { editor: AnyEditor; view: AnyView; manager: Y.UndoManager } {
    const { editor, view } = emptyNote();
    const manager = collabUndoManager(editor)!;
    manager.captureTimeout = Number.POSITIVE_INFINITY;
    // The note's setup is a step of its own.
    manager.stopCapturing();
    return { editor, view, manager };
  }

  it("```math + Enter: the first undo brings the typed text back, the second clears it, and redo replays both", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "```math");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph"]);

    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("```math");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("");

    manager.redo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("```math");
    manager.redo();
    expect(types(editor)).toEqual(["math", "paragraph"]);
  });

  it("```math + space: the first undo brings the typed text back, without the space that triggered it", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "```math ");
    expect(types(editor)[0]).toBe("math");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("```math");
  });

  it("typing right after the conversion is a step of its own", async () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "```math ");
    // A real keystroke is a separate task; the boundary after the conversion is set in a microtask.
    await Promise.resolve();
    typeString(view, "abc");
    expect(types(editor)).toEqual(["math", "paragraph"]);
    manager.undo();
    expect(types(editor)[0]).toBe("math");
    expect(editor.document.map(textOf).join("")).toBe("");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("```math");
  });

  // `$$` is converted by a key handler that swallows the trigger and makes one dispatch, so the step is closed right after that dispatch: nothing waits for a microtask.
  it("$$ + Enter: the first undo brings the typed $$ back, the second clears it, and redo replays both", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "$$");
    expect(pressEnter(view)).toBe(true);
    expect(types(editor)).toEqual(["math", "paragraph"]);

    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("");

    manager.redo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$");
    manager.redo();
    expect(types(editor)).toEqual(["math", "paragraph"]);
  });

  it("$$ + space: the first undo brings the typed $$ back, without a space", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "$$ ");
    expect(types(editor)[0]).toBe("math");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$");
  });

  it("typing right after the $$ conversion is a step of its own, with no wait in between", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "$$ ");
    typeString(view, "abc");
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(editor.document.map(textOf).join("")).toBe("abc");
    manager.undo();
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(editor.document.map(textOf).join("")).toBe("");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$");
  });

  it("text typed before the $$ line is not undone together with the conversion", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "intro");
    pressEnter(view);
    typeString(view, "$$");
    expect(pressEnter(view)).toBe(true);
    expect(types(editor)).toEqual(["paragraph", "math", "paragraph"]);
    manager.undo();
    expect(types(editor)).toEqual(["paragraph", "paragraph"]);
    expect(editor.document.map(textOf)).toEqual(["intro", "$$"]);
  });

  it("$$x^2$$ + Enter: the first undo brings the typed text back with the caret at its end, the second clears it, and redo replays both", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "$$x^2$$");
    expect(pressEnter(view)).toBe(true);
    expect(types(editor)).toEqual(["math", "paragraph"]);

    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$x^2$$");
    const { $head, empty } = editor.prosemirrorView.state.selection;
    expect(empty).toBe(true);
    expect($head.parent.textContent).toBe("$$x^2$$");
    expect($head.parentOffset).toBe("$$x^2$$".length);
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("");

    manager.redo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$x^2$$");
    manager.redo();
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(editor.document[0]!.props).toMatchObject({ tex: "x^2" });
  });

  it("$$x^2$$ + Enter above a paragraph: the first undo takes the new line away too, and redo brings the formula and the new line back", () => {
    const { editor, view } = noteWith({ type: "paragraph" });
    editor.insertBlocks([{ type: "paragraph", content: "after" }], editor.document[0]!, "after");
    editor.setTextCursorPosition(editor.document[0]!, "end");
    const manager = collabUndoManager(editor)!;
    manager.captureTimeout = Number.POSITIVE_INFINITY;
    manager.stopCapturing();
    typeString(view, "$$x^2$$");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph", "paragraph"]);

    manager.undo();
    expect(types(editor)).toEqual(["paragraph", "paragraph"]);
    expect(editor.document.map(textOf)).toEqual(["$$x^2$$", "after"]);
    const { $head, empty } = editor.prosemirrorView.state.selection;
    expect(empty).toBe(true);
    expect($head.parent.textContent).toBe("$$x^2$$");
    expect($head.parentOffset).toBe("$$x^2$$".length);

    manager.redo();
    expect(types(editor)).toEqual(["math", "paragraph", "paragraph"]);
    expect(editor.document.map(textOf)).toEqual(["", "", "after"]);
    expect(editor.document[0]!.props).toMatchObject({ tex: "x^2" });

    manager.undo();
    expect(editor.document.map(textOf)).toEqual(["$$x^2$$", "after"]);
    typeString(editor.prosemirrorView, "!");
    expect(editor.document.map(textOf)).toEqual(["$$x^2$$!", "after"]);
  });

  // Only the whole-formula conversion sets the caret after its undo; for `$$` the source editor took the keystrokes, and the editor's usual undo caret stays.
  it("undoing a $$ conversion above a paragraph leaves the caret where the editor's undo puts it", () => {
    const { editor, view } = noteWith({ type: "paragraph" });
    editor.insertBlocks([{ type: "paragraph", content: "after" }], editor.document[0]!, "after");
    editor.setTextCursorPosition(editor.document[0]!, "end");
    const manager = collabUndoManager(editor)!;
    manager.captureTimeout = Number.POSITIVE_INFINITY;
    manager.stopCapturing();
    typeString(view, "$$");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph"]);
    editor.document.forEach((b: { id: string }) => consumeMathEdit(b.id));
    manager.undo();
    expect(editor.document.map(textOf)).toEqual(["$$", "after"]);
    const { $head } = editor.prosemirrorView.state.selection;
    expect($head.parent.textContent).toBe("after");
    expect($head.parentOffset).toBe(0);
  });

  // A view remount destroys the undo manager's listeners and the app re-arms the same manager, as `keepCollabUndoAlive` does here.
  it("after the editor's view is mounted again, undoing a later conversion still puts the caret at the end of the restored line", () => {
    const editor = mount(new Y.Doc(), true, false);
    const container = document.body.appendChild(document.createElement("div"));
    editor.mount(container);
    attachTestElementRenderer(editor);
    const stopLifeline = keepCollabUndoAlive(editor);
    editor.replaceBlocks(editor.document, [{ type: "paragraph" }, { type: "paragraph", content: "after" }]);
    editor.setTextCursorPosition(editor.document[0]!, "end");
    typeString(editor.prosemirrorView, "$$x^2$$");
    pressEnter(editor.prosemirrorView);
    expect(types(editor)).toEqual(["math", "paragraph", "paragraph"]);

    editor.unmount();
    editor.mount(container);
    const manager = collabUndoManager(editor)!;
    manager.captureTimeout = Number.POSITIVE_INFINITY;
    editor.setTextCursorPosition(editor.document[1]!, "end");
    manager.stopCapturing();
    typeString(editor.prosemirrorView, "$$y$$");
    pressEnter(editor.prosemirrorView);
    expect(types(editor)).toEqual(["math", "math", "paragraph", "paragraph"]);

    manager.undo();
    expect(editor.document.map(textOf)).toEqual(["", "$$y$$", "after"]);
    const { $head } = editor.prosemirrorView.state.selection;
    expect($head.parent.textContent).toBe("$$y$$");
    expect($head.parentOffset).toBe("$$y$$".length);
    stopLifeline();
  });

  it("$$x^2$$ + Enter as the last block: the first undo leaves no empty line behind, and redo brings both back", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "$$x^2$$");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph"]);
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(editor.document.map(textOf)).toEqual(["$$x^2$$"]);
    expect(editor.prosemirrorView.state.selection.$head.parentOffset).toBe("$$x^2$$".length);
    manager.redo();
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(editor.document.map(textOf)).toEqual(["", ""]);
  });

  it("$$x^2$$ + Enter typed quickly with the default capture timeout: the first undo brings the typed text back", () => {
    const { editor, view } = emptyNote();
    const manager = collabUndoManager(editor)!;
    manager.stopCapturing();
    typeString(view, "$$x^2$$");
    pressEnter(view);
    expect(types(editor)).toEqual(["math", "paragraph"]);
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$x^2$$");
  });

  it("typing right after the $$x^2$$ conversion is a step of its own, with no wait in between", () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "$$x^2$$");
    pressEnter(view);
    typeString(view, "abc");
    expect(editor.document.map(textOf)).toEqual(["", "abc"]);
    manager.undo();
    expect(types(editor)).toEqual(["math", "paragraph"]);
    expect(editor.document.map(textOf).join("")).toBe("");
    manager.undo();
    expect(types(editor)).toEqual(["paragraph"]);
    expect(textOf(editor.document[0]!)).toBe("$$x^2$$");
  });

  it("a peer's plain text that completes the fence under the local caret does not stop capturing", async () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = mount(docA);
    a.replaceBlocks(a.document, [{ type: "paragraph" }]);
    a.setTextCursorPosition(a.document[0]!, "start");
    const viewA = a.prosemirrorView;
    viewA.dispatch(viewA.state.tr.insertText("```math"));
    const b = mount(docB, false);
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
    b.setTextCursorPosition(b.document[0]!, "end");
    const viewB = b.prosemirrorView;
    viewB.dispatch(viewB.state.tr.insertText(" "));
    const stop = vi.spyOn(collabUndoManager(a)!, "stopCapturing");
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
    await Promise.resolve();
    expect(a.prosemirrorView.state.doc.textContent).toBe("```math ");
    expect(stop).not.toHaveBeenCalled();
  });

  it("a codeBlock(math) from a peer does not stop capturing", async () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = mount(docA);
    const b = mount(docB, false);
    b.replaceBlocks(b.document, [{ type: "codeBlock", props: { language: "math" } }]);
    const stop = vi.spyOn(collabUndoManager(a)!, "stopCapturing");
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), "remote");
    await Promise.resolve();
    expect(a.document.some((x: { type: string }) => x.type === "math")).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it("a code block switched to math through the language menu does not stop capturing", async () => {
    const { editor, view, manager } = fastNote();
    typeString(view, "```js ");
    const stop = vi.spyOn(manager, "stopCapturing");
    editor.updateBlock(editor.document[0]!, { props: { language: "math" } });
    typeString(view, "x");
    await Promise.resolve();
    expect(editor.document[0]!.type).toBe("codeBlock");
    expect(stop).not.toHaveBeenCalled();
  });

  it("a non-collaborative editor (no UndoManager) still converts", async () => {
    const editor = BlockNoteEditor.create({
      schema: noteSchema,
      _tiptapOptions: { extensions: [createMermaidFenceExtension(), createMathFenceExtension()] },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema generic triple, as in `mount()`
    } as any) as AnyEditor;
    editors.push(editor);
    editor.mount(document.body.appendChild(document.createElement("div")));
    editor.replaceBlocks(editor.document, [{ type: "paragraph" }]);
    editor.setTextCursorPosition(editor.document[0]!, "start");
    expect(collabUndoManager(editor)).toBeUndefined();
    const view = editor.prosemirrorView;
    typeString(view, "```math");
    pressEnter(view);
    await Promise.resolve();
    expect(types(editor)[0]).toBe("math");
    typeString(view, "$$");
    expect(pressEnter(view)).toBe(true);
    expect(types(editor).filter((t: string) => t === "math")).toHaveLength(2);
  });
});

describe("typed math fence in a later block", () => {
  it("the edit request goes to the new block, not to the first block of the note", () => {
    const { editor, view } = noteWith({ type: "paragraph", content: "first" });
    editor.insertBlocks([{ type: "paragraph" }], editor.document[0]!, "after");
    editor.setTextCursorPosition(editor.document[1]!, "end");
    const firstId = editor.document[0]!.id;
    const secondId = editor.document[1]!.id;
    typeString(view, "```math");
    pressEnter(view);
    expect(editor.document.map((b: { type: string }) => b.type).slice(0, 2)).toEqual(["paragraph", "math"]);
    expect(peekMathEdit(firstId)).toBe(false);
    expect(peekMathEdit(secondId)).toBe(true);
    consumeMathEdit(secondId);
  });
});

describe("MathBlock opens its source editor", () => {
  const getItems = async () => [];
  function mountView(strict: boolean): AnyEditor {
    const editor = mount(new Y.Doc(), true, false);
    const tree = (
      <ThemeProvider>
        <NoteEditorView editor={editor} editable theme="light" noteId="n1" getItems={getItems} getSlashItems={getItems} />
      </ThemeProvider>
    );
    render(strict ? <StrictMode>{tree}</StrictMode> : tree);
    return editor;
  }

  const triggers: Array<[string, (view: AnyView) => void]> = [
    [
      "```math + Enter",
      (view) => {
        typeString(view, "```math");
        pressEnter(view);
      },
    ],
    ["```math + space", (view) => typeString(view, "```math ")],
    [
      "$$ + Enter",
      (view) => {
        typeString(view, "$$");
        pressEnter(view);
      },
    ],
    ["$$ + space", (view) => typeString(view, "$$ ")],
  ];

  for (const [name, trigger] of triggers) for (const strict of [false, true]) {
    it(`focuses the textarea after ${name}${strict ? " (StrictMode)" : ""}, and Esc commits and hands focus back to the note`, async () => {
      const editor = mountView(strict);
      act(() => {
        editor.replaceBlocks(editor.document, [{ type: "paragraph" }]);
        editor.setTextCursorPosition(editor.document[0]!, "start");
      });
      const view = editor.prosemirrorView;
      act(() => trigger(view));
      await waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
      const area = document.querySelector("textarea")!;
      expect(document.activeElement).toBe(area);
      fireEvent.change(area, { target: { value: "E=mc^2" } });
      fireEvent.keyDown(area, { key: "Escape" });
      expect(editor.document[0]!.props).toMatchObject({ tex: "E=mc^2" });
      expect(document.querySelector("textarea")).toBeNull();
      expect(view.dom.contains(document.activeElement)).toBe(true);
    });
  }

  it("after the auto-opened editor closes by blur, a later manual open does not hand focus back on Esc", async () => {
    const editor = mountView(false);
    act(() => {
      editor.replaceBlocks(editor.document, [{ type: "paragraph" }]);
      editor.setTextCursorPosition(editor.document[0]!, "start");
    });
    const view = editor.prosemirrorView;
    act(() => typeString(view, "$$ "));
    await waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
    fireEvent.blur(document.querySelector("textarea")!);
    expect(document.querySelector("textarea")).toBeNull();
    fireEvent.click(document.querySelector('button[aria-label="Edit formula source"]')!);
    const area = await waitFor(() => {
      const found = document.querySelector("textarea");
      expect(found).not.toBeNull();
      return found!;
    });
    area.focus();
    fireEvent.keyDown(area, { key: "Escape" });
    expect(view.dom.contains(document.activeElement)).toBe(false);
  });

  it("$$x^2$$ + Enter draws the formula without opening the source, and the caret stays in the note", async () => {
    const editor = mountView(false);
    act(() => {
      editor.replaceBlocks(editor.document, [{ type: "paragraph" }]);
      editor.setTextCursorPosition(editor.document[0]!, "start");
    });
    const view = editor.prosemirrorView;
    view.focus();
    act(() => {
      typeString(view, "$$x^2$$");
      pressEnter(view);
    });
    await waitFor(() => expect(document.querySelector('button[aria-label="Edit formula source"]')).not.toBeNull());
    expect(editor.document[0]!.props).toMatchObject({ tex: "x^2" });
    expect(document.querySelector("textarea")).toBeNull();
    expect(view.dom.contains(document.activeElement)).toBe(true);
  });

  it("a formula that is already there (inserted, pasted or imported) does not open", () => {
    const editor = mountView(false);
    act(() => {
      editor.replaceBlocks(editor.document, [{ type: "math", props: { tex: "E=mc^2" } }]);
    });
    expect(document.querySelector("textarea")).toBeNull();
  });
});

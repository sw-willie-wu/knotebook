import { afterEach, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import { BlockNoteEditor, getNodeById } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import * as Y from "yjs";
import { YDOC_FRAGMENT } from "@knotebook/shared";
import { collabUndoManager, keepCollabUndoAlive } from "./undo";
import { noteSchema } from "./schema";
import { createMathFenceExtension } from "./math-fence";
import { createMermaidFenceExtension } from "./mermaid-fence";
import { consumeMathEdit } from "@/components/math/auto-edit";
import { NoteEditorView } from "@/components/NoteEditor";
import { attachTestElementRenderer } from "@/test/element-renderer";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- ProseMirror view types can't be imported (see markdown-link.rule.test.tsx)
type AnyView = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple, repo convention
type AnyEditor = BlockNoteEditor<any, any, any>;

const editors: AnyEditor[] = [];
const stops: (() => void)[] = [];

function create(doc: Y.Doc, user = "u1"): AnyEditor {
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: noteSchema,
      collaboration: {
        provider: { awareness: undefined },
        fragment: doc.getXmlFragment(YDOC_FRAGMENT),
        user: { id: user, name: user, color: "#123456" },
      },
      _tiptapOptions: { extensions: [createMermaidFenceExtension(), createMathFenceExtension()] },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- withCollaboration's option type requires the full schema triple
    } as any),
  ) as AnyEditor;
  editors.push(editor);
  return editor;
}

function mount(doc: Y.Doc, user = "u1"): AnyEditor {
  const editor = create(doc, user);
  const container = document.body.appendChild(document.createElement("div"));
  editor.mount(container);
  attachTestElementRenderer(editor);
  stops.push(keepCollabUndoAlive(editor));
  return editor;
}

/** Two clients of one note, relayed synchronously like a provider would; updates arrive with a non-undo origin. */
function pair(): { a: AnyEditor; b: AnyEditor } {
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  docA.on("update", (u: Uint8Array, origin: unknown) => origin !== "relay" && Y.applyUpdate(docB, u, "relay"));
  docB.on("update", (u: Uint8Array, origin: unknown) => origin !== "relay" && Y.applyUpdate(docA, u, "relay"));
  return { a: mount(docA, "u1"), b: mount(docB, "u2") };
}

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const editor of editors.splice(0)) {
    try {
      editor.unmount();
    } catch {
      // never mounted
    }
  }
  document.body.innerHTML = "";
});

const textOf = (b: { content?: unknown }) => (Array.isArray(b.content) ? b.content.map((n: { text?: string }) => n.text ?? "").join("") : "");
const texts = (editor: AnyEditor) => editor.document.map(textOf);

/** `<block index>:<block text>@<offset>`, and `anchor..head` for a range; the index tells apart blocks with the same text. */
function where(editor: AnyEditor): string {
  const { selection } = editor.prosemirrorView.state;
  const point = ($pos: AnyView) => {
    const id = $pos.node($pos.depth - 1).attrs.id;
    const index = editor.document.findIndex((b: { id: string }) => b.id === id);
    return `${index}:${$pos.parent.textContent}@${$pos.parentOffset}`;
  };
  return selection.empty ? point(selection.$head) : `${point(selection.$anchor)}..${point(selection.$head)}`;
}

function setBlocks(editor: AnyEditor, blocks: unknown[]): void {
  editor.replaceBlocks(editor.document, blocks as never);
  collabUndoManager(editor)!.stopCapturing();
}

/** Puts the caret at `offset` in block `index` (`"end"` for the end of its text). */
function caretAt(editor: AnyEditor, index: number, offset: number | "end"): void {
  const view: AnyView = editor.prosemirrorView;
  if (offset === "end") {
    editor.setTextCursorPosition(editor.document[index]!, "end");
    return;
  }
  editor.setTextCursorPosition(editor.document[index]!, "start");
  const start = view.state.selection.from;
  view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, start + offset)));
}

function select(editor: AnyEditor, index: number, anchor: number, head: number): void {
  editor.setTextCursorPosition(editor.document[index]!, "start");
  const view: AnyView = editor.prosemirrorView;
  const start = view.state.selection.from;
  view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, start + anchor, start + head)));
}

function typeChar(view: AnyView, ch: string): void {
  const { from, to } = view.state.selection;
  const handled = view.someProp("handleTextInput", (f: (v: AnyView, a: number, b: number, c: string) => boolean | void) => f(view, from, to, ch));
  if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
}
const typeString = (editor: AnyEditor, s: string) => [...s].forEach((ch) => typeChar(editor.prosemirrorView, ch));

function press(editor: AnyEditor, key: string): boolean {
  const view: AnyView = editor.prosemirrorView;
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  return view.someProp("handleKeyDown", (f: (v: AnyView, e: KeyboardEvent) => boolean | void) => f(view, event)) === true;
}

/** One undo step: capturing is stopped on both sides so the step neither merges with the setup nor with what follows. */
function step(editor: AnyEditor, action: () => void): void {
  const manager = collabUndoManager(editor)!;
  manager.stopCapturing();
  action();
  manager.stopCapturing();
}

const undo = (editor: AnyEditor) => collabUndoManager(editor)!.undo();
const redo = (editor: AnyEditor) => collabUndoManager(editor)!.redo();

/** Every ProseMirror transaction the editor applies while `action` runs. */
function transactionsDuring(editor: AnyEditor, action: () => void): { docChanged: boolean }[] {
  const seen: { docChanged: boolean }[] = [];
  const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => void seen.push({ docChanged: transaction.docChanged });
  editor._tiptapEditor.on("transaction", onTransaction);
  try {
    action();
  } finally {
    editor._tiptapEditor.off("transaction", onTransaction);
  }
  return seen;
}

describe("undo and redo put the caret back (#692)", () => {
  it("the issue's case: Enter at the end of a line, then undo, leaves the caret at the end of that line", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [{ type: "paragraph", content: "first" }, { type: "paragraph", content: "second" }]);
    caretAt(editor, 0, "end");
    step(editor, () => press(editor, "Enter"));
    expect(texts(editor)).toEqual(["first", "", "second"]);
    expect(where(editor)).toBe("1:@0");

    undo(editor);
    expect(texts(editor)).toEqual(["first", "second"]);
    expect(where(editor)).toBe("0:first@5");
    typeString(editor, "!");
    expect(texts(editor)).toEqual(["first!", "second"]);
  });

  interface Case {
    name: string;
    blocks: unknown[];
    place: (editor: AnyEditor) => void;
    action: (editor: AnyEditor) => void;
    contentAfter: string[];
    before: string;
    after: string;
  }

  const cases: Case[] = [
    {
      name: "typing",
      blocks: [{ type: "paragraph", content: "hello" }, { type: "paragraph", content: "other" }],
      place: (e) => caretAt(e, 0, "end"),
      action: (e) => typeString(e, " world"),
      contentAfter: ["hello world", "other"],
      before: "0:hello@5",
      after: "0:hello world@11",
    },
    {
      name: "deleting text",
      blocks: [{ type: "paragraph", content: "hello world" }, { type: "paragraph", content: "other" }],
      place: (e) => caretAt(e, 0, "end"),
      action: (e) => {
        const view = e.prosemirrorView;
        const { from } = view.state.selection;
        view.dispatch(view.state.tr.delete(from - 6, from));
      },
      contentAfter: ["hello", "other"],
      before: "0:hello world@11",
      after: "0:hello@5",
    },
    {
      name: "splitting a paragraph (Enter in the middle)",
      blocks: [{ type: "paragraph", content: "onetwo" }, { type: "paragraph", content: "other" }],
      place: (e) => caretAt(e, 0, 3),
      action: (e) => press(e, "Enter"),
      contentAfter: ["one", "two", "other"],
      before: "0:onetwo@3",
      after: "1:two@0",
    },
    {
      name: "joining paragraphs (Backspace at the start)",
      blocks: [{ type: "paragraph", content: "first" }, { type: "paragraph", content: "second" }, { type: "paragraph", content: "other" }],
      place: (e) => caretAt(e, 1, 0),
      action: (e) => press(e, "Backspace"),
      contentAfter: ["firstsecond", "other"],
      before: "1:second@0",
      after: "0:firstsecond@5",
    },
    {
      name: "pasting",
      blocks: [{ type: "paragraph", content: "x" }, { type: "paragraph", content: "other" }],
      place: (e) => caretAt(e, 0, "end"),
      action: (e) => e.pasteHTML("<p>one</p><p>two</p>"),
      contentAfter: ["xone", "two", "other"],
      before: "0:x@1",
      after: "1:two@3",
    },
    {
      name: "a typed code fence becoming a code block",
      blocks: [{ type: "paragraph", content: "```js" }, { type: "paragraph", content: "other" }],
      place: (e) => caretAt(e, 0, "end"),
      action: (e) => typeString(e, " "),
      contentAfter: ["", "other"],
      before: "0:```js@5",
      after: "0:@0",
    },
    {
      name: "a typed $$x^2$$ becoming a formula",
      blocks: [{ type: "paragraph", content: "$$x^2$$" }, { type: "paragraph", content: "other" }],
      place: (e) => caretAt(e, 0, "end"),
      action: (e) => press(e, "Enter"),
      contentAfter: ["", "", "other"],
      before: "0:$$x^2$$@7",
      after: "1:@0",
    },
  ];

  it.each(cases)("$name: undo returns the caret to where it was before the step, also after it moved elsewhere", (c) => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, c.blocks);
    c.place(editor);
    expect(where(editor)).toBe(c.before);
    step(editor, () => c.action(editor));
    expect(texts(editor)).toEqual(c.contentAfter);
    expect(where(editor)).toBe(c.after);

    caretAt(editor, editor.document.length - 1, "end");
    undo(editor);
    expect(texts(editor)).toEqual(c.blocks.map((b) => (b as { content: string }).content));
    expect(where(editor)).toBe(c.before);
  });

  // As in prosemirror-history: redo puts back the selection from just before the undo it reverses, and undoing the redo the one from just before the redo.
  it.each(cases)("$name: redo returns the caret to where it was before the undo, also after it moved elsewhere", (c) => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, c.blocks);
    c.place(editor);
    step(editor, () => c.action(editor));
    undo(editor);
    expect(where(editor)).toBe(c.before);

    caretAt(editor, editor.document.length - 1, "end");
    redo(editor);
    expect(texts(editor)).toEqual(c.contentAfter);
    expect(where(editor)).toBe(c.after);

    undo(editor);
    expect(where(editor)).toBe(`${c.blocks.length - 1}:other@5`);
    editor.document.forEach((b: { id: string }) => consumeMathEdit(b.id));
  });

  it.each(cases)("$name: undo, redo, undo without moving the caret go back and forth between the same two places", (c) => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, c.blocks);
    c.place(editor);
    step(editor, () => c.action(editor));
    for (let round = 0; round < 2; round++) {
      undo(editor);
      expect(where(editor)).toBe(c.before);
      redo(editor);
      expect(where(editor)).toBe(c.after);
    }
    editor.document.forEach((b: { id: string }) => consumeMathEdit(b.id));
  });

  it("a range selection comes back as the same range, in the same direction", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [{ type: "paragraph", content: "hello world" }, { type: "paragraph", content: "other" }]);
    select(editor, 0, 11, 6);
    expect(where(editor)).toBe("0:hello world@11..0:hello world@6");
    step(editor, () => typeString(editor, "X"));
    expect(texts(editor)).toEqual(["hello X", "other"]);

    caretAt(editor, 1, "end");
    undo(editor);
    expect(texts(editor)).toEqual(["hello world", "other"]);
    expect(where(editor)).toBe("0:hello world@11..0:hello world@6");
  });

  it("redo of a step undone with a range selected puts the caret after the step, and undoing it again brings the range back", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [{ type: "paragraph", content: "hello world" }, { type: "paragraph", content: "other" }]);
    select(editor, 0, 6, 11);
    step(editor, () => typeString(editor, "X"));
    undo(editor);
    expect(where(editor)).toBe("0:hello world@6..0:hello world@11");

    redo(editor);
    expect(where(editor)).toBe("0:hello X@7");
    undo(editor);
    expect(where(editor)).toBe("0:hello world@6..0:hello world@11");
  });

  it("a select-all comes back as a select-all", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [{ type: "paragraph", content: "one" }, { type: "paragraph", content: "two" }]);
    editor._tiptapEditor.commands.selectAll();
    step(editor, () => {
      const view: AnyView = editor.prosemirrorView;
      view.dispatch(view.state.tr.deleteSelection());
    });

    undo(editor);
    expect(texts(editor)).toEqual(["one", "two"]);
    expect(editor.prosemirrorView.state.selection.toJSON()).toEqual({ type: "all" });
  });

  it("an undo or redo applies one ProseMirror transaction: the change itself, with no second one to move the caret", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [{ type: "paragraph", content: "first" }, { type: "paragraph", content: "second" }]);
    caretAt(editor, 0, "end");
    step(editor, () => press(editor, "Enter"));

    expect(transactionsDuring(editor, () => undo(editor))).toEqual([{ docChanged: true }]);
    expect(transactionsDuring(editor, () => redo(editor))).toEqual([{ docChanged: true }]);
  });

  it("undo still only takes back the local user's step", () => {
    const { a, b } = pair();
    setBlocks(a, [{ type: "paragraph", content: "mine" }, { type: "paragraph", content: "theirs" }]);
    caretAt(a, 0, "end");
    step(a, () => typeString(a, "!"));
    caretAt(b, 1, "end");
    step(b, () => typeString(b, "?"));
    expect(texts(a)).toEqual(["mine!", "theirs?"]);

    undo(a);
    expect(texts(a)).toEqual(["mine", "theirs?"]);
    expect(texts(b)).toEqual(["mine", "theirs?"]);
    expect(where(a)).toBe("0:mine@4");
  });

  describe("with a collaborator", () => {
    it("the restored caret follows a block the collaborator inserted above it", () => {
      const { a, b } = pair();
      setBlocks(a, [{ type: "paragraph", content: "first" }, { type: "paragraph", content: "second" }]);
      caretAt(a, 0, "end");
      step(a, () => press(a, "Enter"));
      b.insertBlocks([{ type: "paragraph", content: "inserted above" }], b.document[0]!, "before");
      expect(texts(a)).toEqual(["inserted above", "first", "", "second"]);

      undo(a);
      expect(texts(a)).toEqual(["inserted above", "first", "second"]);
      expect(where(a)).toBe("1:first@5");

      redo(a);
      expect(texts(a)).toEqual(["inserted above", "first", "", "second"]);
      expect(where(a)).toBe("2:@0");
    });

    // Yjs still resolves a position inside deleted content, to where that content was, so the caret lands next to it.
    it("when the collaborator deleted the line the caret was on, undo puts it where that line was, at the start of the next one", () => {
      const { a, b } = pair();
      setBlocks(a, [{ type: "paragraph", content: "keep" }, { type: "paragraph", content: "first" }, { type: "paragraph", content: "second" }]);
      caretAt(a, 1, "end");
      step(a, () => press(a, "Enter"));
      expect(texts(b)).toEqual(["keep", "first", "", "second"]);
      b.removeBlocks([b.document[1]!]);
      expect(texts(a)).toEqual(["keep", "", "second"]);

      expect(() => undo(a)).not.toThrow();
      expect(texts(a)).toEqual(["keep", "second"]);
      expect(where(a)).toBe("1:second@0");
      typeString(a, "!");
      expect(texts(b)).toEqual(texts(a));
    });

    it("the collaborator's own undo does not move the local caret", () => {
      const { a, b } = pair();
      setBlocks(a, [{ type: "paragraph", content: "mine" }, { type: "paragraph", content: "theirs" }]);
      caretAt(a, 0, 2);
      step(a, () => typeString(a, "X"));
      caretAt(a, 0, 1);
      caretAt(b, 1, "end");
      step(b, () => typeString(b, "?"));
      expect(texts(a)).toEqual(["miXne", "theirs?"]);

      undo(b);
      expect(texts(a)).toEqual(["miXne", "theirs"]);
      expect(where(a)).toBe("0:miXne@1");
      redo(b);
      expect(texts(a)).toEqual(["miXne", "theirs?"]);
      expect(where(a)).toBe("0:miXne@1");
    });

    it("after a local undo, a collaborator's edit does not pull the caret back to the restored spot", () => {
      const { a, b } = pair();
      setBlocks(a, [{ type: "paragraph", content: "first" }, { type: "paragraph", content: "second" }]);
      caretAt(a, 0, "end");
      step(a, () => press(a, "Enter"));
      undo(a);
      expect(where(a)).toBe("0:first@5");

      caretAt(a, 1, 3);
      caretAt(b, 1, "end");
      typeString(b, "!");
      expect(texts(a)).toEqual(["first", "second!"]);
      expect(where(a)).toBe("1:second!@3");
    });
  });

  it("a step made before the view is mounted again is undone with the caret put back, and so is a later one", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [{ type: "paragraph", content: "first" }, { type: "paragraph", content: "second" }]);
    caretAt(editor, 0, "end");
    step(editor, () => press(editor, "Enter"));

    const container = editor.prosemirrorView.dom.parentElement as HTMLElement;
    editor.unmount();
    editor.mount(container);
    caretAt(editor, 2, "end");
    undo(editor);
    expect(texts(editor)).toEqual(["first", "second"]);
    expect(where(editor)).toBe("0:first@5");

    caretAt(editor, 1, 3);
    step(editor, () => press(editor, "Enter"));
    caretAt(editor, 0, "end");
    undo(editor);
    expect(texts(editor)).toEqual(["first", "second"]);
    expect(where(editor)).toBe("1:second@3");
  });

  it("with the edit role taken away and given back, collaborators' edits arrive and undo still puts the caret back", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    docA.on("update", (u: Uint8Array, origin: unknown) => origin !== "relay" && Y.applyUpdate(docB, u, "relay"));
    docB.on("update", (u: Uint8Array, origin: unknown) => origin !== "relay" && Y.applyUpdate(docA, u, "relay"));
    const editor = create(docA);
    const b = mount(docB, "u2");
    const view = (editable: boolean) => (
      <NoteEditorView editor={editor} editable={editable} theme="light" noteId="note-1" getItems={async () => []} getSlashItems={async () => []} />
    );
    const { rerender } = render(view(true));
    act(() => setBlocks(editor, [{ type: "paragraph", content: "first" }, { type: "paragraph", content: "second" }]));
    act(() => caretAt(editor, 0, "end"));
    act(() => step(editor, () => press(editor, "Enter")));

    rerender(view(false));
    act(() => {
      b.insertBlocks([{ type: "paragraph", content: "while read-only" }], b.document[0]!, "before");
    });
    expect(texts(editor)).toEqual(["while read-only", "first", "", "second"]);

    rerender(view(true));
    act(() => caretAt(editor, 3, "end"));
    act(() => {
      undo(editor);
    });
    expect(texts(editor)).toEqual(["while read-only", "first", "second"]);
    expect(where(editor)).toBe("1:first@5");
  });
});

describe("undo and redo with a block selected as a whole (#692)", () => {
  const selectBlock = (editor: AnyEditor, index: number, inner = false) => {
    const { posBeforeNode } = getNodeById(editor.document[index]!.id, editor.prosemirrorView.state.doc)!;
    editor._tiptapEditor.commands.setNodeSelection(posBeforeNode + (inner ? 1 : 0));
  };
  const isNodeSelected = (editor: AnyEditor) => (editor.prosemirrorView.state.selection as { node?: unknown }).node !== undefined;

  // Dragging a block by its handle node-selects it, and that selection is kept with the drop step; restoring it on undo would leave a
  // selected block that typing can't change.
  it("undoing a block copied while it was selected leaves a text caret that typing goes into", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [{ type: "paragraph", content: "x" }, { type: "paragraph", content: "y" }, { type: "paragraph", content: "z" }]);
    selectBlock(editor, 0);
    expect(isNodeSelected(editor)).toBe(true);
    step(editor, () => editor.insertBlocks([{ type: "paragraph", content: "x" }], editor.document[2]!, "after"));
    expect(texts(editor)).toEqual(["x", "y", "z", "x"]);
    caretAt(editor, 3, "end");

    undo(editor);
    expect(texts(editor)).toEqual(["x", "y", "z"]);
    expect(isNodeSelected(editor)).toBe(false);
    expect(where(editor)).toBe("2:z@1");
    typeString(editor, "Q");
    expect(texts(editor)).toEqual(["x", "y", "zQ"]);
  });

  it("redoing a step undone while a block was selected leaves the caret where it is", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [{ type: "paragraph", content: "x" }, { type: "paragraph", content: "y" }, { type: "paragraph", content: "z" }]);
    caretAt(editor, 2, "end");
    step(editor, () => typeString(editor, "!"));
    selectBlock(editor, 0);
    undo(editor);
    expect(texts(editor)).toEqual(["x", "y", "z"]);

    caretAt(editor, 1, "end");
    redo(editor);
    expect(texts(editor)).toEqual(["x", "y", "z!"]);
    expect(isNodeSelected(editor)).toBe(false);
    expect(where(editor)).toBe("1:y@1");
  });

  it("an image deleted while it was selected: undo brings it back without an error and leaves a text caret", () => {
    const editor = mount(new Y.Doc());
    setBlocks(editor, [
      { type: "paragraph", content: "a" },
      { type: "image", props: { url: "https://example.com/a.png" } },
      { type: "paragraph", content: "b" },
    ]);
    selectBlock(editor, 1, true);
    expect(isNodeSelected(editor)).toBe(true);
    step(editor, () => {
      const view: AnyView = editor.prosemirrorView;
      view.dispatch(view.state.tr.deleteSelection());
    });
    expect(editor.document.map((b: { type: string }) => b.type)).toEqual(["paragraph", "paragraph"]);

    expect(() => undo(editor)).not.toThrow();
    expect(editor.document.map((b: { type: string }) => b.type)).toEqual(["paragraph", "image", "paragraph"]);
    expect(isNodeSelected(editor)).toBe(false);
    expect(where(editor)).toBe("2:b@0");
    typeString(editor, "Q");
    expect(texts(editor)).toEqual(["a", "", "Qb"]);
  });
});

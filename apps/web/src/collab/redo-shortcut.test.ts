import { afterEach, describe, expect, it } from "vitest";
import { collabUndoManager } from "@/collab/undo";
import { createRedoShortcutExtension } from "@/collab/redo-shortcut";
import { P, mountEditor, type AnyEditor } from "@/test/columns-fixtures";

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function setup(withExtension = true) {
  const mounted = mountEditor([P("", "p0")], {
    collab: true,
    extensions: withExtension ? (editorRef) => [createRedoShortcutExtension({ editorRef })] : [],
  });
  cleanups.push(mounted.destroy);
  const { editor } = mounted;
  const manager = collabUndoManager(editor)!;
  const view = editor.prosemirrorView!;
  const typeAtEnd = (text: string) => {
    const end = view.state.doc.resolve(3).end();
    const tr = view.state.tr.insertText(text, end);
    view.dispatch(tr);
  };
  typeAtEnd("one");
  manager.stopCapturing();
  typeAtEnd(" two");
  manager.stopCapturing();
  return { editor, manager, view };
}

function text(editor: AnyEditor): string {
  const content = editor.document[0]?.content;
  return Array.isArray(content) ? content.map((n: { text?: string }) => n.text ?? "").join("") : "";
}

interface KeyShape {
  key: string;
  keyCode: number;
  ctrlKey?: boolean;
  shiftKey?: boolean;
}

function press(view: { dom: Element }, shape: KeyShape): { defaultPrevented: boolean } {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...shape });
  // jsdom ignores keyCode in the init dict; prosemirror-keymap's keyCode fallback reads it.
  Object.defineProperty(event, "keyCode", { value: shape.keyCode });
  view.dom.dispatchEvent(event);
  return { defaultPrevented: event.defaultPrevented };
}

const REDO_SHAPES: Array<[string, KeyShape]> = [
  ["key 'z' with Shift (Caps Lock on)", { key: "z", keyCode: 90, ctrlKey: true, shiftKey: true }],
  ["key 'Z' with Shift", { key: "Z", keyCode: 90, ctrlKey: true, shiftKey: true }],
];

describe("Ctrl+Shift+Z", () => {
  it.each(REDO_SHAPES)("%s does nothing and is handled when the redo stack is empty", (_label, shape) => {
    const { editor, manager, view } = setup();
    expect(text(editor)).toBe("one two");
    const result = press(view, shape);
    expect(text(editor)).toBe("one two");
    expect([manager.undoStack.length, manager.redoStack.length]).toEqual([2, 0]);
    expect(result.defaultPrevented).toBe(true);
  });

  it.each(REDO_SHAPES)("%s redoes exactly once when there is something to redo", (_label, shape) => {
    const { editor, manager, view } = setup();
    press(view, { key: "z", keyCode: 90, ctrlKey: true });
    expect(text(editor)).toBe("one");
    press(view, shape);
    expect(text(editor)).toBe("one two");
    expect([manager.undoStack.length, manager.redoStack.length]).toEqual([2, 0]);
  });

  it("Ctrl+Z still undoes", () => {
    const { editor, manager, view } = setup();
    press(view, { key: "z", keyCode: 90, ctrlKey: true });
    expect(text(editor)).toBe("one");
    expect([manager.undoStack.length, manager.redoStack.length]).toEqual([1, 1]);
  });
});

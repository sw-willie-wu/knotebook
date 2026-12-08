import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { collabUndoManager } from "@/collab/undo";
import { P, blockPos, mountEditor, pressKey, textSelection, type AnyEditor } from "@/test/columns-fixtures";

// Collab editor as in the app (y-prosemirror UndoManager, not prosemirror-history). The initial content is in the
// Y fragment before mount, so anything on the undo stack afterwards was written by the editor itself.

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function mount(first: string, second = "second"): AnyEditor {
  const m = mountEditor([P(first, "a1"), P(second, "b1")], { collab: true });
  cleanups.push(m.destroy);
  return m.editor;
}

const hasLinkInPm = (editor: AnyEditor) => {
  let found = false;
  editor.prosemirrorView!.state.doc.descendants((n) => {
    if (n.marks.some((m) => m.type.name === "link")) found = true;
  });
  return found;
};
const ySync = (editor: AnyEditor) =>
  (editor.prosemirrorState.plugins.map((p) => (p as unknown as { getState(s: unknown): unknown }).getState(editor.prosemirrorState)) as { type?: unknown; doc?: Y.Doc }[]).find(
    (s) => s?.type instanceof Y.XmlFragment,
  ) as { type: Y.XmlFragment; doc: Y.Doc };
const yXml = (editor: AnyEditor) => ySync(editor).type.toString();
const textOf = (editor: AnyEditor, id: string) => {
  const b = editor.getBlock(id) as { content?: { text?: string; type: string; content?: { text: string }[] }[] } | undefined;
  return (b?.content ?? []).map((c) => (c.type === "link" ? `<${(c.content ?? []).map((x) => x.text).join("")}>` : c.text)).join("");
};
// A click that only moves the caret (no doc change), as the user's first interaction.
const click = (editor: AnyEditor, id: string) => {
  const view = editor.prosemirrorView!;
  view.dispatch(view.state.tr.setSelection(textSelection(editor, blockPos(editor, id) + 3) as never));
};
const type = (editor: AnyEditor, id: string, text: string) => {
  editor.setTextCursorPosition(id, "end");
  const view = editor.prosemirrorView!;
  view.dispatch(view.state.tr.insertText(text));
};
// A collaborator's edit: appended to the block's Y text under an origin the local UndoManager doesn't track.
const remoteAppend = (editor: AnyEditor, blockText: string, text: string) => {
  const { type: fragment, doc } = ySync(editor);
  const find = (node: Y.XmlFragment | Y.XmlElement): Y.XmlText | undefined => {
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText && child.toString() === blockText) return child;
      if (child instanceof Y.XmlElement) {
        const hit = find(child);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  const target = find(fragment)!;
  doc.transact(() => target.insert(target.length, text), "remote");
};

describe("autolink and content applied from Yjs", () => {
  it("first block ending with a URL: not linked on load, and opening and clicking the note writes nothing", () => {
    const editor = mount("see https://example.com");
    const um = collabUndoManager(editor)!;
    expect(hasLinkInPm(editor)).toBe(false);
    click(editor, "b1");
    expect(yXml(editor)).not.toContain("link");
    expect(um.undoStack.length).toBe(0);
  });

  it("click, pause, type, Ctrl+Z, click: redo brings the typing back", () => {
    const editor = mount("see https://example.com");
    const um = collabUndoManager(editor)!;
    click(editor, "b1");
    um.stopCapturing();
    type(editor, "b1", "X");
    um.stopCapturing();
    pressKey(editor, "z", { ctrlKey: true });
    expect(textOf(editor, "b1")).toBe("second");
    expect(um.undoStack.length).toBe(0);
    click(editor, "b1");
    expect(um.redoStack.length).toBe(1);
    pressKey(editor, "z", { ctrlKey: true, shiftKey: true });
    expect(textOf(editor, "b1")).toBe("secondX");
    expect(textOf(editor, "a1")).toBe("see https://example.com");
  });

  it("typing first, Ctrl+Z, click: redo brings the typing back", () => {
    const editor = mount("see https://example.com");
    type(editor, "b1", "X");
    pressKey(editor, "z", { ctrlKey: true });
    expect(textOf(editor, "b1")).toBe("second");
    click(editor, "b1");
    pressKey(editor, "z", { ctrlKey: true, shiftKey: true });
    expect(textOf(editor, "b1")).toBe("secondX");
  });

  // A remote change re-renders the whole fragment, and autolink then looks at the first block's text only.
  it("a collaborator's edit ending the first block with a URL is not linked here, and the next click writes nothing", () => {
    const editor = mount("plain");
    const um = collabUndoManager(editor)!;
    remoteAppend(editor, "plain", " https://example.org");
    expect(textOf(editor, "a1")).toBe("plain https://example.org");
    expect(hasLinkInPm(editor)).toBe(false);
    click(editor, "b1");
    expect(yXml(editor)).not.toContain("link");
    expect(um.undoStack.length).toBe(0);
  });

  it("typing a URL and a space still autolinks, and undo/redo keep the link", () => {
    const editor = mount("plain");
    const um = collabUndoManager(editor)!;
    type(editor, "b1", " https://example.org");
    type(editor, "b1", " ");
    expect(textOf(editor, "b1")).toBe("second <https://example.org> ");
    expect(yXml(editor)).toContain("link");
    um.stopCapturing();
    type(editor, "a1", "!");
    um.stopCapturing();
    pressKey(editor, "z", { ctrlKey: true });
    pressKey(editor, "z", { ctrlKey: true });
    expect(textOf(editor, "b1")).toBe("second");
    pressKey(editor, "z", { ctrlKey: true, shiftKey: true });
    expect(textOf(editor, "b1")).toBe("second <https://example.org> ");
  });

  it("control: a URL in the second block is not autolinked on load", () => {
    const editor = mount("first", "see https://example.com");
    const um = collabUndoManager(editor)!;
    click(editor, "a1");
    expect(hasLinkInPm(editor)).toBe(false);
    expect(um.undoStack.length).toBe(0);
  });
});

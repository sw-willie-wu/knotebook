import { afterEach, describe, expect, it } from "vitest";
import { BlockNoteEditor } from "@blocknote/core";
import { noteSchema } from "./schema";
import { AI_OVERLAY_HOST_CLASS, AI_OVERLAY_TARGET_CLASS, createAiOverlayExtension, hideAiOverlay, showAiOverlay } from "./ai-overlay";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple, repo convention
type AnyEditor = BlockNoteEditor<any, any, any>;

function mount(withExtension = true): { editor: AnyEditor; container: HTMLElement } {
  const editor = BlockNoteEditor.create({
    schema: noteSchema,
    initialContent: [
      { id: "a", type: "paragraph", content: "above" },
      { id: "b", type: "paragraph", content: "target one" },
      { id: "c", type: "paragraph", content: "target two" },
      { id: "d", type: "paragraph", content: "below" },
    ],
    _tiptapOptions: { extensions: withExtension ? [createAiOverlayExtension()] : [] },
  } as never) as AnyEditor;
  const container = document.createElement("div");
  document.body.appendChild(container);
  editor.mount(container);
  return { editor, container };
}

describe("AI overlay decoration", () => {
  let editor: AnyEditor;
  let container: HTMLElement;
  afterEach(() => {
    editor.unmount();
    container.remove();
  });

  it("marks the anchored blocks and places the host right after the last one, without changing the document", () => {
    ({ editor, container } = mount());
    const before = JSON.stringify(editor.document);
    const host = showAiOverlay(editor._tiptapEditor.view, ["b", "c"])!;
    expect(host).not.toBeNull();
    expect(container.querySelectorAll(`.${AI_OVERLAY_TARGET_CLASS}`)).toHaveLength(2);
    const hostEl = container.querySelector(`.${AI_OVERLAY_HOST_CLASS}`)!;
    expect(hostEl).toBe(host);
    expect(hostEl.previousElementSibling?.textContent).toContain("target two");
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  const hosts = () => Array.from(container.querySelectorAll(`.${AI_OVERLAY_HOST_CLASS}`));
  const expectHosts = (...expected: HTMLElement[]) => {
    const shown = hosts();
    expect(shown).toHaveLength(expected.length);
    expected.forEach((host, i) => expect(shown[i]).toBe(host));
  };
  const targets = () => Array.from(container.querySelectorAll(`.${AI_OVERLAY_TARGET_CLASS}`), (el) => el.textContent);

  it("shows two overlays side by side and hiding one leaves the other", () => {
    ({ editor, container } = mount());
    const view = editor._tiptapEditor.view;
    const first = showAiOverlay(view, ["b"])!;
    const second = showAiOverlay(view, ["c"])!;
    expectHosts(first, second);
    expect(targets()).toEqual(["target one", "target two"]);
    hideAiOverlay(view, first);
    expectHosts(second);
    expect(targets()).toEqual(["target two"]);
    // A host that is already gone removes nothing.
    hideAiOverlay(view, first);
    expectHosts(second);
    hideAiOverlay(view, second);
    expectHosts();
    expect(targets()).toEqual([]);
  });

  it("keeps two overlays on the same block independent, in the order they were shown", () => {
    ({ editor, container } = mount());
    const view = editor._tiptapEditor.view;
    const first = showAiOverlay(view, ["b"])!;
    const second = showAiOverlay(view, ["b"])!;
    expectHosts(first, second);
    hideAiOverlay(view, first);
    expectHosts(second);
    expect(targets()).toEqual(["target one"]);
  });

  it("does not fade the anchored blocks with fade: false", () => {
    ({ editor, container } = mount());
    const host = showAiOverlay(editor._tiptapEditor.view, ["b"], { fade: false })!;
    expect(targets()).toEqual([]);
    expect(host.previousElementSibling?.textContent).toContain("target one");
  });

  it("places the host ahead of the first anchored block with before: true", () => {
    ({ editor, container } = mount());
    const host = showAiOverlay(editor._tiptapEditor.view, ["a"], { before: true, fade: false })!;
    expect(host.isConnected).toBe(true);
    expect(host.previousElementSibling).toBeNull();
    expect(host.nextElementSibling?.textContent).toContain("above");
  });

  it("puts what follows a block ahead of what precedes the next one, whichever was shown first", () => {
    ({ editor, container } = mount());
    const view = editor._tiptapEditor.view;
    const beforeC = showAiOverlay(view, ["c"], { before: true })!;
    const afterB = showAiOverlay(view, ["b"])!;
    expectHosts(afterB, beforeC);
  });

  it("keeps every overlay attached while the document is edited", () => {
    ({ editor, container } = mount());
    const view = editor._tiptapEditor.view;
    const first = showAiOverlay(view, ["b"])!;
    const second = showAiOverlay(view, ["c"])!;
    editor.updateBlock("a", { content: "typed something much longer above" });
    editor.insertBlocks([{ type: "paragraph", content: "new" }], "a", "after");
    expectHosts(first, second);
    expect(targets()).toEqual(["target one", "target two"]);
    expect(first.previousElementSibling?.textContent).toContain("target one");
    expect(second.previousElementSibling?.textContent).toContain("target two");
  });

  it("adds nothing to the undo history", () => {
    ({ editor, container } = mount());
    const view = editor._tiptapEditor.view;
    const seen: unknown[] = [];
    const dispatch = view.dispatch.bind(view);
    view.dispatch = (tr) => {
      seen.push([tr.docChanged, tr.getMeta("addToHistory")]);
      dispatch(tr);
    };
    hideAiOverlay(view, showAiOverlay(view, ["b"])!);
    expect(seen).toEqual([[false, false], [false, false]]);
  });

  it("keeps mouse and drag events inside the host from reaching the note editor", () => {
    ({ editor, container } = mount());
    const host = showAiOverlay(editor._tiptapEditor.view, ["b"])!;
    const inner = host.appendChild(document.createElement("span"));
    let seen = 0;
    container.addEventListener("mousemove", () => (seen += 1));
    container.addEventListener("mousedown", () => (seen += 1));
    container.addEventListener("dragstart", () => (seen += 1));
    // BlockNote's capturing mousemove listener on document needs elementsFromPoint, which jsdom lacks.
    const original = document.elementsFromPoint;
    document.elementsFromPoint = () => [];
    try {
      for (const type of ["mousemove", "mousedown", "dragstart"]) inner.dispatchEvent(new MouseEvent(type, { bubbles: true }));
      expect(seen).toBe(0);
      container.querySelector("p")!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      expect(seen).toBe(1);
    } finally {
      document.elementsFromPoint = original;
    }
  });

  it("returns null without the extension so callers fall back to the in-box preview", () => {
    ({ editor, container } = mount(false));
    expect(showAiOverlay(editor._tiptapEditor.view, ["b"])).toBeNull();
  });

  it("anchors on a side-by-side row (columnList) too", () => {
    ({ editor, container } = mount());
    const view = editor._tiptapEditor.view;
    editor.replaceBlocks(editor.document, [
      { id: "p", type: "paragraph", content: "before" },
      {
        id: "row",
        type: "columnList",
        children: [
          { id: "c1", type: "column", props: { width: 1 }, children: [{ id: "x", type: "paragraph", content: "left" }] },
          { id: "c2", type: "column", props: { width: 1 }, children: [{ id: "y", type: "paragraph", content: "right" }] },
        ],
      },
      { id: "q", type: "paragraph", content: "after" },
    ] as never);
    const host = showAiOverlay(view, ["row"])!;
    expect(host.isConnected).toBe(true);
    expect(host.previousElementSibling?.textContent).toContain("right");
  });
});

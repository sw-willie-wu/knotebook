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

  it("hide removes it; a stale host does not remove a newer overlay", () => {
    ({ editor, container } = mount());
    const view = editor._tiptapEditor.view;
    const first = showAiOverlay(view, ["b"])!;
    const second = showAiOverlay(view, ["c"])!;
    hideAiOverlay(view, first);
    expect(container.querySelectorAll(`.${AI_OVERLAY_TARGET_CLASS}`)).toHaveLength(1);
    hideAiOverlay(view, second);
    expect(container.querySelector(`.${AI_OVERLAY_TARGET_CLASS}`)).toBeNull();
    expect(container.querySelector(`.${AI_OVERLAY_HOST_CLASS}`)).toBeNull();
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

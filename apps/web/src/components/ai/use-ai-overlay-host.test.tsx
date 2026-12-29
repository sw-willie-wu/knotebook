import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { BlockNoteEditor } from "@blocknote/core";
import { AI_OVERLAY_TARGET_CLASS, createAiOverlayExtension } from "@/collab/ai-overlay";
import { noteSchema } from "@/collab/schema";
import { useAiOverlayHost } from "./use-ai-overlay-host";

const mocked = vi.hoisted(() => ({ editor: null as unknown }));
vi.mock("@blocknote/react", async (importOriginal) => ({ ...(await importOriginal<object>()), useBlockNoteEditor: () => mocked.editor }));

describe("useAiOverlayHost", () => {
  const container = document.createElement("div");
  let editor: BlockNoteEditor;

  function mount() {
    editor = BlockNoteEditor.create({
      schema: noteSchema,
      initialContent: [{ id: "a", type: "paragraph", content: "only" }],
      _tiptapOptions: { extensions: [createAiOverlayExtension()] },
    } as never) as unknown as BlockNoteEditor;
    document.body.appendChild(container);
    editor.mount(container);
    mocked.editor = editor;
  }
  afterEach(() => {
    editor.unmount();
    container.remove();
  });

  it("passes fade and before on to the overlay", () => {
    mount();
    const { result, unmount } = renderHook(() => useAiOverlayHost(["a"], true, { fade: false, before: true }));
    expect(container.querySelector(`.${AI_OVERLAY_TARGET_CLASS}`)).toBeNull();
    expect(result.current!.nextElementSibling?.textContent).toContain("only");
    unmount();
  });

  it("keeps the same host when the options object is new but equal", () => {
    mount();
    const { result, rerender, unmount } = renderHook(() => useAiOverlayHost(["a"], true, { fade: false }));
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    unmount();
  });
});

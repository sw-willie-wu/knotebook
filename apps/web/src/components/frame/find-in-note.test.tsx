import { describe, expect, it } from "vitest";
import { render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BlockNoteEditor } from "@blocknote/core";
import { BlockNoteView } from "@blocknote/mantine";
import { noteSchema } from "@/collab/schema";
import { findMatchBlock, sectionNodeViewPending } from "@/hooks/block-find";
import { ThemeProvider } from "@/theme";

const SOURCE = '<style>.n{color:red}</style>\n<p class="n">Needle &amp; thread</p>';

function mount(initialContent: unknown[], editable: boolean) {
  const editor = BlockNoteEditor.create({ schema: noteSchema, initialContent: initialContent as never });
  return render(
    <ThemeProvider>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <BlockNoteView editor={editor} editable={editable} />
        </MemoryRouter>
      </QueryClientProvider>
    </ThemeProvider>,
  );
}

describe("find in note reaches a frame in a real mounted editor", () => {
  it.each([true, false])("the block renders the shape find reads, with the source intact (editable: %s)", async (editable) => {
    const { container, unmount } = mount(
      [
        { id: "h1", type: "heading", props: { level: 1 }, content: "One" },
        { id: "fr", type: "frame", props: { html: SOURCE } },
      ],
      editable,
    );
    try {
      await waitFor(() => expect(container.querySelector('[data-content-type="frame"]')).not.toBeNull());
      const content = container.querySelector<HTMLElement>('.bn-block > .react-renderer.node-frame > .bn-block-content[data-content-type="frame"]');
      expect(content).not.toBeNull();
      expect(content!.getAttribute("data-html")).toBe(SOURCE);
      await waitFor(() => {
        const frame = within(content!);
        expect(frame.queryByRole("button", { name: "Edit HTML source" }) !== null).toBe(editable);
        expect(frame.queryByRole("button", { name: "Show source" }) !== null).toBe(!editable);
        expect(frame.queryByRole("separator", { name: "Frame height" }) !== null).toBe(editable);
      });
      expect(sectionNodeViewPending(container, "h1")).toBe(false);
      expect(findMatchBlock(container, "h1", "needle")?.getAttribute("data-id")).toBe("fr");
      expect(findMatchBlock(container, "h1", "color:red")?.getAttribute("data-id")).toBe("fr");
    } finally {
      unmount();
    }
  });

  it("a frame inside a list item is matched as itself", async () => {
    const { container, unmount } = mount(
      [
        { id: "h1", type: "heading", props: { level: 1 }, content: "One" },
        { id: "li", type: "bulletListItem", content: "item", children: [{ id: "child", type: "frame", props: { html: "<b>Kid</b>" } }] },
      ],
      false,
    );
    try {
      await waitFor(() => expect(container.querySelector('[data-content-type="frame"][data-html]')).not.toBeNull());
      expect(findMatchBlock(container, "h1", "kid")?.getAttribute("data-id")).toBe("child");
    } finally {
      unmount();
    }
  });
});

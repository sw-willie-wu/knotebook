import { describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BlockNoteView } from "@blocknote/mantine";
import { BlockNoteEditor } from "@blocknote/core";
import { FRAME_HTML_MAX_BYTES, createHeadlessNoteSchema } from "@knotebook/shared";
import { noteSchema } from "@/collab/schema";
import { ThemeProvider } from "@/theme";
import { consumeFrameEdit, peekFrameEdit, requestFrameEdit } from "./auto-edit";
import { FRAME_LANGUAGE, FrameExternalHTML, commitFrameProps, frameBlockConfig } from "./spec";

const SOURCE = '<div onclick="go()">\n  <script>alert(1)</script>\n  </code></pre>\n  &amp; &lt;b&gt;\n</div>';

describe("frameBlockConfig", () => {
  it("is the shared config: type frame, no inline content, html and height props", () => {
    expect(frameBlockConfig.type).toBe("frame");
    expect(frameBlockConfig.content).toBe("none");
    expect(frameBlockConfig.propSchema).toEqual({ html: { default: "" }, height: { default: 320 } });
  });
});

describe("FrameExternalHTML", () => {
  it("toExternalHTML emits a language-frame code block with the source as text", () => {
    const { container } = render(<FrameExternalHTML html={SOURCE} />);
    const code = container.querySelector("pre > code");
    expect(code?.getAttribute("class")).toBe(`language-${FRAME_LANGUAGE}`);
    expect(code?.getAttribute("data-language")).toBe(FRAME_LANGUAGE);
    expect(code?.textContent).toBe(SOURCE);
    expect(container.querySelector("script, div[onclick]")).toBeNull();
  });

  it("a non-string html exports an empty fence", () => {
    for (const html of [42, { a: 1 }, null]) {
      const { container, unmount } = render(<FrameExternalHTML html={html} />);
      expect(container.querySelector("pre > code")?.textContent).toBe("");
      unmount();
    }
  });

  it("exports the same lossy HTML and Markdown as the headless schema, over the cap too", async () => {
    const blocks = [
      { type: "frame", props: { html: SOURCE, height: 500 } },
      { type: "frame" },
      { type: "frame", props: { html: "x".repeat(FRAME_HTML_MAX_BYTES + 1) } },
    ];
    const web = BlockNoteEditor.create({ schema: noteSchema, initialContent: blocks as never });
    const headless = BlockNoteEditor.create({ schema: createHeadlessNoteSchema(window.location.href), initialContent: blocks as never });
    expect(headless.blocksToHTMLLossy(headless.document)).toBe(web.blocksToHTMLLossy(web.document));
    const markdown = await web.blocksToMarkdownLossy(web.document);
    expect(await headless.blocksToMarkdownLossy(headless.document)).toBe(markdown);
    expect(markdown).toContain(`\`\`\`frame\n${SOURCE}\n\`\`\``);
  });
});

describe("parsing", () => {
  it("parse of the editor-internal form yields a frame block", async () => {
    const editor = BlockNoteEditor.create({ schema: noteSchema });
    const html = editor.blocksToFullHTML([{ type: "frame", props: { html: SOURCE, height: 480 } }] as never);
    const blocks = await editor.tryParseHTMLToBlocks(html);
    expect(blocks[0]?.type).toBe("frame");
    expect((blocks[0] as unknown as { props: { html: string; height: number } }).props).toEqual({ html: SOURCE, height: 480 });
  });

  it('<pre><code class="language-frame"> parses into a codeBlock, not a frame block', async () => {
    // Only the fence restore makes a frame from this form, so a frame read back from Markdown carries no height.
    const editor = BlockNoteEditor.create({ schema: noteSchema });
    const blocks = await editor.tryParseHTMLToBlocks('<pre><code class="language-frame" data-language="frame">&lt;p&gt;x&lt;/p&gt;</code></pre>');
    expect(blocks[0]?.type).toBe("codeBlock");
    expect((blocks[0] as { props: { language?: string } }).props.language).toBe(FRAME_LANGUAGE);
  });
});

describe("commitFrameProps", () => {
  it("writes the given props to the block", () => {
    const updateBlock = vi.fn();
    const block = { id: "b1" } as never;
    commitFrameProps({ updateBlock } as never, block, { height: 400 });
    expect(updateBlock).toHaveBeenCalledWith(block, { props: { height: 400 } });
  });

  it("a block already deleted remotely does not throw", () => {
    const updateBlock = vi.fn(() => {
      throw new Error("Block with ID b1 not found");
    });
    expect(() => commitFrameProps({ updateBlock } as never, { id: "b1" } as never, { html: "x" })).not.toThrow();
  });
});

describe("auto-edit request on mount", () => {
  function mountFrame(id: string) {
    const editor = BlockNoteEditor.create({ schema: noteSchema, initialContent: [{ id, type: "frame", props: { html: "<p>x</p>" } }] as never });
    return render(
      <ThemeProvider>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <BlockNoteView editor={editor} editable />
          </MemoryRouter>
        </QueryClientProvider>
      </ThemeProvider>,
    );
  }

  it("opens the source editor once: a remount of the same block starts closed", async () => {
    requestFrameEdit("auto-fr");
    try {
      const first = mountFrame("auto-fr");
      await waitFor(() => expect(first.container.querySelector("textarea")).not.toBeNull());
      expect(peekFrameEdit("auto-fr")).toBe(false);
      first.unmount();

      const second = mountFrame("auto-fr");
      await waitFor(() => expect(second.container.querySelector('[data-content-type="frame"]')).not.toBeNull());
      expect(second.container.querySelector("textarea")).toBeNull();
      second.unmount();
    } finally {
      consumeFrameEdit("auto-fr");
    }
  });
});

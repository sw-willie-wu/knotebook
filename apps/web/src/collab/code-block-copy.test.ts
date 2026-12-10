import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlockNoteEditor } from "@blocknote/core";

const copyTextMock = vi.hoisted(() => vi.fn<(text: string) => Promise<boolean>>());
vi.mock("@/lib/clipboard", () => ({ copyText: copyTextMock }));
const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", async (importOriginal) => ({ ...(await importOriginal<object>()), toast: toastMock }));

const i18n = (await import("@/i18n")).default;
const { noteSchema } = await import("./schema");
const { COPIED_FEEDBACK_MS, BLOCK_COPY_ATTR } = await import("@/components/block-copy/copy-source");

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple, repo convention
type AnyEditor = BlockNoteEditor<any, any, any>;

const CODE = "const a = 1;\n\nfunction f() {\n  return a;\n}";

function mount(): { editor: AnyEditor; container: HTMLElement } {
  const editor = BlockNoteEditor.create({
    schema: noteSchema,
    initialContent: [
      { type: "paragraph", content: "above with `inline` and $x^2$" },
      { type: "codeBlock", props: { language: "typescript" }, content: CODE },
      { type: "paragraph", content: "below" },
    ],
  } as never) as AnyEditor;
  const container = document.createElement("div");
  document.body.appendChild(container);
  editor.mount(container);
  return { editor, container };
}

const codeBlockEl = (container: HTMLElement) => container.querySelector<HTMLElement>('.bn-block-content[data-content-type="codeBlock"]')!;
const copyButton = (container: HTMLElement) => codeBlockEl(container).querySelector<HTMLButtonElement>(`button[${BLOCK_COPY_ATTR}]`)!;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

let editor: AnyEditor;
let container: HTMLElement;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  copyTextMock.mockReset();
  copyTextMock.mockResolvedValue(true);
  toastMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  editor.unmount();
  container.remove();
});

describe("code block copy button (#634)", () => {
  it("sits in the picker's wrapper, after the picker, as an icon-only button labelled Copy; no other block gets one", () => {
    ({ editor, container } = mount());
    const button = copyButton(container);
    expect(button).not.toBeNull();
    expect(button.type).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("Copy");
    expect(button.className.split(/\s+/)).toContain("block-control");
    expect(button.textContent, "a text node would leak into anything that reads the block's DOM text").toBe("");

    const group = button.parentElement!;
    expect(group.parentElement).toBe(codeBlockEl(container));
    expect(group.className.split(/\s+/)).toContain("block-control-group");
    expect(group.contentEditable).toBe("false");
    const select = group.querySelector("select")!;
    expect(select.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING, "the copy button takes the corner").toBeTruthy();

    expect(container.querySelectorAll(`[${BLOCK_COPY_ATTR}]`), "paragraphs (inline code, $…$ text) get no button").toHaveLength(1);
  });

  it("copies exactly the code from the document, without the language label", async () => {
    ({ editor, container } = mount());
    copyButton(container).click();
    await flush();
    expect(copyTextMock).toHaveBeenCalledTimes(1);
    expect(copyTextMock).toHaveBeenCalledWith(CODE);
    expect(copyTextMock.mock.calls[0]![0]).not.toContain("TypeScript");
  });

  it("copies the code as it is now, after it was edited", async () => {
    ({ editor, container } = mount());
    const block = editor.document[1]!;
    editor.updateBlock(block, { content: "let b = 2;" } as never);
    copyButton(container).click();
    await flush();
    expect(copyTextMock).toHaveBeenLastCalledWith("let b = 2;");
  });

  it("shows Copied, then reverts after the feedback delay", async () => {
    ({ editor, container } = mount());
    vi.useFakeTimers();
    const button = copyButton(container);
    const before = button.innerHTML;
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(button.getAttribute("aria-label")).toBe("Copied");
    expect(button.title).toBe("Copied");
    expect(button.innerHTML, "the icon swaps").not.toBe(before);

    await vi.advanceTimersByTimeAsync(COPIED_FEEDBACK_MS - 1);
    expect(button.getAttribute("aria-label")).toBe("Copied");
    await vi.advanceTimersByTimeAsync(1);
    expect(button.getAttribute("aria-label")).toBe("Copy");
    expect(button.innerHTML).toBe(before);
  });

  it("a failed copy shows a destructive toast and no Copied state", async () => {
    ({ editor, container } = mount());
    copyTextMock.mockResolvedValue(false);
    const button = copyButton(container);
    button.click();
    await flush();
    expect(toastMock).toHaveBeenCalledWith({ title: "Couldn't copy to the clipboard.", variant: "destructive" });
    expect(button.getAttribute("aria-label")).toBe("Copy");
  });

  it("pressing it changes neither the document nor the selection, and keeps focus where it was", async () => {
    ({ editor, container } = mount());
    editor.setTextCursorPosition(editor.document[2]!.id, "end");
    const docBefore = JSON.stringify(editor.document);
    const selBefore = editor._tiptapEditor.state.selection.toJSON();
    const button = copyButton(container);

    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button.dispatchEvent(down);
    expect(down.defaultPrevented, "a prevented mousedown keeps focus off the button and is ignored by ProseMirror").toBe(true);
    button.click();
    await flush();

    expect(JSON.stringify(editor.document)).toBe(docBefore);
    expect(editor._tiptapEditor.state.selection.toJSON()).toEqual(selBefore);
  });

  it("the label and icon swap is not read back as an edit: the block keeps its node view and its document", async () => {
    ({ editor, container } = mount());
    const docBefore = JSON.stringify(editor.document);
    const button = copyButton(container);
    const pre = codeBlockEl(container).querySelector("pre");
    button.click();
    await flush();
    await flush();
    expect(copyButton(container)).toBe(button);
    expect(codeBlockEl(container).querySelector("pre")).toBe(pre);
    expect(button.getAttribute("aria-label")).toBe("Copied");
    expect(JSON.stringify(editor.document)).toBe(docBefore);
  });

  it("keys pressed on the button don't reach the editor (Enter would split the block)", () => {
    ({ editor, container } = mount());
    editor.setTextCursorPosition(editor.document[1]!.id, "end");
    const docBefore = JSON.stringify(editor.document);
    copyButton(container).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(JSON.stringify(editor.document)).toBe(docBefore);
  });

  it("read-only: the re-rendered block (picker disabled) still has the button and copies", async () => {
    ({ editor, container } = mount());
    editor.isEditable = false;
    // Node views only re-render on a markup change; this one is rendered with the editor read-only.
    editor.updateBlock(editor.document[1]!, { props: { language: "python" } } as never);
    expect(codeBlockEl(container).querySelector("select")!.disabled).toBe(true);
    copyButton(container).click();
    await flush();
    expect(copyTextMock).toHaveBeenCalledWith(CODE);
  });
});

describe("the button is not document content", () => {
  it("markdown and HTML exports, and BlockNote's clipboard HTML, carry no trace of it", async () => {
    ({ editor, container } = mount());
    const blocks = [editor.document[1]!];
    const markdown = await editor.blocksToMarkdownLossy(blocks);
    expect(markdown).toBe("```typescript\n" + CODE + "\n```\n");
    const html = await editor.blocksToHTMLLossy(blocks);
    const full = editor.blocksToFullHTML(blocks);
    for (const out of [markdown, html, full]) {
      expect(out).not.toContain(BLOCK_COPY_ATTR);
      expect(out).not.toContain("Copy");
      expect(out).not.toContain("block-control-group");
    }
  });
});

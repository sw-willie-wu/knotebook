import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { BlockNoteEditor } from "@blocknote/core";
import { INSTRUCT_ACTION_ID, REWRITE_ACTION_ID, SUMMARIZE_ACTION_ID, type AiActionDto, type PersonalAiActionDto } from "@knotebook/shared";
import { createAiOverlayExtension, showAiOverlay } from "@/collab/ai-overlay";
import { noteSchema } from "@/collab/schema";
import i18n from "@/i18n";
import { createTestEditor, renderAiHost, selectInBlock, stubAiFetch, type AiCall, type AnyEditor } from "@/test/ai-host";
import { P, row } from "@/test/columns-fixtures";
import { SplitViewContext } from "@/components/split/split-view-context";
import { useAiSession, type AiSessionValue } from "./AiSession";
import { SelectionAiController } from "./SelectionAiController";

const REWRITE: AiActionDto = { id: REWRITE_ACTION_ID, name: "Rewrite", applyMode: "direct", kind: "quick" };
const SUMMARIZE: AiActionDto = { id: SUMMARIZE_ACTION_ID, name: "Summarize", applyMode: "preview", kind: "quick" };
const INSTRUCT: AiActionDto = { id: INSTRUCT_ACTION_ID, name: "Instruct", applyMode: "preview", kind: "instruct" };
const CUSTOM: AiActionDto = { id: "11111111-2222-4333-8444-555555555555", name: "Make it formal", applyMode: "preview", kind: "quick" };

const DOC = [
  { id: "p1", type: "paragraph", content: "alpha beta gamma" },
  { id: "p2", type: "paragraph", content: "second paragraph" },
  { id: "p3", type: "paragraph", content: "third paragraph here" },
];

let session!: AiSessionValue;
function Probe() {
  session = useAiSession();
  return null;
}

let editor: AnyEditor;
const box = () => screen.queryByTestId("selection-ai-box");
const editorHasFocus = () => !!editor.domElement && editor.domElement.contains(document.activeElement);

/** Host mounted like NoteEditor really does: `SelectionAiController` (which renders the toolbar and the box) is a child of `NoteEditorView`. */
async function mount(opts: { actions?: AiActionDto[]; editable?: boolean; doc?: unknown[]; personalActions?: PersonalAiActionDto[] | "error"; sessionUserId?: string | null; around?: (editor: ReactNode) => ReactNode; overlay?: boolean } = {}) {
  editor = opts.overlay
    ? (BlockNoteEditor.create({ schema: noteSchema, initialContent: (opts.doc ?? DOC) as never, _tiptapOptions: { extensions: [createAiOverlayExtension()] } } as never) as AnyEditor)
    : createTestEditor(opts.doc ?? DOC);
  const actions = opts.actions ?? [REWRITE, SUMMARIZE, INSTRUCT];
  const ai = stubAiFetch({ actions, personalActions: opts.personalActions });
  const host = renderAiHost({
    editor,
    editable: opts.editable,
    sessionUserId: opts.sessionUserId,
    around: opts.around,
    children: (
      <>
        <SelectionAiController />
        <Probe />
      </>
    ),
  });
  await waitFor(() => expect(session.actions).toHaveLength(actions.length));
  return { ai, host };
}

async function openViaToolbar(blockId = "p1", start = 0, end = 5): Promise<HTMLElement> {
  selectInBlock(editor, blockId, start, end);
  fireEvent.click(await screen.findByRole("button", { name: "AI" }));
  return screen.findByTestId("selection-ai-box");
}

/** Waits one macrotask (lets the setTimeout(0) focus re-read scheduled by pointerdown run first). */
async function nextMacrotask(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function finish(call: AiCall, text: string): Promise<void> {
  await act(async () => {
    call.delta(text);
    call.done();
  });
  await waitFor(() => expect(session.state.phase).not.toBe("streaming"));
}

describe("SelectionAiBox (#263)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("opens: region (not dialog), aria-label, focus goes to the input; chips are icons with their names in aria-label/title", async () => {
    await mount({ actions: [REWRITE, CUSTOM, INSTRUCT] });
    const region = await openViaToolbar();
    expect(region).toHaveAttribute("role", "region");
    expect(region).toHaveAttribute("aria-label", "AI on selection");
    const input = within(region).getByRole("textbox", { name: "Instruction for the selected text" });
    expect(document.activeElement).toBe(input);
    const rewrite = within(region).getByRole("button", { name: "Rewrite" });
    expect(rewrite).toHaveAttribute("title", "Rewrite");
    expect(rewrite.querySelector('svg[data-icon="pen-line"]')).not.toBeNull();
    expect(within(region).getByRole("button", { name: "Make it formal" }).querySelector('svg[data-icon="sparkles"]')).not.toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("without an Instruct action: input and send button are not rendered, focus lands on the first chip; Esc inside the box closes it and focus returns to the editor", async () => {
    await mount({ actions: [REWRITE, SUMMARIZE] });
    const region = await openViaToolbar();
    expect(within(region).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(region).queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(within(region).getByRole("button", { name: "Rewrite" }));
    // Returns false = the event was preventDefault-ed (NotePage's page-wide Esc gives up on defaultPrevented, so it does not also close the version preview)
    expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false);
    expect(session.state.phase).toBe("idle");
    expect(editorHasFocus()).toBe(true);
  });

  it("Enter sends (trimmed) and focus goes to the stop button; while streaming, Esc inside the box cancels, returns to idle and focus returns to the editor", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    const input = within(region).getByRole("textbox");
    fireEvent.change(input, { target: { value: "  make it shorter  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(ai.calls[0]!.body.instruction).toBe("make it shorter");
    const stop = await within(region).findByRole("button", { name: "Stop" });
    expect(document.activeElement).toBe(stop);
    fireEvent.keyDown(stop, { key: "Escape" });
    expect(ai.calls[0]!.signal.aborted).toBe(true);
    expect(session.state.phase).toBe("idle");
    expect(editorHasFocus()).toBe(true);
  });

  it("Enter while an IME is composing does not send, nor does Shift+Enter", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    const input = within(region).getByRole("textbox");
    fireEvent.change(input, { target: { value: "改短一點" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(ai.calls).toHaveLength(0);
  });

  it("input beyond 500 code points is rejected (an emoji counts as 1 and is never cut in half)", async () => {
    await mount();
    const region = await openViaToolbar();
    const input = within(region).getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(input, { target: { value: "😀".repeat(501) } });
    expect(Array.from(input.value)).toHaveLength(500);
    expect(input.value).toBe("😀".repeat(500));
  });

  it("focus inside the box at completion: focus goes to the box container (not to any button)", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    expect(document.activeElement).toBe(within(region).getByRole("button", { name: "Stop" }));
    await finish(ai.calls[0]!, "SUMMARY");
    expect(document.activeElement).toBe(screen.getByTestId("selection-ai-box"));
  });

  it("focus in the editor at completion: focus stays put (recorded as not-in-box before the stop button unmounts)", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    act(() => editor.focus());
    expect(editorHasFocus()).toBe(true);
    await finish(ai.calls[0]!, "SUMMARY");
    expect(editorHasFocus()).toBe(true);
  });

  it("clicking a non-focusable spot outside the box before completion (focus falls to body, only focusout fires): focus is not pulled into the box at completion", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    const stop = within(region).getByRole("button", { name: "Stop" });
    expect(document.activeElement).toBe(stop);
    // A real browser click on a non-focusable page background: pointerdown first, then focus drops to body (only blur/focusout, no focusin).
    fireEvent.pointerDown(document.body);
    act(() => stop.blur());
    expect(document.activeElement).toBe(document.body);
    await nextMacrotask(); // the re-read scheduled by pointerdown runs after the focus move
    await finish(ai.calls[0]!, "SUMMARY");
    expect(document.activeElement).toBe(document.body);
  });

  it("pressing outside the box before completion without moving focus (touch scroll, dragging an outside scrollbar, an external component swallowing mousedown): focus still goes to the box container at completion", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    const stop = within(region).getByRole("button", { name: "Stop" });
    expect(document.activeElement).toBe(stop);
    fireEvent.pointerDown(document.body);
    await nextMacrotask();
    expect(document.activeElement).toBe(stop);
    await finish(ai.calls[0]!, "SUMMARY");
    expect(document.activeElement).toBe(screen.getByTestId("selection-ai-box"));
  });

  it("an instruction of only whitespace (including full-width space U+3000 and tab) is not sent on Enter", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    const input = within(region).getByRole("textbox");
    fireEvent.change(input, { target: { value: "\u3000 \t" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(ai.calls).toHaveLength(0);
    expect(session.state.phase).toBe("input");
  });

  it("Esc inside the editor does not close the box (only Esc inside the box counts)", async () => {
    await mount();
    await openViaToolbar();
    act(() => editor.focus());
    fireEvent.keyDown(editor.domElement!, { key: "Escape" });
    expect(session.state.phase).toBe("input");
    expect(box()).toBeInTheDocument();
  });

  it("close button (X) in the input state: closes the box, returns to idle, focus returns to the editor (focus was inside the box before the click)", async () => {
    await mount();
    const region = await openViaToolbar();
    expect(document.activeElement).toBe(within(region).getByRole("textbox"));
    fireEvent.click(within(region).getByRole("button", { name: "Close" }));
    expect(session.state.phase).toBe("idle");
    await waitFor(() => expect(box()).not.toBeInTheDocument());
    expect(editorHasFocus()).toBe(true);
  });

  it("reopening starts with an empty input (the old instruction is not reused)", async () => {
    await mount();
    let region = await openViaToolbar();
    fireEvent.change(within(region).getByRole("textbox"), { target: { value: "old instruction" } });
    fireEvent.keyDown(within(region).getByRole("textbox"), { key: "Escape" });
    await waitFor(() => expect(box()).not.toBeInTheDocument());
    region = await openViaToolbar("p2", 0, 6);
    expect(within(region).getByRole("textbox")).toHaveValue("");
  });

  it("anchor changed (input state): shows the original-text-changed notice, send and chips are hidden, only cancel remains", async () => {
    await mount();
    const region = await openViaToolbar();
    act(() => {
      editor.updateBlock("p1", { content: "changed by a collaborator" });
    });
    expect(await within(region).findByText("The original text has changed since this was opened.")).toBeInTheDocument();
    expect(within(region).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(region).queryByRole("button", { name: "Rewrite" })).not.toBeInTheDocument();
    fireEvent.click(within(region).getByRole("button", { name: "Cancel" }));
    expect(session.state.phase).toBe("idle");
  });

  it("anchor changed while streaming: shows the notice, the button row is cancel + stop; cancel aborts and returns to idle", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    act(() => {
      editor.updateBlock("p1", { content: "changed by a collaborator" });
    });
    expect(await within(region).findByText("The original text has changed since this was opened.")).toBeInTheDocument();
    expect(within(region).getByRole("button", { name: "Stop" })).toBeInTheDocument();
    fireEvent.click(within(region).getByRole("button", { name: "Cancel" }));
    expect(ai.calls[0]!.signal.aborted).toBe(true);
    expect(session.state.phase).toBe("idle");
  });

  it("anchor block deleted: the box stays (keeps the last position), shows the notice, only cancel remains", async () => {
    await mount();
    const region = await openViaToolbar("p2", 0, 6);
    act(() => {
      editor.removeBlocks(["p2"]);
    });
    expect(await within(region).findByText("The original text has changed since this was opened.")).toBeInTheDocument();
    expect(screen.getByTestId("selection-ai-box")).toBe(region);
    expect(within(region).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("streaming state: Instruct shows \"Your instruction\", quick shows the action name; error state shows the errors.<code> text plus retry/close", async () => {
    const { ai } = await mount();
    let region = await openViaToolbar();
    fireEvent.change(within(region).getByRole("textbox"), { target: { value: "x" } });
    fireEvent.keyDown(within(region).getByRole("textbox"), { key: "Enter" });
    expect(within(region).getByText("Your instruction")).toBeInTheDocument();
    fireEvent.click(within(region).getByRole("button", { name: "Stop" }));
    region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    expect(within(region).getByText("Summarize")).toBeInTheDocument();
    await act(async () => {
      ai.calls[1]!.fail("upstream_error");
    });
    expect(await within(region).findByRole("alert")).toHaveTextContent(i18n.t("errors.upstream_error"));
    expect(within(region).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(within(region).getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it.each([
    ["en", "Stop", "Cancel", "Retry", "Close"],
    ["zh-TW", "停止", "取消", "重試", "關閉"],
  ])("%s: the words while generating, with the original changed, and after an error", async (lng, stop, cancel, retry, close) => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    await act(async () => {
      await i18n.changeLanguage(lng);
    });
    const names = () => within(region).getAllByRole("button").map((b) => b.textContent);
    expect(names()).toEqual([stop]);
    act(() => {
      editor.updateBlock("p1", { content: "changed by a collaborator" });
    });
    await waitFor(() => expect(names()).toEqual([cancel, stop]));
    act(() => {
      editor.undo();
    });
    await waitFor(() => expect(names()).toEqual([stop]));
    await act(async () => {
      ai.calls[0]!.fail("upstream_error");
    });
    expect(names()).toEqual([close, retry]);
  });

  it("announces what was left out of the result in the region that is there from the start", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    const live = within(region).getByTestId("selection-ai-layout-live");
    expect(live).toBeEmptyDOMElement();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    await act(async () => {
      ai.calls[0]!.delta("SUMMARY\n\n![x](https://img.example/a.png)");
      ai.calls[0]!.done();
    });
    await waitFor(() => expect(live).toHaveTextContent("1 outside image or media file the AI added was left out."));
  });

  it("width = first block width of the active anchor plus left/right frame, capped at the visible width minus 16px", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.matches('.bn-block-outer[data-id="p1"]') ? new DOMRect(0, 0, 500, 24) : new DOMRect(0, 0, 0, 0);
    });
    await mount();
    const region = await openViaToolbar();
    // jsdom serializes the arguments of min() inaccurately, so only the number and the cap parts are pinned
    await waitFor(() => expect(region.style.width).toContain("502px"));
    expect(region.style.width).toContain("calc(100vw - 16px)");
    expect(region).toHaveClass("max-w-[calc(100vw-16px)]");
  });

  it("anchor expanded to a whole row: width measures the row node ([data-node-type=columnList][data-id]) plus left/right frame", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.matches('[data-node-type="columnList"][data-id="r"]') ? new DOMRect(0, 0, 600, 24) : new DOMRect(0, 0, 0, 0);
    });
    await mount({ doc: [P("x", "x"), row([[P("a", "a1")], [P("b", "b1")]], "r"), P("z", "z")] });
    act(() => {
      editor.setSelection("a1", "b1");
    });
    fireEvent.click(await screen.findByRole("button", { name: "AI" }));
    const region = await screen.findByTestId("selection-ai-box");
    expect(session.state.phase === "input" && session.state.target.anchor.blockIds).toEqual(["r"]);
    await waitFor(() => expect(region.style.width).toContain("602px"));
  });

  it("layout notice: the live region is in the box before the result and gets the notice when it arrives; Apply is described by the visible notice", async () => {
    const { ai } = await mount({ doc: [P("x", "x"), row([[P("a", "a1")], [P("b", "b1")]], "r"), P("z", "z")] });
    act(() => {
      editor.setSelection("a1", "b1");
    });
    fireEvent.click(await screen.findByRole("button", { name: "AI" }));
    const region = await screen.findByTestId("selection-ai-box");
    const live = within(region).getByTestId("selection-ai-layout-live");
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(live).toHaveTextContent("");
    fireEvent.click(within(region).getByRole("button", { name: "Rewrite" }));
    await finish(ai.calls[0]!, ["A", "B"].join("\n\n"));
    const text = "Side-by-side columns were restored from the original. Check them before applying.";
    expect(within(region).getByTestId("selection-ai-layout-live")).toBe(live);
    expect(live).toHaveTextContent(text);
    const apply = within(region).getByRole("button", { name: "Apply" });
    expect(apply).toHaveAccessibleDescription(text);
    expect(within(region).getByTestId("selection-ai-layout")).not.toHaveAttribute("role");
  });

  it("sits below its own in-note preview when the note already holds another overlay", async () => {
    vi.stubGlobal("innerHeight", 1000);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(1000);
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1200);
    let other: HTMLElement | null = null;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this === other) return new DOMRect(0, 80, 300, 20);
      if (this.classList.contains("kb-ai-overlay-host")) return new DOMRect(0, 480, 300, 20);
      return new DOMRect(0, 0, 300, 20);
    });
    const { ai } = await mount({ overlay: true });
    act(() => {
      other = showAiOverlay(editor._tiptapEditor.view, ["p1"]);
    });
    const region = await openViaToolbar("p2", 0, 6);
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    await finish(ai.calls[0]!, "SUMMARY");
    // 500 is the bottom of the box's own host, plus the 4px gap.
    await waitFor(() => expect(screen.getByTestId("selection-ai-box").parentElement!.style.transform).toContain("504px"));
  });

  it.each([
    [28, "936px"],
    [120, "872px"],
  ])("past the bottom of the window, a box %ipx high is pinned where all of it shows", async (height, top) => {
    vi.stubGlobal("innerHeight", 1000);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(1000);
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "selection-ai-box" ? height : 0;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("kb-ai-overlay-host")) return new DOMRect(0, 990, 300, 200);
      return new DOMRect(0, 0, 300, 20);
    });
    const { ai } = await mount({ overlay: true });
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    await finish(ai.calls[0]!, "SUMMARY");
    await waitFor(() => expect(screen.getByTestId("selection-ai-box").parentElement!.style.transform).toContain(top));
  });

  it("a finished result with nothing to say has no frame around its buttons; one with a message keeps the frame", async () => {
    const { ai } = await mount({ overlay: true });
    const region = await openViaToolbar();
    const framed = () => ["border", "bg-popover", "shadow-md"].map((name) => region.classList.contains(name));
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    expect(framed()).toEqual([true, true, true]);
    await finish(ai.calls[0]!, "SUMMARY");
    await waitFor(() => expect(framed()).toEqual([false, false, false]));
    expect(within(region).getByRole("button", { name: "Apply" }).parentElement!.parentElement).not.toHaveClass("border-t");

    fireEvent.click(within(region).getByRole("button", { name: "Regenerate" }));
    expect(framed()).toEqual([true, true, true]);
    await finish(ai.calls[1]!, "alpha beta gamma");
    expect(await within(region).findByText("No changes — the result is the same as the original text.")).toBeInTheDocument();
    expect(framed()).toEqual([true, true, true]);

    fireEvent.click(within(region).getByRole("button", { name: "Regenerate" }));
    await finish(ai.calls[2]!, "SUMMARY");
    await waitFor(() => expect(framed()).toEqual([false, false, false]));
    act(() => {
      editor.updateBlock("p1", { content: "changed by a collaborator" });
    });
    expect(await within(region).findByText("The original text has changed since this was opened.")).toBeInTheDocument();
    expect(framed()).toEqual([true, true, true]);
  });

  it("keeps the frame when the preview has no place in the note and sits in the box", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    await finish(ai.calls[0]!, "SUMMARY");
    expect(await within(region).findByTestId("selection-ai-preview")).toBeInTheDocument();
    expect(region).toHaveClass("border", "bg-popover", "shadow-md");
  });

  it("editable false (viewer): the box is not rendered", async () => {
    const { host } = await mount();
    await openViaToolbar();
    host.rerenderHost({ editable: false });
    await waitFor(() => expect(box()).not.toBeInTheDocument());
  });

  it("preview state through the real box: applying closes the box and focus returns to the editor (focus was inside the box before the action)", async () => {
    const { ai } = await mount();
    const region = await openViaToolbar();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    await finish(ai.calls[0]!, "SUMMARY TEXT");
    const apply = await within(screen.getByTestId("selection-ai-box")).findByRole("button", { name: "Apply" });
    await waitFor(() => expect(apply).toBeEnabled());
    fireEvent.click(apply);
    expect(session.state.phase).toBe("idle");
    await waitFor(() => expect(box()).not.toBeInTheDocument());
    expect(editorHasFocus()).toBe(true);
  });
});

describe("SelectionAiBox saved actions row (#697)", () => {
  const WEEKLY: PersonalAiActionDto = { id: "00000000-0000-4000-8000-000000000001", name: "Weekly report", instruction: "  rewrite as a weekly report  " };
  const TIDY: PersonalAiActionDto = { id: "00000000-0000-4000-8000-000000000002", name: "Tidy up", instruction: "fix the typos" };
  const LONG_NAME = "Translate into formal Japanese keeping every technical term in English";
  const myActions = () => within(screen.getByTestId("selection-ai-box")).queryByRole("group", { name: "My actions" });
  const settle = async () => {
    await nextMacrotask();
    await nextMacrotask();
  };

  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("the My actions row is hidden and not fetched without Instruct", async () => {
    const { ai } = await mount({ actions: [REWRITE, SUMMARIZE], personalActions: [WEEKLY] });
    await openViaToolbar();
    await settle();
    expect(myActions()).toBeNull();
    expect(ai.personalListRequests).toHaveLength(0);
  });

  it("the row is not fetched in a read-only note", async () => {
    const { ai } = await mount({ editable: false, personalActions: [WEEKLY] });
    await settle();
    expect(ai.personalListRequests).toHaveLength(0);
  });

  it("the row is not fetched when nobody is signed in", async () => {
    const { ai } = await mount({ sessionUserId: null, personalActions: [WEEKLY] });
    await openViaToolbar();
    await settle();
    expect(myActions()).toBeNull();
    expect(ai.personalListRequests).toHaveLength(0);
  });

  it("the row shows after the site actions when Instruct is available", async () => {
    const { ai } = await mount({ personalActions: [WEEKLY, TIDY] });
    const region = await openViaToolbar();
    const group = await within(region).findByRole("group", { name: "My actions" });
    expect(ai.personalListRequests).toHaveLength(1);
    const names = within(group).getAllByRole("button").map((b) => b.textContent);
    expect(names).toEqual(["Weekly report", "Tidy up"]);
    const closeButton = within(region).getByRole("button", { name: "Close" });
    expect(closeButton.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(region).getByRole("button", { name: "Rewrite" }).compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("the row is hidden when the saved list is empty or fails to load", async () => {
    await mount({ personalActions: [] });
    await openViaToolbar();
    await settle();
    expect(myActions()).toBeNull();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    await mount({ personalActions: "error" });
    await openViaToolbar();
    await settle();
    expect(myActions()).toBeNull();
  });

  it("a failed refetch hides a row that was showing instead of keeping the cached list", async () => {
    const { host } = await mount({ personalActions: [WEEKLY] });
    const region = await openViaToolbar();
    await within(region).findByRole("group", { name: "My actions" });
    stubAiFetch({ actions: [REWRITE, SUMMARIZE, INSTRUCT], personalActions: "error" });
    await act(async () => {
      await host.queryClient.invalidateQueries({ queryKey: ["personal-ai-actions"] });
    });
    await waitFor(() => expect(myActions()).toBeNull());
  });

  it("a different account does not see the previous account's cached list", async () => {
    const { host } = await mount({ personalActions: [WEEKLY], sessionUserId: "alice" });
    await openViaToolbar();
    await waitFor(() => expect(myActions()).not.toBeNull());
    expect(host.queryClient.getQueryData(["personal-ai-actions", "alice"])).toEqual([WEEKLY]);
    expect(host.queryClient.getQueryData(["personal-ai-actions", "bob"])).toBeUndefined();
    expect(host.queryClient.getQueryData(["personal-ai-actions"])).toBeUndefined();
  });

  it("opening the box does not wait for the saved list", async () => {
    editor = createTestEditor(DOC);
    stubAiFetch({ actions: [REWRITE, SUMMARIZE, INSTRUCT] });
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/ai/personal-actions" ? new Promise<Response>(() => {}) : base(input, init),
    );
    renderAiHost({ editor, children: (<><SelectionAiController /><Probe /></>) });
    await waitFor(() => expect(session.actions).toHaveLength(3));
    const region = await openViaToolbar();
    expect(within(region).getByRole("textbox")).toBeInTheDocument();
    expect(document.activeElement).toBe(within(region).getByRole("textbox"));
    expect(myActions()).toBeNull();
  });

  it("a chip's accessible name and title are the full name, even for a long one", async () => {
    await mount({ personalActions: [{ ...WEEKLY, name: LONG_NAME }] });
    const region = await openViaToolbar();
    const chip = await within(region).findByRole("button", { name: LONG_NAME });
    expect(chip).toHaveAttribute("title", LONG_NAME);
    expect(chip).toHaveTextContent(LONG_NAME);
    expect(chip.className).toContain("max-w-[12rem]");
    expect(chip.querySelector("span.truncate")?.textContent).toBe(LONG_NAME);
  });

  it("a list cached by the settings page is not offered without Instruct", async () => {
    const { host } = await mount({ actions: [REWRITE, SUMMARIZE] });
    act(() => {
      host.queryClient.setQueryData(["personal-ai-actions", "alice"], [WEEKLY]);
    });
    await openViaToolbar();
    await settle();
    expect(myActions()).toBeNull();
    expect(session.personalActions).toEqual([]);
  });

  it("a hostile name renders as text", async () => {
    const name = "<img src=x onerror=alert(1)>";
    await mount({ personalActions: [{ ...WEEKLY, name }] });
    const region = await openViaToolbar();
    const chip = await within(region).findByRole("button", { name });
    expect(chip.textContent).toBe(name);
    expect(region.querySelector("img")).toBeNull();
  });

  it("pressing a chip sends exactly action_id, note_id, text and instruction", async () => {
    const { ai } = await mount({ personalActions: [WEEKLY] });
    const region = await openViaToolbar("p1", 0, 16);
    fireEvent.click(await within(region).findByRole("button", { name: "Weekly report" }));
    expect(ai.calls).toHaveLength(1);
    const body = ai.calls[0]!.body;
    expect(Object.keys(body).sort()).toEqual(["action_id", "instruction", "note_id", "text"]);
    expect(body.action_id).toBe(INSTRUCT_ACTION_ID);
    expect(body.instruction).toBe("rewrite as a weekly report");
    expect(JSON.stringify(body)).not.toContain("Weekly report");
  });

  it("a partial highlight also sends focus, as for a typed instruction", async () => {
    const { ai } = await mount({ personalActions: [WEEKLY] });
    const region = await openViaToolbar("p1", 6, 10);
    fireEvent.click(await within(region).findByRole("button", { name: "Weekly report" }));
    expect(ai.calls[0]!.body.focus).toBe("beta");
    expect(Object.keys(ai.calls[0]!.body).sort()).toEqual(["action_id", "focus", "instruction", "note_id", "text"]);
  });

  it("an instruction longer than the limit is cut like a typed one", async () => {
    const { ai } = await mount({ personalActions: [{ ...WEEKLY, instruction: "x".repeat(600) }] });
    const region = await openViaToolbar();
    fireEvent.click(await within(region).findByRole("button", { name: "Weekly report" }));
    expect(ai.calls[0]!.body.instruction).toBe("x".repeat(500));
  });

  it("the streaming header shows the saved name, and a typed instruction still shows the generic label", async () => {
    const { ai } = await mount({ personalActions: [WEEKLY] });
    let region = await openViaToolbar();
    fireEvent.click(await within(region).findByRole("button", { name: "Weekly report" }));
    expect(within(region).getByText("Weekly report")).toBeInTheDocument();
    expect(within(region).queryByText("Your instruction")).not.toBeInTheDocument();
    fireEvent.click(within(region).getByRole("button", { name: "Stop" }));
    expect(ai.calls[0]!.signal.aborted).toBe(true);
    region = await openViaToolbar();
    fireEvent.change(within(region).getByRole("textbox"), { target: { value: "typed" } });
    fireEvent.keyDown(within(region).getByRole("textbox"), { key: "Enter" });
    expect(within(region).getByText("Your instruction")).toBeInTheDocument();
  });

  it("a chip behaves like submitting: focus moves to Cancel, Cancel aborts, and the result is a preview", async () => {
    const { ai } = await mount({ personalActions: [WEEKLY] });
    const region = await openViaToolbar();
    const chip = await within(region).findByRole("button", { name: "Weekly report" });
    expect(chip).toHaveAttribute("type", "button");
    expect(chip).not.toHaveAttribute("tabindex", "-1");
    act(() => chip.focus());
    fireEvent.click(chip);
    expect(document.activeElement).toBe(await within(region).findByRole("button", { name: "Stop" }));
    await finish(ai.calls[0]!, "REWRITTEN");
    expect(session.state.phase).toBe("done");
    expect(await within(screen.getByTestId("selection-ai-box")).findByRole("button", { name: "Apply" })).toBeInTheDocument();
  });

  it("Esc on a chip closes the box like Esc anywhere else in it", async () => {
    await mount({ personalActions: [WEEKLY] });
    const region = await openViaToolbar();
    const chip = await within(region).findByRole("button", { name: "Weekly report" });
    act(() => chip.focus());
    expect(fireEvent.keyDown(chip, { key: "Escape" })).toBe(false);
    expect(session.state.phase).toBe("idle");
  });

  it("the row is not shown while the original text has changed", async () => {
    await mount({ personalActions: [WEEKLY] });
    const region = await openViaToolbar("p2", 0, 6);
    await within(region).findByRole("group", { name: "My actions" });
    act(() => {
      editor.removeBlocks(["p2"]);
    });
    await within(region).findByText("The original text has changed since this was opened.");
    expect(myActions()).toBeNull();
  });
});

describe("SelectionAiBox height cap (#579)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // floating-ui measures the room below the anchor against the viewport; give it one, and a note half the window high.
  function stubViewport() {
    vi.stubGlobal("innerHeight", 1000);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(1000);
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.hasAttribute("data-split-side")) return new DOMRect(0, 500, 1200, 500);
      return new DOMRect(10, 900, 100, 20);
    });
  }

  const cap = async () => {
    const floating = (await screen.findByTestId("selection-ai-box")).parentElement!;
    await waitFor(() => expect(floating.style.getPropertyValue("--kb-ai-box-max-h")).not.toBe(""));
    return floating.style.getPropertyValue("--kb-ai-box-max-h");
  };

  it("with the compare view closed, 40 % of the window", async () => {
    stubViewport();
    await mount({ around: (view) => <div data-split-side="first">{view}</div> });
    await openViaToolbar();
    expect(await cap()).toBe("400px");
  });

  it("with two notes on screen, 40 % of the note's own view", async () => {
    stubViewport();
    await mount({
      around: (view) => (
        <SplitViewContext.Provider value={{ secondShown: true, activeSide: "second" }}>
          <div data-split-side="second">{view}</div>
        </SplitViewContext.Provider>
      ),
    });
    await openViaToolbar();
    expect(await cap()).toBe("200px");
  });
});

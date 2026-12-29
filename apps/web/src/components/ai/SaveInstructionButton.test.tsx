import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { BlockNoteEditor } from "@blocknote/core";
import { INSTRUCT_ACTION_ID, REWRITE_ACTION_ID, SUMMARIZE_ACTION_ID, type AiActionDto, type PersonalAiActionDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { createAiOverlayExtension, AI_OVERLAY_HOST_CLASS } from "@/collab/ai-overlay";
import { noteSchema } from "@/collab/schema";
import { createTestEditor, renderAiHost, selectInBlock, stubAiFetch, type AiCall, type AnyEditor } from "@/test/ai-host";
import { useAiSession, type AiSessionValue } from "./AiSession";
import { SelectionAiController } from "./SelectionAiController";

const REWRITE: AiActionDto = { id: REWRITE_ACTION_ID, name: "Rewrite", applyMode: "direct", kind: "quick" };
const SUMMARIZE: AiActionDto = { id: SUMMARIZE_ACTION_ID, name: "Summarize", applyMode: "preview", kind: "quick" };
const INSTRUCT: AiActionDto = { id: INSTRUCT_ACTION_ID, name: "Instruct", applyMode: "preview", kind: "instruct" };
const WEEKLY: PersonalAiActionDto = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  name: "Weekly report",
  instruction: "rewrite as a weekly report",
  position: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as PersonalAiActionDto;

const DOC = [
  { id: "p1", type: "paragraph", content: "alpha beta gamma" },
  { id: "p2", type: "paragraph", content: "second paragraph" },
];

let session!: AiSessionValue;
function Probe() {
  session = useAiSession();
  return null;
}
let editor: AnyEditor;

interface Created {
  body: Record<string, unknown>;
}

/** Layers the personal-actions endpoints over `stubAiFetch`: the list is mutable, so a created action shows up on the next refetch. */
function stubPersonal(initial: PersonalAiActionDto[], onCreate?: (body: Record<string, unknown>) => Response | undefined) {
  const list = [...initial];
  const created: Created[] = [];
  const base = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === "/api/ai/personal-actions" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      created.push({ body });
      const forced = onCreate?.(body);
      if (forced) return Promise.resolve(forced);
      const dto = { ...WEEKLY, id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(list.length).padStart(12, "0")}`, name: String(body.name), instruction: String(body.instruction) };
      list.push(dto);
      return Promise.resolve(new Response(JSON.stringify(dto), { status: 201, headers: { "Content-Type": "application/json" } }));
    }
    if (url === "/api/ai/personal-actions" && method === "GET") {
      return Promise.resolve(new Response(JSON.stringify({ actions: list }), { status: 200, headers: { "Content-Type": "application/json" } }));
    }
    return base(input, init);
  });
  return { created };
}

function failure(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: { code, message: "English server text" } }), { status, headers: { "Content-Type": "application/json" } });
}

async function mount(opts: { actions?: AiActionDto[]; personal?: PersonalAiActionDto[]; onCreate?: (body: Record<string, unknown>) => Response | undefined; withOverlay?: boolean } = {}) {
  editor = opts.withOverlay
    ? (BlockNoteEditor.create({ schema: noteSchema, initialContent: DOC as never, _tiptapOptions: { extensions: [createAiOverlayExtension()] } } as never) as AnyEditor)
    : createTestEditor(DOC);
  const actions = opts.actions ?? [REWRITE, SUMMARIZE, INSTRUCT];
  const ai = stubAiFetch({ actions });
  const personal = stubPersonal(opts.personal ?? [], opts.onCreate);
  const host = renderAiHost({
    editor,
    children: (
      <>
        <SelectionAiController />
        <Probe />
      </>
    ),
  });
  await waitFor(() => expect(session.actions).toHaveLength(actions.length));
  return { ai, host, personal };
}

async function openBox(): Promise<HTMLElement> {
  selectInBlock(editor, "p1", 0, 5);
  fireEvent.click(await screen.findByRole("button", { name: "AI" }));
  return screen.findByTestId("selection-ai-box");
}

async function finish(call: AiCall, text: string): Promise<void> {
  await act(async () => {
    call.delta(text);
    call.done();
  });
  await waitFor(() => expect(session.state.phase).not.toBe("streaming"));
}

async function typedRun(ai: { calls: AiCall[] }, typed = "rewrite as a list", result = "RESULT"): Promise<HTMLElement> {
  const region = await openBox();
  const input = within(region).getByRole("textbox");
  fireEvent.change(input, { target: { value: typed } });
  fireEvent.keyDown(input, { key: "Enter" });
  await finish(ai.calls.at(-1)!, result);
  await waitFor(() => expect(session.state.phase).toBe("done"));
  return screen.getByTestId("selection-ai-box");
}

const saveButton = () => screen.queryByRole("button", { name: /^(Save as my action|Saved to my actions)$/ });

async function openSaveDialog(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: "Save as my action" }));
  return screen.findByRole("dialog");
}

describe("SaveInstructionButton", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("the save button shows after a typed instruction's result", async () => {
    const { ai } = await mount();
    const region = await typedRun(ai);
    expect(within(region).getByRole("button", { name: "Save as my action" })).toBeInTheDocument();
    const save = within(region).getByRole("button", { name: "Save as my action" });
    expect(save).toHaveAttribute("aria-label", "Save as my action");
    expect(save).toHaveAttribute("title", "Save as my action");
    const names = within(region).getAllByRole("button").map((b) => b.getAttribute("aria-label"));
    expect(names.slice(-4)).toEqual(["Apply", "Cancel", "Regenerate", "Save as my action"]);
  });

  it("it is not offered while the result is still streaming", async () => {
    const { ai } = await mount();
    const region = await openBox();
    const input = within(region).getByRole("textbox");
    fireEvent.change(input, { target: { value: "rewrite as a list" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      ai.calls[0]!.delta("partial");
    });
    expect(session.state.phase).toBe("streaming");
    expect(saveButton()).toBeNull();
  });

  it("it is not shown after a quick action", async () => {
    const { ai } = await mount();
    const region = await openBox();
    fireEvent.click(within(region).getByRole("button", { name: "Summarize" }));
    await finish(ai.calls[0]!, "SUMMARY");
    await screen.findByRole("button", { name: "Apply" });
    expect(saveButton()).toBeNull();
  });

  it("it is not shown after a saved action's run", async () => {
    const { ai } = await mount({ personal: [WEEKLY] });
    const region = await openBox();
    fireEvent.click(await within(region).findByRole("button", { name: "Weekly report" }));
    await finish(ai.calls[0]!, "REPORT");
    await screen.findByRole("button", { name: "Apply" });
    expect(saveButton()).toBeNull();
  });

  it("it is not shown in the error phase", async () => {
    const { ai } = await mount();
    const region = await openBox();
    const input = within(region).getByRole("textbox");
    fireEvent.change(input, { target: { value: "rewrite as a list" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      ai.calls[0]!.fail("ai_provider_error");
    });
    await waitFor(() => expect(session.state.phase).toBe("error"));
    expect(saveButton()).toBeNull();
  });

  it("it is not offered in a read-only note or without Instruct, where no typed run can happen", async () => {
    await mount({ actions: [REWRITE, SUMMARIZE] });
    const region = await openBox();
    expect(within(region).queryByRole("textbox")).not.toBeInTheDocument();
    expect(saveButton()).toBeNull();
  });

  it("it shows when the result has no changes and when the anchor is lost", async () => {
    const { ai } = await mount();
    await typedRun(ai, "rewrite as a list", "alpha beta gamma");
    expect(await screen.findByRole("button", { name: "Apply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save as my action" })).toBeInTheDocument();
    act(() => session.close());
    await typedRun(ai, "rewrite as a list", "changed");
    act(() => {
      editor.removeBlocks(["p1"]);
    });
    await screen.findByText("The original text has changed since this was opened.");
    expect(screen.getByRole("button", { name: "Save as my action" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
  });

  it("the create body is exactly the name and the instruction that was sent", async () => {
    const { ai, personal } = await mount();
    await typedRun(ai, "  rewrite as a list  ");
    const dialog = await openSaveDialog();
    expect(within(dialog).getByText("rewrite as a list")).toBeInTheDocument();
    expect(within(dialog).queryByRole("textbox", { name: "Instruction" })).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "  List it  " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(personal.created).toHaveLength(1));
    const body = personal.created[0]!.body;
    expect(Object.keys(body).sort()).toEqual(["instruction", "name"]);
    expect(body.instruction).toBe("rewrite as a list");
    expect(body.instruction).toBe(ai.calls[0]!.body.instruction);
    expect(body.name).toBe("List it");
  });

  it("the saved text is the instruction of this run, not the selection or the result", async () => {
    const { ai, personal } = await mount();
    await typedRun(ai, "x".repeat(600), "THE RESULT TEXT");
    const dialog = await openSaveDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "Long" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(personal.created).toHaveLength(1));
    expect(personal.created[0]!.body.instruction).toBe("x".repeat(500));
    expect(JSON.stringify(personal.created[0]!.body)).not.toContain("alpha");
    expect(JSON.stringify(personal.created[0]!.body)).not.toContain("THE RESULT");
  });

  it("Save is disabled while the name is blank", async () => {
    const { ai } = await mount();
    await typedRun(ai);
    const dialog = await openSaveDialog();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "   " } });
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("the name is NFC-normalised before it is cut to 40", async () => {
    const { ai, personal } = await mount();
    await typedRun(ai);
    const dialog = await openSaveDialog();
    const name = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "\u0958".repeat(40) } });
    expect(Array.from(name.value)).toHaveLength(40);
    expect(name.value).toBe("\u0915\u093C".repeat(20));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(personal.created).toHaveLength(1));
    expect(Array.from(String(personal.created[0]!.body.name))).toHaveLength(40);
  });

  it.each([
    ["a 400", 400, "invalid_body", "settings.aiActions.errors.invalidChars"],
    ["the 20-action limit", 409, "ai_action_limit", "errors.ai_action_limit"],
    ["a name that is taken", 409, "ai_action_name_taken", "errors.ai_action_name_taken"],
    ["a rate limit", 429, "too_many_requests", "errors.too_many_requests"],
    ["a busy server", 409, "server_busy", "errors.server_busy"],
    ["anything else", 500, "internal", "errors.fallback"],
  ])("each error shows in the dialog and the dialog stays open: %s", async (_label, status, code, key) => {
    const { ai } = await mount({ onCreate: () => failure(status, code) });
    await typedRun(ai);
    const dialog = await openSaveDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "List it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t(key));
    expect(alert.textContent).not.toContain("English server text");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save as my action", hidden: true })).toBeInTheDocument();
  });

  it("after saving the dialog closes, focus is on the button, the row shows the action, and the preview is untouched", async () => {
    const { ai } = await mount();
    await typedRun(ai, "rewrite as a list");
    const dialog = await openSaveDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "List it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const button = screen.getByRole("button", { name: "Saved to my actions" });
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(session.state.phase).toBe("done");
    expect(ai.calls).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
    expect(JSON.stringify(editor.document)).toContain("alpha beta gamma");
    act(() => session.close());
    const region = await openBox();
    expect(await within(region).findByRole("button", { name: "List it" })).toBeInTheDocument();
  });

  it("after saving the button is in its saved state and stays so after Regenerate", async () => {
    const { ai, personal } = await mount();
    await typedRun(ai, "rewrite as a list");
    const dialog = await openSaveDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "List it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const button = await screen.findByRole("button", { name: "Saved to my actions" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute("title", "Saved to my actions");
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(personal.created).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    await finish(ai.calls[1]!, "SECOND");
    expect(await screen.findByRole("button", { name: "Saved to my actions" })).toHaveAttribute("aria-disabled", "true");
    expect(personal.created).toHaveLength(1);
  });

  it("a new run of the same instruction can be saved again", async () => {
    const { ai, personal } = await mount();
    await typedRun(ai, "rewrite as a list");
    let dialog = await openSaveDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "List it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Saved to my actions" });
    act(() => session.close());
    await typedRun(ai, "rewrite as a list");
    dialog = await openSaveDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "List again" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(personal.created).toHaveLength(2));
  });

  it("Esc in the dialog closes only the dialog", async () => {
    const { ai } = await mount();
    await typedRun(ai);
    const dialog = await openSaveDialog();
    fireEvent.keyDown(within(dialog).getByRole("textbox", { name: "Name" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("selection-ai-box")).toBeInTheDocument();
    expect(session.state.phase).toBe("done");
    expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save as my action" })));
  });

  it("Esc with the dialog closed still closes the box", async () => {
    const { ai } = await mount();
    await typedRun(ai);
    fireEvent.keyDown(screen.getByRole("button", { name: "Save as my action" }), { key: "Escape" });
    expect(session.state.phase).toBe("idle");
  });

  it("Esc with focus in the in-note preview still closes the box", async () => {
    const { ai } = await mount({ withOverlay: true });
    const region = await typedRun(ai);
    const preview = await screen.findByTestId("selection-ai-preview");
    expect(preview.closest(`.${AI_OVERLAY_HOST_CLASS}`)).not.toBeNull();
    expect(region.contains(preview)).toBe(false);
    fireEvent.keyDown(preview, { key: "Escape" });
    expect(session.state.phase).toBe("idle");
  });
});

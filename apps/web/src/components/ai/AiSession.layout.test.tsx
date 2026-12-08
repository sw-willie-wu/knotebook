import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useEditorState } from "@blocknote/react";
import { REWRITE_ACTION_ID, SUMMARIZE_ACTION_ID, type AiActionDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { verifyAnchor } from "@/ai/anchor";
import { diffBlocks } from "@/lib/version-diff";
import { replaceBlocksKeepColumns } from "@/collab/columns/keep-columns";
import { dismissAllToasts } from "@/components/ui/toast";
import { createTestEditor, renderAiHost, stubAiFetch, type AiCall, type AnyEditor } from "@/test/ai-host";
import { P, integrity, row, shape, type PartialBlockLike } from "@/test/columns-fixtures";
import { activeAnchorOf, useAiSession, type AiSessionState, type AiSessionValue } from "./AiSession";
import { SelectionAiResult } from "./SelectionAiResult";

// A spy that calls through, so the written array's identity can be checked while the write still happens.
vi.mock("@/collab/columns/keep-columns", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/collab/columns/keep-columns")>();
  return { ...m, replaceBlocksKeepColumns: vi.fn(m.replaceBlocksKeepColumns) };
});
beforeEach(() => {
  vi.mocked(replaceBlocksKeepColumns).mockReset();
});

const REWRITE: AiActionDto = { id: REWRITE_ACTION_ID, name: "Rewrite", applyMode: "direct", kind: "quick" };
const SUMMARIZE: AiActionDto = { id: SUMMARIZE_ACTION_ID, name: "Summarize", applyMode: "direct", kind: "quick" };
const TWO = () => [P("x", "x"), row([[P("a", "a1")], [P("b", "b1"), P("q", "q1")]], "r", [1, 1.5]), P("z", "z")];
const ORIGINAL_SHAPE = "paragraph:x  ROW[COL(paragraph:a) | COL(paragraph:b,paragraph:q)]  paragraph:z";

let session!: AiSessionValue;
let editor: AnyEditor;

function ResultHost() {
  session = useAiSession();
  const anchor = activeAnchorOf(session.state);
  const status = useEditorState({ editor, selector: ({ editor: current }) => (current && anchor ? verifyAnchor(current, anchor) : null) });
  return session.state.phase === "done" ? <SelectionAiResult state={session.state} anchorOk={status === "ok"} run={(action) => action()} /> : null;
}

async function mount(doc: PartialBlockLike[]) {
  editor = createTestEditor(doc);
  const ai = stubAiFetch({ actions: [REWRITE, SUMMARIZE] });
  renderAiHost({ editor, children: <ResultHost /> });
  await waitFor(() => expect(session.actions).toHaveLength(2));
  return ai;
}

async function runToDone(ai: { calls: AiCall[] }, from: string, to: string, actionId: string, reply: (sent: string) => string) {
  act(() => {
    editor.setSelection(from, to);
  });
  act(() => session.open());
  act(() => {
    session.start(actionId);
  });
  const call = ai.calls.at(-1)!;
  await act(async () => {
    call.delta(reply(call.body.text));
    call.done();
  });
  await waitFor(() => expect(session.state.phase).toBe("done"));
}

function done(): Extract<AiSessionState, { phase: "done" }> {
  const s = session.state;
  if (s.phase !== "done") throw new Error(`expected done, got ${s.phase}`);
  return s;
}

const columnWidths = () => (editor.document[1]!.children as unknown as { props: { width: number } }[]).map((c) => c.props.width);

async function applyByButton() {
  const apply = screen.getByRole("button", { name: "Apply" });
  await waitFor(() => expect(apply).toBeEnabled());
  fireEvent.click(apply);
}

describe("AiSession: keeping side-by-side columns and sizes in AI results", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("restored: a direct quick result without the row markup isn't auto-applied; the preview says so; Apply writes the previewed row with the original widths", async () => {
    const ai = await mount(TWO());
    await runToDone(ai, "a1", "b1", REWRITE.id, () => "A\n\nB\n\nQ");
    const s = done();
    expect(s.applied).toBeNull();
    expect(s.layoutNotice).toBe("restored");
    expect(shape(editor)).toBe(ORIGINAL_SHAPE);
    expect(vi.mocked(replaceBlocksKeepColumns)).not.toHaveBeenCalled();
    expect(screen.getByTestId("selection-ai-layout")).toHaveTextContent("Side-by-side columns were restored from the original. Check them before applying.");
    expect(s.preview.after).toEqual(s.prepared.blocks);
    // The rebuilt row keeps its id, so the preview pairs it with the original instead of deleting and re-adding it.
    expect(diffBlocks(s.preview.before, s.preview.after).map((e) => e.key)).toEqual(["r"]);
    await applyByButton();
    expect(session.state.phase).toBe("idle");
    expect(vi.mocked(replaceBlocksKeepColumns).mock.calls[0]?.[2]).toBe(s.prepared.blocks);
    expect(shape(editor)).toBe("paragraph:x  ROW[COL(paragraph:A) | COL(paragraph:B,paragraph:Q)]  paragraph:z");
    expect(columnWidths()).toEqual([1, 1.5]);
    expect(editor.document[1]!.id).toBe("r");
    expect(integrity(editor)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });
  });

  it("restored: Ctrl+Z after Apply brings the original row back", async () => {
    const ai = await mount(TWO());
    await runToDone(ai, "a1", "b1", REWRITE.id, () => "A\n\nB\n\nQ");
    await applyByButton();
    expect(shape(editor)).not.toBe(ORIGINAL_SHAPE);
    act(() => {
      editor.undo();
    });
    expect(shape(editor)).toBe(ORIGINAL_SHAPE);
    expect(columnWidths()).toEqual([1, 1.5]);
    expect(integrity(editor)).toEqual({ dupIds: 0, nullIds: 0, nestedRows: 0, valid: true });
  });

  it("lost: a result that can't be lined up with the row isn't auto-applied; the preview warns; Apply still writes it", async () => {
    const ai = await mount(TWO());
    await runToDone(ai, "a1", "b1", REWRITE.id, () => "A, B and Q");
    const s = done();
    expect(s.applied).toBeNull();
    expect(s.layoutNotice).toBe("lost");
    expect(shape(editor)).toBe(ORIGINAL_SHAPE);
    expect(screen.getByTestId("selection-ai-layout")).toHaveTextContent("This result removes side-by-side columns or image or table sizes from the original.");
    await applyByButton();
    expect(session.state.phase).toBe("idle");
    expect(vi.mocked(replaceBlocksKeepColumns).mock.calls[0]?.[2]).toBe(s.prepared.blocks);
    expect(shape(editor)).toBe("paragraph:x  paragraph:A, B and Q  paragraph:z");
  });

  it("Summarize is never re-wrapped: same blocks one for one still ends in the warning, not a rebuilt row", async () => {
    const ai = await mount(TWO());
    await runToDone(ai, "a1", "b1", SUMMARIZE.id, () => "A\n\nB\n\nQ");
    const s = done();
    expect(s.applied).toBeNull();
    expect(s.layoutNotice).toBe("lost");
    expect(s.prepared.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph", "paragraph"]);
  });

  it("kept: a result that keeps the row markup auto-applies as before, with no layout notice; revert restores the original", async () => {
    const ai = await mount(TWO());
    await runToDone(ai, "a1", "b1", REWRITE.id, (sent) => sent.replace("\n\na\n\n", "\n\nA\n\n"));
    const s = done();
    expect(s.layoutNotice).toBeNull();
    expect(s.applied).not.toBeNull();
    expect(screen.queryByTestId("selection-ai-layout")).toBeNull();
    expect(shape(editor)).toBe("paragraph:x  ROW[COL(paragraph:A) | COL(paragraph:b,paragraph:q)]  paragraph:z");
    act(() => session.revert());
    expect(shape(editor)).toBe(ORIGINAL_SHAPE);
  });

  it("widths only: a table result without colwidth gets the original widths and auto-applies with no notice; revert restores the original", async () => {
    const table = {
      id: "t",
      type: "table",
      content: { type: "tableContent", columnWidths: [120, 200], rows: [{ cells: ["a", "b"] }, { cells: ["c", "d"] }] },
    } as PartialBlockLike;
    const ai = await mount([P("x", "x"), table, P("z", "z")]);
    const original = JSON.stringify(editor.document);
    await runToDone(ai, "x", "t", REWRITE.id, () => "X\n\n| A | B |\n| - | - |\n| C | D |");
    const s = done();
    expect(s.layoutNotice).toBeNull();
    expect(s.applied).not.toBeNull();
    expect(screen.queryByTestId("selection-ai-layout")).toBeNull();
    const written = editor.document[1]!;
    expect((written.content as { columnWidths: unknown[] }).columnWidths).toEqual([120, 200]);
    expect(JSON.stringify(written)).toContain('"text":"A"');
    act(() => session.revert());
    expect(JSON.stringify(editor.document)).toBe(original);
  });

  it("a fractional stored column width: the text-only table still auto-applies under a direct action, with the widths rounded", async () => {
    const table = {
      id: "t",
      type: "table",
      content: { type: "tableContent", columnWidths: [120.5, 200], rows: [{ cells: ["a", "b"] }] },
    } as PartialBlockLike;
    const ai = await mount([P("x", "x"), table, P("z", "z")]);
    await runToDone(ai, "x", "t", REWRITE.id, () => "X\n\n| A | B |\n| - | - |");
    expect(done().applied).not.toBeNull();
    expect((editor.document[1]!.content as { columnWidths: unknown[] }).columnWidths).toEqual([121, 200]);
  });

  it("a fractional stored image width is restored rounded and Apply writes it", async () => {
    const image = { id: "i", type: "image", props: { url: "/api/uploads/xi", name: "i", previewWidth: 312.5 } } as PartialBlockLike;
    const ai = await mount([P("x", "x"), image, P("z", "z")]);
    await runToDone(ai, "x", "z", REWRITE.id, () => "X\n\n![i](/api/uploads/xi)\n\nZ");
    expect(done().applied).toBeNull(); // an image in the anchor always waits for Apply
    expect(done().layoutNotice).toBeNull();
    await applyByButton();
    expect(session.state.phase).toBe("idle");
    expect(vi.mocked(replaceBlocksKeepColumns)).toHaveBeenCalledTimes(1);
    expect(editor.document[1]!.props).toMatchObject({ previewWidth: 313 });
  });
});

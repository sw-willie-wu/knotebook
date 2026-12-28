import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import type { ChatMessageStatus, ChatToolDisplay } from "@knotebook/shared";
import "@/i18n/chat-strings";
import { answerStep, RunSteps } from "./RunSteps";
import type { ChatRunStep } from "./store";

const NOTE = "22222222-2222-4222-8222-222222222222";
const SEARCH: ChatToolDisplay = { kind: "search", query: "plan", count: 2 };
const OUTLINE: ChatToolDisplay = { kind: "outline", noteId: NOTE, title: "Roadmap" };
const EMPTY_LIST: ChatToolDisplay = { kind: "conversation_references", notes: 0, files: 0, links: 0, inaccessible: 0, more: false };

function show(steps: ChatRunStep[], status: ChatMessageStatus | null = null) {
  return render(
    <MemoryRouter>
      <RunSteps steps={steps} status={status} />
    </MemoryRouter>,
  );
}

describe("RunSteps", () => {
  it("is a polite log with one row per step sentence", () => {
    show([
      { step: 0, text: "", tools: [SEARCH] },
      { step: 1, text: "", tools: [OUTLINE, { kind: "failed", reason: "not_found" }] },
    ]);
    const log = screen.getByRole("log");
    expect(log).toHaveAttribute("aria-live", "polite");
    expect(within(log).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Searched “plan” — 2 notes",
      "Read the outline of ‹Roadmap›",
      "A note or file that doesn't exist or that you can't read, or a file of a type the site doesn't read text from",
    ]);
  });

  describe("pages of a note list", () => {
    const list = (count: number): ChatToolDisplay => ({ kind: "list", count });
    const rowsOf = () => within(screen.getByRole("log")).getAllByRole("listitem");
    const texts = () => rowsOf().map((li) => li.textContent);

    it("in a row, also across steps, are one row with the sum, updated in place and not read out again", () => {
      const ui = (steps: ChatRunStep[]) => (
        <MemoryRouter>
          <RunSteps steps={steps} status={null} />
        </MemoryRouter>
      );
      const view = render(ui([{ step: 1, text: "", tools: [list(5)] }]));
      const row = rowsOf()[0]!;
      expect(row).toHaveTextContent("Listed notes — 5");
      expect(row).not.toHaveAttribute("aria-live");
      view.rerender(
        ui([
          { step: 1, text: "", tools: [list(5), list(5)] },
          { step: 2, text: " ", tools: [list(1)] },
        ]),
      );
      expect(texts()).toEqual(["Listed notes — 11"]);
      expect(rowsOf()[0]).toBe(row);
      expect(row).toHaveAttribute("aria-live", "off");
    });

    it("stay apart when another row or the model's text comes between them", () => {
      show([
        { step: 1, text: "", tools: [list(5), SEARCH, list(4)] },
        { step: 2, text: "Now the rest.", tools: [list(3)] },
        { step: 3, text: "", tools: [list(2), { kind: "failed", reason: "not_found" }, list(1)] },
      ]);
      expect(texts()).toEqual([
        "Listed notes — 5",
        "Searched “plan” — 2 notes",
        "Listed notes — 7",
        "Now the rest.",
        "Listed notes — 2",
        "A note or file that doesn't exist or that you can't read, or a file of a type the site doesn't read text from",
        "Listed notes — 1",
      ]);
    });

    it("no other kind is merged", () => {
      show([{ step: 1, text: "", tools: [SEARCH, SEARCH, OUTLINE, OUTLINE] }]);
      expect(rowsOf()).toHaveLength(4);
    });
  });

  it("a file read from the conversation's references has its own row", () => {
    show([{ step: 0, text: "", tools: [{ kind: "reference_file", noteId: null, title: null, fileName: "a.pdf", readable: true }] }]);
    expect(within(screen.getByRole("log")).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Read the file “a.pdf” in this conversation's references",
    ]);
  });

  it("a display with no sentence gives no row", () => {
    show([{ step: 0, text: "", tools: [EMPTY_LIST, SEARCH] }]);
    expect(within(screen.getByRole("log")).getAllByRole("listitem")).toHaveLength(1);
  });

  it("a step's own text sits grey under its rows and is kept out of what the log reads out", () => {
    show([{ step: 1, text: "Let me look that up.", tools: [SEARCH] }]);
    const words = screen.getByText("Let me look that up.");
    expect(words).toHaveClass("text-muted-foreground");
    expect(words.closest("[aria-live]")).toHaveAttribute("aria-live", "off");
    expect(screen.getByRole("log").textContent).toBe("Searched “plan” — 2 notesLet me look that up.");
  });

  it("has no status word until the question is over", () => {
    show([{ step: 0, text: "", tools: [SEARCH] }]);
    expect(screen.getByRole("log").textContent).toBe("Searched “plan” — 2 notes");
  });

  it.each([
    ["complete", "Answer complete"],
    ["stopped", "Stopped"],
    ["error", "Error"],
  ] as const)("once over (%s) the log ends with the status word", (status, word) => {
    show([{ step: 0, text: "", tools: [SEARCH] }], status);
    const log = screen.getByRole("log");
    expect(log.lastElementChild).toHaveTextContent(word);
  });

  it("the answer is the last step only when it called no tool", () => {
    const last: ChatRunStep = { step: 2, text: "Answer", tools: [] };
    expect(answerStep([{ step: 1, text: "", tools: [SEARCH] }, last])).toBe(last);
    expect(answerStep([last, { step: 3, text: "", tools: [SEARCH] }])).toBeNull();
    expect(answerStep([])).toBeNull();
  });
});

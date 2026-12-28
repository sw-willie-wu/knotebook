import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageStatus, ChatToolDisplay } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { answerStep, RunSteps, StoredRecord } from "./RunSteps";
import type { ChatRunStep } from "./store";

const NOTE = "22222222-2222-4222-8222-222222222222";
const SEARCH: ChatToolDisplay = { kind: "search", query: "plan", count: 2 };
const SEARCH_ROW = "Searched “plan” — 2 notes";
const OUTLINE: ChatToolDisplay = { kind: "outline", noteId: NOTE, title: "Roadmap" };
const EMPTY_LIST: ChatToolDisplay = { kind: "conversation_references", notes: 0, files: 0, links: 0, inaccessible: 0, more: false };
const list = (count: number): ChatToolDisplay => ({ kind: "list", count });

interface Shown {
  steps: ChatRunStep[];
  status?: ChatMessageStatus | null;
  answering?: boolean;
  onToggle?: () => void;
}
const ui = ({ steps, status = null, answering = false, onToggle }: Shown) => (
  <MemoryRouter>
    <RunSteps steps={steps} status={status} answering={answering} onToggle={onToggle} />
  </MemoryRouter>
);

const log = () => screen.getByRole("log");
const said = () => within(log()).queryAllByRole("listitem").map((li) => li.textContent);
const record = () => screen.queryByRole("button", { name: /^Looked things up/ });
/** The rows of the record, outside the lines only read out. */
const rows = () => screen.queryAllByRole("listitem").filter((li) => li.closest('[role="log"]') === null);
const texts = () => rows().map((li) => li.textContent);
const open = () => fireEvent.click(record()!);

afterEach(async () => {
  await i18n.changeLanguage("en");
});

describe("RunSteps: what is read out", () => {
  it("while the question runs, one line per read in a polite log that isn't drawn; the model's own text isn't in it", () => {
    render(
      ui({
        steps: [
          { step: 0, text: "Let me look.", tools: [SEARCH] },
          { step: 1, text: "", tools: [OUTLINE, { kind: "failed", reason: "not_found" }] },
        ],
      }),
    );
    expect(log()).toHaveAttribute("aria-live", "polite");
    expect(log()).toHaveClass("sr-only");
    expect(said()).toEqual([
      SEARCH_ROW,
      "Read the outline of ‹Roadmap›",
      "A note or file that doesn't exist or that you can't read, or a file of a type the site doesn't read text from",
    ]);
    expect(record()!.closest("[aria-live]")).toBeNull();
  });

  it("the first page of a note list is read out, its growing total isn't", () => {
    const view = render(ui({ steps: [{ step: 1, text: "", tools: [list(5)] }] }));
    const row = within(log()).getByRole("listitem");
    expect(row).toHaveTextContent("Listed notes — 5");
    expect(row).not.toHaveAttribute("aria-live");
    view.rerender(ui({ steps: [{ step: 1, text: "", tools: [list(5), list(6)] }] }));
    expect(within(log()).getByRole("listitem")).toBe(row);
    expect(row).toHaveTextContent("Listed notes — 11");
    expect(row).toHaveAttribute("aria-live", "off");
  });

  it.each([
    ["complete", "Answer complete"],
    ["stopped", "Stopped"],
    ["error", "Error"],
  ] as const)("once over (%s) only the status word is left", (status, word) => {
    const steps = [{ step: 0, text: "", tools: [SEARCH] }];
    const view = render(ui({ steps }));
    expect(log().textContent).toBe(SEARCH_ROW);
    view.rerender(ui({ steps, status }));
    expect(log().textContent).toBe(word);
  });
});

describe("RunSteps: the record", () => {
  it("isn't there while the model only reads, and comes, closed, with the answer's text", () => {
    const steps = [{ step: 0, text: "", tools: [SEARCH, OUTLINE] }];
    const view = render(ui({ steps }));
    expect(record()).toBeNull();
    expect(rows()).toEqual([]);
    view.rerender(ui({ steps, answering: true }));
    expect(record()).toHaveAccessibleName("Looked things up 2 times");
    expect(record()).toHaveAttribute("aria-expanded", "false");
    expect(rows()).toEqual([]);
    open();
    expect(record()).toHaveAttribute("aria-expanded", "true");
    expect(texts()).toEqual([SEARCH_ROW, "Read the outline of ‹Roadmap›"]);
    expect(document.getElementById(record()!.getAttribute("aria-controls")!)).toContainElement(rows()[0]!);
    open();
    expect(record()).toHaveAttribute("aria-expanded", "false");
    expect(rows()).toEqual([]);
  });

  it.each(["complete", "stopped", "error"] as const)("is there after a question that ended (%s) without an answer", (status) => {
    render(ui({ steps: [{ step: 0, text: "", tools: [SEARCH] }], status }));
    expect(record()).toHaveAccessibleName("Looked things up 1 time");
  });

  it("isn't there without a read", () => {
    render(ui({ steps: [{ step: 0, text: "", tools: [EMPTY_LIST, { kind: "no_references" }] }], status: "complete", answering: true }));
    expect(record()).toBeNull();
  });

  it("stays open and grows when the model reads on", () => {
    const first = { step: 0, text: "", tools: [SEARCH] };
    const view = render(ui({ steps: [first], answering: true }));
    open();
    const button = record();
    view.rerender(ui({ steps: [first, { step: 1, text: "Now the outline.", tools: [OUTLINE] }] }));
    expect(record()).toBe(button);
    expect(button).toHaveAccessibleName("Looked things up 2 times");
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(texts()).toEqual([SEARCH_ROW, "Now the outline.", "Read the outline of ‹Roadmap›"]);
  });

  it("holds the model's text at its place, grey, also when it was written before the first read", () => {
    render(ui({ steps: [{ step: 1, text: "Let me look that up.", tools: [SEARCH] }] }));
    expect(screen.queryByText("Let me look that up.")).toBeNull();
    open();
    expect(texts()).toEqual(["Let me look that up.", SEARCH_ROW]);
    expect(screen.getByText("Let me look that up.")).toHaveClass("text-muted-foreground");
  });

  it("pages of a note list in a row, also across steps, are one row and one look; another row or text between them keeps them apart", () => {
    render(
      ui({
        steps: [
          { step: 1, text: "", tools: [list(5), SEARCH, list(4)] },
          { step: 2, text: " ", tools: [list(3)] },
          { step: 3, text: "Now the rest.", tools: [list(2), { kind: "failed", reason: "too_many_requests" }, list(1)] },
        ],
      }),
    );
    expect(record()).toHaveAccessibleName("Looked things up 6 times");
    open();
    expect(texts()).toEqual(["Listed notes — 5", SEARCH_ROW, "Listed notes — 7", "Now the rest.", "Listed notes — 2", "Too many reads in a short time", "Listed notes — 1"]);
  });

  it("no other kind is merged", () => {
    render(ui({ steps: [{ step: 1, text: "", tools: [SEARCH, SEARCH, OUTLINE, OUTLINE] }], status: "complete" }));
    open();
    expect(rows()).toHaveLength(4);
  });

  it("a display with no sentence is neither a row nor counted", () => {
    render(ui({ steps: [{ step: 0, text: "", tools: [EMPTY_LIST, SEARCH] }], status: "complete" }));
    expect(record()).toHaveAccessibleName("Looked things up 1 time");
    open();
    expect(texts()).toEqual([SEARCH_ROW]);
  });

  it("text without any read stays in view, grey, with no record", () => {
    render(ui({ steps: [{ step: 1, text: "Half a thought", tools: [] }], status: "stopped" }));
    expect(record()).toBeNull();
    const words = screen.getByText("Half a thought");
    expect(words).toHaveClass("text-muted-foreground");
    expect(words.closest("[aria-live]")).toBeNull();
  });

  it("tells after the rows are in place that it was opened or closed", () => {
    const seen: number[] = [];
    const onToggle = vi.fn(() => void seen.push(rows().length));
    render(ui({ steps: [{ step: 0, text: "", tools: [SEARCH] }], status: "complete", onToggle }));
    open();
    open();
    expect(seen).toEqual([1, 0]);
  });

  it("in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    render(ui({ steps: [{ step: 0, text: "", tools: [SEARCH, OUTLINE] }], status: "complete" }));
    expect(screen.getByRole("button")).toHaveAccessibleName("查找了 2 次");
  });
});

describe("StoredRecord", () => {
  const steps: ChatRunStep[] = [
    { step: 0, text: "", tools: [SEARCH] },
    { step: 1, text: "Now the outline.", tools: [OUTLINE] },
  ];

  it("is the same closed line and rows, and nothing is read out", () => {
    const onToggle = vi.fn();
    render(<StoredRecord record={{ steps }} onToggle={onToggle} />, { wrapper: MemoryRouter });
    expect(record()).toHaveAccessibleName("Looked things up 2 times");
    expect(record()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("log")).toBeNull();
    open();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual([SEARCH_ROW, "Now the outline.", "Read the outline of ‹Roadmap›"]);
  });

  it("a cut record counts what it left out and says so at its end", () => {
    render(<StoredRecord record={{ steps, cut: { reads: 5 } }} />, { wrapper: MemoryRouter });
    expect(record()).toHaveAccessibleName("Looked things up 7 times");
    open();
    expect(texts().at(-1)).toBe("This record was too long to keep whole. The rest isn't shown.");
    expect(rows()).toHaveLength(4);
  });

  it("text without any read is in view, grey, with no line", () => {
    render(<StoredRecord record={{ steps: [{ step: 1, text: "Half a thought", tools: [] }] }} />, { wrapper: MemoryRouter });
    expect(record()).toBeNull();
    expect(screen.getByText("Half a thought")).toHaveClass("text-muted-foreground");
  });
});

it("the answer is the last step only when it called no tool", () => {
  const last: ChatRunStep = { step: 2, text: "Answer", tools: [] };
  expect(answerStep([{ step: 1, text: "", tools: [SEARCH] }, last])).toBe(last);
  expect(answerStep([last, { step: 3, text: "", tools: [SEARCH] }])).toBeNull();
  expect(answerStep([])).toBeNull();
});

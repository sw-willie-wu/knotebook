import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageDto, ChatMessageStatus, ChatRecordDto, ChatToolDisplay } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { ANSWER_TEXT } from "./chat-text-size";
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
  sources?: ChatMessageDto["sources"];
  onToggle?: () => void;
}
const ui = ({ steps, status = null, answering = false, sources, onToggle }: Shown) => (
  <MemoryRouter>
    <RunSteps steps={steps} status={status} answering={answering} sources={sources} onToggle={onToggle} />
  </MemoryRouter>
);

const log = () => screen.getByRole("log");
const said = () => within(log()).queryAllByRole("listitem").map((li) => li.textContent);
const records = () => screen.queryAllByRole("button", { name: /^Looked things up/ });
const record = () => screen.queryByRole("button", { name: /^Looked things up/ });
/** What is drawn, top to bottom: the visible words of each folded line, the rows of the opened ones and the text between them. */
const shown = (container: HTMLElement) =>
  [...container.children]
    .filter((el) => el.getAttribute("role") !== "log")
    .flatMap((el) => {
      const button = el.querySelector("button");
      if (button === null) return [el.textContent];
      const words = button.cloneNode(true) as HTMLElement;
      words.querySelectorAll(".sr-only").forEach((hidden) => hidden.remove());
      return [`> ${words.textContent}`, ...[...el.querySelectorAll("li")].map((li) => li.textContent)];
    });
const CUT = "This record was too long to keep whole. The rest isn't shown.";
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

  it("reads in a row, also across steps, are one line; the model's text between them is in view and starts another", () => {
    const { container } = render(
      ui({
        steps: [
          { step: 0, text: "", tools: [SEARCH] },
          { step: 1, text: "", tools: [OUTLINE] },
          { step: 2, text: "Now the plan.", tools: [SEARCH] },
          { step: 3, text: " \n", tools: [SEARCH, OUTLINE] },
        ],
        answering: true,
      }),
    );
    expect(shown(container)).toEqual(["> Looked things up 2 times", "Now the plan.", "> Looked things up 3 times"]);
    fireEvent.click(records()[1]!);
    expect(records().map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
    expect(texts()).toEqual([SEARCH_ROW, SEARCH_ROW, "Read the outline of ‹Roadmap›"]);
    fireEvent.click(records()[0]!);
    fireEvent.click(records()[1]!);
    expect(texts()).toEqual([SEARCH_ROW, "Read the outline of ‹Roadmap›"]);
  });

  it("text written before the first read comes first", () => {
    const { container } = render(ui({ steps: [{ step: 1, text: "Let me look that up.", tools: [SEARCH] }] }));
    expect(shown(container)).toEqual(["Let me look that up.", "> Looked things up 1 time"]);
    expect(record()).toHaveAccessibleName("Looked things up 1 time");
  });

  it("several lines in one answer are told apart by their first read", () => {
    render(ui({ steps: [{ step: 0, text: "", tools: [SEARCH] }, { step: 1, text: "Now the outline.", tools: [OUTLINE] }] }));
    expect(records()[0]).toHaveAccessibleName(`Looked things up 1 time: ${SEARCH_ROW}`);
    expect(records()[1]).toHaveAccessibleName("Looked things up 1 time: Read the outline of ‹Roadmap›");
  });

  it("an opened line stays open while the model writes and reads on, and only the last one grows", () => {
    const first = { step: 0, text: "", tools: [SEARCH] };
    const second = { step: 1, text: "Now the outline.", tools: [OUTLINE] };
    const view = render(ui({ steps: [first], answering: true }));
    open();
    const button = record();
    view.rerender(ui({ steps: [first, second] }));
    expect(records()[0]).toBe(button);
    fireEvent.click(records()[1]!);
    const later = records()[1];
    view.rerender(ui({ steps: [first, second, { step: 2, text: "", tools: [SEARCH] }], answering: true }));
    view.rerender(ui({ steps: [first, second, { step: 2, text: "", tools: [SEARCH] }], status: "complete", answering: true }));
    expect(records()).toEqual([button, later]);
    expect(shown(view.container)).toEqual([
      "> Looked things up 1 time",
      SEARCH_ROW,
      "Now the outline.",
      "> Looked things up 2 times",
      "Read the outline of ‹Roadmap›",
      SEARCH_ROW,
    ]);
  });

  it("an opened line stays open when the stored record leaves out a display that has no sentence", () => {
    const view = render(ui({ steps: [{ step: 0, text: "", tools: [{ kind: "no_references" }, SEARCH] }], answering: true }));
    open();
    const button = record();
    view.rerender(ui({ steps: [{ step: 0, text: "", tools: [SEARCH] }], answering: true, status: "complete" }));
    expect(record()).toBe(button);
    expect(texts()).toEqual([SEARCH_ROW]);
  });

  it("text between reads looks like the answer: the same size and colour, Markdown, and the same links", () => {
    render(ui({ steps: [{ step: 0, text: `**First** /notes/${NOTE} and https://example.com`, tools: [SEARCH] }], sources: [{ noteId: NOTE, title: "Roadmap" }] }));
    const strong = screen.getByText("First", { selector: "strong" });
    const block = strong.closest<HTMLElement>(".leading-relaxed")!;
    expect(block).toHaveClass(...ANSWER_TEXT.split(" "));
    expect(strong.closest(".text-muted-foreground")).toBeNull();
    expect(strong.closest("[aria-live]")).toBeNull();
    expect(within(block).getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["Roadmap", `/notes/${NOTE}`]]);
  });

  it("pages of a note list in a row, also across steps, are one row and one look; another row or text between them keeps them apart", () => {
    const { container } = render(
      ui({
        steps: [
          { step: 1, text: "", tools: [list(5), SEARCH, list(4)] },
          { step: 2, text: " ", tools: [list(3)] },
          { step: 3, text: "Now the rest.", tools: [list(2), { kind: "failed", reason: "too_many_requests" }, list(1)] },
        ],
      }),
    );
    records().forEach((button) => fireEvent.click(button));
    expect(shown(container)).toEqual([
      "> Looked things up 3 times",
      "Listed notes — 5",
      SEARCH_ROW,
      "Listed notes — 7",
      "Now the rest.",
      "> Looked things up 3 times",
      "Listed notes — 2",
      "Too many reads in a short time",
      "Listed notes — 1",
    ]);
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

  it("text without any read stays in view, with no record", () => {
    render(ui({ steps: [{ step: 1, text: "Half a thought", tools: [] }], status: "stopped" }));
    expect(record()).toBeNull();
    const words = screen.getByText("Half a thought");
    expect(words.closest(".text-muted-foreground")).toBeNull();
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

  it("is the same closed lines, text and rows, and nothing is read out", () => {
    const onToggle = vi.fn();
    const { container } = render(<StoredRecord record={{ steps }} onToggle={onToggle} />, { wrapper: MemoryRouter });
    expect(shown(container)).toEqual(["> Looked things up 1 time", "Now the outline.", "> Looked things up 1 time"]);
    expect(screen.queryByRole("log")).toBeNull();
    fireEvent.click(records()[1]!);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual(["Read the outline of ‹Roadmap›"]);
  });

  describe("cut", () => {
    const drawn = (record: ChatRecordDto) => {
      const { container } = render(<StoredRecord record={record} />, { wrapper: MemoryRouter });
      records().forEach((button) => fireEvent.click(button));
      return shown(container);
    };

    it("after a read: the last line counts what is missing and says so at its end", () => {
      expect(drawn({ steps, cut: { reads: 5 } })).toEqual([
        "> Looked things up 1 time",
        SEARCH_ROW,
        "Now the outline.",
        "> Looked things up 6 times",
        "Read the outline of ‹Roadmap›",
        CUT,
      ]);
    });

    it("after a text: what is missing has a line of its own below it", () => {
      expect(drawn({ steps: [steps[0]!, { step: 1, text: "Now the outline.", tools: [] }], cut: { reads: 5 } })).toEqual([
        "> Looked things up 1 time",
        SEARCH_ROW,
        "Now the outline.",
        "> Looked things up 5 times",
        CUT,
      ]);
    });

    it("in a text with no read missing: the sentence is in view below it", () => {
      expect(drawn({ steps: [steps[0]!, { step: 1, text: "Now the", tools: [] }], cut: { reads: 0 } })).toEqual(["> Looked things up 1 time", SEARCH_ROW, "Now the", CUT]);
    });
  });

  it("text without any read is in view, with no line", () => {
    render(<StoredRecord record={{ steps: [{ step: 1, text: "Half a thought", tools: [] }] }} />, { wrapper: MemoryRouter });
    expect(record()).toBeNull();
    expect(screen.getByText("Half a thought").closest(".text-muted-foreground")).toBeNull();
  });
});

it("the answer is the last step only when it called no tool", () => {
  const last: ChatRunStep = { step: 2, text: "Answer", tools: [] };
  expect(answerStep([{ step: 1, text: "", tools: [SEARCH] }, last])).toBe(last);
  expect(answerStep([last, { step: 3, text: "", tools: [SEARCH] }])).toBeNull();
  expect(answerStep([])).toBeNull();
});

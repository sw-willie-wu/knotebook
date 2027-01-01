import type { ComponentProps } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n/chat-strings";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { BlockAnchorContext, type BlockAnchorApi } from "@/hooks/block-anchor-context";
import { parseAnswerTree } from "./answer-markdown";
import { HOSTILE_INPUTS } from "./chat-hostile-inputs";
import { copyChatText } from "./chat-text";
import { ChatSegments } from "./ChatText";
import { ChatAnswer, ChatQuestion } from "./ChatMessage";
import { pasteHint } from "./paste-hint";

vi.mock("./answer-markdown", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./answer-markdown")>();
  return { ...mod, parseAnswerTree: vi.fn(mod.parseAnswerTree) };
});

vi.mock("./ChatText", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./ChatText")>();
  return { ...mod, ChatSegments: vi.fn(mod.ChatSegments) };
});

const NOTE = "22222222-2222-4222-8222-222222222222";
const OTHER_NOTE = "33333333-3333-4333-8333-333333333333";
const UNLISTED = "44444444-4444-4444-8444-444444444444";
const LETTERED_NOTE = "abcdef01-2345-4678-9abc-def012345678";
const RESOURCE_ELEMENTS = "img, video, audio, source, iframe, object, embed, link, picture, track, script, style, svg, image";
const ADDRESS_RE = /(?:https?:\/\/|\/\/|javascript:|data:|vbscript:|mailto:|www\.)[^\s)"'<>\]|]+/g;
const MARKDOWN = `## Plan\n\n**Bold** and \`code\` and /notes/${NOTE}.\n\n| a | b |\n|---|---|\n| **1** | \`2\` |`;
const HINT = "When you paste into a note, the Markdown is converted by the editor's paste rules, so images and links in it become real images and links.";

let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;

beforeEach(() => {
  pasteHint.shown = false;
  dismissAllToasts();
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
  vi.mocked(parseAnswerTree).mockClear();
});

type AnswerProps = ComponentProps<typeof ChatAnswer>;
const BASE: AnswerProps = { text: "An answer.", status: "complete", sources: [], unavailableSources: 0, streaming: false };

function answer(props: Partial<AnswerProps> = {}) {
  return render(
    <MemoryRouter>
      <ChatAnswer {...BASE} {...props} />
      <Toaster />
    </MemoryRouter>,
  );
}

describe("ChatAnswer", () => {
  it("marks for screen readers where the answer starts, and shows no status line when complete", () => {
    answer();
    expect(screen.getByText("Answer")).toHaveClass("sr-only");
    expect(screen.queryByText("AI can make mistakes. Check important information.")).not.toBeInTheDocument();
    expect(screen.getByText("An answer.")).toBeInTheDocument();
    expect(screen.queryByText("Stopped")).not.toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();
  });

  const WITHOUT = "There were no references to read, so no note or file was read for this answer. It comes from the model's own knowledge.";

  it("an answer without references says so between that mark and the text", () => {
    answer({ withoutReferences: true });
    const line = screen.getByText(WITHOUT);
    expect(screen.getByText("Answer").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(screen.getByText("An answer.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("no such line without text, nor on another answer", () => {
    const { unmount } = answer({ withoutReferences: true, text: " " });
    expect(screen.queryByText(WITHOUT)).toBeNull();
    unmount();
    answer();
    expect(screen.queryByText(WITHOUT)).toBeNull();
  });

  it("nothing but the steps while a question has neither text nor an end yet", () => {
    answer({ text: "", status: null, streaming: true, steps: <p>steps here</p> });
    expect(screen.getByText("steps here")).toBeInTheDocument();
    expect(screen.queryByText("Answer")).not.toBeInTheDocument();
  });

  it("a save failure keeps the text and says it won't be there after a reload", () => {
    answer({ text: "Streamed part", status: "error", code: "save_failed" });
    expect(screen.getByText("Streamed part")).toBeInTheDocument();
    expect(screen.getByText("The answer couldn't be saved and won't be there after you reload.")).toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();
  });

  it("a cut-off answer with no text says so differently from one cut off part way", () => {
    const { unmount } = answer({ text: "", status: "error", code: "upstream_length" });
    expect(screen.getByText(/stopped before writing an answer/)).toBeInTheDocument();
    unmount();
    answer({ text: "Part", status: "error", code: "upstream_length" });
    expect(screen.getByText("The model service cut the answer off.")).toBeInTheDocument();
  });

  it("a stop shows only the status word, or the word and the reason", () => {
    const { unmount } = answer({ text: "Part", status: "stopped", code: "aborted" });
    expect(screen.getByText("Stopped").parentElement?.textContent).toBe("Stopped");
    unmount();
    answer({ text: "Part", status: "stopped", code: "time_limit" });
    expect(screen.getByText("Stopped").parentElement).toHaveTextContent("Stopped The answer took too long and was stopped.");
  });

  it("no mark on an answer with no text after a stop or an error", () => {
    const { unmount } = answer({ text: "", status: "stopped", code: "aborted" });
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(screen.queryByText("Answer")).not.toBeInTheDocument();
    unmount();
    const second = answer({ text: " \n", status: "stopped", code: "aborted" });
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(screen.queryByText("Answer")).not.toBeInTheDocument();
    second.unmount();
    answer({ text: "", status: "error", code: "upstream_error" });
    expect(screen.getByText("The call to the model service failed.")).toBeInTheDocument();
    expect(screen.queryByText("Answer")).not.toBeInTheDocument();
  });

  it("the mark stays on a partial answer that was stopped or failed", () => {
    const { unmount } = answer({ text: "Part", status: "stopped", code: "aborted" });
    expect(screen.getByText("Answer")).toBeInTheDocument();
    unmount();
    answer({ text: "Part", status: "error", code: "upstream_error" });
    expect(screen.getByText("Answer")).toBeInTheDocument();
  });

  it("an error with no sentence for its code shows the status word", () => {
    answer({ text: "", status: "error" });
    expect(screen.getByText("Error")).toBeInTheDocument();
  });

  it("lists the notes read for the answer as links, and the count of the ones that can't be opened", () => {
    answer({
      sources: [
        { noteId: NOTE, title: "Roadmap" },
        { noteId: OTHER_NOTE, title: "" },
      ],
      unavailableSources: 1,
    });
    expect(screen.getByText("Read for this answer")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Roadmap" })).toHaveAttribute("href", `/notes/${NOTE}`);
    expect(screen.getByRole("link", { name: "Untitled" })).toHaveAttribute("href", `/notes/${OTHER_NOTE}`);
    expect(screen.getByText("1 more note you can't open now")).toBeInTheDocument();
  });

  it("only the count when every note read can't be opened, and nothing when none was read", () => {
    const { unmount } = answer({ unavailableSources: 3 });
    expect(screen.getByText("Read for this answer")).toBeInTheDocument();
    expect(screen.getByText("3 more notes you can't open now")).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    unmount();
    answer();
    expect(screen.queryByText("Read for this answer")).not.toBeInTheDocument();
  });

  it("Copy puts the copy text on the clipboard, says so with a check mark, and the toast holds the paste hint", async () => {
    const text = `See /notes/${NOTE}#b-x1 and ![img](https://img.example/a.png).`;
    answer({ text });
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledWith(copyChatText(text, window.location.origin));
    expect(writeText.mock.calls[0]![0]).toBe(`See [/notes/${NOTE}#b-x1](/notes/${NOTE}#b-x1) and ![img](https://img.example/a.png).`);
    expect(screen.getByText(HINT).closest("[role=region], ol")).not.toBeNull();
    const button = screen.getByRole("button", { name: "Copied" });
    expect(button.querySelector('[data-icon="copy"]')).toBeNull();
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button).toHaveClass("opacity-100");
    expect(await screen.findByRole("button", { name: "Copy" }, { timeout: 3_000 })).toBe(button);
  });

  it("the copy button is always there for the keyboard and screen readers, and drawn on hover of the whole answer, on focus and on touch", () => {
    const { container } = answer({ sources: [{ noteId: NOTE, title: "Roadmap" }] });
    const button = screen.getByRole("button", { name: "Copy" });
    expect(button).toHaveAttribute("title", "Copy");
    expect(button).toHaveTextContent("");
    expect(button).toHaveClass(
      "opacity-0",
      "group-hover/answer:opacity-100",
      "focus-visible:opacity-100",
      "[@media(hover:none)]:opacity-100",
      "[@media(pointer:coarse)]:opacity-100",
      "pointer-coarse:after:-inset-y-1.5",
    );
    const whole = button.closest(".group\\/answer")!;
    expect(whole).toBe(container.firstElementChild);
    expect(whole).toContainElement(screen.getByText("An answer."));
    expect(whole).toContainElement(screen.getByRole("link", { name: "Roadmap" }));
    button.focus();
    expect(button).toHaveFocus();
  });

  it("after the first copy the check mark is the sign, and each copy is still read out", async () => {
    const { container } = answer();
    const live = container.firstElementChild!.querySelector("[aria-live]")!;
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByText(HINT)).toBeInTheDocument();
    expect(live).toHaveTextContent("");
    act(() => dismissAllToasts());
    const button = await screen.findByRole("button", { name: "Copy" }, { timeout: 3_000 });
    fireEvent.click(button);
    await waitFor(() => expect(live).toHaveTextContent("Copied"));
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(button).toHaveAccessibleName("Copied");
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    await waitFor(() => expect(live).toHaveTextContent(""), { timeout: 3_000 });
    writeText.mockRejectedValue(new Error("denied"));
    fireEvent.click(button);
    expect(await screen.findByText("Couldn't copy to the clipboard.")).toBeInTheDocument();
  });

  it("a failed copy says so and shows no hint", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    answer();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText("Couldn't copy to the clipboard.");
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });

  it("no Copy for an empty answer or while it is still streaming", () => {
    const { unmount } = answer({ text: "  ", status: "stopped", code: "aborted" });
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    unmount();
    answer({ text: "Half", status: null, streaming: true });
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
  });

  it("a path standing on its own shows the title of a note read for the answer, as the list shows it", () => {
    const text = `Tuesdays【/notes/${NOTE}#b-x1】, Fridays【Deliveries】(/notes/${LETTERED_NOTE.toUpperCase()}), and /notes/${UNLISTED}.`;
    answer({ text, sources: [{ noteId: NOTE, title: "Roadmap" }, { noteId: LETTERED_NOTE.toUpperCase(), title: "  " }] });
    const box = screen.getByText(/^Tuesdays/);
    expect(box.textContent).toBe(`Tuesdays【Roadmap】, Fridays【Deliveries】(Untitled), and /notes/${UNLISTED}.`);
    const inText = [...box.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(inText).toEqual([
      ["Roadmap", `/notes/${NOTE}#b-x1`],
      ["Untitled", `/notes/${LETTERED_NOTE}`],
      [`/notes/${UNLISTED}`, `/notes/${UNLISTED}`],
    ]);
  });

  it("Copy of an answer with titled paths is the same as without the notes read", async () => {
    const text = `See 【/notes/${NOTE}#b-x1】.`;
    answer({ text, sources: [{ noteId: NOTE, title: "Roadmap" }] });
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText("Copied");
    expect(writeText.mock.calls[0]![0]).toBe(`See 【[/notes/${NOTE}#b-x1](/notes/${NOTE}#b-x1)】.`);
  });

  it("a title with no visible character shows as Untitled, in the text and in the list", () => {
    answer({ text: `See /notes/${NOTE}.`, sources: [{ noteId: NOTE, title: "\u200B\u202E" }] });
    expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual(["Untitled", "Untitled"]);
  });

  it("a path shows the path until the notes read are there, then the title", () => {
    const text = `See /notes/${NOTE}.`;
    const { rerender } = answer({ text, status: null, streaming: true });
    expect(screen.getByRole("link", { name: `/notes/${NOTE}` })).toHaveAttribute("href", `/notes/${NOTE}`);
    rerender(
      <MemoryRouter>
        <ChatAnswer {...BASE} text={text} sources={[{ noteId: NOTE, title: "Roadmap" }]} />
        <Toaster />
      </MemoryRouter>,
    );
    expect(screen.getAllByRole("link", { name: "Roadmap" })).toHaveLength(2);
  });

  it("source titles are text, isolated in bdi", async () => {
    answer({ sources: [{ noteId: NOTE, title: "<img src=x>\u202Eevil" }] });
    const link = screen.getByRole("link");
    expect(link.querySelector("img")).toBeNull();
    expect(link.firstElementChild?.tagName).toBe("BDI");
    await waitFor(() => expect(link).toHaveTextContent("<img src=x>"));
  });

  it("shows the answer's Markdown formatted from the first render, with its paths still links", () => {
    const { container } = answer({ text: MARKDOWN, sources: [{ noteId: NOTE, title: "Roadmap" }] });
    expect(container.querySelector("strong")?.textContent).toBe("Bold");
    expect(container.querySelector("table strong")?.textContent).toBe("1");
    expect(container.querySelector("table code")?.textContent).toBe("2");
    expect(container.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
    expect(screen.getByText("Plan").tagName).toBe("P");
    expect(container.textContent).not.toContain("**");
    expect(screen.getAllByRole("link", { name: "Roadmap" }).map((a) => a.getAttribute("href"))).toEqual([`/notes/${NOTE}`, `/notes/${NOTE}`]);
  });

  it("an answer with no Markdown is formatted too, as one paragraph", () => {
    const text = `Tuesdays【/notes/${NOTE}#b-x1】.`;
    answer({ text });
    expect(screen.getByText(/^Tuesdays/).tagName).toBe("P");
    expect(screen.getByText(/^Tuesdays/).closest("[dir=auto]")).not.toBeNull();
  });

  it("a streamed delta that waits for its parse renders no block again, though each render brings a new empty list of notes read", () => {
    // No time passes, so both deltas wait for the next parse.
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const text = "One.\n\nTwo.\n\nThree.";
      const el = (shown: string) => (
        <MemoryRouter>
          <ChatAnswer {...BASE} text={shown} status={null} streaming sources={[]} />
        </MemoryRouter>
      );
      vi.mocked(ChatSegments).mockClear();
      const { rerender } = render(el(text));
      expect(vi.mocked(ChatSegments)).toHaveBeenCalledTimes(3);
      vi.mocked(ChatSegments).mockClear();
      rerender(el(text + " a"));
      rerender(el(text + " ab"));
      expect(vi.mocked(ChatSegments)).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("while streaming a newer text waits for its parse, and the end of the stream formats the final text at once", () => {
    // No time passes, so the second text waits for the next parse until the stream ends.
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const el = (text: string, streaming: boolean) => (
        <MemoryRouter>
          <ChatAnswer {...BASE} text={text} status={streaming ? null : "complete"} streaming={streaming} />
        </MemoryRouter>
      );
      const { container, rerender } = render(el("**a", true));
      rerender(el("**a**", true));
      expect(container.querySelector("strong")).toBeNull();
      rerender(el("**a**", false));
      expect(container.querySelector("strong")?.textContent).toBe("a");
    } finally {
      now.mockRestore();
    }
  });

  it("Copy of a formatted answer copies its source, not the text shown", async () => {
    answer({ text: MARKDOWN });
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledWith(copyChatText(MARKDOWN, window.location.origin));
    expect(writeText.mock.calls[0]![0]).toContain("| **1** | `2` |");
  });

  it("an answer the parser can't read is plain text, with its links", () => {
    vi.mocked(parseAnswerTree).mockReturnValueOnce(null);
    const { container } = answer({ text: `**Bold** /notes/${NOTE}` });
    expect(container.querySelector("strong")).toBeNull();
    expect(screen.getByText(/^\*\*Bold\*\*/).tagName).toBe("DIV");
    expect(screen.getByRole("link", { name: `/notes/${NOTE}` })).toHaveAttribute("href", `/notes/${NOTE}`);
  });

  it.each(HOSTILE_INPUTS)("%s, formatted, creates nothing that loads a resource, no style and no link off this site", (_name, text) => {
    const box = answer({ text }).container.firstElementChild!;
    expect(vi.mocked(parseAnswerTree)).toHaveBeenCalledWith(text);
    expect(box.querySelector("[dir=auto]")).not.toBeNull();
    const copyIcon = screen.getByRole("button", { name: "Copy" }).querySelector("svg");
    expect([...box.querySelectorAll(RESOURCE_ELEMENTS)].filter((el) => el !== copyIcon)).toHaveLength(0);
    expect(box.querySelectorAll("[style]")).toHaveLength(0);
    expect(box.querySelectorAll("a")).toHaveLength(0);
    for (const address of text.match(ADDRESS_RE) ?? []) expect(box.textContent).toContain(address);
  });
});

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{JSON.stringify({ path: loc.pathname, hash: loc.hash, state: loc.state as unknown })}</output>;
}

const where = () => JSON.parse(screen.getByTestId("where").textContent!) as { path: string; hash: string; state: unknown };

function routedAnswer(props: Partial<AnswerProps>, anchors?: BlockAnchorApi) {
  const a = <ChatAnswer {...BASE} {...props} />;
  return render(
    <MemoryRouter initialEntries={["/somewhere"]}>
      {anchors === undefined ? a : <BlockAnchorContext.Provider value={anchors}>{a}</BlockAnchorContext.Provider>}
      <Where />
    </MemoryRouter>,
  );
}

describe("ChatAnswer: where its links go", () => {
  const LINK_STATE = { openChat: "11111111-1111-4111-8111-111111111111" };

  it("without link state the links navigate with none", () => {
    routedAnswer({ text: `See [Plan](/notes/${NOTE}#b-x1).`, sources: [{ noteId: OTHER_NOTE, title: "Roadmap" }] });
    fireEvent.click(screen.getByRole("link", { name: "Plan" }));
    expect(where()).toEqual({ path: `/notes/${NOTE}`, hash: "#b-x1", state: null });
    fireEvent.click(screen.getByRole("link", { name: "Roadmap" }));
    expect(where()).toEqual({ path: `/notes/${OTHER_NOTE}`, hash: "", state: null });
  });

  it("with link state both the text's links and the notes read carry it", () => {
    routedAnswer({ text: `See [Plan](/notes/${NOTE}#b-x1).`, sources: [{ noteId: OTHER_NOTE, title: "Roadmap" }], linkState: LINK_STATE });
    fireEvent.click(screen.getByRole("link", { name: "Plan" }));
    expect(where()).toEqual({ path: `/notes/${NOTE}`, hash: "#b-x1", state: LINK_STATE });
    fireEvent.click(screen.getByRole("link", { name: "Roadmap" }));
    expect(where()).toEqual({ path: `/notes/${OTHER_NOTE}`, hash: "", state: LINK_STATE });
  });

  it("a link to the note being viewed scrolls within it even without link state", () => {
    const anchors = { currentNoteId: NOTE, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
    routedAnswer({ text: `See [Plan](/notes/${NOTE}#b-x1).`, sources: [{ noteId: NOTE, title: "Roadmap" }] }, anchors);
    fireEvent.click(screen.getByRole("link", { name: "Plan" }));
    expect(anchors.requestAnchor).toHaveBeenCalledWith("x1");
    expect(where()).toEqual({ path: "/somewhere", hash: "#b-x1", state: null });
    fireEvent.click(screen.getByRole("link", { name: "Roadmap" }));
    expect(anchors.scrollToTop).toHaveBeenCalledTimes(1);
    expect(where().path).toBe("/somewhere");
  });
});

describe("ChatQuestion", () => {
  it("shows the question as text with its line breaks", () => {
    const { container } = render(<ChatQuestion text={"Line one\n<b>two</b>"} />);
    expect(container.querySelector("b")).toBeNull();
    expect(container.firstElementChild).toHaveTextContent("Line one <b>two</b>", { normalizeWhitespace: true });
    expect(container.firstElementChild?.textContent).toBe("Line one\n<b>two</b>");
  });

  it("shows Markdown in the question as written", () => {
    const text = "## Plan\n**bold** and `code`\n\n| a | b |\n|---|---|\n| 1 | 2 |";
    const { container } = render(<ChatQuestion text={text} />);
    expect(container.querySelector("strong, code, table, p")).toBeNull();
    expect(container.firstElementChild?.textContent).toBe(text);
  });
});

describe("ChatAnswer: not everything was searched", () => {
  const SOURCE = { noteId: NOTE, title: "Plan" };
  const line = () => screen.queryByText(/^Not fully searched: /);

  it("names only the kinds that weren't, below the answer", () => {
    answer({ searchCut: ["attachment", "library"] });
    expect(line()).toHaveTextContent(/^Not fully searched: attachments, references\. The answer may be incomplete\.$/);
    expect(screen.getByText("An answer.").compareDocumentPosition(line()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line()!.closest("[class*=opacity-0]")).toBeNull();
  });

  it("under what was read, above the line about what wasn't", () => {
    answer({ searchCut: ["note"], readCut: "room", sources: [SOURCE] });
    expect(screen.getByRole("link", { name: "Plan" }).closest("ul")!.parentElement).toContainElement(line());
    expect(line()!.compareDocumentPosition(screen.getByText("May not have read everything")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("on a stopped answer, and on a note or changes without a text", () => {
    const { unmount } = answer({ searchCut: ["note"], text: "Part", status: "stopped", code: "aborted" });
    expect(line()).toBeInTheDocument();
    unmount();
    answer({ searchCut: ["note"], text: "", card: <div>card</div> });
    expect(line()).toBeInTheDocument();
  });

  it("not while the answer is still coming, without an answer, or when everything was searched", () => {
    answer({ searchCut: ["note"], streaming: true });
    answer({ searchCut: ["note"], text: " ", status: "error", code: "upstream_error" });
    answer({ searchCut: [] });
    answer();
    expect(line()).toBeNull();
  });
});

describe("ChatAnswer: it may not have read everything", () => {
  const SOURCE = { noteId: NOTE, title: "Plan" };

  it.each([
    ["room", "The AI had no room left to read more, so some things weren't read. You can ask about those parts separately."],
    ["calls", "The AI used up its reads or steps for this question, so some things weren't read. You can ask about those parts separately."],
    ["time", "The time for this question was running out, so the AI stopped reading and answered; some things may not have been read. You can ask about those parts separately."],
  ] as const)("says so under what was read, and why: %s", (readCut, why) => {
    answer({ readCut, sources: [SOURCE] });
    const line = screen.getByText("May not have read everything").closest("p")!;
    expect(line).toHaveAttribute("title", why);
    expect(line).toHaveTextContent(why);
    expect(screen.getByRole("link", { name: "Plan" }).closest("ul")!.parentElement).toContainElement(line);
  });

  it.each([
    ["without a list of notes", {}],
    ["on an answer with a card", { card: <div>card</div>, sources: [SOURCE] }],
  ])("says so %s", (_name, props) => {
    answer({ readCut: "room", ...props });
    expect(screen.getByText("May not have read everything")).toBeInTheDocument();
  });

  it.each([
    ["the time ran out", { status: "stopped", code: "time_limit" }],
    ["the service stopped answering", { status: "error", code: "idle_timeout" }],
  ] as const)("doesn't say that the AI answered when there is no answer: %s", (_name, end) => {
    answer({ readCut: "time", text: "", ...end });
    const line = screen.getByText("May not have read everything").closest("p")!;
    expect(line).toHaveAttribute("title", "The time for this question was running out, so the AI stopped reading, but it gave no answer; some things may not have been read. You can ask about less at a time.");
    expect(line).not.toHaveTextContent("stopped reading and answered");
  });

  it("a note or changes without a text are an answer", () => {
    answer({ readCut: "time", text: "", card: <div>card</div> });
    expect(screen.getByText("May not have read everything").closest("p")).toHaveTextContent("stopped reading and answered");
  });

  it("says nothing while the answer is still coming, or when everything was read", () => {
    answer({ readCut: "room", streaming: true });
    answer({ sources: [SOURCE] });
    expect(screen.queryByText("May not have read everything")).not.toBeInTheDocument();
  });
});

import type { ComponentProps } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n/chat-strings";
import { Toaster } from "@/components/ui/toast";
import { BlockAnchorContext, type BlockAnchorApi } from "@/hooks/block-anchor-context";
import { copyChatText } from "./chat-text";
import { ChatAnswer, ChatQuestion } from "./ChatMessage";

const NOTE = "22222222-2222-4222-8222-222222222222";
const OTHER_NOTE = "33333333-3333-4333-8333-333333333333";
const UNLISTED = "44444444-4444-4444-8444-444444444444";
const LETTERED_NOTE = "abcdef01-2345-4678-9abc-def012345678";
const HINT = "When you paste into a note, the Markdown is converted by the editor's paste rules, so images and links in it become real images and links.";

let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;

beforeEach(() => {
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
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
  it("labels the answer as AI-generated and shows no status line when complete", () => {
    answer();
    expect(screen.getByText("AI-generated; may contain mistakes")).toBeInTheDocument();
    expect(screen.getByText("An answer.")).toBeInTheDocument();
    expect(screen.queryByText("Stopped")).not.toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();
  });

  it("nothing but the steps while a question has neither text nor an end yet", () => {
    answer({ text: "", status: null, streaming: true, steps: <p>steps here</p> });
    expect(screen.getByText("steps here")).toBeInTheDocument();
    expect(screen.queryByText("AI-generated; may contain mistakes")).not.toBeInTheDocument();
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

  it("no AI label over an answer with no text after a stop or an error", () => {
    const { unmount } = answer({ text: "", status: "stopped", code: "aborted" });
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(screen.queryByText("AI-generated; may contain mistakes")).not.toBeInTheDocument();
    unmount();
    const second = answer({ text: " \n", status: "stopped", code: "aborted" });
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(screen.queryByText("AI-generated; may contain mistakes")).not.toBeInTheDocument();
    second.unmount();
    answer({ text: "", status: "error", code: "upstream_error" });
    expect(screen.getByText("The call to the model service failed.")).toBeInTheDocument();
    expect(screen.queryByText("AI-generated; may contain mistakes")).not.toBeInTheDocument();
  });

  it("the AI label stays over a partial answer that was stopped or failed", () => {
    const { unmount } = answer({ text: "Part", status: "stopped", code: "aborted" });
    expect(screen.getByText("AI-generated; may contain mistakes")).toBeInTheDocument();
    unmount();
    answer({ text: "Part", status: "error", code: "upstream_error" });
    expect(screen.getByText("AI-generated; may contain mistakes")).toBeInTheDocument();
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

  it("Copy puts the copy text on the clipboard, says so and shows the paste hint", async () => {
    const text = `See /notes/${NOTE}#b-x1 and ![img](https://img.example/a.png).`;
    answer({ text });
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledWith(copyChatText(text, window.location.origin));
    expect(writeText.mock.calls[0]![0]).toBe(`See [/notes/${NOTE}#b-x1](/notes/${NOTE}#b-x1) and ![img](https://img.example/a.png).`);
    expect(screen.getByText(HINT)).toBeInTheDocument();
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
});

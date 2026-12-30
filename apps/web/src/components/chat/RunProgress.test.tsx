import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { RunProgress } from "./RunProgress";
import type { ChatRun, ChatRunActivity, ChatRunStep } from "./store";
import css from "./run-progress.css?raw";

const run = (over: Partial<ChatRun> = {}): ChatRun => ({
  conversationId: "c1",
  question: "Q",
  userMessageId: "u1",
  steps: [],
  phase: "streaming",
  startedAt: performance.now(),
  activity: null,
  reportsActivity: true,
  end: null,
  stored: null,
  ...over,
});
const at = (state: ChatRunActivity["state"], time = performance.now()): ChatRunActivity => ({ state, at: time });

const box = () => screen.getByTestId("run-progress");
const live = () => box().querySelector("[aria-live]")!;
/** What is drawn, without the lines only read out. */
const line = () => [...box().children].filter((el) => el !== live()).map((el) => el.textContent).join("");
const icon = () => box().querySelector("svg")!;
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

/** A running question whose activity the test sets. */
function show(first: Partial<ChatRun> = {}) {
  let current = run(first);
  const view = render(<RunProgress run={current} />);
  return {
    say(state: ChatRunActivity["state"], title?: string) {
      current = { ...current, activity: { ...at(state), title } };
      view.rerender(<RunProgress run={current} />);
    },
    reads(...steps: ChatRunStep[]) {
      current = { ...current, steps };
      view.rerender(<RunProgress run={current} />);
    },
    end: () => view.rerender(<RunProgress run={null} />),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  await i18n.changeLanguage("en");
});

describe("RunProgress", () => {
  it.each([
    ["waiting", "Waiting for the model…", "loader-circle"],
    ["thinking", "Thinking…", "thinking-dots"],
    ["reading", "Looking through notes and files…", "search"],
    ["writing", "Writing the answer…", "pencil"],
  ] as const)("%s has its own sentence and icon, in the same box", (state, text, name) => {
    show({ activity: at(state) });
    expect(line()).toBe(text);
    expect(icon()).toHaveAttribute("data-icon", name);
    expect(icon()).toHaveAttribute("aria-hidden", "true");
    expect(icon()).toHaveClass("size-3.5", "shrink-0");
  });

  it.each(["drafting", "preparing"] as const)("%s has the pencil", (state) => {
    show({ activity: at(state) });
    expect(icon()).toHaveAttribute("data-icon", "pencil");
  });

  it("a note being written says so, and a note being created is named", async () => {
    const view = show({ activity: at("drafting") });
    expect(line()).toBe("Writing the note…");
    pass(800);
    view.say("preparing");
    expect(line()).toBe("Preparing the note…");
    pass(800);
    view.say("preparing", "Last\n week\u202e's meetings");
    expect(line()).toBe("Creating ‹Last week's meetings›…");
    expect(box().querySelector("bdi")).toHaveTextContent("Last week's meetings");
    expect(box().querySelector("p[title]")).toHaveAttribute("title", "Creating ‹\u2068Last week's meetings\u2069›…");
    expect(icon()).toHaveAttribute("data-icon", "pencil");
    await act(() => i18n.changeLanguage("zh-TW"));
    expect(line()).toBe("正在建立筆記〈Last week's meetings〉…");
  });

  it("the server's work on a note isn't the model being silent; the model writing it can be", () => {
    const view = show({ activity: at("preparing") });
    pass(20_000);
    expect(line()).toBe("Preparing the note…20 s");
    view.say("preparing", "Plan");
    pass(20_000);
    expect(line()).toBe("Creating ‹Plan›…40 s");
    view.say("drafting");
    pass(16_000);
    expect(line()).toBe("No response from the model for 16 s. The answer stops if this goes on.");
  });

  it("silence while an answer condenses says that condensing stops, not the answer", () => {
    const v = show({ activity: at("condensing") });
    pass(15_000);
    expect(line()).toBe("No response from the model for 15 s. Condensing stops if this goes on.");
    expect(live()).toHaveTextContent("The model isn't responding. Condensing stops if this goes on.");
    v.say("waiting");
    pass(15_000);
    expect(line()).toBe("No response from the model for 15 s. The answer stops if this goes on.");
  });

  it("the time since the question shows from 5 s, in minutes from 60 s", () => {
    const v = show({ activity: at("thinking") });
    pass(4_000);
    expect(line()).toBe("Thinking…");
    pass(1_000);
    expect(line()).toBe("Thinking…5 s");
    for (let i = 0; i < 6; i++) {
      pass(10_000);
      v.say("thinking");
    }
    expect(line()).toBe("Thinking…1 min 5 s");
  });

  it("15 s without a sign of the model says so, counts from the last sign, and one more sign takes it back", () => {
    const v = show({ activity: at("thinking") });
    pass(10_000);
    v.say("thinking");
    pass(14_000);
    expect(line()).toBe("Thinking…24 s");
    pass(1_000);
    expect(line()).toBe("No response from the model for 15 s. The answer stops if this goes on.");
    expect(icon()).toHaveAttribute("data-icon", "circle-alert");
    expect(icon()).toHaveClass("text-amber-700", "dark:text-amber-300");
    expect(icon().getAttribute("class")).not.toMatch(/animate|kb-chat/);
    pass(50_000);
    expect(line()).toContain("for 1 min 5 s.");
    v.say("writing");
    expect(line()).toBe("Writing the answer…1 min 15 s");
  });

  it("the silence line goes at once, however short it was there", () => {
    const v = show({ activity: at("thinking") });
    pass(15_000);
    v.say("thinking");
    expect(line()).toBe("Thinking…15 s");
  });

  it.each(["waiting", "writing"] as const)("silence is noticed while %s too", (state) => {
    show({ activity: at(state) });
    pass(15_000);
    expect(icon()).toHaveAttribute("data-icon", "circle-alert");
  });

  it("a slow read isn't the model being silent", () => {
    show({ activity: at("reading") });
    pass(120_000);
    expect(line()).toBe("Looking through notes and files…2 min 0 s");
  });

  it("until the server has taken the question it is being sent, however long that takes", () => {
    show({ phase: "sending" });
    expect(line()).toBe("Sending…");
    expect(icon()).toHaveAttribute("data-icon", "loader-circle");
    pass(40_000);
    expect(line()).toBe("Sending…40 s");
  });

  it("before the server has asked the model nothing is called silent", () => {
    show();
    pass(40_000);
    expect(line()).toBe("Waiting for the model…40 s");
  });

  it("a server that sends no activity events is never taken for a silent model", () => {
    show({ activity: at("writing"), reportsActivity: undefined });
    pass(40_000);
    expect(line()).toBe("Writing the answer…40 s");
  });

  it("nothing moves with reduced motion", () => {
    show({ phase: "sending" });
    expect(icon()).toHaveClass("motion-safe:animate-spin");
    expect(icon()).not.toHaveClass("animate-spin");
    const start = css.indexOf("@media (prefers-reduced-motion: no-preference) {");
    const end = css.indexOf("\n}", start);
    expect(start).toBeGreaterThan(-1);
    expect(css.slice(start, end)).toMatch(/animation:/);
    expect(css.slice(0, start) + css.slice(end)).not.toMatch(/animation/);
  });

  it("a state that passes within a moment is not drawn", () => {
    const v = show({ activity: at("reading") });
    pass(300);
    v.say("waiting");
    expect(line()).toBe("Looking through notes and files…");
    pass(300);
    v.say("thinking");
    pass(199);
    expect(line()).toBe("Looking through notes and files…");
    pass(1);
    expect(line()).toBe("Thinking…");
    pass(800);
    v.say("writing");
    expect(line()).toBe("Writing the answer…");
  });

  it("goes at once when the answer ends, and leaves no timer", () => {
    const v = show({ activity: at("writing") });
    v.end();
    expect(line()).toBe("");
    expect(icon()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reads out only sending and silence, each without the seconds", () => {
    const v = show({ activity: at("thinking") });
    expect(live()).toHaveAttribute("aria-live", "polite");
    expect(box().querySelectorAll("[aria-live], [role]")).toHaveLength(1);
    pass(14_000);
    expect(live()).toHaveTextContent("");
    pass(1_000);
    const said = "The model isn't responding. The answer stops if this goes on.";
    expect(live().textContent).toBe(said);
    pass(5_000);
    expect(live().textContent).toBe(said);
    v.say("thinking");
    expect(live()).toHaveTextContent("");
  });

  describe("the newest read", () => {
    const read = () => screen.queryByTestId("newest-read");
    const step = (n: number, tools: ChatRunStep["tools"], text = ""): ChatRunStep => ({ step: n, text, tools });
    const SEARCH = { kind: "search", query: "plan", count: 3 } as const;
    const SEARCHED = "Searched “plan” — 3 notes";

    it("comes after the state, stays while the model is asked and thinks, and goes when the answer is written", () => {
      const v = show({ activity: at("reading") });
      expect(line()).toBe("Looking through notes and files…");
      v.reads(step(1, [SEARCH]));
      expect(line()).toBe(`Looking through notes and files… · ${SEARCHED}`);
      pass(800);
      v.say("waiting");
      expect(line()).toBe(`Waiting for the model… · ${SEARCHED}`);
      pass(800);
      v.say("thinking");
      expect(line()).toBe(`Thinking… · ${SEARCHED}`);
      pass(3_400);
      expect(line()).toBe(`Thinking… · ${SEARCHED}5 s`);
      v.say("writing");
      expect(line()).toBe("Writing the answer…5 s");
      pass(800);
      v.say("reading");
      v.reads(step(1, [SEARCH]), step(2, [{ kind: "outline", noteId: "n", title: "Roadmap" }], "Let me check."));
      expect(line()).toBe("Looking through notes and files… · Read the outline of ‹Roadmap›5 s");
    });

    it("listed notes show the total of the pages read in a row", () => {
      const v = show({ activity: at("reading") });
      v.reads(step(1, [{ kind: "list", count: 30 }]), step(2, [{ kind: "list", count: 16 }]));
      expect(line()).toContain("Listed notes — 46");
    });

    it("isn't the model's own text, nor a step without a sentence", () => {
      const v = show({ activity: at("thinking") });
      v.reads(step(1, [SEARCH, { kind: "no_references" }]), step(2, [], "Words"));
      expect(read()).toHaveTextContent(SEARCHED);
    });

    it.each([
      ["drafting", undefined],
      ["preparing", undefined],
      ["preparing", "Plan"],
    ] as const)("isn't shown beside the sentence about the note being written (%s, titled %s)", (state, title) => {
      show({ steps: [step(1, [SEARCH])], activity: { ...at(state), title } });
      expect(read()).toBeNull();
      expect(line()).toMatch(/note…$|Plan›…$/);
    });

    it("gives way to the sentence about silence", () => {
      const v = show({ activity: at("thinking") });
      v.reads(step(1, [SEARCH]));
      pass(15_000);
      expect(line()).toBe("No response from the model for 15 s. The answer stops if this goes on.");
    });

    it("is the part cut when there is no room, with the full text on hover; values are cleaned and isolated", () => {
      const v = show({ activity: at("reading") });
      v.reads(step(1, [{ kind: "search", query: "a\n\u202Eb", count: 1 }]));
      pass(5_000);
      expect(read()).toHaveClass("min-w-0", "overflow-hidden", "text-ellipsis", "whitespace-pre", "shrink-[9999]");
      expect(screen.getByTestId("run-progress")).toHaveClass("@container");
      expect(read()!.parentElement).toHaveAttribute("title", "Looking through notes and files… · Searched “\u2068ab\u2069” — 1 note");
      expect(read()!.querySelector("bdi")!.textContent).toBe("ab");
      const [state, , elapsed] = [...read()!.parentElement!.children];
      expect(state).toHaveClass("min-w-0", "truncate", "@max-[19rem]:max-w-[45%]");
      expect(elapsed).toHaveTextContent("5 s");
      expect(elapsed).toHaveClass("shrink-0", "whitespace-nowrap");
    });

    it("isn't read out here", () => {
      const v = show({ activity: at("reading") });
      v.reads(step(1, [SEARCH]));
      expect(live()).toHaveTextContent("");
      expect(read()!.closest("[aria-live]")).toBeNull();
    });
  });

  it("in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    show({ activity: at("thinking") });
    pass(6_000);
    expect(line()).toBe("思考中…6 秒");
    pass(10_000);
    expect(line()).toBe("模型服務已 16 秒沒有回應，太久會自動停止。");
    pass(60_000);
    expect(line()).toBe("模型服務已 1 分 16 秒沒有回應，太久會自動停止。");
  });
});

describe("RunProgress: condensing by hand", () => {
  const WORKING = "Condensing the earlier conversation…";
  const heard = () => ({ startedAt: performance.now(), at: performance.now() });

  it("shows the dots, then the time, and empties when it is over", () => {
    const view = render(<RunProgress run={null} condensing={heard()} />);
    expect(line()).toBe(WORKING);
    expect(icon()).toHaveAttribute("data-icon", "thinking-dots");
    pass(6_000);
    expect(line()).toMatch(/…6\s?s$/u);
    view.rerender(<RunProgress run={null} />);
    expect(line()).toBe("");
  });

  it("warns after 15 seconds without a word from the server, without speaking of an answer", () => {
    const first = heard();
    const view = render(<RunProgress run={null} condensing={first} />);
    pass(16_000);
    expect(line()).toMatch(/^No response from the model for 16\s?s\. Condensing stops if this goes on\.$/u);
    expect(live()).toHaveTextContent("The model isn't responding. Condensing stops if this goes on.");
    view.rerender(<RunProgress run={null} condensing={{ ...first, at: performance.now() }} />);
    expect(line()).toContain(WORKING);
    expect(live()).toHaveTextContent("");
  });
});

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { RunProgress } from "./RunProgress";
import type { ChatRun, ChatRunActivity } from "./store";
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
    say(state: ChatRunActivity["state"]) {
      current = { ...current, activity: at(state) };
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

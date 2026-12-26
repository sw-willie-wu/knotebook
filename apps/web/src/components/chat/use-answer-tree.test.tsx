import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAnswerTree } from "./answer-markdown";
import type { AnswerTree } from "./answer-tree";
import { useAnswerTree } from "./use-answer-tree";

vi.mock("./answer-markdown", () => ({ parseAnswerTree: vi.fn() }));

// The clock the hook reads: fake time plus the time the fake parses "took", which passes while no timer can fire.
let spent = 0;
let durations: (src: string) => number = () => 1;

function treeOf(src: string): AnswerTree {
  return { blocks: [{ src, block: { k: "p", children: [{ k: "text", text: src }] } }] };
}

const parsed = () => vi.mocked(parseAnswerTree).mock.calls.map(([src]) => src);

beforeEach(() => {
  vi.useFakeTimers();
  spent = 0;
  durations = () => 1;
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() + spent);
  vi.mocked(parseAnswerTree).mockReset();
  vi.mocked(parseAnswerTree).mockImplementation((src: string) => {
    spent += durations(src);
    return treeOf(src);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mount(text: string, streaming: boolean) {
  return renderHook(({ text, streaming }) => useAnswerTree(text, streaming), { initialProps: { text, streaming } });
}

function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

const prefix = (n: number) => "x".repeat(n);

describe("useAnswerTree", () => {
  it("a stored answer is parsed during the first render", () => {
    const { result } = mount("**a**", false);
    expect(result.current).toEqual(treeOf("**a**"));
    expect(parsed()).toEqual(["**a**"]);
  });

  it("the first text of a streaming answer is parsed at once, and an empty text is not parsed", () => {
    const { result, rerender } = mount("", true);
    expect(result.current).toEqual({ blocks: [] });
    expect(parsed()).toEqual([]);
    rerender({ text: "a", streaming: true });
    expect(result.current).toEqual(treeOf("a"));
  });

  it("100 deltas in a second with quick parses: about ten parses, the last one on the final text", () => {
    const { result, rerender } = mount(prefix(1), true);
    for (let i = 2; i <= 100; i++) {
      wait(10);
      rerender({ text: prefix(i), streaming: true });
    }
    const whileStreaming = parsed().length;
    expect(whileStreaming).toBeGreaterThanOrEqual(9);
    expect(whileStreaming).toBeLessThanOrEqual(11);
    rerender({ text: prefix(100), streaming: false });
    expect(parsed().at(-1)).toBe(prefix(100));
    expect(result.current).toEqual(treeOf(prefix(100)));
  });

  it("while streaming, the newest text is parsed when the interval is up even if no delta follows", () => {
    const { result, rerender } = mount("a", true);
    wait(20);
    rerender({ text: "ab", streaming: true });
    expect(result.current).toEqual(treeOf("a"));
    wait(78);
    expect(parsed()).toEqual(["a"]);
    wait(2);
    expect(parsed()).toEqual(["a", "ab"]);
    expect(result.current).toEqual(treeOf("ab"));
  });

  it("a text that replaces the last one parsed, rather than extending it, is parsed at once", () => {
    const { result, rerender } = mount("Let me check.", true);
    rerender({ text: "", streaming: true });
    rerender({ text: "Final", streaming: true });
    expect(parsed()).toEqual(["Let me check.", "Final"]);
    expect(result.current).toEqual(treeOf("Final"));
    rerender({ text: "Final answer.", streaming: true });
    expect(result.current).toEqual(treeOf("Final"));
  });

  it("the end of streaming parses the final text at once", () => {
    const { result, rerender } = mount("a", true);
    wait(10);
    rerender({ text: "ab", streaming: true });
    rerender({ text: "abc", streaming: false });
    expect(parsed()).toEqual(["a", "abc"]);
    expect(result.current).toEqual(treeOf("abc"));
  });

  it("a timer that fires early by the parse clock is set again", () => {
    const { result, rerender } = mount("a", true);
    rerender({ text: "ab", streaming: true });
    // The parse clock falls behind the timers by 5 ms: the first wake-up comes too early.
    spent -= 5;
    wait(100);
    expect(parsed()).toEqual(["a"]);
    wait(5);
    expect(parsed()).toEqual(["a", "ab"]);
    expect(result.current).toEqual(treeOf("ab"));
  });

  it("a parse of 150 ms keeps the answer formatted, and the next parse waits ten times that", () => {
    durations = (src) => (src === "a" ? 150 : 1);
    const { result, rerender } = mount("a", true);
    expect(result.current).toEqual(treeOf("a"));
    for (let i = 1; i <= 140; i++) {
      wait(10);
      rerender({ text: "a" + prefix(i), streaming: true });
    }
    // 150 ms of parse plus 1,400 ms of deltas: past 1,500 ms from the start of the slow parse.
    expect(parsed().length).toBe(2);
    const second = parsed()[1]!;
    expect(second.length).toBeGreaterThanOrEqual("a".length + 130);
    expect(result.current).toEqual(treeOf(second));
  });

  it("no parse before ten times a slow parse has passed", () => {
    durations = (src) => (src === "a" ? 150 : 1);
    const { rerender } = mount("a", true);
    rerender({ text: "ab", streaming: true });
    wait(1349);
    expect(parsed()).toEqual(["a"]);
    wait(2);
    expect(parsed()).toEqual(["a", "ab"]);
  });

  it("two parses in a row over 200 ms make the answer plain from then on, even after the text grows", () => {
    durations = (src) => (src.length <= 2 ? 201 : 1);
    const { result, rerender } = mount("a", true);
    expect(result.current).not.toBeNull();
    rerender({ text: "ab", streaming: true });
    wait(2010);
    expect(parsed()).toEqual(["a", "ab"]);
    expect(result.current).toBeNull();
    rerender({ text: "abc", streaming: true });
    wait(5000);
    rerender({ text: "abcd", streaming: false });
    expect(result.current).toBeNull();
    expect(parsed()).toEqual(["a", "ab"]);
  });

  it("a slow parse between quick ones does not count toward two in a row, and 200 ms is not over the limit", () => {
    const times: Record<string, number> = { a: 201, ab: 1, abc: 201, abcd: 200, abcde: 200 };
    durations = (src) => times[src]!;
    const { result, rerender } = mount("a", false);
    for (const text of ["ab", "abc", "abcd", "abcde"]) rerender({ text, streaming: false });
    expect(parsed()).toEqual(["a", "ab", "abc", "abcd", "abcde"]);
    expect(result.current).toEqual(treeOf("abcde"));
  });

  it("one parse over 1,000 ms makes the answer plain, and 1,000 ms does not", () => {
    durations = () => 1000;
    const fine = mount("a", false);
    expect(fine.result.current).toEqual(treeOf("a"));
    durations = () => 1001;
    const slow = mount("b", false);
    expect(slow.result.current).toBeNull();
    slow.rerender({ text: "bc", streaming: false });
    expect(slow.result.current).toBeNull();
  });

  it("a parse that fails or throws makes the answer plain from then on", () => {
    vi.mocked(parseAnswerTree).mockReturnValueOnce(null);
    const failed = mount("a", false);
    expect(failed.result.current).toBeNull();
    failed.rerender({ text: "ab", streaming: false });
    expect(failed.result.current).toBeNull();

    vi.mocked(parseAnswerTree).mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const threw = mount("b", false);
    expect(threw.result.current).toBeNull();
    threw.rerender({ text: "bc", streaming: false });
    expect(threw.result.current).toBeNull();
  });

  it("a plain answer leaves every other answer formatted", () => {
    durations = (src) => (src.startsWith("slow") ? 1001 : 1);
    const slow = mount("slow", false);
    const other = mount("other", false);
    expect(slow.result.current).toBeNull();
    expect(other.result.current).toEqual(treeOf("other"));
    other.rerender({ text: "other two", streaming: false });
    expect(other.result.current).toEqual(treeOf("other two"));
  });
});

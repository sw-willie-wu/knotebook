import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { EditSuggestionDto } from "@knotebook/shared";
import { createTestEditor } from "@/test/ai-host";
import { nextCurrent, overlayTarget, REREAD_DELAY_MS, useIntactPlaces, useStableSuggestions } from "./suggestion-places";

const p = (id: string, content = id) => ({ id, type: "paragraph", content });
const suggestion = (id: string, more: Partial<EditSuggestionDto> = {}): EditSuggestionDto => ({
  id, kind: "rewrite", baseIds: ["a"], prevId: null, nextId: null, blocks: [], leftOut: 0, stale: false, ...more,
});

afterEach(() => vi.useRealTimers());

describe("nextCurrent", () => {
  it.each([
    ["stays on the same place when an earlier one goes", ["1", "2", "3"], "2", ["2", "3"], "2"],
    ["moves to the one that followed", ["1", "2", "3"], "2", ["1", "3"], "3"],
    ["skips a follower that went at the same time", ["1", "2", "3", "4"], "2", ["1", "4"], "4"],
    ["goes to the last one when nothing follows", ["1", "2", "3"], "3", ["1", "2"], "2"],
    ["starts at the first", [], null, ["1", "2"], "1"],
    ["is null when none is left", ["1"], "1", [], null],
  ] as const)("%s", (_name, before, current, now, expected) => {
    expect(nextCurrent(before, current, now)).toBe(expected);
  });
});

describe("overlayTarget", () => {
  const editor = createTestEditor([p("a"), p("b")]);
  it.each([
    ["rewrite", { baseIds: ["a", "b"] }, { blockIds: ["a", "b"], fade: true, before: false }],
    ["delete", { kind: "delete", baseIds: ["b"] }, { blockIds: ["b"], fade: true, before: false }],
    ["insert after a block", { kind: "insert", baseIds: [], prevId: "a", nextId: "b" }, { blockIds: ["a"], fade: false, before: false }],
    ["insert at the start", { kind: "insert", baseIds: [], nextId: "a" }, { blockIds: ["a"], fade: false, before: true }],
    ["insert into an empty note", { kind: "insert", baseIds: [] }, { blockIds: ["a"], fade: false, before: false }],
  ] satisfies Array<[string, Partial<EditSuggestionDto>, ReturnType<typeof overlayTarget>]>)("%s", (_name, more, expected) => {
    expect(overlayTarget(editor, suggestion("s", more))).toEqual(expected);
  });
});

describe("useStableSuggestions", () => {
  it("keeps the objects that move up when an earlier one goes, and replaces one whose content changed", () => {
    const { result, rerender } = renderHook(({ list }) => useStableSuggestions(list), { initialProps: { list: [suggestion("1"), suggestion("2"), suggestion("3")] } });
    const [, second, third] = result.current;
    rerender({ list: [suggestion("2"), suggestion("3", { baseIds: ["b"] })] });
    expect(result.current[0]).toBe(second);
    expect(result.current[1]).not.toBe(third);
  });
});

describe("useIntactPlaces", () => {
  function setup(suggestions: EditSuggestionDto[], content: unknown[] = [p("a"), p("b"), p("c")]) {
    vi.useFakeTimers();
    const editor = createTestEditor(content);
    editor.mount(document.createElement("div"));
    const reread = vi.fn();
    const hook = renderHook(({ list }) => useIntactPlaces(editor, list, reread), { initialProps: { list: suggestions } });
    return { editor, reread, ids: () => [...hook.result.current], ...hook };
  }

  it("a changed place goes at once and the list is asked for once, after the typing pauses", () => {
    const h = setup([suggestion("1"), suggestion("2", { baseIds: ["b"] })]);
    expect(h.ids()).toEqual(["1", "2"]);
    act(() => void h.editor.updateBlock("a", { content: "a1" }));
    expect(h.ids()).toEqual(["2"]);
    act(() => void vi.advanceTimersByTime(REREAD_DELAY_MS - 1));
    act(() => void h.editor.updateBlock("a", { content: "a12" }));
    act(() => void vi.advanceTimersByTime(REREAD_DELAY_MS - 1));
    expect(h.reread).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(h.reread).toHaveBeenCalledTimes(1);
  });

  it("a list that comes back unchanged doesn't make the new text the one to compare with", () => {
    const list = [suggestion("1")];
    const h = setup(list);
    act(() => void h.editor.updateBlock("a", { content: "a1" }));
    h.rerender({ list: [...list] });
    expect(h.ids()).toEqual([]);
    act(() => void h.editor.updateBlock("a", { content: "a" }));
    expect(h.ids()).toEqual(["1"]);
    act(() => void vi.advanceTimersByTime(REREAD_DELAY_MS * 2));
    expect(h.reread).not.toHaveBeenCalled();
  });

  it("one the list already calls stale is asked about again once the change is undone", () => {
    const h = setup([suggestion("1")]);
    act(() => void h.editor.updateBlock("a", { content: "a1" }));
    h.rerender({ list: [suggestion("1", { stale: true })] });
    act(() => void vi.advanceTimersByTime(REREAD_DELAY_MS * 2));
    expect(h.reread).not.toHaveBeenCalled();
    act(() => void h.editor.updateBlock("a", { content: "a" }));
    act(() => void vi.advanceTimersByTime(REREAD_DELAY_MS));
    expect(h.reread).toHaveBeenCalledTimes(1);
    h.rerender({ list: [suggestion("1")] });
    expect(h.ids()).toEqual(["1"]);
  });

  it("one made again is compared with the text as it is then", () => {
    const h = setup([suggestion("1")]);
    act(() => void h.editor.updateBlock("a", { content: "a1" }));
    h.rerender({ list: [suggestion("1", { blocks: [p("x")] })] });
    expect(h.ids()).toEqual(["1"]);
  });

  it("a change elsewhere leaves it, and asks for nothing", () => {
    const h = setup([suggestion("1")]);
    act(() => void h.editor.updateBlock("c", { content: "c1" }));
    act(() => void vi.advanceTimersByTime(REREAD_DELAY_MS));
    expect(h.ids()).toEqual(["1"]);
    expect(h.reread).not.toHaveBeenCalled();
  });

  it("a block put inside the range, or between the neighbours of an insertion, changes the place", () => {
    const h = setup([suggestion("1", { baseIds: ["a", "b"] }), suggestion("2", { kind: "insert", baseIds: [], prevId: "a", nextId: "b" }), suggestion("3", { baseIds: ["c"] })]);
    expect(h.ids()).toEqual(["1", "2", "3"]);
    act(() => void h.editor.insertBlocks([p("n") as never], "a", "after"));
    expect(h.ids()).toEqual(["3"]);
  });

  it("a stale one is never intact, whatever the note says", () => {
    const h = setup([suggestion("1", { stale: true })]);
    expect(h.ids()).toEqual([]);
    act(() => void vi.advanceTimersByTime(REREAD_DELAY_MS));
    expect(h.reread).not.toHaveBeenCalled();
  });

  it("a block that isn't in the note yet: drawn once it arrives", () => {
    const h = setup([suggestion("1", { baseIds: ["late"] })]);
    expect(h.ids()).toEqual([]);
    act(() => void h.editor.insertBlocks([p("late") as never], "c", "after"));
    expect(h.ids()).toEqual(["1"]);
  });

  it("an insertion into an empty note needs it to be empty", () => {
    const h = setup([suggestion("1", { kind: "insert", baseIds: [] })], [{ id: "a", type: "paragraph" }]);
    expect(h.ids()).toEqual(["1"]);
    act(() => void h.editor.updateBlock("a", { content: "typed" }));
    expect(h.ids()).toEqual([]);
  });
});

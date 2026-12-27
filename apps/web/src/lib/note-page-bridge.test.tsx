import { describe, expect, it, vi } from "vitest";
import { act, render, renderHook } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import type { BlockAnchorApi } from "@/hooks/block-anchor-context";
import { openNotePage } from "@/test/open-note-page";
import type { NotePageControls } from "./note-page-controls";
import {
  findOpenNotePage,
  leaveOpenPages,
  NotePageBridgeContext,
  useNotePageRegistry,
  useRegisterNotePage,
  type NotePageRegistry,
} from "./note-page-bridge";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function anchorsFor(currentNoteId: string | null): BlockAnchorApi {
  return { currentNoteId, requestAnchor: () => {}, scrollToTop: () => {} };
}

function controlsFor(noteId: string, side: NotePageControls["side"] = "first"): NotePageControls {
  const { anchors: _anchors, ...controls } = openNotePage({ noteId, side });
  return controls;
}

const ids = (registry: NotePageRegistry) => registry.pages.map((page) => `${page.side}:${page.noteId}`);

describe("useNotePageRegistry", () => {
  it("lists the first view before the second whatever the order they registered in, each with its own anchors", () => {
    const { result } = renderHook(() => useNotePageRegistry());
    const second = anchorsFor(B);
    act(() => void result.current.bridge.register("second", { controls: controlsFor(B, "second"), anchors: second }));
    act(() => void result.current.bridge.register("first", { controls: controlsFor(A), anchors: anchorsFor(A) }));
    expect(ids(result.current)).toEqual([`first:${A}`, `second:${B}`]);
    expect(result.current.pages[1]!.anchors).toBe(second);
    expect(result.current.firstAnchors.currentNoteId).toBe(A);
  });

  it("unregistering the first leaves the second; the shell's anchors fall back to none", () => {
    const { result } = renderHook(() => useNotePageRegistry());
    let unregisterFirst = () => {};
    act(() => {
      unregisterFirst = result.current.bridge.register("first", { controls: controlsFor(A), anchors: anchorsFor(A) });
    });
    act(() => void result.current.bridge.register("second", { controls: controlsFor(B, "second"), anchors: anchorsFor(B) }));
    act(() => unregisterFirst());
    expect(ids(result.current)).toEqual([`second:${B}`]);
    expect(result.current.firstAnchors.currentNoteId).toBeNull();
  });

  it("a stale clean-up does not clear the newer entry of the same side", () => {
    const { result } = renderHook(() => useNotePageRegistry());
    let unregisterOld = () => {};
    act(() => {
      unregisterOld = result.current.bridge.register("first", { controls: controlsFor(A), anchors: anchorsFor(A) });
    });
    act(() => void result.current.bridge.register("first", { controls: controlsFor(B), anchors: anchorsFor(B) }));
    act(() => unregisterOld());
    expect(ids(result.current)).toEqual([`first:${B}`]);
    expect(result.current.firstAnchors.currentNoteId).toBe(B);
  });

  it("a view still resolving its note is not listed, but its anchors are the shell's", () => {
    const { result } = renderHook(() => useNotePageRegistry());
    act(() => void result.current.bridge.register("first", { controls: null, anchors: anchorsFor(null) }));
    expect(result.current.pages).toEqual([]);
    act(() => void result.current.bridge.register("first", { controls: controlsFor(A), anchors: anchorsFor(A) }));
    expect(ids(result.current)).toEqual([`first:${A}`]);
  });
});

describe("useRegisterNotePage", () => {
  function Shell({ children, registry }: { children: ReactNode; registry: { current: NotePageRegistry | null } }) {
    const value = useNotePageRegistry();
    registry.current = value;
    return <NotePageBridgeContext.Provider value={value.bridge}>{children}</NotePageBridgeContext.Provider>;
  }

  function View({ side, noteId }: { side: NotePageControls["side"]; noteId: string }) {
    const [controls] = useState(() => controlsFor(noteId, side));
    const [anchors] = useState(() => anchorsFor(noteId));
    useRegisterNotePage(side, controls, anchors);
    return null;
  }

  it("each view keeps its own entry: unmounting the first leaves the second registered", () => {
    const registry: { current: NotePageRegistry | null } = { current: null };
    const { rerender } = render(
      <Shell registry={registry}>
        <View key="first" side="first" noteId={A} />
        <View key="second" side="second" noteId={B} />
      </Shell>,
    );
    expect(ids(registry.current!)).toEqual([`first:${A}`, `second:${B}`]);
    rerender(
      <Shell registry={registry}>
        <View key="second" side="second" noteId={B} />
      </Shell>,
    );
    expect(ids(registry.current!)).toEqual([`second:${B}`]);
  });
});

describe("findOpenNotePage", () => {
  it("finds the page by note id, in any letter case, on either side; undefined for a note that isn't open", () => {
    const pages = [openNotePage({ noteId: A }), openNotePage({ noteId: B, side: "second" })];
    expect(findOpenNotePage(pages, B)?.side).toBe("second");
    expect(findOpenNotePage(pages, A.toUpperCase())?.side).toBe("first");
    expect(findOpenNotePage(pages, "cccccccc-cccc-4ccc-8ccc-cccccccccccc")).toBeUndefined();
    expect(findOpenNotePage([], A)).toBeUndefined();
  });
});

describe("leaveOpenPages", () => {
  it("every open page leaving: home once, no page leaves on its own", () => {
    const first = openNotePage({ noteId: A, leave: vi.fn() });
    const second = openNotePage({ noteId: B, side: "second", leave: vi.fn() });
    const goHome = vi.fn();
    leaveOpenPages([first, second], [second, first], goHome);
    expect(goHome).toHaveBeenCalledTimes(1);
    expect(first.leave).not.toHaveBeenCalled();
    expect(second.leave).not.toHaveBeenCalled();
  });

  it("the only open page leaving: home once", () => {
    const only = openNotePage({ noteId: A, leave: vi.fn() });
    const goHome = vi.fn();
    leaveOpenPages([only], [only], goHome);
    expect(goHome).toHaveBeenCalledTimes(1);
    expect(only.leave).not.toHaveBeenCalled();
  });

  it("some of the open pages leaving: each of those leaves on its own, no home", () => {
    const first = openNotePage({ noteId: A, leave: vi.fn() });
    const second = openNotePage({ noteId: B, side: "second", leave: vi.fn() });
    const goHome = vi.fn();
    leaveOpenPages([first, second], [first], goHome);
    expect(first.leave).toHaveBeenCalledTimes(1);
    expect(second.leave).not.toHaveBeenCalled();
    expect(goHome).not.toHaveBeenCalled();
  });

  it("nothing leaving: nothing happens", () => {
    const only = openNotePage({ noteId: A, leave: vi.fn() });
    const goHome = vi.fn();
    leaveOpenPages([only], [], goHome);
    expect(goHome).not.toHaveBeenCalled();
    expect(only.leave).not.toHaveBeenCalled();
  });
});

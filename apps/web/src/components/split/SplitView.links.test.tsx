import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { AppShellLayout } from "@/components/AppShellLayout";
import { SPLIT_DIVIDER, SPLIT_NOTE_MIN_WIDTH } from "@/lib/split-layout";
import { paneAnchorState, type PaneAnchor } from "@/lib/split-open-plan";
import { stubLayoutTier } from "@/test/layout-tier";

vi.mock("@/components/AppShell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div data-testid="shell">{children}</div>,
}));

const size = vi.hoisted(() => ({ width: 0, height: 0 }));
vi.mock("@/components/split/use-element-size", () => ({
  useElementSize: (el: HTMLElement | null) => (el ? { width: size.width, height: size.height } : { width: 0, height: 0 }),
}));

const seen = vi.hoisted(() => [] as { side: string; noteId: string | undefined; initialAnchor: unknown }[]);
vi.mock("@/pages/note-view/NoteView", () => ({
  NoteView: ({ side, noteId, initialAnchor }: { side: string; noteId: string | undefined; initialAnchor?: unknown }) => {
    seen.push({ side, noteId, initialAnchor });
    return <p>{`${side}:${noteId ?? "none"}`}</p>;
  },
}));

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";

function renderAt(entry: string | { pathname: string; search: string; state: unknown }) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<AppShellLayout />}>
          <Route path="/notes/:ref" element={<p>route page</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const secondViews = () => seen.filter((view) => view.side === "second");

describe("SplitView and the second view's links", () => {
  beforeEach(() => {
    stubLayoutTier("docked");
    size.width = 2 * SPLIT_NOTE_MIN_WIDTH + SPLIT_DIVIDER + 200;
    size.height = 900;
    seen.length = 0;
  });
  afterEach(() => cleanup());

  it("hands the anchor named in the address's state to the second view", async () => {
    const anchor: PaneAnchor = { noteId: B, blockId: "sec", findText: "needle" };
    renderAt({ pathname: `/notes/${A}`, search: `?pane=${B}`, state: paneAnchorState(anchor) });
    await screen.findByText(`second:${B}`);
    expect(secondViews().at(-1)).toEqual({ side: "second", noteId: B, initialAnchor: anchor });
  });

  it("does not hand over an anchor that names another note", async () => {
    renderAt({ pathname: `/notes/${A}`, search: `?pane=${B}`, state: paneAnchorState({ noteId: C, blockId: "sec" }) });
    await screen.findByText(`second:${B}`);
    expect(secondViews().every((view) => view.initialAnchor === undefined)).toBe(true);
  });

  it("gives the second view no note when a hand-edited address names the routed note on both sides", async () => {
    renderAt(`/notes/${A.toUpperCase()}?pane=${A}`);
    await act(async () => {});
    expect(secondViews().some((view) => view.noteId !== undefined)).toBe(false);
  });
});

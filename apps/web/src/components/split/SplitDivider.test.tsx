import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType, useParams } from "react-router";
import { AppShellLayout } from "@/components/AppShellLayout";
import { NOTE_ROUTE_PATTERNS } from "@/lib/phone-list";
import { SPLIT_DIVIDER, SPLIT_NOTE_MIN_HEIGHT, SPLIT_NOTE_MIN_WIDTH } from "@/lib/split-layout";
import { noteParamsKey } from "@/lib/split-pane";
import { SPLIT_RATIO_STORAGE_KEYS } from "@/lib/split-ratio";
import { NoteView } from "@/pages/note-view/NoteView";
import { stubLayoutTier } from "@/test/layout-tier";
import { SPLIT_DIVIDER_STEP } from "./SplitDivider";

vi.mock("@/components/AppShell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div data-testid="shell">{children}</div>,
}));

const providers = vi.hoisted(() => ({ created: [] as { destroy: () => void }[] }));
vi.mock("@hocuspocus/provider", async () => {
  const { Awareness } = await import("y-protocols/awareness");
  const { vi: hoistedVi } = await import("vitest");
  return {
    HocuspocusProvider: class {
      configuration: unknown;
      awareness: unknown;
      synced = false;
      disconnect = hoistedVi.fn();
      connect = hoistedVi.fn();
      destroy = hoistedVi.fn();
      constructor(configuration: { document: import("yjs").Doc }) {
        this.configuration = configuration;
        this.awareness = new Awareness(configuration.document);
        providers.created.push(this);
      }
      on() {
        return this;
      }
    },
  };
});

// The root's size, as the browser would measure it; any other element measures 0.
const size = vi.hoisted(() => ({ width: 0, height: 0, listeners: new Set<() => void>() }));
vi.mock("@/components/split/use-element-size", async () => {
  const React = await import("react");
  const subscribe = (listener: () => void) => {
    size.listeners.add(listener);
    return () => size.listeners.delete(listener);
  };
  return {
    useElementSize: (el: HTMLElement | null) => {
      const snapshot = React.useSyncExternalStore(subscribe, () => `${size.width}x${size.height}`);
      const [width, height] = snapshot.split("x").map(Number);
      return el?.querySelector(':scope > div > [data-split-side="first"]') ? { width, height } : { width: 0, height: 0 };
    },
  };
});

const views = vi.hoisted(() => ({ mounts: { first: 0, second: 0 }, renders: { first: 0, second: 0 }, saved: [] as string[] }));
vi.mock("@/pages/note-view/NoteView", async () => {
  const React = await import("react");
  const { useRegisterNotePage } = await import("@/lib/note-page-bridge");
  const { NO_BLOCK_ANCHOR } = await import("@/hooks/block-anchor-context");
  const { acquireNoteConnection } = await import("@/collab/note-connection");
  const { useIsActiveView } = await import("@/components/split/split-view-context");
  type Props = { side: "first" | "second"; noteId: string | undefined; paramsKey?: string; leavingRef: { current: boolean } };
  function NoteViewStub({ side, noteId, paramsKey, leavingRef }: Props) {
    views.renders[side] += 1;
    React.useEffect(() => {
      views.mounts[side] += 1;
    }, [side]);
    // As `useCollab` does: one editor holder per note, released when the view's note changes.
    React.useEffect(() => {
      if (noteId === undefined) return;
      const handle = acquireNoteConnection(noteId, { kind: "editor", onUnauthorized: () => {} });
      return () => handle.release();
    }, [noteId]);
    const leave = React.useCallback(() => {}, []);
    const controls = React.useMemo(
      () =>
        noteId === undefined
          ? null
          : { side, paramsKey, noteId, state: { phase: "connected", role: "owner" } as const, leavingRef, openEdits: () => {}, openReferences: () => {}, leave },
      [side, paramsKey, noteId, leavingRef, leave],
    );
    useRegisterNotePage(side, controls, NO_BLOCK_ANCHOR);
    // As the view's Ctrl+S does: only the active view acts.
    const active = useIsActiveView(side);
    const activeRef = React.useRef(active);
    activeRef.current = active;
    React.useEffect(() => {
      const onKey = (event: KeyboardEvent) => {
        if (event.ctrlKey && event.key === "s" && activeRef.current && noteId !== undefined) views.saved.push(noteId);
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [noteId]);
    if (noteId === undefined) return <p>{`loading ${side}`}</p>;
    return <input data-note-title-input="" aria-label={`${side} title`} value={noteId} readOnly />;
  }
  return { NoteView: NoteViewStub };
});

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const BY_PATH: Record<string, string> = { "n:alice/a": A, "n:alice/b": B };
const ROW_W = 2 * SPLIT_NOTE_MIN_WIDTH + SPLIT_DIVIDER;
const STACK_H = 2 * SPLIT_NOTE_MIN_HEIGHT + SPLIT_DIVIDER;

/** Stands in for the route layer: the view sees no note id while the params resolve, as with the real page. */
function FirstPage() {
  const params = useParams();
  const key = noteParamsKey(params);
  const target = key.startsWith("ref:") ? key.slice("ref:".length).toLowerCase() : BY_PATH[key];
  const [resolved, setResolved] = useState<{ key: string; id: string } | null>(null);
  useEffect(() => {
    if (target !== undefined) setResolved({ key, id: target });
  }, [key, target]);
  const leavingRef = useRef(false);
  return (
    <NoteView
      side="first"
      noteId={resolved?.key === key ? resolved.id : undefined}
      paramsKey={key}
      resolveError={null}
      resolveRef={undefined}
      presenting={false}
      isNavigatingAway={() => false}
      leavingRef={leavingRef}
    />
  );
}

function NavHandle() {
  const location = useLocation();
  const type = useNavigationType();
  const navigate = useNavigate();
  nav.go = (to) => void navigate(to);
  return <p data-testid="url" data-type={type}>{`${location.pathname}${location.search}${location.hash}`}</p>;
}
const nav: { go: (to: string) => void } = { go: () => {} };

function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<AppShellLayout />}>
          {NOTE_ROUTE_PATTERNS.map((path) => (
            <Route key={path} path={path} element={<FirstPage />} />
          ))}
        </Route>
      </Routes>
      <NavHandle />
    </MemoryRouter>,
  );
}

function setSize(width: number, height: number) {
  act(() => {
    size.width = width;
    size.height = height;
    for (const listener of [...size.listeners]) listener();
  });
}

const divider = () => screen.getByRole("separator", { name: "Resize the two notes" });
const secondPart = () => document.querySelector<HTMLElement>('[data-split-side="second"]')!;
const root = () => document.querySelector<HTMLElement>('[data-split-side="first"]')!.parentElement!.parentElement!;
const url = () => screen.getByTestId("url");
const stored = (orientation: "row" | "stacked") => window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEYS[orientation]);
/** The first note's share: it grows by 1 and the second by the returned value's complement. */
const firstShare = () => 1 / (1 + Number(secondPart().style.flexGrow));

async function openBoth(entry = `/n/alice/a?pane=${B}`) {
  renderAt(entry);
  await screen.findByLabelText("second title");
  await screen.findByLabelText("first title");
}

describe("the compare view's divider", () => {
  beforeEach(() => {
    stubLayoutTier("docked");
    size.width = 1440;
    size.height = 900;
    views.mounts = { first: 0, second: 0 };
    views.renders = { first: 0, second: 0 };
    views.saved = [];
    providers.created = [];
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("side by side: a vertical separator over the notes area, half and half by default", async () => {
    await openBoth();
    const content = 1440 - SPLIT_DIVIDER;
    expect(divider()).toHaveAttribute("aria-orientation", "vertical");
    expect(divider()).toHaveAttribute("aria-valuenow", String(Math.round(content / 2)));
    expect(divider()).toHaveAttribute("aria-valuemin", String(SPLIT_NOTE_MIN_WIDTH));
    expect(divider()).toHaveAttribute("aria-valuemax", String(content - SPLIT_NOTE_MIN_WIDTH));
    expect(divider()).toHaveAttribute("aria-valuetext", "50%");
    expect(divider()).toHaveAttribute("tabindex", "0");
    expect(divider().parentElement!.nextElementSibling).toBe(secondPart());
    expect(firstShare()).toBeCloseTo(0.5, 10);
  });

  it("a drag moves the notes live, writes the side-by-side ratio only on release, and neither remounts, re-renders nor reconnects a note, nor re-flows", async () => {
    await openBoth();
    const content = 1440 - SPLIT_DIVIDER;
    const renders = { ...views.renders };
    const created = providers.created.length;
    expect(created).toBe(2);

    fireEvent.pointerDown(divider(), { button: 0, pointerId: 1, clientX: 700 });
    fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 400 });
    const px = Math.round(content / 2) - 300;
    expect(divider()).toHaveAttribute("aria-valuenow", String(px));
    expect(firstShare()).toBeCloseTo(px / content, 6);
    expect(stored("row")).toBeNull();
    fireEvent.pointerUp(divider(), { pointerId: 1 });

    expect(stored("row")).toBe(String(Math.round((px / content) * 100) / 100));
    expect(stored("stacked")).toBeNull();
    expect(root()).toHaveAttribute("data-split-layout", "row");
    expect(views.mounts).toEqual({ first: 1, second: 1 });
    expect(views.renders).toEqual(renders);
    expect(providers.created).toHaveLength(created);
  });

  it("keeps each note at least as wide as side by side needs, in both directions", async () => {
    await openBoth();
    const content = 1440 - SPLIT_DIVIDER;
    fireEvent.pointerDown(divider(), { button: 0, pointerId: 1, clientX: 700 });
    fireEvent.pointerMove(divider(), { pointerId: 1, clientX: -2000 });
    expect(divider()).toHaveAttribute("aria-valuenow", String(SPLIT_NOTE_MIN_WIDTH));
    expect(firstShare() * content).toBeCloseTo(SPLIT_NOTE_MIN_WIDTH, 6);
    fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 4000 });
    expect(divider()).toHaveAttribute("aria-valuenow", String(content - SPLIT_NOTE_MIN_WIDTH));
    expect((1 - firstShare()) * content).toBeCloseTo(SPLIT_NOTE_MIN_WIDTH, 6);
    fireEvent.pointerUp(divider(), { pointerId: 1 });
  });

  it("arrow keys step it and write each step; up and down do nothing side by side; a double-click returns to half and half and clears the key", async () => {
    await openBoth();
    const content = 1440 - SPLIT_DIVIDER;
    const half = Math.round(content / 2);
    fireEvent.keyDown(divider(), { key: "ArrowRight" });
    expect(divider()).toHaveAttribute("aria-valuenow", String(half + SPLIT_DIVIDER_STEP));
    expect(stored("row")).toBe(String(Math.round(((half + SPLIT_DIVIDER_STEP) / content) * 100) / 100));
    fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    expect(divider()).toHaveAttribute("aria-valuenow", String(half - SPLIT_DIVIDER_STEP));
    fireEvent.keyDown(divider(), { key: "ArrowUp" });
    fireEvent.keyDown(divider(), { key: "ArrowDown" });
    expect(divider()).toHaveAttribute("aria-valuenow", String(half - SPLIT_DIVIDER_STEP));

    fireEvent.doubleClick(divider());
    expect(divider()).toHaveAttribute("aria-valuenow", String(half));
    expect(firstShare()).toBeCloseTo(0.5, 10);
    expect(stored("row")).toBeNull();
  });

  it("stacked: a horizontal separator driven by clientY and ArrowUp/ArrowDown, stored under its own key; ArrowLeft/ArrowRight do nothing", async () => {
    size.width = ROW_W - 1;
    await openBoth();
    expect(root()).toHaveAttribute("data-split-layout", "stacked");
    const content = 900 - SPLIT_DIVIDER;
    const half = Math.round(content / 2);
    expect(divider()).toHaveAttribute("aria-orientation", "horizontal");
    expect(divider()).toHaveAttribute("aria-valuemin", String(SPLIT_NOTE_MIN_HEIGHT));
    expect(divider()).toHaveAttribute("aria-valuemax", String(content - SPLIT_NOTE_MIN_HEIGHT));
    expect(divider().parentElement).toHaveClass("h-3");

    fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    fireEvent.keyDown(divider(), { key: "ArrowRight" });
    expect(divider()).toHaveAttribute("aria-valuenow", String(half));
    expect(stored("stacked")).toBeNull();

    fireEvent.keyDown(divider(), { key: "ArrowDown" });
    expect(divider()).toHaveAttribute("aria-valuenow", String(half + SPLIT_DIVIDER_STEP));
    fireEvent.keyDown(divider(), { key: "ArrowUp" });
    fireEvent.keyDown(divider(), { key: "ArrowUp" });
    expect(divider()).toHaveAttribute("aria-valuenow", String(half - SPLIT_DIVIDER_STEP));
    expect(stored("stacked")).toBe(String(Math.round(((half - SPLIT_DIVIDER_STEP) / content) * 100) / 100));

    fireEvent.pointerDown(divider(), { button: 0, pointerId: 1, clientX: 0, clientY: 400 });
    fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 900, clientY: -2000 });
    fireEvent.pointerUp(divider(), { pointerId: 1 });
    expect(divider()).toHaveAttribute("aria-valuenow", String(SPLIT_NOTE_MIN_HEIGHT));
    expect(firstShare() * content).toBeCloseTo(SPLIT_NOTE_MIN_HEIGHT, 6);
    expect(stored("stacked")).toBe(String(Math.round((SPLIT_NOTE_MIN_HEIGHT / content) * 100) / 100));

    fireEvent.doubleClick(divider());
    expect(stored("stacked")).toBeNull();
    expect(stored("row")).toBeNull();
  });

  it("each orientation shows its own remembered ratio, and a re-flow brings it back", async () => {
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEYS.row, "0.6");
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEYS.stacked, "0.4");
    await openBoth();
    expect(firstShare()).toBeCloseTo(0.6, 6);
    setSize(ROW_W - 1, STACK_H + 300);
    expect(firstShare()).toBeCloseTo(0.4, 6);
    setSize(1440, 900);
    expect(firstShare()).toBeCloseTo(0.6, 6);
  });

  it("a remembered ratio that no longer fits is shown clamped and left as stored; it shows again when there is room", async () => {
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEYS.row, "0.2");
    await openBoth();
    expect(divider()).toHaveAttribute("aria-valuenow", String(SPLIT_NOTE_MIN_WIDTH));
    expect(firstShare() * (1440 - SPLIT_DIVIDER)).toBeCloseTo(SPLIT_NOTE_MIN_WIDTH, 6);
    expect(stored("row")).toBe("0.2");

    setSize(3000, 900);
    expect(firstShare()).toBeCloseTo(0.2, 6);
    expect(stored("row")).toBe("0.2");
  });

  it("the swap button replaces the URL with the two notes exchanged and no hash, keeps the ratio, and reconnects neither note", async () => {
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEYS.row, "0.6");
    await openBoth(`/n/alice/a?pane=${B}#b-x`);
    expect(providers.created).toHaveLength(2);
    const [first, second] = providers.created;

    fireEvent.click(screen.getByRole("button", { name: "Swap" }));
    await waitFor(() => expect(screen.getByLabelText("first title")).toHaveValue(B));
    expect(screen.getByLabelText("second title")).toHaveValue(A);
    expect(url()).toHaveTextContent(new RegExp(`^/notes/${B}\\?pane=${A}$`));
    expect(url()).toHaveAttribute("data-type", "REPLACE");
    expect(views.mounts).toEqual({ first: 1, second: 1 });
    expect(firstShare()).toBeCloseTo(0.6, 6);
    expect(stored("row")).toBe("0.6");

    expect(providers.created).toHaveLength(2);
    expect(first!.destroy).not.toHaveBeenCalled();
    expect(second!.destroy).not.toHaveBeenCalled();
  });

  it("swapping twice brings the notes back, still on the same two connections", async () => {
    await openBoth();
    fireEvent.click(screen.getByRole("button", { name: "Swap" }));
    await waitFor(() => expect(screen.getByLabelText("first title")).toHaveValue(B));
    await waitFor(() => expect(screen.getByRole("button", { name: "Swap" })).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(screen.getByRole("button", { name: "Swap" }));
    await waitFor(() => expect(screen.getByLabelText("first title")).toHaveValue(A));
    expect(screen.getByLabelText("second title")).toHaveValue(B);
    expect(providers.created).toHaveLength(2);
  });

  it("the swap button keeps keyboard focus across a swap", async () => {
    await openBoth();
    const swap = screen.getByRole("button", { name: "Swap" });
    // jsdom has no focus fixup, so pin what causes it in a browser: the button turning `disabled` while focused.
    const changes: (string | null)[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) changes.push(record.attributeName);
    });
    observer.observe(swap, { attributes: true, attributeFilter: ["disabled", "aria-disabled"] });
    swap.focus();
    fireEvent.click(swap);
    expect(swap).not.toBeDisabled();
    await waitFor(() => expect(screen.getByLabelText("first title")).toHaveValue(B));
    await waitFor(() => expect(swap).not.toHaveAttribute("aria-disabled"));
    observer.disconnect();
    // The swap did make it unavailable for a moment, so the case was exercised.
    expect(changes).toContain("aria-disabled");
    expect(changes).not.toContain("disabled");
    expect(document.activeElement).toBe(swap);
  });

  it("after a swap the note last pressed in stays the active one, now on the other side", async () => {
    await openBoth();
    fireEvent.pointerDown(screen.getByLabelText("second title"));
    fireEvent.click(screen.getByRole("button", { name: "Swap" }));
    await waitFor(() => expect(screen.getByLabelText("first title")).toHaveValue(B));
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
    });
    expect(views.saved).toEqual([B]);
  });

  it("a press without movement, or a key at the end of the range, leaves a remembered ratio that no longer fits as stored", async () => {
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEYS.row, "0.2");
    await openBoth();
    fireEvent.pointerDown(divider(), { button: 0, pointerId: 1, clientX: 400 });
    fireEvent.pointerUp(divider(), { pointerId: 1 });
    fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    fireEvent.keyDown(divider(), { key: "Home" });
    expect(divider()).toHaveAttribute("aria-valuenow", String(SPLIT_NOTE_MIN_WIDTH));
    expect(stored("row")).toBe("0.2");
  });

  it("a drag held at the limit keeps showing the remembered ratio once there is room", async () => {
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEYS.row, "0.2");
    await openBoth();
    fireEvent.pointerDown(divider(), { button: 0, pointerId: 1, clientX: 400 });
    fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 100 });
    fireEvent.pointerUp(divider(), { pointerId: 1 });
    expect(stored("row")).toBe("0.2");
    setSize(3000, 900);
    expect(firstShare()).toBeCloseTo(0.2, 6);
  });

  it("at exactly the side-by-side width the divider is focusable but inert, and a double-click still resets", async () => {
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEYS.row, "0.3");
    size.width = ROW_W;
    await openBoth();
    expect(root()).toHaveAttribute("data-split-layout", "row");
    expect(divider()).toHaveAttribute("tabindex", "0");
    expect(divider()).toHaveAttribute("aria-valuemin", String(SPLIT_NOTE_MIN_WIDTH));
    expect(divider()).toHaveAttribute("aria-valuemax", String(SPLIT_NOTE_MIN_WIDTH));
    expect(divider()).toHaveAttribute("aria-valuenow", String(SPLIT_NOTE_MIN_WIDTH));
    expect(secondPart().style.flexGrow).toBe("1");
    fireEvent.keyDown(divider(), { key: "ArrowRight" });
    fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    fireEvent.pointerDown(divider(), { button: 0, pointerId: 1, clientX: 400 });
    fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 900 });
    fireEvent.pointerUp(divider(), { pointerId: 1 });
    expect(secondPart().style.flexGrow).toBe("1");
    expect(stored("row")).toBe("0.3");

    fireEvent.doubleClick(divider());
    expect(stored("row")).toBeNull();
  });

  it("the swap button is disabled while the first note is still opening", async () => {
    renderAt(`/n/alice/unknown?pane=${B}`);
    await screen.findByLabelText("second title");
    expect(screen.getByText("loading first")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Swap" })).toHaveAttribute("aria-disabled", "true");
  });

  it("the swap button sits beside the divider in both orientations, its icon turned for stacked", async () => {
    await openBoth();
    const swap = () => screen.getByRole("button", { name: "Swap" });
    expect(swap().querySelector("svg")).not.toHaveClass("rotate-90");
    setSize(ROW_W - 1, STACK_H);
    expect(swap().querySelector("svg")).toHaveClass("rotate-90");
    expect(divider().parentElement!.contains(swap())).toBe(true);
    expect(divider().contains(swap())).toBe(false);
  });
});

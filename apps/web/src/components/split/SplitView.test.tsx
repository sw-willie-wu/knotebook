import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { MemoryRouter, NavigationType, Route, Routes, useLocation, useNavigate, useNavigationType, useParams, type Location } from "react-router";
import { AppShellLayout } from "@/components/AppShellLayout";
import { COARSE_POINTER_QUERY } from "@/lib/layout-tiers";
import { useOpenNotePages } from "@/lib/note-page-bridge";
import { NOTE_ROUTE_PATTERNS } from "@/lib/phone-list";
import { RealLocationContext } from "@/lib/real-location";
import { SPLIT_DIVIDER, SPLIT_NOTE_MIN_HEIGHT, SPLIT_NOTE_MIN_WIDTH, SPLIT_PANEL_GAP } from "@/lib/split-layout";
import { noteParamsKey } from "@/lib/split-pane";
import { VERSIONS_PANEL_WIDTH_DEFAULT } from "@/components/versions/versions-panel-width";
import { NoteView } from "@/pages/note-view/NoteView";
import { stubLayoutTier } from "@/test/layout-tier";

vi.mock("@/components/AppShell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div data-testid="shell">{children}</div>,
}));

// The root's size, as the browser would measure it; any other element measures 0, so a layout read from another element shows.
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

const views = vi.hoisted(() => ({
  mounts: { first: 0, second: 0 },
  seen: [] as { side: string; noteId: string | undefined }[],
  opened: [] as string[],
  failing: null as string | null,
}));
vi.mock("@/pages/note-view/NoteView", async () => {
  const React = await import("react");
  const { useRegisterNotePage } = await import("@/lib/note-page-bridge");
  const { NO_BLOCK_ANCHOR } = await import("@/hooks/block-anchor-context");
  const { useSplitView } = await import("@/components/split/split-view-context");
  const { useSplitPanelHost } = await import("@/lib/split-panel-host");
  const { focusNoteTitle } = await import("@/components/split/focus-note-title");
  const { useSplitNoteActions } = await import("@/components/split/use-split-note-actions");
  type Props = { side: "first" | "second"; noteId: string | undefined; paramsKey?: string; leavingRef: { current: boolean } };
  function NoteViewStub({ side, noteId, paramsKey, leavingRef }: Props) {
    React.useEffect(() => {
      views.mounts[side] += 1;
    }, [side]);
    views.seen.push({ side, noteId });
    React.useEffect(() => {
      if (noteId !== undefined) views.opened.push(`${side}:${noteId}`);
    }, [side, noteId]);
    // From an effect, so the compare code has already reported its layout when the error reaches the boundary.
    React.useEffect(() => {
      if (side === "second" && noteId !== undefined && noteId === views.failing) throw new Error("second view failed");
    }, [side, noteId]);
    const leave = React.useCallback(() => {}, []);
    const controls = React.useMemo(
      () =>
        noteId === undefined
          ? null
          : { side, paramsKey, noteId, state: { phase: "connected", role: "owner" } as const, leavingRef, openEdits: () => {}, openReferences: () => {}, leave },
      [side, paramsKey, noteId, leavingRef, leave],
    );
    useRegisterNotePage(side, controls, NO_BLOCK_ANCHOR);
    const split = useSplitView();
    const host = useSplitPanelHost();
    const actions = useSplitNoteActions(side);
    const take = actions.takeTitleFocus;
    const headerRef = React.useCallback(
      (el: HTMLElement | null) => {
        if (el && noteId !== undefined && take(noteId)) focusNoteTitle(el);
      },
      [noteId, take],
    );
    if (noteId === undefined) return <p>{`loading ${side}`}</p>;
    return (
      <header ref={headerRef}>
        <input data-note-title-input="" aria-label={`${side} title`} value={noteId} readOnly />
        {split?.secondShown && (
          <button type="button" onClick={(event) => actions.close(event.currentTarget)}>
            {`close ${side}`}
          </button>
        )}
        <button type="button" onClick={() => host?.claimPanel(side)}>
          {`claim ${side}`}
        </button>
      </header>
    );
  }
  return { NoteView: NoteViewStub };
});

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";
const BY_PATH: Record<string, string> = { "n:alice/a": A, "n:alice/b": B, "n:alice/c": C };
const ROW_W = 2 * SPLIT_NOTE_MIN_WIDTH + SPLIT_DIVIDER;
const STACK_H = 2 * SPLIT_NOTE_MIN_HEIGHT + SPLIT_DIVIDER;

const page = { mounts: 0 };
/** Stands in for the route layer: the view sees no note id while the params resolve, as with the real page. */
function FirstPage() {
  const params = useParams();
  const key = noteParamsKey(params);
  const target = key.startsWith("ref:") ? key.slice("ref:".length).toLowerCase() : BY_PATH[key];
  const [resolved, setResolved] = useState<{ key: string; id: string } | null>(null);
  useEffect(() => {
    if (target !== undefined) setResolved({ key, id: target });
  }, [key, target]);
  useEffect(() => {
    page.mounts += 1;
  }, []);
  const leavingRef = useRef(false);
  return (
    <>
      <OpenPages />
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
    </>
  );
}

const nav: { go: (to: string, replace?: boolean) => void } = { go: () => {} };
function NavHandle() {
  const navigate = useNavigate();
  const location = useLocation();
  const type = useNavigationType();
  nav.go = (to, replace) => void navigate(to, { replace });
  return <p data-testid="url" data-type={type}>{`${location.pathname}${location.search}`}</p>;
}

function OpenPages() {
  const pages = useOpenNotePages();
  return <p data-testid="open-pages">{pages.map((p) => `${p.side}:${p.noteId}`).join(",")}</p>;
}

function renderAt(entry: string) {
  return render(routesAt(entry));
}

let queryClient = new QueryClient();

function routesAt(entry: string) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route element={<AppShellLayout />}>
            {NOTE_ROUTE_PATTERNS.map((path) => (
              <Route key={path} path={path} element={<FirstPage />} />
            ))}
            <Route path="/chat" element={<p>chat page</p>} />
            <Route path="/" element={<p>home</p>} />
          </Route>
        </Routes>
        <NavHandle />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function setSize(width: number, height: number) {
  act(() => {
    size.width = width;
    size.height = height;
    for (const listener of [...size.listeners]) listener();
  });
}

const firstPart = () => document.querySelector<HTMLElement>('[data-split-side="first"]')!;
const secondPart = () => document.querySelector<HTMLElement>('[data-split-side="second"]');
const url = () => screen.getByTestId("url");
const opened = (id: string) => views.opened.filter((entry) => entry.endsWith(`:${id}`)).length;

describe("SplitView", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // React reports a state update made while rendering another component here: the shell must hear from the compare code in an effect.
    consoleError = vi.spyOn(console, "error");
    stubLayoutTier("docked");
    size.width = 1440;
    size.height = 900;
    views.mounts = { first: 0, second: 0 };
    views.seen = [];
    views.opened = [];
    views.failing = null;
    page.mounts = 0;
    window.localStorage.clear();
  });
  afterEach(() => {
    const updatesInRender = consoleError.mock.calls.filter(([message]) => String(message).includes("Cannot update a component"));
    consoleError.mockRestore();
    expect(updatesInRender).toEqual([]);
    vi.unstubAllGlobals();
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 768 });
  });

  it("opening the second note keeps the routed page mounted and the wrappers' classes unchanged in row layout", async () => {
    renderAt("/n/alice/a");
    await screen.findByLabelText("first title");
    const firstClass = firstPart().className;
    const areaClass = firstPart().parentElement!.className;
    const rootClass = firstPart().parentElement!.parentElement!.className;
    expect(secondPart()).toBeNull();

    act(() => nav.go(`/n/alice/a?pane=${B}`));
    expect(await screen.findByLabelText("second title")).toHaveValue(B);
    expect(firstPart().parentElement!.parentElement).toHaveAttribute("data-split-layout", "row");
    expect(firstPart().className).toBe(firstClass);
    expect(firstPart().parentElement!.className).toBe(areaClass);
    expect(firstPart().parentElement!.parentElement!.className).toBe(rootClass);
    expect(page.mounts).toBe(1);
    expect(views.mounts.first).toBe(1);
    expect(screen.getByRole("region", { name: "First note" })).toBe(firstPart());
    expect(screen.getByRole("region", { name: "Second note" })).toBe(secondPart());
  });

  it("re-flows row to stacked and back as the area resizes, without remounting or reconnecting either note", async () => {
    renderAt(`/n/alice/a?pane=${B}`);
    await screen.findByLabelText("second title");
    const root = () => firstPart().parentElement!.parentElement!;
    expect(root()).toHaveAttribute("data-split-layout", "row");

    setSize(ROW_W - 1, STACK_H);
    expect(root()).toHaveAttribute("data-split-layout", "stacked");
    expect(firstPart().parentElement).toHaveClass("flex-col");
    setSize(ROW_W, STACK_H);
    expect(root()).toHaveAttribute("data-split-layout", "row");
    expect(firstPart().parentElement).not.toHaveClass("flex-col");

    expect(views.mounts).toEqual({ first: 1, second: 1 });
    expect(opened(A)).toBe(1);
    expect(opened(B)).toBe(1);
    expect(page.mounts).toBe(1);
  });

  it("a panel owned by the first note narrows the notes area by its shown width, and keeps it while the first note changes", async () => {
    const width = ROW_W + VERSIONS_PANEL_WIDTH_DEFAULT + SPLIT_PANEL_GAP;
    size.width = width - 1;
    renderAt(`/n/alice/a?pane=${B}`);
    await screen.findByLabelText("second title");
    const root = () => firstPart().parentElement!.parentElement!;
    expect(root()).toHaveAttribute("data-split-layout", "row");

    fireEvent.click(screen.getByRole("button", { name: "claim first" }));
    expect(root()).toHaveAttribute("data-split-layout", "stacked");

    const layouts: (string | null)[] = [];
    const observer = new MutationObserver(() => layouts.push(root().getAttribute("data-split-layout")));
    observer.observe(root(), { attributes: true, attributeFilter: ["data-split-layout"] });
    act(() => nav.go(`/n/alice/c?pane=${B}`));
    expect(await screen.findByLabelText("first title")).toHaveValue(C);
    observer.disconnect();
    expect(layouts.every((layout) => layout === "stacked")).toBe(true);
    expect(root()).toHaveAttribute("data-split-layout", "stacked");

    setSize(width, 900);
    expect(root()).toHaveAttribute("data-split-layout", "row");
  });

  it("too short for stacking: the second note stays mounted but hidden, the URL is kept, focus moves to the first title, and it returns on enlarging", async () => {
    renderAt(`/n/alice/a?pane=${B}`);
    const secondTitle = await screen.findByLabelText("second title");
    secondTitle.focus();

    setSize(ROW_W - 1, STACK_H - 1);
    expect(secondPart()).toHaveClass("hidden");
    expect(screen.getByLabelText("second title")).toBe(secondTitle);
    expect(document.activeElement).toBe(screen.getByLabelText("first title"));
    expect(url()).toHaveTextContent(`/n/alice/a?pane=${B}`);
    expect(screen.queryByRole("region", { name: "First note" })).toBeNull();
    expect(screen.queryByRole("button", { name: "close first" })).toBeNull();

    setSize(ROW_W - 1, STACK_H);
    expect(secondPart()).not.toHaveClass("hidden");
    expect(views.mounts.second).toBe(1);
    expect(opened(B)).toBe(1);
  });

  it("a malformed id opens nothing and is left in the URL", async () => {
    renderAt("/n/alice/a?pane=not-a-note");
    await screen.findByLabelText("first title");
    expect(secondPart()).toBeNull();
    expect(url()).toHaveTextContent("/n/alice/a?pane=not-a-note");
  });

  it("the second id naming the first note renders the second view without a note, hidden, and writes nothing", async () => {
    renderAt(`/n/alice/a?pane=${A.toUpperCase()}`);
    await screen.findByLabelText("first title");
    await waitFor(() => expect(views.seen.at(-1)).toEqual({ side: "second", noteId: undefined }));
    expect(secondPart()).toHaveClass("hidden");
    expect(screen.getByTestId("open-pages")).toHaveTextContent(`first:${A}`);
    expect(screen.getByTestId("open-pages").textContent).not.toContain("second");
    expect(views.opened.filter((entry) => entry.startsWith("first:"))).toEqual([`first:${A}`]);
    expect(url()).toHaveTextContent(`/n/alice/a?pane=${A.toUpperCase()}`);
    expect(url()).toHaveAttribute("data-type", "POP");
  });

  it("a URL replace that swaps the two notes never treats the second as the first note", async () => {
    renderAt(`/n/alice/a?pane=${B}`);
    await screen.findByLabelText("second title");
    views.seen = [];

    act(() => nav.go(`/n/alice/b?pane=${A}`, true));
    await waitFor(() => expect(screen.getByLabelText("first title")).toHaveValue(B));
    expect(screen.getByLabelText("second title")).toHaveValue(A);
    expect(views.seen.filter((entry) => entry.side === "second").every((entry) => entry.noteId !== undefined)).toBe(true);
    expect(secondPart()).not.toHaveClass("hidden");
    expect(views.mounts).toEqual({ first: 1, second: 1 });
  });

  it("changing the second id changes the second note in place", async () => {
    renderAt(`/n/alice/a?pane=${B}`);
    await screen.findByLabelText("second title");
    act(() => nav.go(`/n/alice/a?pane=${C}`));
    await waitFor(() => expect(screen.getByLabelText("second title")).toHaveValue(C));
    expect(views.mounts.second).toBe(1);
  });

  it("✕ on the second note pushes the URL without it and focuses the first title", async () => {
    renderAt(`/n/alice/a?pane=${B}#b-x`);
    await screen.findByLabelText("second title");
    fireEvent.click(screen.getByRole("button", { name: "close second" }));
    await waitFor(() => expect(secondPart()).toBeNull());
    expect(url()).toHaveTextContent(/^\/n\/alice\/a$/);
    expect(url()).toHaveAttribute("data-type", "PUSH");
    expect(document.activeElement).toBe(screen.getByLabelText("first title"));
    expect(views.mounts.first).toBe(1);
  });

  it("✕ on the first note pushes the second note's route, the second id never counting as the first note, and focuses its title", async () => {
    renderAt(`/n/alice/a?pane=${B}`);
    await screen.findByLabelText("second title");
    views.seen = [];
    fireEvent.click(screen.getByRole("button", { name: "close first" }));
    await waitFor(() => expect(screen.getByLabelText("first title")).toHaveValue(B));
    expect(url()).toHaveTextContent(new RegExp(`^/notes/${B}$`));
    expect(url()).toHaveAttribute("data-type", "PUSH");
    expect(secondPart()).toBeNull();
    expect(views.seen.filter((entry) => entry.side === "second").every((entry) => entry.noteId !== undefined)).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText("first title"));
    expect(views.mounts.first).toBe(1);
  });

  it("on a phone the second id is dropped with replace", async () => {
    stubLayoutTier("phone");
    renderAt(`/n/alice/a?q=1&pane=${B}`);
    await waitFor(() => expect(url()).toHaveTextContent(/^\/n\/alice\/a\?q=1$/));
    expect(url()).toHaveAttribute("data-type", "REPLACE");
    expect(secondPart()).toBeNull();
    expect(views.mounts.second).toBe(0);
  });

  it("on a phone the second id is kept while a modal route is open, and dropped once it closes", async () => {
    stubLayoutTier("phone");
    const modal = {
      location: { pathname: "/settings", search: "", hash: "", key: "modal", state: { backgroundLocation: {} } } as Location,
      navigationType: NavigationType.Push,
    };
    const { rerender } = render(<RealLocationContext.Provider value={modal}>{routesAt(`/n/alice/a?pane=${B}`)}</RealLocationContext.Provider>);
    await screen.findByLabelText("first title");
    expect(url()).toHaveTextContent(`/n/alice/a?pane=${B}`);
    rerender(<RealLocationContext.Provider value={null}>{routesAt(`/n/alice/a?pane=${B}`)}</RealLocationContext.Provider>);
    await waitFor(() => expect(url()).toHaveTextContent(/^\/n\/alice\/a$/));
  });

  it("a failing second view gives the first note back its full width, with no ✕ beside the error", async () => {
    consoleError.mockImplementation(() => {});
    views.failing = C;
    renderAt("/n/alice/a");
    await screen.findByLabelText("first title");
    // Opened on a mounted page, so the compare code measures the root and reports a row layout before the error.
    act(() => nav.go(`/n/alice/a?pane=${C}`));
    await screen.findByText("An unexpected error occurred.");
    expect(firstPart().parentElement!.parentElement).not.toHaveAttribute("data-split-layout");
    expect(screen.queryByRole("button", { name: "close first" })).toBeNull();
    expect(screen.queryByRole("region", { name: "First note" })).toBeNull();
  });

  it("an upper-case second id opens the note under its lower-case id", async () => {
    renderAt(`/n/alice/a?pane=${B.toUpperCase()}`);
    expect(await screen.findByLabelText("second title")).toHaveValue(B);
  });

  it("✕ on the second note builds on history when the router hasn't rendered the first note's canonical replace yet", async () => {
    renderAt(`/notes/${A}?pane=${B}`);
    const close = await screen.findByRole("button", { name: "close second" });
    act(() => {
      nav.go(`/n/alice/a?pane=${B}`, true); // the first note writing its canonical address
      fireEvent.click(close);               // same act: the rendered location is still /notes/A
    });
    await waitFor(() => expect(url()).toHaveTextContent(/^\/n\/alice\/a$/));
    expect(page.mounts).toBe(1);
  });

  it("a coarse pointer under 500 px high counts as a phone; the same pointer on a taller screen keeps the second note", async () => {
    stubLayoutTier("overlay", (query) => query === COARSE_POINTER_QUERY);
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 499 });
    renderAt(`/n/alice/a?pane=${B}`);
    await waitFor(() => expect(url()).toHaveTextContent(/^\/n\/alice\/a$/));
    expect(url()).toHaveAttribute("data-type", "REPLACE");

    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 500 });
    act(() => window.dispatchEvent(new Event("resize")));
    act(() => nav.go(`/n/alice/a?pane=${C}`));
    expect(await screen.findByLabelText("second title")).toHaveValue(C);
    expect(url()).toHaveTextContent(`?pane=${C}`);
  });

  it("off note routes the parameter does nothing", async () => {
    renderAt(`/chat?pane=${B}`);
    expect(await screen.findByText("chat page")).toBeInTheDocument();
    expect(secondPart()).toBeNull();
    expect(url()).toHaveTextContent(`/chat?pane=${B}`);
    expect(url()).toHaveAttribute("data-type", "POP");
  });
});

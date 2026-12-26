import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import * as Y from "yjs";
import i18n from "@/i18n";
import { VersionsProvider, useVersions, useVersionsController } from "@/lib/versions-context";
import { CommentsProvider, NOOP_COMMENTS } from "@/lib/comments-context";
import { ReferencesProvider, NOOP_REFERENCES } from "@/lib/references-context";
import { ChatPanelProvider, NOOP_CHAT_PANEL } from "@/lib/chat-panel-context";
import { PanelPlacementContext, type PanelPlacementMode } from "@/lib/panel-placement";
import { SplitPanelHostContext } from "@/lib/split-panel-host";
import { useSplitPanelHostState } from "@/lib/split-panel-host-state";
import { stubLayoutTier, type LayoutTier } from "@/test/layout-tier";
import { vid } from "@/test/version-fixtures";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { ThemeProvider } from "@/theme";
import {
  VERSIONS_PANEL_WIDTH_CSS_VAR,
  VERSIONS_PANEL_WIDTH_MIN,
  VERSIONS_PANEL_WIDTH_STORAGE_KEY,
  useVersionsPanelWidth,
} from "./versions/versions-panel-width";
import { __resetCornerStackForTests } from "./corner-stack-state";
import { NoteEditor } from "./NoteEditor";

const makeStub = vi.hoisted(() => async (testid: string) => {
  const { useSharedPanelWidth } = await import("@/components/versions/versions-panel-width");
  const { createElement } = await import("react");
  return function StubPanel(props: { width: number; onWidthChange: (px: number, commit: boolean) => void }) {
    const { asideRef, shownWidth } = useSharedPanelWidth(props.width, props.onWidthChange);
    return createElement("aside", { ref: asideRef, "data-testid": testid, "data-shown": shownWidth });
  };
});
vi.mock("@/components/comments/CommentsLazy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/comments/CommentsLazy")>()),
  CommentsPanel: await makeStub("comments-stub"),
}));
vi.mock("@/components/references/ReferencesLazy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/references/ReferencesLazy")>()),
  ReferencesPanel: await makeStub("references-stub"),
}));
vi.mock("@/components/chat/ChatLazy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/chat/ChatLazy")>()),
  ChatNotePanel: await makeStub("chat-stub"),
}));

const NOTE = "note-1";
const STORED = VERSIONS_PANEL_WIDTH_STORAGE_KEY;
const SLOTS = ["data-versions-panel-slot", "data-comments-panel-slot", "data-references-panel-slot", "data-chat-panel-slot"] as const;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/ai/actions" && method === "GET") return Promise.resolve(json({ actions: [] }));
      if (url === "/api/folders") return Promise.resolve(json(FOLDER_LIST_EMPTY));
      if (url === "/api/notes" && method === "GET") return Promise.resolve(json([]));
      if (url === `/api/notes/${NOTE}/versions?limit=50`) {
        return Promise.resolve(
          json({
            versions: [{ id: vid(1), seq: 1, kind: "manual", name: null, editors: [], baseSeq: null, base: null, createdAt: "2026-10-09T01:00:00.000Z" }],
            current: { baseSeq: null, base: null, dirty: false, nextSeq: 2, autoEnabled: true },
            nextBefore: null,
          }),
        );
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }),
  );
}

function OpenButton() {
  const v = useVersions();
  return (
    <button type="button" onClick={v.open}>
      host-open
    </button>
  );
}

interface HarnessProps {
  doc: Y.Doc;
  mode: PanelPlacementMode;
  mainWidth: number;
  hosted: boolean;
  allPanels: boolean;
  onKeyDown: (event: React.KeyboardEvent) => void;
}

function Harness({ doc, mode, mainWidth, hosted, allPanels, onKeyDown }: HarnessProps) {
  const versions = useVersionsController({ noteId: NOTE, enabled: true });
  const stored = useVersionsPanelWidth();
  const [hostElement, setHostElement] = useState<HTMLElement | null>(null);
  const host = useSplitPanelHostState({ stored, mainWidth, panelMin: VERSIONS_PANEL_WIDTH_MIN, widthVar: VERSIONS_PANEL_WIDTH_CSS_VAR, element: hostElement });
  const open = allPanels ? { enabled: true, panelOpen: true } : {};
  return (
    <VersionsProvider value={versions}>
      <CommentsProvider value={{ ...NOOP_COMMENTS, ...open }}>
        <ReferencesProvider value={{ ...NOOP_REFERENCES, ...open }}>
          <ChatPanelProvider value={{ ...NOOP_CHAT_PANEL, ...open }}>
            <SplitPanelHostContext.Provider value={hosted ? host.value : null}>
              <PanelPlacementContext.Provider value={mode}>
                <OpenButton />
                <div data-testid="host" ref={setHostElement} style={host.style} />
                <div data-testid="wrapper" onKeyDown={onKeyDown}>
                  <NoteEditor
                    doc={doc}
                    provider={{ awareness: null } as never}
                    editable
                    user={{ id: "u1", name: "alice" }}
                    noteId={NOTE}
                  />
                </div>
              </PanelPlacementContext.Provider>
            </SplitPanelHostContext.Provider>
          </ChatPanelProvider>
        </ReferencesProvider>
      </CommentsProvider>
    </VersionsProvider>
  );
}

async function renderHarness(opts: Partial<Omit<HarnessProps, "doc">> & { tier?: LayoutTier } = {}) {
  stubLayoutTier(opts.tier ?? "docked");
  const doc = new Y.Doc();
  const spy = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (mainWidth: number) => (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <Harness doc={doc} mode={opts.mode ?? "docked"} mainWidth={mainWidth} hosted={opts.hosted ?? true} allPanels={opts.allPanels ?? false} onKeyDown={spy} />
      </ThemeProvider>
    </QueryClientProvider>
  );
  const view = render(tree(opts.mainWidth ?? 1000));
  await screen.findByTestId("note-editor");
  return { doc, spy, rerender: (next: { mainWidth: number }) => view.rerender(tree(next.mainWidth)) };
}

const host = () => screen.getByTestId("host");
const slot = (name: (typeof SLOTS)[number]) => document.querySelector<HTMLElement>(`[${name}]`);
const hostVar = () => host().style.getPropertyValue(VERSIONS_PANEL_WIDTH_CSS_VAR);

async function openVersions() {
  fireEvent.click(screen.getByText("host-open"));
  return screen.findByTestId("versions-panel");
}

describe("NoteEditor with a split panel host", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    __resetCornerStackForTests();
    stubFetch();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("each of the four panels renders inside the host and not in the note's row", async () => {
    const { doc } = await renderHarness({ allPanels: true });
    await openVersions();
    for (const name of SLOTS) {
      const el = slot(name);
      expect(el, name).not.toBeNull();
      expect(el!.parentElement, name).toBe(host());
    }
    expect(within(host()).getByTestId("versions-panel")).toBeInTheDocument();
    expect(await within(host()).findByTestId("comments-stub")).toBeInTheDocument();
    expect(await within(host()).findByTestId("references-stub")).toBeInTheDocument();
    expect(await within(host()).findByTestId("chat-stub")).toBeInTheDocument();
    doc.destroy();
  });

  it("the host's style carries the shown width and the row does not set the variable", async () => {
    const { doc } = await renderHarness();
    await openVersions();
    expect(hostVar()).toBe("320px");
    const row = screen.getByTestId("note-editor").closest<HTMLElement>("[class*='gap-3']");
    expect(row?.style.getPropertyValue(VERSIONS_PANEL_WIDTH_CSS_VAR) ?? "").toBe("");
    doc.destroy();
  });

  it("dragging the panel handle moves the host's variable and the one stored width", async () => {
    const { doc } = await renderHarness();
    const panel = await openVersions();
    const handle = within(panel).getByRole("separator");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(hostVar()).toBe("336px");
    expect(window.localStorage.getItem(STORED)).toBe("336");
    expect(handle).toHaveAttribute("aria-valuenow", "336");
    doc.destroy();
  });

  it("the shown width is capped so 240px of notes area remain, and the stored width is unchanged", async () => {
    window.localStorage.setItem(STORED, "400");
    const { doc } = await renderHarness({ mainWidth: 500 });
    const panel = await openVersions();
    expect(hostVar()).toBe("248px");
    expect(within(panel).getByRole("separator")).toHaveAttribute("aria-valuenow", "248");
    expect(window.localStorage.getItem(STORED)).toBe("400");
    doc.destroy();
  });

  it("with the cap active, widening that stays under the stored width writes nothing; narrowing writes from the shown width", async () => {
    window.localStorage.setItem(STORED, "400");
    const { doc } = await renderHarness({ mainWidth: 500 });
    const panel = await openVersions();
    const handle = within(panel).getByRole("separator");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(window.localStorage.getItem(STORED)).toBe("400");
    expect(hostVar()).toBe("248px");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(window.localStorage.getItem(STORED)).toBe("240");
    doc.destroy();
  });

  it("a pointer drag starts from the shown width", async () => {
    window.localStorage.setItem(STORED, "400");
    const { doc } = await renderHarness({ mainWidth: 500 });
    const panel = await openVersions();
    const handle = within(panel).getByRole("separator");
    handle.setPointerCapture = vi.fn();
    fireEvent.pointerDown(handle, { clientX: 200, button: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 190, pointerId: 1 });
    // 10px wider than the shown 248 stays below the stored 400: nothing changes.
    expect(hostVar()).toBe("248px");
    fireEvent.pointerMove(handle, { clientX: 210, pointerId: 1 });
    expect(hostVar()).toBe("240px");
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(window.localStorage.getItem(STORED)).toBe("240");
    doc.destroy();
  });

  it("with a host, the note's card has the accent top edge only while its panel is open", async () => {
    const { doc } = await renderHarness();
    const card = () => document.querySelector("[data-note-header-slot]")!.parentElement!;
    expect(card()).not.toHaveClass("border-t-brand");
    await openVersions();
    expect(card()).toHaveClass("border-t-2", "border-t-brand");
    fireEvent.click(screen.getByRole("button", { name: "Close version history" }));
    expect(card()).not.toHaveClass("border-t-brand");
    doc.destroy();
  });

  it("without a host an open panel leaves the card's edge alone", async () => {
    const { doc } = await renderHarness({ hosted: false });
    await openVersions();
    expect(document.querySelector("[data-note-header-slot]")!.parentElement).not.toHaveClass("border-t-brand");
    doc.destroy();
  });

  it("the open panel stays the same node when the host provider re-renders", async () => {
    const { doc, rerender } = await renderHarness();
    const panel = await openVersions();
    rerender({ mainWidth: 900 });
    expect(screen.getByTestId("versions-panel")).toBe(panel);
    expect(hostVar()).toBe("320px");
    doc.destroy();
  });

  it("docked with a host: Esc inside the panel does not close it", async () => {
    const { doc } = await renderHarness({ mode: "docked", tier: "overlay" });
    const panel = await openVersions();
    fireEvent.keyDown(within(panel).getByRole("heading", { name: "Version history" }), { key: "Escape" });
    expect(screen.getByTestId("versions-panel")).toBe(panel);
    doc.destroy();
  });

  it("keydown from the portaled panel reaches an ancestor of the note and the row's own handler", async () => {
    // Auto placement at a floating width is the mode where the row's handler acts on Esc: closing proves the event reached it.
    const { doc, spy } = await renderHarness({ mode: "auto", tier: "overlay" });
    const panel = await openVersions();
    expect(host().contains(panel)).toBe(true);
    fireEvent.keyDown(within(panel).getByRole("heading", { name: "Version history" }), { key: "Escape" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("versions-panel")).toBeNull();
    doc.destroy();
  });

  it("a click on the note area closes a floating panel and one inside the hosted panel does not", async () => {
    const { doc } = await renderHarness({ mode: "auto", tier: "overlay" });
    const panel = await openVersions();
    fireEvent.pointerDown(within(panel).getByRole("heading", { name: "Version history" }));
    expect(screen.getByTestId("versions-panel")).toBe(panel);
    fireEvent.pointerDown(await screen.findByTestId("note-editor"));
    expect(screen.queryByTestId("versions-panel")).toBeNull();
    doc.destroy();
  });

  it("without a host nothing changes: the slots sit in the row and the row carries the variable", async () => {
    const { doc } = await renderHarness({ hosted: false, mode: "auto" });
    await openVersions();
    const el = slot("data-versions-panel-slot")!;
    expect(host().contains(el)).toBe(false);
    expect(el.parentElement).toHaveClass("gap-3");
    expect(el.parentElement!.style.getPropertyValue(VERSIONS_PANEL_WIDTH_CSS_VAR)).toBe("320px");
    doc.destroy();
  });
});

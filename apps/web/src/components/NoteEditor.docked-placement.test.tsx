import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Y from "yjs";
import i18n from "@/i18n";
import { VersionsProvider, useVersions, useVersionsController } from "@/lib/versions-context";
import { PanelPlacementContext, type PanelPlacementMode } from "@/lib/panel-placement";
import { stubLayoutTier, type LayoutTier } from "@/test/layout-tier";
import { vid, vtarget } from "@/test/version-fixtures";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { ThemeProvider } from "@/theme";
import type { OutlineHeading } from "@/components/outline/headings";
import { CORNER_STACK_BESIDE_PANEL, FLOATING_PANEL_PREVIEW_MARGIN, VERSIONS_PANEL_PLACEMENT_DOCKED } from "./versions/versions-panel-width";
import { __resetCornerStackForTests } from "./corner-stack-state";
import { NoteEditor } from "./NoteEditor";

const crash = vi.hoisted(() => ({ on: false }));
vi.mock("@/components/versions/VersionsLazy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/components/versions/VersionsLazy")>();
  return {
    ...original,
    VersionsPanel: (props: React.ComponentProps<typeof original.VersionsPanel>) => {
      if (crash.on) throw new Error("boom");
      return original.VersionsPanel(props);
    },
  };
});

const HEADINGS: OutlineHeading[] = [{ id: "h-intro", level: 1, text: "Intro" }];
vi.mock("@/components/outline/use-outline-headings", () => ({ useOutlineHeadings: () => HEADINGS }));
vi.mock("@/components/outline/use-outline-box", () => ({
  useOutlineBox: (scrollEl: HTMLElement | null, columnEl: HTMLElement | null) =>
    scrollEl === null || columnEl === null ? null : { width: 1072, height: 700, firstLineTop: null },
}));
vi.mock("@/components/outline/NoteOutline", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/components/outline/NoteOutline")>();
  return { ...original, NoteOutline: () => <div data-testid="outline-stub" /> };
});

const NOTE = "note-1";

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

function Controls() {
  const v = useVersions();
  return (
    <div>
      <span data-testid="state">{JSON.stringify({ mode: v.mode, preview: v.preview?.seq ?? null })}</span>
      <button type="button" onClick={v.open}>host-open</button>
      <button type="button" onClick={() => v.startPreview(vtarget(1))}>host-preview</button>
      <button type="button" data-testid="outside">outside</button>
    </div>
  );
}

function Host({ doc, mode }: { doc: Y.Doc; mode: PanelPlacementMode }) {
  const versions = useVersionsController({ noteId: NOTE, enabled: true });
  return (
    <VersionsProvider value={versions}>
      <PanelPlacementContext.Provider value={mode}>
        <Controls />
        <NoteEditor
          doc={doc}
          provider={{ awareness: null } as never}
          editable
          user={{ id: "u1", name: "alice" }}
          noteId={NOTE}
          headerSlot={<div data-testid="header-marker">header</div>}
          previewSlot={versions.preview !== null ? <div data-testid="preview-marker">preview</div> : undefined}
        />
      </PanelPlacementContext.Provider>
    </VersionsProvider>
  );
}

const state = () => JSON.parse(screen.getByTestId("state").textContent!) as { mode: string | null; preview: number | null };

async function renderAt(tier: LayoutTier, mode: PanelPlacementMode) {
  const handle = stubLayoutTier(tier);
  const doc = new Y.Doc();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <Host doc={doc} mode={mode} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
  await screen.findByTestId("note-editor");
  return { ...handle, doc };
}

async function openPanel() {
  fireEvent.click(screen.getByText("host-open"));
  return screen.findByTestId("versions-panel");
}

describe("NoteEditor with the docked panel placement", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    __resetCornerStackForTests();
    stubFetch();
    crash.on = false;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(["compact", "overlay"] as const)("%s width: the panel carries the docked literal and none of the floating classes", async (tier) => {
    const { doc } = await renderAt(tier, "docked");
    const panel = await openPanel();
    expect(panel).toHaveClass(...VERSIONS_PANEL_PLACEMENT_DOCKED.split(" "));
    expect(panel).not.toHaveClass("absolute", "shadow-lg", "z-20", "xl:relative");
    doc.destroy();
  });

  it("its load-failure frame is docked too", async () => {
    crash.on = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { doc } = await renderAt("overlay", "docked");
    fireEvent.click(screen.getByText("host-open"));
    const slot = await waitForSlot();
    const frame = slot.firstElementChild as HTMLElement;
    expect(frame).toHaveClass(...VERSIONS_PANEL_PLACEMENT_DOCKED.split(" "));
    expect(frame).not.toHaveClass("absolute");
    doc.destroy();
  });

  it("no preview margin and no corner-stack shift while the panel is open", async () => {
    const { doc } = await renderAt("overlay", "docked");
    await openPanel();
    expect(screen.getByTestId("corner-stack")).not.toHaveClass(CORNER_STACK_BESIDE_PANEL);
    fireEvent.click(screen.getByText("host-preview"));
    const slot = await screen.findByTestId("preview-slot");
    expect(slot).not.toHaveClass(FLOATING_PANEL_PREVIEW_MARGIN);
    doc.destroy();
  });

  it("the outline stays with a panel open", async () => {
    const { doc } = await renderAt("overlay", "docked");
    await act(async () => {});
    expect(screen.queryByTestId("outline-stub")).not.toBeNull();
    await openPanel();
    expect(screen.queryByTestId("outline-stub")).not.toBeNull();
    doc.destroy();
  });

  it("pressing on the note area, with the list showing, does not close the panel", async () => {
    const { doc } = await renderAt("overlay", "docked");
    const panel = await openPanel();
    fireEvent.pointerDown(await screen.findByTestId("note-editor"));
    fireEvent.pointerDown(screen.getByTestId("header-marker"));
    fireEvent.pointerDown(screen.getByTestId("outside"));
    expect(state().mode).toBe("panel");
    expect(screen.getByTestId("versions-panel")).toBe(panel);
    doc.destroy();
  });

  it("Esc inside the panel does not close it", async () => {
    const { doc } = await renderAt("overlay", "docked");
    const panel = await openPanel();
    fireEvent.keyDown(within(panel).getByRole("heading", { name: "Version history" }), { key: "Escape" });
    expect(state().mode).toBe("panel");
    doc.destroy();
  });

  it("auto mode at the same width still floats: outline hidden, margin and corner shift present, click outside closes", async () => {
    const { doc } = await renderAt("overlay", "auto");
    await act(async () => {});
    expect(screen.queryByTestId("outline-stub")).not.toBeNull();
    const panel = await openPanel();
    expect(panel).toHaveClass("absolute", "shadow-lg", "z-20");
    expect(screen.queryByTestId("outline-stub")).toBeNull();
    expect(screen.getByTestId("corner-stack")).toHaveClass(CORNER_STACK_BESIDE_PANEL);
    fireEvent.pointerDown(screen.getByTestId("outside"));
    expect(state().mode).toBeNull();
    await openPanel();
    fireEvent.click(screen.getByText("host-preview"));
    expect(await screen.findByTestId("preview-slot")).toHaveClass(FLOATING_PANEL_PREVIEW_MARGIN);
    doc.destroy();
  });
});

async function waitForSlot(): Promise<HTMLElement> {
  return await vi.waitFor(() => {
    const slot = document.querySelector<HTMLElement>("[data-versions-panel-slot]");
    if (slot === null || slot.firstElementChild === null) throw new Error("no frame yet");
    return slot;
  });
}

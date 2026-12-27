import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Y from "yjs";
import i18n from "@/i18n";
import { CommentsProvider, NOOP_COMMENTS } from "@/lib/comments-context";
import { ReferencesProvider, NOOP_REFERENCES } from "@/lib/references-context";
import { VersionsProvider, NOOP_VERSIONS } from "@/lib/versions-context";
import { SplitViewContext } from "@/components/split/split-view-context";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { ThemeProvider } from "@/theme";
import type { OutlineHeading } from "@/components/outline/headings";
import type { NoteOutlineProps } from "@/components/outline/NoteOutline";
import type { OutlineBox } from "@/components/outline/use-outline-box";
import { __resetCornerStackForTests } from "./corner-stack-state";
import { cornerStackFootprint } from "./corner-stack-geometry";
import { NoteEditor } from "./NoteEditor";

const outline = vi.hoisted(() => ({ headings: [] as OutlineHeading[], box: null as OutlineBox | null, props: [] as NoteOutlineProps[] }));
vi.mock("@/components/outline/use-outline-headings", () => ({ useOutlineHeadings: () => outline.headings }));
vi.mock("@/components/outline/use-outline-box", () => ({
  useOutlineBox: (scrollEl: HTMLElement | null, columnEl: HTMLElement | null) => (scrollEl === null || columnEl === null ? null : outline.box),
}));
vi.mock("@/components/outline/NoteOutline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/outline/NoteOutline")>()),
  NoteOutline: (props: NoteOutlineProps) => {
    outline.props.push(props);
    return <div data-testid="outline-stub" />;
  },
}));

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/ai/actions") return Promise.resolve(json({ actions: [] }));
      if (url === "/api/folders") return Promise.resolve(json(FOLDER_LIST_EMPTY));
      if (url === "/api/notes") return Promise.resolve(json([]));
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

// The note's body below its header is one pixel short of the stack with all three bubbles.
function stubShortCard() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-note-header-slot")) return new DOMRect(0, 0, 600, 60);
    if (this.getAttribute("data-testid") === "corner-anchor") return new DOMRect(0, 60 + cornerStackFootprint(4) - 1, 600, 0);
    return new DOMRect(0, 0, 0, 0);
  });
}

async function renderEditor(secondShown: boolean) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <SplitViewContext.Provider value={{ secondShown, activeSide: "first" }}>
          <VersionsProvider value={{ ...NOOP_VERSIONS, enabled: true }}>
            <CommentsProvider value={{ ...NOOP_COMMENTS, enabled: true }}>
              <ReferencesProvider value={{ ...NOOP_REFERENCES, enabled: true }}>
                <NoteEditor doc={new Y.Doc()} provider={{ awareness: null } as never} editable user={{ id: "u1", name: "alice" }} noteId="note-1" />
              </ReferencesProvider>
            </CommentsProvider>
          </VersionsProvider>
        </SplitViewContext.Provider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  await screen.findByTestId("note-editor");
}

describe("NoteEditor's corner stack in a short card (#579)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    __resetCornerStackForTests();
    stubLayoutTier("docked");
    stubFetch();
    stubShortCard();
    outline.headings = [];
    outline.box = null;
    outline.props = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("with two notes on screen, a body shorter than the stack below the header shows the stack collapsed", async () => {
    await renderEditor(true);
    expect(screen.getByTestId("corner-toggle")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("corner-bubbles")).toBeNull();
  });

  it("with two notes on screen, the outline in a short card stops above the collapsed stack, not the whole one", async () => {
    outline.headings = [{ id: "h-intro", level: 1, text: "Intro" }];
    outline.box = { width: 600, height: 150, firstLineTop: null };
    await renderEditor(true);
    const last = outline.props[outline.props.length - 1]!;
    expect(last.bubbleShown).toBe(true);
    expect(last.bubbleCount).toBe(1);
  });

  it("with one note, the same card shows the stack as stored", async () => {
    await renderEditor(false);
    expect(screen.getByTestId("corner-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("corner-bubbles")).toBeInTheDocument();
  });
});

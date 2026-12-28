import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import i18n from "@/i18n";
import { CommentsProvider, useComments, useCommentsController } from "@/lib/comments-context";
import { NOOP_REFERENCES, ReferencesProvider, useReferences, useReferencesController } from "@/lib/references-context";
import { VersionsProvider, useVersionsController } from "@/lib/versions-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { createLiveSource, json as commentJson, stubCommentFetch, COMMENT_NOTE } from "@/test/comment-fixtures";
import { referencesDto } from "@/test/reference-fixtures";
import { CornerStack } from "./CornerStack";
import { __resetCornerStackForTests } from "./corner-stack-state";

const REFS = `/api/notes/${COMMENT_NOTE}/references`;

function State() {
  const c = useComments();
  const r = useReferences();
  return <span data-testid="open">{JSON.stringify({ comments: c.panelOpen, references: r.panelOpen })}</span>;
}

function Host({ children }: { children: ReactNode }) {
  const closeRef = { current: () => {} };
  const comments = useCommentsController({ noteId: COMMENT_NOTE, enabled: true, provider: createLiveSource(), onOpen: () => closeRef.current() });
  const versions = useVersionsController({ noteId: COMMENT_NOTE, enabled: true });
  const references = useReferencesController({ noteId: COMMENT_NOTE, enabled: true, onOpen: comments.close });
  closeRef.current = references.close;
  return (
    <VersionsProvider value={versions}>
      <CommentsProvider value={comments}>
        <ReferencesProvider value={references}>{children}</ReferencesProvider>
      </CommentsProvider>
    </VersionsProvider>
  );
}

function renderStack() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <Host>
        <State />
        <CornerStack />
      </Host>
    </QueryClientProvider>,
  );
}

describe("CornerStack references bubble", () => {
  let tier: ReturnType<typeof stubLayoutTier>;
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    __resetCornerStackForTests();
    tier = stubLayoutTier("docked");
    stubCommentFetch({
      [`/api/notes/${COMMENT_NOTE}/comments/unread-count`]: commentJson({ count: 0 }),
      [`POST /api/notes/${COMMENT_NOTE}/comments/read`]: commentJson(null, 204),
      [REFS]: commentJson(referencesDto(5)),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("third bubble above comments, label carries the count, no dot", async () => {
    renderStack();
    const bubble = await screen.findByRole("button", { name: "References (5)" });
    const ids = Array.from(screen.getByTestId("corner-bubbles").children).map((el) => el.getAttribute("data-testid"));
    expect(ids).toEqual(["versions-bubble", "comments-bubble", "references-bubble"]);
    expect(screen.getByTestId("corner-stack")).toHaveClass("flex-col-reverse");
    expect(bubble).toBe(screen.getByTestId("references-bubble"));
    expect(bubble.querySelector("svg")).toHaveAttribute("data-icon", "library");
    expect(bubble.querySelector("[data-testid]")).toBeNull();
    expect(screen.queryByTestId("corner-unread-dot")).toBeNull();
  });

  it("without references the label is the plain name", async () => {
    stubCommentFetch({
      [`/api/notes/${COMMENT_NOTE}/comments/unread-count`]: commentJson({ count: 0 }),
      [REFS]: commentJson(referencesDto(0)),
    });
    renderStack();
    expect(await screen.findByRole("button", { name: "References" })).toBeInTheDocument();
  });

  it("pressing it opens the references panel and closes comments", async () => {
    renderStack();
    fireEvent.click(await screen.findByTestId("comments-bubble"));
    expect(JSON.parse(screen.getByTestId("open").textContent!)).toEqual({ comments: true, references: false });
    fireEvent.click(screen.getByTestId("references-bubble"));
    expect(JSON.parse(screen.getByTestId("open").textContent!)).toEqual({ comments: false, references: true });
    expect(screen.getByTestId("references-bubble")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("references-bubble"));
    expect(JSON.parse(screen.getByTestId("open").textContent!)).toEqual({ comments: false, references: false });
  });

  it("a count from the provider wins over the note's, 0 included, and toggleLabel names the arrow", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stack = (count: number) => (
      <QueryClientProvider client={queryClient}>
        <ReferencesProvider value={{ ...NOOP_REFERENCES, enabled: true, noteId: COMMENT_NOTE, count }}>
          <CornerStack toggleLabel="Panel buttons" />
        </ReferencesProvider>
      </QueryClientProvider>
    );
    const view = render(stack(2));
    await act(async () => {});
    expect(screen.getByTestId("references-bubble")).toHaveAccessibleName("References (2)");
    expect(screen.getByTestId("corner-toggle")).toHaveAccessibleName("Panel buttons");
    view.rerender(stack(0));
    expect(screen.getByTestId("references-bubble")).toHaveAccessibleName("References");
  });

  it("hidden below 640", async () => {
    tier.setLayoutTier("phone");
    renderStack();
    await act(async () => {});
    expect(screen.queryByTestId("references-bubble")).toBeNull();
    expect(screen.queryByTestId("corner-stack")).toBeNull();
  });
});

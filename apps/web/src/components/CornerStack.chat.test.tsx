import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import i18n from "@/i18n";
import { ChatPanelProvider, NOOP_CHAT_PANEL, type ChatPanelContextValue } from "@/lib/chat-panel-context";
import { ReferencesProvider, useReferencesController } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { json as commentJson, stubCommentFetch, COMMENT_NOTE } from "@/test/comment-fixtures";
import { referencesDto } from "@/test/reference-fixtures";
import { CornerStack, useCornerStackBubbles } from "./CornerStack";
import { __resetCornerStackForTests } from "./corner-stack-state";
import { CORNER_STACK_BESIDE_PANEL } from "./versions/versions-panel-width";

function chatValue(over: Partial<ChatPanelContextValue>): ChatPanelContextValue {
  return { ...NOOP_CHAT_PANEL, enabled: true, noteId: COMMENT_NOTE, ...over };
}

function Count() {
  return <span data-testid="count">{useCornerStackBubbles().count}</span>;
}

function Host({ chat, children }: { chat?: ChatPanelContextValue; children: ReactNode }) {
  const references = useReferencesController({ noteId: COMMENT_NOTE, enabled: true });
  const body = <ReferencesProvider value={references}>{children}</ReferencesProvider>;
  return chat ? <ChatPanelProvider value={chat}>{body}</ChatPanelProvider> : body;
}

function renderStack(chat?: ChatPanelContextValue) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <Host chat={chat}>
        <Count />
        <CornerStack />
      </Host>
    </QueryClientProvider>,
  );
}

describe("CornerStack chat bubble", () => {
  let tier: ReturnType<typeof stubLayoutTier>;
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    __resetCornerStackForTests();
    tier = stubLayoutTier("docked");
    stubCommentFetch({ [`/api/notes/${COMMENT_NOTE}/references`]: commentJson(referencesDto(0)) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is the last child of the bubbles, labelled Chat, without a count", async () => {
    renderStack(chatValue({}));
    const bubble = await screen.findByTestId("chat-bubble");
    const ids = Array.from(screen.getByTestId("corner-bubbles").children).map((el) => el.getAttribute("data-testid"));
    expect(ids[ids.length - 1]).toBe("chat-bubble");
    expect(bubble).toHaveAccessibleName("Chat");
    expect(bubble).toHaveAttribute("aria-pressed", "false");
  });

  it("aria-pressed follows panelOpen and a press opens or closes", async () => {
    const open = vi.fn();
    const close = vi.fn();
    const view = renderStack(chatValue({ open, close }));
    fireEvent.click(await screen.findByTestId("chat-bubble"));
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    view.unmount();
    renderStack(chatValue({ open, close, panelOpen: true, mode: "panel" }));
    const bubble = await screen.findByTestId("chat-bubble");
    expect(bubble).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(bubble);
    expect(close).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("is absent when chat is not enabled or there is no provider", async () => {
    const view = renderStack(chatValue({ enabled: false }));
    await act(async () => {});
    expect(screen.queryByTestId("chat-bubble")).toBeNull();
    view.unmount();
    renderStack();
    await act(async () => {});
    expect(screen.queryByTestId("chat-bubble")).toBeNull();
  });

  it("is absent below 640", async () => {
    tier.setLayoutTier("phone");
    renderStack(chatValue({}));
    await act(async () => {});
    expect(screen.queryByTestId("chat-bubble")).toBeNull();
  });

  it("counts as one more button while expanded", async () => {
    const without = renderStack();
    const base = Number((await screen.findByTestId("count")).textContent);
    without.unmount();
    renderStack(chatValue({}));
    expect(Number((await screen.findByTestId("count")).textContent)).toBe(base + 1);
  });

  it("an open chat panel moves the stack beside the panel", async () => {
    renderStack(chatValue({ panelOpen: true, mode: "panel" }));
    await screen.findByTestId("chat-bubble");
    for (const cls of CORNER_STACK_BESIDE_PANEL.split(" ")) expect(screen.getByTestId("corner-stack")).toHaveClass(cls);
  });

  it("a closed chat panel leaves the stack where it was", async () => {
    renderStack(chatValue({}));
    await screen.findByTestId("chat-bubble");
    for (const cls of CORNER_STACK_BESIDE_PANEL.split(" ")) expect(screen.getByTestId("corner-stack")).not.toHaveClass(cls);
  });
});

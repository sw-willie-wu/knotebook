import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import i18n from "@/i18n";
import { NOOP_REFERENCES, ReferencesProvider } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { ReferencesPanelShell } from "./ReferencesPanelShell";
import { ReferencesSheetShell } from "./ReferencesSheetShell";

function renderInContext(mode: "panel" | "sheet", ui: ReactNode) {
  const close = vi.fn();
  const value = { ...NOOP_REFERENCES, enabled: true, mode, panelOpen: mode === "panel", close };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ReferencesProvider value={value}>{ui}</ReferencesProvider>
    </QueryClientProvider>,
  );
  return { close };
}

const fetchSpy = vi.fn(() => Promise.reject(new Error("no network in this test")));
beforeEach(async () => {
  stubLayoutTier("docked");
  vi.stubGlobal("fetch", fetchSpy);
  await i18n.changeLanguage("en");
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockClear();
  vi.unstubAllGlobals();
});

describe("references shells without a note", () => {
  it("the panel shell shows the subtitle, the extra header buttons and its content, and no change log of its own", () => {
    renderInContext(
      "panel",
      <ReferencesPanelShell width={320} onWidthChange={() => {}} subtitle="Only yours." headerActions={<button type="button">extra</button>} focusAfterClose={() => {}}>
        <p>shell body</p>
      </ReferencesPanelShell>,
    );
    expect(screen.getByRole("complementary", { name: "References" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "References" })).toBeInTheDocument();
    expect(screen.getByText("Only yours.")).toHaveClass("text-[11px]", "text-muted-foreground");
    const extra = screen.getByRole("button", { name: "extra" });
    const closeButton = screen.getByRole("button", { name: "Close references" });
    expect(extra.compareDocumentPosition(closeButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("shell body")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change log" })).toBeNull();
  });

  it("✕ closes through the context and then hands focus to the given function", async () => {
    const focusAfter = vi.fn();
    const { close } = renderInContext(
      "panel",
      <ReferencesPanelShell width={320} onWidthChange={() => {}} subtitle="Only yours." focusAfterClose={focusAfter}>
        <p>shell body</p>
      </ReferencesPanelShell>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Close references" }));
    expect(close).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(focusAfter).toHaveBeenCalledTimes(1));
  });

  it("the sheet shell shows the subtitle, the extra header buttons and its content, and Back closes it", () => {
    stubLayoutTier("phone");
    const { close } = renderInContext(
      "sheet",
      <ReferencesSheetShell subtitle="Only yours." headerActions={<button type="button">extra</button>}>
        <p>shell body</p>
      </ReferencesSheetShell>,
    );
    expect(screen.getByTestId("references-sheet")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "References" })).toBeInTheDocument();
    expect(screen.getByText("Only yours.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "extra" })).toBeInTheDocument();
    expect(screen.getByText("shell body")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change log" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^‹?\s*Back/ }));
    expect(close).toHaveBeenCalled();
  });
});

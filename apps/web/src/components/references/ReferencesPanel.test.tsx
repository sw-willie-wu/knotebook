import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { History } from "@/components/ui/icons";
import { ReferencesProvider, useReferences, useReferencesController } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { PanelPlacementContext, type PanelPlacementMode } from "@/lib/panel-placement";
import { REF_NOTE, referencesDto, stubReferencesFetch } from "@/test/reference-fixtures";
import { PanelOwnerContext } from "@/components/split/panel-owner";
import { NoteNavigationContext } from "@/lib/note-navigation-context";
import { ReferencesPanel } from "./ReferencesPanel";

function View() {
  const { view } = useReferences();
  return <span data-testid="view">{view}</span>;
}

function Host() {
  const value = useReferencesController({ noteId: REF_NOTE, enabled: true });
  return (
    <ReferencesProvider value={value}>
      <button type="button" onClick={value.open}>host-open</button>
      <View />
      {value.panelOpen && <ReferencesPanel width={320} onWidthChange={() => {}} />}
    </ReferencesProvider>
  );
}

function renderPanel(placement: PanelPlacementMode = "auto") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <PanelPlacementContext.Provider value={placement}>
        <Host />
      </PanelPlacementContext.Provider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("host-open"));
}

describe("ReferencesPanel", () => {
  beforeEach(async () => {
    stubLayoutTier("docked");
    stubReferencesFetch(referencesDto(0));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("in the compare view the header names the note the panel belongs to", async () => {
    await i18n.changeLanguage("en");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <PanelOwnerContext.Provider value="Trip plan">
          <Host />
        </PanelOwnerContext.Provider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText("host-open"));
    const panel = await screen.findByTestId("references-panel");
    expect(within(panel).getByTestId("panel-owner")).toHaveTextContent("For Trip plan");
  });

  it("in the compare view, ✕ on the second note's panel puts the focus on the second note's bubble, not the first note's", async () => {
    await i18n.changeLanguage("en");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <div data-split-side="first">
          <button type="button" data-testid="references-bubble">first</button>
        </div>
        <div data-split-side="second">
          <button type="button" data-testid="references-bubble">second</button>
        </div>
        <NoteNavigationContext.Provider value="second">
          <Host />
        </NoteNavigationContext.Provider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText("host-open"));
    fireEvent.click(await screen.findByRole("button", { name: "Close references" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "second" })).toHaveFocus());
  });

  it("zh-TW: the title and the remove-only hint read as specified", async () => {
    await i18n.changeLanguage("zh-TW");
    renderPanel();
    const panel = await screen.findByRole("complementary", { name: "參考資料" });
    expect(panel).toHaveTextContent("移除只拿掉這篇的參考，不會刪除空間裡的筆記、檔案和連結。");
    expect(screen.getByRole("heading", { name: "參考資料" })).toBeInTheDocument();
  });

  it("the hint is the small grey line under the title", async () => {
    await i18n.changeLanguage("en");
    renderPanel();
    const hint = await screen.findByText(/^Removing only takes the reference off this note/);
    expect(hint).toHaveClass("text-[11px]", "text-muted-foreground");
  });

  it("the change log button has a name and a tooltip, and its icon is not the version history clock", async () => {
    await i18n.changeLanguage("en");
    renderPanel();
    const log = await screen.findByRole("button", { name: "Change log" });
    expect(log).toHaveAttribute("title", "Change log");
    const icon = log.querySelector("[data-icon]");
    expect(icon).not.toBeNull();
    const history = render(<History />);
    expect(icon!.getAttribute("data-icon")).not.toBe(history.container.querySelector("[data-icon]")!.getAttribute("data-icon"));
  });

  it("the change log button toggles the view; ✕ closes the panel", async () => {
    await i18n.changeLanguage("en");
    renderPanel();
    const log = await screen.findByRole("button", { name: "Change log" });
    fireEvent.click(log);
    expect(screen.getByTestId("view")).toHaveTextContent("log");
    expect(log).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(log);
    expect(screen.getByTestId("view")).toHaveTextContent("list");
    fireEvent.click(screen.getByRole("button", { name: "Close references" }));
    expect(screen.queryByTestId("references-panel")).toBeNull();
  });

  it("the panel takes focus when opened with nothing focused (from the bubble)", async () => {
    await i18n.changeLanguage("en");
    renderPanel();
    const panel = await screen.findByRole("complementary", { name: "References" });
    await waitFor(() => expect(panel).toHaveFocus());
  });

  it("keeps focus that sits outside the corner stack when the panel mounts", async () => {
    await i18n.changeLanguage("en");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Elsewhere() {
      const value = useReferencesController({ noteId: REF_NOTE, enabled: true });
      return (
        <ReferencesProvider value={value}>
          <input aria-label="elsewhere" />
          <button type="button" onClick={value.open}>host-open</button>
          {value.panelOpen && <ReferencesPanel width={320} onWidthChange={() => {}} />}
        </ReferencesProvider>
      );
    }
    render(
      <QueryClientProvider client={queryClient}>
        <Elsewhere />
      </QueryClientProvider>,
    );
    const input = screen.getByLabelText("elsewhere");
    input.focus();
    fireEvent.click(screen.getByText("host-open"));
    await screen.findByRole("complementary", { name: "References" });
    expect(input).toHaveFocus();
  });
});

describe("ReferencesPanel placement", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    stubLayoutTier("overlay");
    stubReferencesFetch(referencesDto(0));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("docked at 900 px: the docked literal, none of the floating classes", async () => {
    renderPanel("docked");
    const panel = await screen.findByTestId("references-panel");
    expect(panel).toHaveClass("relative", "z-30", "w-[var(--versions-panel-width)]");
    expect(panel).not.toHaveClass("absolute", "shadow-lg", "z-20");
  });

  it("auto at 900 px: still floating", async () => {
    renderPanel();
    expect(await screen.findByTestId("references-panel")).toHaveClass("absolute", "z-20", "shadow-lg");
  });
});

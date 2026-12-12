import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { History } from "@/components/ui/icons";
import { ReferencesProvider, useReferences, useReferencesController } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { REF_NOTE, referencesDto, stubReferencesFetch } from "@/test/reference-fixtures";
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

function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <Host />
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
});

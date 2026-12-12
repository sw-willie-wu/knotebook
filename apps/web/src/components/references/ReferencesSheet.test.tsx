import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { NoteReferencesDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ReferencesProvider, useReferencesController } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { REF_NOTE, stubReferencesFetch } from "@/test/reference-fixtures";
import { __resetCollapseStateForTests } from "./collapse-state";
import { ReferencesSheet } from "./ReferencesSheet";

const dto: NoteReferencesDto = {
  references: [
    { id: "r1", kind: "note", accessible: true, noteId: "n1", title: "Plan", path: "/@alice/plan" },
    { id: "r2", kind: "link", accessible: true, itemId: "i2", url: "https://example.com/a", title: "Example" },
  ],
  canEdit: true,
  isLibraryMember: true,
  space: { kind: "user", id: "u-alice" },
};

function Host() {
  const value = useReferencesController({ noteId: REF_NOTE, enabled: true });
  return (
    <ReferencesProvider value={value}>
      <button type="button" onClick={value.open}>host-open</button>
      {value.mode === "sheet" && <ReferencesSheet />}
    </ReferencesProvider>
  );
}

function renderHost() {
  stubReferencesFetch(dto);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Host />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ReferencesSheet", () => {
  beforeEach(async () => {
    window.localStorage.clear();
    __resetCollapseStateForTests();
    stubLayoutTier("phone");
    await i18n.changeLanguage("en");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("opens as a full-page sheet and Back closes it and returns focus to where it was opened from", async () => {
    renderHost();
    const opener = screen.getByText("host-open");
    opener.focus();
    fireEvent.click(opener);
    const sheet = await screen.findByTestId("references-sheet");
    expect(within(sheet).getByRole("heading", { name: "References" })).toBeInTheDocument();
    await within(sheet).findByText("Plan");
    fireEvent.click(within(sheet).getByRole("button", { name: /^‹?\s*Back/ }));
    await waitFor(() => expect(screen.queryByTestId("references-sheet")).toBeNull());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("Esc closes the sheet", async () => {
    renderHost();
    fireEvent.click(screen.getByText("host-open"));
    const sheet = await screen.findByTestId("references-sheet");
    fireEvent.keyDown(sheet, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("references-sheet")).toBeNull());
  });

  it("Esc while a link is typed keeps the sheet and the text; with the form empty it closes", async () => {
    renderHost();
    fireEvent.click(screen.getByText("host-open"));
    const sheet = await screen.findByTestId("references-sheet");
    await within(sheet).findByText("Plan");
    fireEvent.click(within(sheet).getByRole("button", { name: "Add link" }));
    const url = within(sheet).getByRole("textbox", { name: "Address" });
    const title = within(sheet).getByRole("textbox", { name: "Title (optional)" });
    url.focus();
    fireEvent.change(url, { target: { value: "https://example.com/draft" } });
    fireEvent.keyDown(url, { key: "Escape" });
    expect(screen.getByTestId("references-sheet")).toBeInTheDocument();
    expect(url).toHaveValue("https://example.com/draft");
    // The typed address is in the other field: leaving the title field with Esc would lose it all the same.
    title.focus();
    fireEvent.keyDown(title, { key: "Escape" });
    expect(screen.getByTestId("references-sheet")).toBeInTheDocument();
    expect(url).toHaveValue("https://example.com/draft");

    fireEvent.change(url, { target: { value: "" } });
    fireEvent.keyDown(title, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("references-sheet")).toBeNull());
  });

  it("every control in the sheet content is at least 44px (h-11) and drag-and-drop is not offered", async () => {
    renderHost();
    fireEvent.click(screen.getByText("host-open"));
    const sheet = await screen.findByTestId("references-sheet");
    await within(sheet).findByText("Plan");
    const controls = [
      ...within(sheet).getAllByRole("button", { name: /Select notes|Add link|Remove reference|Upload/ }),
      ...within(sheet).getAllByRole("link", { name: /Open/ }),
      ...within(sheet).getAllByRole("button", { expanded: true }),
    ];
    expect(controls.length).toBeGreaterThanOrEqual(5);
    for (const control of controls) expect(control.className).toMatch(/group-data-touch\/refs:(min-)?h-11/);
    expect(sheet.querySelector("[data-touch]")).not.toBeNull();
    expect(within(sheet).queryByText(/drop/i)).toBeNull();
  });
});

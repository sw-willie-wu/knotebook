import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { NoteDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { VIEWER_PERMS } from "@/test/fixtures";
import { stubLayoutTier, type LayoutTier } from "@/test/layout-tier";
import { pressTrigger } from "@/test/menu-trigger";
import { NoteMenu } from "./NoteMenu";

const NOTE: NoteDto = {
  id: "11111111-1111-1111-1111-111111111111",
  title: "Shared",
  ownerId: "u-bob",
  role: "viewer",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  slug: "shared",
  slugIsCustom: true,
  prevSlug: null,
  ownerHandle: "bob",
  lastEdited: null,
  group: null,
  groupId: null,
  folderId: null,
  permissions: VIEWER_PERMS,
};

function renderMenu(onOpenReferences?: () => void) {
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("unexpected fetch"))));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/notes/shared"]}>
        <NoteMenu note={NOTE} state={{ phase: "connected", role: "viewer" }} leavingRef={{ current: false }} onLeave={() => {}} onOpenEdits={() => {}} onOpenReferences={onOpenReferences} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function openMenu(): Promise<HTMLElement> {
  pressTrigger(screen.getByRole("button", { name: "More" }));
  return screen.findByRole("menu");
}

describe("NoteMenu - references", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("phone: a viewer gets 'References', which closes the menu and opens the references", async () => {
    stubLayoutTier("phone");
    const onOpen = vi.fn();
    renderMenu(onOpen);
    const menu = await openMenu();
    expect(within(menu).getByRole("menuitem", { name: "References" }).querySelector("svg")).toHaveAttribute("data-icon", "library");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "References" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it.each(["compact", "overlay", "docked"] as LayoutTier[])("%s (the bubble is the entry there): no 'References' item", async (tier) => {
    stubLayoutTier(tier);
    renderMenu(() => {});
    const menu = await openMenu();
    expect(within(menu).queryByRole("menuitem", { name: "References" })).toBeNull();
  });

  it("without onOpenReferences (sidebar rows, references off): no item", async () => {
    stubLayoutTier("phone");
    renderMenu();
    const menu = await openMenu();
    expect(within(menu).queryByRole("menuitem", { name: "References" })).toBeNull();
  });
});

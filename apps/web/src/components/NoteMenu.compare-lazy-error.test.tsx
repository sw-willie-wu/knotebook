import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { NoteDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { AppErrorBoundary } from "@/components/ErrorBoundary";
import { ComparePicker } from "@/components/split/ComparePicker";
import { OWNER_PERMS } from "@/test/fixtures";
import { pressTrigger } from "@/test/menu-trigger";
import { NoteMenu } from "@/components/NoteMenu";

// The compare picker's chunk fails to load: an inline error in place; the menu button and the app survive. `vi.mock` covers the whole
// file, hence a file of its own (as in NoteMenu.transfer-lazy-error.test.tsx).
vi.mock("@/components/split/ComparePickerDialog", () =>
  Promise.reject(new TypeError("Failed to fetch dynamically imported module: http://localhost/assets/ComparePickerDialog-abc.js")),
);

const NOTE: NoteDto = {
  id: "11111111-1111-1111-1111-111111111111", title: "My Note", ownerId: "u1", role: "owner", createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z", slug: "my-note", slugIsCustom: false, prevSlug: null, ownerHandle: "tester", lastEdited: null,
  groupId: null, group: null, folderId: null, permissions: { ...OWNER_PERMS },
};

describe("NoteMenu - the compare picker's chunk fails to load", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    sessionStorage.clear();
    sessionStorage.setItem("knotebook:chunk-reload:comparePicker", "1");
    vi.stubGlobal("location", { ...window.location, reload: vi.fn() });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }))));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("choosing Compare side by side shows an inline error, the more menu button is still there, the app didn't crash", async () => {
    const triggerRef = { current: null };
    render(
      <AppErrorBoundary reload={vi.fn()}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <NoteMenu
              note={NOTE}
              state={{ phase: "connected", role: "owner" }}
              leavingRef={{ current: false }}
              onLeave={() => {}}
              onOpenEdits={() => {}}
              comparePicker={(onClose) => <ComparePicker noteId={NOTE.id} returnFocusRef={triggerRef} onClose={onClose} />}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </AppErrorBoundary>,
    );
    pressTrigger(screen.getByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Compare side by side…" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("app.chunkLoadError"));
    expect(screen.getByRole("button", { name: "More", hidden: true })).toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).toBeNull();
  });
});

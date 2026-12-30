import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { ChatConversationSummaryDto, ChatStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { editKeys } from "@/components/ai-edits/edits-api";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { SidebarTabProvider } from "@/lib/sidebar-tab";
import { mockWidePointer } from "@/test/wide-pointer";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { SidebarFooter } from "@/components/sidebar/SidebarFooter";
import { ChatTabPanel } from "./ChatTabPanel";

vi.mock("@/lib/chat-chunk", () => ({
  loadChatChunk: () => Promise.all([import("./ChatSidebarStart"), import("./ChatSelectFooter")]).then(([start, select]) => ({ ...start, ...select })),
}));

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const C3 = "33333333-3333-4333-8333-333333333333";
const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const LIST = "/api/ai/chat/conversations";
const BATCH = `${LIST}/delete`;

const summary = (id: string, title: string): ChatConversationSummaryDto => ({ id, title, updatedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(), unread: false });
const THREE = [summary(C1, "First"), summary(C2, "Second"), summary(C3, "Third")];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let posts: unknown[];

function stub(answer: (ids: string[]) => Response) {
  posts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? "GET").toUpperCase() === "POST" && url === BATCH) {
        const body = JSON.parse(String(init?.body)) as { ids: string[] };
        posts.push(body);
        return answer(body.ids);
      }
      if (url === LIST) return json({ conversations: THREE });
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

/** Two shells, as the static sidebar and the drawer: focus must land in the one the action came from (always the second). */
function renderShells(status: ChatStatusDto = ON) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(chatKeys.status("alice"), status);
  render(
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={createChatHolder("alice")}>
        <MemoryRouter>
          <SidebarTabProvider chatEnabled>
            {[0, 1].map((index) => (
              <div key={index} data-sidebar-instance="" data-testid={`shell-${index}`}>
                <div role="tabpanel">
                  <ChatTabPanel status={status} />
                </div>
                <SidebarFooter searching={false} onCreateNote={() => {}} newNotePending={false} />
              </div>
            ))}
          </SidebarTabProvider>
        </MemoryRouter>
        <Toaster />
      </ChatHolderContext.Provider>
    </QueryClientProvider>,
  );
  return queryClient;
}

const shell = (index: number) => screen.getByTestId(`shell-${index}`);
const header = (index: number) => shell(index).querySelector("[data-sidebar-header]") as HTMLElement;
const box = (index: number, id: string) => shell(index).querySelector(`li[data-node-id="${id}"] input[type="checkbox"]`) as HTMLInputElement;
const footerDelete = (index: number) => within(shell(index)).getByRole("button", { name: "Delete", hidden: true });

async function enterSelect(): Promise<void> {
  await waitFor(() => expect(shell(1).querySelector(`li[data-node-id="${C3}"]`)).not.toBeNull());
  fireEvent.click(within(header(1)).getByRole("button", { name: "Select" }));
  await within(shell(1)).findByRole("button", { name: "Delete" });
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.setItem("sidebar.tab", "chat");
  mockWidePointer(false);
  dismissAllToasts();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  act(() => dismissAllToasts());
});

describe("ChatSelectFooter", () => {
  it("replaces New conversation with one red outlined Delete, disabled until something is ticked; none of the notes' actions", async () => {
    stub((ids) => json({ deleted: ids, skipped: [] }));
    renderShells();
    await within(shell(1)).findByRole("button", { name: "New conversation" });
    await enterSelect();
    expect(within(shell(1)).queryByRole("button", { name: "New conversation" })).toBeNull();
    expect(within(shell(1)).queryByRole("button", { name: "Copy to" })).toBeNull();
    const del = footerDelete(1);
    expect(del).toHaveClass("border", "border-input", "text-destructive");
    expect(del).toBeDisabled();
    fireEvent.click(box(1, C2));
    expect(del).not.toBeDisabled();
  });

  it("Delete asks with the count; confirming sends the ids, ends select mode, puts the focus on this shell's list and says how many were deleted", async () => {
    stub((ids) => json({ deleted: ids, skipped: [] }));
    renderShells();
    await enterSelect();
    fireEvent.click(box(1, C1));
    fireEvent.click(box(1, C3));
    fireEvent.click(footerDelete(1));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete 2 conversations?")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted 2 conversations.")).toBeInTheDocument();
    expect(posts).toEqual([{ ids: [C1, C3] }]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    await waitFor(() => expect(shell(1).querySelector("[data-sidebar-list]")).toHaveFocus());
  });

  it.each([
    ["can't answer", { ...ON, available: false, reason: "no_model", hasConversations: true }, true],
    ["can answer", ON, false],
  ] as const)("while chat %s: a batch delete has the status read again only when it can't", async (_name, status, again) => {
    stub((ids) => json({ deleted: ids, skipped: [] }));
    const queryClient = renderShells(status);
    queryClient.setQueryData(editKeys.list("note-1", "alice"), []);
    await enterSelect();
    fireEvent.click(box(1, C1));
    fireEvent.click(footerDelete(1));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await screen.findByText("Deleted 1 conversation.");
    await act(async () => {});
    expect(queryClient.getQueryState(chatKeys.status("alice"))!.isInvalidated).toBe(again);
    expect(queryClient.getQueryState(editKeys.list("note-1", "alice"))!.isInvalidated).toBe(true);
  });

  it("Esc on the footer's Delete ends select mode and puts the focus on this shell's Select", async () => {
    stub((ids) => json({ deleted: ids, skipped: [] }));
    renderShells();
    await enterSelect();
    fireEvent.click(box(1, C1));
    fireEvent.keyDown(footerDelete(1), { key: "Escape" });
    await waitFor(() => expect(within(header(1)).getByRole("button", { name: "Select" })).toHaveFocus());
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it("cancelling sends nothing, keeps select mode and gives the focus back to the footer's Delete", async () => {
    stub((ids) => json({ deleted: ids, skipped: [] }));
    renderShells();
    await enterSelect();
    fireEvent.click(box(1, C1));
    fireEvent.click(footerDelete(1));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts).toEqual([]);
    expect(box(1, C1).checked).toBe(true);
    await waitFor(() => expect(footerDelete(1)).toHaveFocus());
  });

  it("a refused request: a toast says why, select mode and the ticks stay, and the focus goes back to the footer's Delete", async () => {
    stub(() => json({ error: { code: "too_many_requests", message: "slow" } }, 429));
    renderShells();
    await enterSelect();
    fireEvent.click(box(1, C1));
    fireEvent.click(footerDelete(1));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Too many requests. Please slow down.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(box(1, C1).checked).toBe(true);
    await waitFor(() => expect(footerDelete(1)).toHaveFocus());
  });

  it("when every conversation still ticked is being answered, the toast says only that", async () => {
    stub((ids) => json({ deleted: [], skipped: ids.map((id) => ({ id, reason: "chat_busy" })) }));
    renderShells();
    await enterSelect();
    fireEvent.click(box(1, C2));
    fireEvent.click(footerDelete(1));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("1 conversation is still being answered or condensed and wasn't deleted.")).toBeInTheDocument();
    expect(screen.queryByText(/^Deleted /)).toBeNull();
  });
});

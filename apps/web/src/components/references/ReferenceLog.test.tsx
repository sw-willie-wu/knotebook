import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReferenceEventDto, ReferenceEventsPageDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ReferencesProvider, useReferencesController } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { REF_NOTE, json, referencesDto } from "@/test/reference-fixtures";
import { ReferencesPanel } from "./ReferencesPanel";
import { ReferencesSheet } from "./ReferencesSheet";

const event = (id: string, over: Partial<ReferenceEventDto> = {}): ReferenceEventDto => ({
  id,
  action: "add",
  source: "web",
  byHandle: "alice",
  agentLabel: null,
  avatar: null,
  createdAt: "2026-01-02T03:04:05.000Z",
  target: { kind: "note", state: "visible", id: "n1", label: "Plan" },
  revertOf: null,
  revertedAt: null,
  ...over,
});

function stubServer(pages: Record<string, ReferenceEventsPageDto>, canEdit = true) {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `/api/notes/${REF_NOTE}/references`) return json({ ...referencesDto(0), canEdit });
    if (url.startsWith(`/api/notes/${REF_NOTE}/references/events`)) {
      const cursor = new URL(url, "http://x").searchParams.get("cursor") ?? "";
      return json(pages[cursor] ?? { events: [], nextCursor: null });
    }
    return json({ error: { code: "not_found", message: "Not found" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function Host() {
  const value = useReferencesController({ noteId: REF_NOTE, enabled: true });
  return <ReferencesProvider value={value}>{value.panelOpen ? <ReferencesPanel width={320} onWidthChange={() => {}} /> : <button type="button" onClick={value.open}>host-open</button>}</ReferencesProvider>;
}

async function openLog(lang = "en") {
  await i18n.changeLanguage(lang);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Host />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("host-open"));
  fireEvent.click(await screen.findByRole("button", { name: lang === "en" ? "Change log" : "變更紀錄" }));
}

describe("ReferenceLog", () => {
  beforeEach(() => stubLayoutTier("docked"));
  afterEach(() => {
    vi.unstubAllGlobals();
    void i18n.changeLanguage("en");
  });

  it("zh-TW: the three target states read as specified", async () => {
    stubServer({
      "": {
        events: [
          event("e1", { target: { kind: "file", state: "visible", id: "f1", label: "manual.pdf" } }),
          event("e2", { action: "remove", target: { kind: "note", state: "inaccessible" } }),
          event("e3", { action: "remove", target: { kind: "file", state: "inaccessible" } }),
          event("e4", { action: "remove", target: { kind: "link", state: "inaccessible" } }),
          event("e5", { action: "upload", target: { kind: "file", state: "deleted" } }),
        ],
        nextCursor: null,
      },
    });
    await openLog("zh-TW");
    const target = (id: string) => within(screen.getByTestId(`reference-event-${id}`)).getByTestId("reference-event-target");
    expect(await screen.findByTestId("reference-event-e1")).toHaveTextContent("加入");
    expect(target("e1")).toHaveTextContent("manual.pdf");
    expect(target("e2")).toHaveTextContent("無法存取的筆記");
    expect(target("e3")).toHaveTextContent("無法存取的資料");
    expect(target("e4")).toHaveTextContent("無法存取的連結");
    expect(target("e5")).toHaveTextContent("已刪除的項目");
    expect(screen.getByTestId("reference-event-e5")).toHaveTextContent("上傳");
    expect(screen.getByText("agent 的變更可在「這篇筆記的 AI 修改」撤回。")).toBeInTheDocument();
  });

  it("shows the agent label next to the handle in a bidi-isolated line, and the reverted marker", async () => {
    stubServer({ "": { events: [event("e1", { agentLabel: "Claude", byHandle: "bob", revertedAt: "2026-01-03T00:00:00.000Z" })], nextCursor: null } });
    await openLog();
    const who = await screen.findByTestId("reference-event-who");
    expect(who).toHaveTextContent("bob (Claude)");
    expect(who).toHaveAttribute("dir", "ltr");
    expect(who).toHaveClass("[unicode-bidi:isolate]");
    expect(screen.getByTestId("reference-event-reverted")).toHaveTextContent("Reverted");
  });

  it("a change by a deleted account reads Deleted account, with the agent label kept, in both languages", async () => {
    stubServer({ "": { events: [event("e1", { byHandle: "" }), event("e2", { byHandle: "", agentLabel: "Claude" })], nextCursor: null } });
    await openLog("zh-TW");
    await screen.findByTestId("reference-event-e1");
    const who = () => screen.getAllByTestId("reference-event-who").map((el) => el.textContent);
    expect(who()).toEqual(["已刪除的帳號", "已刪除的帳號 (Claude)"]);
    await i18n.changeLanguage("en");
    await waitFor(() => expect(who()).toEqual(["Deleted account", "Deleted account (Claude)"]));
  });

  it("the time uses the UI language's locale", async () => {
    stubServer({ "": { events: [event("e1")], nextCursor: null } });
    await openLog();
    const row = await screen.findByTestId("reference-event-e1");
    expect(row).toHaveTextContent(new Date("2026-01-02T03:04:05.000Z").toLocaleString("en"));
  });

  it("the back button returns to the list and focuses the change log button", async () => {
    stubServer({ "": { events: [event("e1")], nextCursor: null } });
    await openLog();
    await screen.findByTestId("reference-event-e1");
    fireEvent.click(screen.getByRole("button", { name: /Back to references/ }));
    await waitFor(() => expect(screen.queryByTestId("reference-log")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Change log" })).toHaveFocus());
  });

  it("a viewer sees the log too", async () => {
    stubServer({ "": { events: [event("e1")], nextCursor: null } }, false);
    await openLog();
    expect(await screen.findByTestId("reference-event-e1")).toBeInTheDocument();
  });

  it("without IntersectionObserver a load-more button fetches the next page", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const fetchMock = stubServer({
      "": { events: [event("e1")], nextCursor: "c2" },
      c2: { events: [event("e2", { byHandle: "carol" })], nextCursor: null },
    });
    await openLog();
    await screen.findByTestId("reference-event-e1");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByTestId("reference-event-e2")).toBeInTheDocument();
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toContain(`/api/notes/${REF_NOTE}/references/events?cursor=c2`);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("with IntersectionObserver the sentinel entering view fetches the next page", async () => {
    let trigger: (() => void) | null = null;
    class FakeIO {
      constructor(cb: IntersectionObserverCallback) {
        trigger = () => cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", FakeIO);
    stubServer({
      "": { events: [event("e1")], nextCursor: "c2" },
      c2: { events: [event("e2")], nextCursor: null },
    });
    await openLog();
    await screen.findByTestId("reference-event-e1");
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    await waitFor(() => expect(trigger).not.toBeNull());
    trigger!();
    expect(await screen.findByTestId("reference-event-e2")).toBeInTheDocument();
  });

  it("a failed next page is not re-requested while the sentinel stays in view; Load more retries", async () => {
    class FiresOnObserve {
      constructor(private cb: IntersectionObserverCallback) {}
      observe() {
        queueMicrotask(() => this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
      }
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", FiresOnObserve);
    let next = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `/api/notes/${REF_NOTE}/references`) return json(referencesDto(0));
      if (url.endsWith("cursor=c2")) {
        next++;
        return new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ error: { code: "internal", message: "boom" } }), { status: 500, headers: { "Content-Type": "application/json" } })), 30));
      }
      return json({ events: [event("e1")], nextCursor: "c2" });
    });
    vi.stubGlobal("fetch", fetchMock);
    await openLog();
    await screen.findByTestId("reference-event-e1");
    const retry = await screen.findByRole("button", { name: "Load more" });
    await new Promise((r) => setTimeout(r, 300));
    expect(next).toBe(1);
    fireEvent.click(retry);
    await waitFor(() => expect(next).toBe(2));
  });

  it("phone sheet: the log opens in the sheet, back returns to the list and focuses the change log button", async () => {
    stubLayoutTier("phone");
    stubServer({ "": { events: [event("e1")], nextCursor: "c2" } });
    vi.stubGlobal("IntersectionObserver", undefined);
    function SheetHost() {
      const value = useReferencesController({ noteId: REF_NOTE, enabled: true });
      return <ReferencesProvider value={value}>{value.mode === "sheet" ? <ReferencesSheet /> : <button type="button" onClick={value.open}>host-open</button>}</ReferencesProvider>;
    }
    await i18n.changeLanguage("en");
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SheetHost />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText("host-open"));
    fireEvent.click(await screen.findByRole("button", { name: "Change log" }));
    await screen.findByTestId("reference-event-e1");
    expect(screen.getByRole("button", { name: /Back to references/ })).toHaveClass("h-11");
    expect(screen.getByRole("button", { name: "Load more" })).toHaveClass("h-11");
    fireEvent.click(screen.getByRole("button", { name: /Back to references/ }));
    await waitFor(() => expect(screen.queryByTestId("reference-log")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Change log" })).toHaveFocus());
  });
});

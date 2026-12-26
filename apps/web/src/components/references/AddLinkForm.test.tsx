import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { useAddLinkReference } from "@/api/references";
import { dismissAllToasts, useToasts } from "@/components/ui/toast";
import { REF_NOTE, json } from "@/test/reference-fixtures";
import { AddLinkForm } from "./AddLinkForm";

function Toasts() {
  return <>{useToasts().map((item) => <p key={item.id} data-testid="toast">{item.title}</p>)}</>;
}

function stubPost(respond: () => Promise<Response>) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `/api/notes/${REF_NOTE}/references/links` && init?.method === "POST") return respond();
    return json({ references: [], canEdit: true, isLibraryMember: true, space: { kind: "user", id: "u" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof stubPost>) => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
const linkResult = (over: { created?: boolean; alreadyReferenced?: boolean } = {}) =>
  json({ reference: { id: "r1", kind: "link", accessible: true, itemId: "i1", url: "https://example.com/", title: null }, created: true, alreadyReferenced: false, ...over });

function setup() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddLinkForm owner={{ useAddLink: () => useAddLinkReference(REF_NOTE) }} onClose={onClose} />
      <Toasts />
    </QueryClientProvider>,
  );
  return { onClose };
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-TW");
  await import("@/i18n/references-strings");
});
afterEach(() => {
  dismissAllToasts();
  vi.unstubAllGlobals();
});

describe("AddLinkForm", () => {
  it("validates locally, sends normalized input, reports reuse", async () => {
    const fetchMock = stubPost(() => linkResult({ created: false }));
    const { onClose } = setup();

    expect(screen.getByPlaceholderText("沒填就顯示網址")).toBeInTheDocument();
    expect(screen.getByText("加入後同時登記到空間的連結清單；空間已有同一個網址就直接沿用。只存連結，不抓網頁內容。")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("網址"), { target: { value: "javascript:alert(1)" } });
    fireEvent.click(screen.getByRole("button", { name: "加入" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("只能加入 http 或 https 連結。");
    expect(posts(fetchMock)).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("網址"), { target: { value: "  HTTPS://Example.COM:443/a b#frag " } });
    fireEvent.change(screen.getByLabelText("標題（選填）"), { target: { value: "  Docs  " } });
    fireEvent.click(screen.getByRole("button", { name: "加入" }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [[, init]] = posts(fetchMock);
    expect(JSON.parse(String(init?.body))).toEqual({ url: "https://example.com/a%20b#frag", title: "Docs" });
    expect(screen.getByTestId("toast")).toHaveTextContent("已沿用空間裡的同一個網址");
  });

  it("an empty title is sent as null and a fresh address shows no reuse toast", async () => {
    const fetchMock = stubPost(() => linkResult());
    const { onClose } = setup();
    fireEvent.change(screen.getByLabelText("網址"), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "加入" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(JSON.parse(String(posts(fetchMock)[0]![1]?.body))).toEqual({ url: "https://example.com/", title: null });
    expect(screen.queryByTestId("toast")).toBeNull();
  });

  it("rejects an over-long title before sending", async () => {
    const fetchMock = stubPost(() => linkResult());
    setup();
    fireEvent.change(screen.getByLabelText("網址"), { target: { value: "https://example.com" } });
    fireEvent.change(screen.getByLabelText("標題（選填）"), { target: { value: "x".repeat(201) } });
    fireEvent.click(screen.getByRole("button", { name: "加入" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("標題最多 200 個字元");
    expect(posts(fetchMock)).toHaveLength(0);
  });

  it.each([
    ["reference_limit_reached", "這篇已有 200 筆參考，先移除再加。"],
    ["link_limit_reached", "這個空間已有 10,000 個連結，先移除再加。"],
  ])("a 409 %s shows the localized limit message and keeps the form open", async (code, text) => {
    stubPost(() => json({ error: { code, message: "server english text" } }, 409));
    const { onClose } = setup();
    fireEvent.change(screen.getByLabelText("網址"), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "加入" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("cancel closes without sending", async () => {
    const fetchMock = stubPost(() => linkResult());
    const { onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalled();
    expect(posts(fetchMock)).toHaveLength(0);
  });

  it("the dialog variant drops the panel's inset box and the panel variant keeps it", () => {
    stubPost(() => linkResult());
    const owner = { useAddLink: () => useAddLinkReference(REF_NOTE) };
    const client = new QueryClient();
    const { container, rerender } = render(
      <QueryClientProvider client={client}>
        <AddLinkForm owner={owner} onClose={() => {}} />
      </QueryClientProvider>,
    );
    const panelClass = container.querySelector("form")!.className;
    expect(panelClass).toContain("border-brand");
    rerender(
      <QueryClientProvider client={client}>
        <AddLinkForm owner={owner} onClose={() => {}} variant="dialog" />
      </QueryClientProvider>,
    );
    const dialogClass = container.querySelector("form")!.className;
    expect(dialogClass).not.toContain("border-brand");
    expect(dialogClass).not.toContain("ml-[34px]");
  });
});

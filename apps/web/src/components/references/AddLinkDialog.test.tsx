import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { useAddLinkReference } from "@/api/references";
import { REF_NOTE, json } from "@/test/reference-fixtures";
import { AddLinkDialog } from "./AddLinkDialog";

function stubPost(respond: () => Promise<Response>) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `/api/notes/${REF_NOTE}/references/links` && init?.method === "POST") return respond();
    return json({}, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const linkResult = () =>
  json({ reference: { id: "r1", kind: "link", accessible: true, itemId: "i1", url: "https://example.com/", title: null }, created: true, alreadyReferenced: false });

function setup() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddLinkDialog owner={{ useAddLink: () => useAddLinkReference(REF_NOTE) }} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { onClose };
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-TW");
  await import("@/i18n/references-strings");
});
afterEach(() => vi.unstubAllGlobals());

describe("AddLinkDialog", () => {
  it("renders the form inside a titled dialog", () => {
    stubPost(() => linkResult());
    setup();
    const dialog = screen.getByRole("dialog", { name: "新增連結" });
    expect(within(dialog).getByLabelText("網址")).toHaveFocus();
  });

  it("closes after a successful add", async () => {
    const fetchMock = stubPost(() => linkResult());
    const { onClose } = setup();
    fireEvent.change(screen.getByLabelText("網址"), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "加入" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("stays open when the add fails", async () => {
    stubPost(() => json({ error: { code: "link_limit_reached", message: "x" } }, 409));
    const { onClose } = setup();
    fireEvent.change(screen.getByLabelText("網址"), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "加入" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("Cancel closes it", () => {
    stubPost(() => linkResult());
    const { onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("refuses to close while the add is in flight", async () => {
    let finish!: (r: Response) => void;
    stubPost(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const { onClose } = setup();
    fireEvent.change(screen.getByLabelText("網址"), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "加入" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "加入" })).toBeDisabled());
    fireEvent.keyDown(screen.getByLabelText("網址"), { key: "Escape" });
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    finish(await linkResult());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

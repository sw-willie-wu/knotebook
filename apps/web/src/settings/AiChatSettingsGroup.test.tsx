import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AiChatSettingsDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { AiChatSettingsGroup } from "./AiChatSettingsGroup";
import enManagement from "@/i18n/management.en.json";
import zhManagement from "@/i18n/management.zh-TW.json";

const URL_ = "/api/admin/ai/chat/settings";
const RANGE_MESSAGE = "Use a whole number from 1 to 3650.";

function res(status: number, body: unknown): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body) } as unknown as Response;
}

interface Server {
  settings: AiChatSettingsDto;
  patch?: (body: Record<string, unknown>) => Response;
}

function setup(server: Server) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === URL_ && method === "GET") return Promise.resolve(res(200, server.settings));
    if (url === URL_ && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Promise.resolve(server.patch ? server.patch(body) : res(200, { ...server.settings, ...body }));
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  render(
    <QueryClientProvider client={queryClient}>
      <AiChatSettingsGroup />
      <Toaster />
    </QueryClientProvider>,
  );
  const patches = () =>
    fetchMock.mock.calls
      .filter(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "PATCH")
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as unknown);
  return { patches, invalidate };
}

const area = async () => {
  const region = await screen.findByRole("region", { name: "AI chat" });
  await within(region).findByRole("switch", { name: "Turn on AI chat" });
  return within(region);
};
const daysField = async () => (await area()).getByLabelText("Keep conversations for (days)");
const saveButton = async () => (await area()).getByRole("button", { name: "Save" });
const foreverBox = async () => (await area()).getByRole("checkbox", { name: "Keep forever" });
const typeDays = async (value: string) => fireEvent.change(await daysField(), { target: { value } });

describe("AiChatSettingsGroup", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the stored switch and retention", async () => {
    setup({ settings: { enabled: true, retentionDays: 90 } });
    expect((await area()).getByRole("switch", { name: "Turn on AI chat" })).toBeChecked();
    expect(await daysField()).toHaveValue("90");
    expect(await foreverBox()).not.toBeChecked();
    expect(await saveButton()).toBeDisabled();
  });

  it("shows the data-flow sentence in English and in Traditional Chinese", async () => {
    setup({ settings: { enabled: false, retentionDays: null } });
    expect(await (await area()).findByText(enManagement.settings.ai.chat.dataFlow)).toBeInTheDocument();
    expect(enManagement.settings.ai.chat.dataFlow).toContain("library files");
    expect(zhManagement.settings.ai.chat.dataFlow).toContain("空間資料庫檔案");
    await i18n.changeLanguage("zh-TW");
    expect(await screen.findByText(zhManagement.settings.ai.chat.dataFlow)).toBeInTheDocument();
  });

  it("turning the switch on sends enabled and invalidates the chat queries", async () => {
    const { patches, invalidate } = setup({ settings: { enabled: false, retentionDays: null } });
    const sw = (await area()).getByRole("switch", { name: "Turn on AI chat" });
    fireEvent.click(sw);
    await waitFor(() => expect(patches()).toEqual([{ enabled: true }]));
    await waitFor(() => expect(sw).toBeChecked());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-chat"] });
  });

  it("a failed switch change keeps the old value and shows a toast", async () => {
    setup({ settings: { enabled: false, retentionDays: null }, patch: () => res(500, { error: { code: "internal", message: "boom" } }) });
    const sw = (await area()).getByRole("switch", { name: "Turn on AI chat" });
    fireEvent.click(sw);
    expect(await screen.findByText(i18n.t("errors.internal"))).toBeInTheDocument();
    expect(sw).not.toBeChecked();
  });

  it.each(["0", "3651", "1.5", "", "abc"])("%j cannot be saved", async (value) => {
    const { patches } = setup({ settings: { enabled: true, retentionDays: 90 } });
    await typeDays(value);
    expect(await saveButton()).toBeDisabled();
    expect(patches()).toEqual([]);
  });

  it.each([1, 3650])("%i can be saved", async (value) => {
    const { patches } = setup({ settings: { enabled: true, retentionDays: 90 } });
    await typeDays(String(value));
    const button = await saveButton();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(patches()).toEqual([{ retentionDays: value }]));
  });

  it("keeping forever checked sends null and disables the number field", async () => {
    const { patches } = setup({ settings: { enabled: true, retentionDays: 90 } });
    fireEvent.click(await foreverBox());
    expect(await daysField()).toBeDisabled();
    fireEvent.click(await saveButton());
    await waitFor(() => expect(patches()).toEqual([{ retentionDays: null }]));
  });

  it("unchecking forever asks for a number before Save can be pressed", async () => {
    const { patches } = setup({ settings: { enabled: true, retentionDays: null } });
    const box = await foreverBox();
    expect(box).toBeChecked();
    expect(await daysField()).toBeDisabled();
    fireEvent.click(box);
    expect(await daysField()).toBeEnabled();
    expect(await daysField()).toHaveValue("");
    expect(await saveButton()).toBeDisabled();
    await typeDays("30");
    fireEvent.click(await saveButton());
    await waitFor(() => expect(patches()).toEqual([{ retentionDays: 30 }]));
  });

  it("a second click while the change is saving sends nothing more", async () => {
    let release: ((r: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { patches } = setup({ settings: { enabled: false, retentionDays: null }, patch: () => pending as unknown as Response });
    const sw = (await area()).getByRole("switch", { name: "Turn on AI chat" });
    fireEvent.click(sw);
    await waitFor(() => expect(sw).toBeDisabled());
    fireEvent.click(sw);
    expect(patches()).toEqual([{ enabled: true }]);
    release?.(res(200, { enabled: true, retentionDays: null }));
    await waitFor(() => expect(sw).toBeChecked());
  });

  it("shows the server's message on a 400", async () => {
    setup({
      settings: { enabled: true, retentionDays: 90 },
      patch: () => res(400, { error: { code: "invalid_body", message: RANGE_MESSAGE } }),
    });
    await typeDays("100");
    fireEvent.click(await saveButton());
    expect(await (await area()).findByRole("alert")).toHaveTextContent(RANGE_MESSAGE);
  });

  it("saving the retention shows the saved toast once", async () => {
    const { patches } = setup({ settings: { enabled: true, retentionDays: 90 } });
    await typeDays("30");
    fireEvent.click(await saveButton());
    await waitFor(() => expect(patches()).toEqual([{ retentionDays: 30 }]));
    expect(await screen.findAllByText(enManagement.settings.ai.chat.retentionSaved)).toHaveLength(1);
  });

  it.each([400, 500])("a failed retention save (%i) shows no saved toast", async (status) => {
    const { patches } = setup({
      settings: { enabled: true, retentionDays: 90 },
      patch: () => res(status, { error: { code: status === 400 ? "invalid_body" : "internal", message: RANGE_MESSAGE } }),
    });
    await typeDays("100");
    fireEvent.click(await saveButton());
    await waitFor(() => expect(patches()).toEqual([{ retentionDays: 100 }]));
    expect(await (await area()).findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(enManagement.settings.ai.chat.retentionSaved)).not.toBeInTheDocument();
  });

  it("turning the switch shows no saved toast", async () => {
    const { patches } = setup({ settings: { enabled: false, retentionDays: 90 } });
    fireEvent.click((await area()).getByRole("switch", { name: "Turn on AI chat" }));
    await waitFor(() => expect(patches()).toEqual([{ enabled: true }]));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Turn on AI chat" })).toBeChecked());
    expect(screen.queryByText(enManagement.settings.ai.chat.retentionSaved)).not.toBeInTheDocument();
  });

  it("the Save button is not a solid button", async () => {
    setup({ settings: { enabled: true, retentionDays: 90 } });
    const classes = (await saveButton()).className.split(/\s+/);
    for (const solid of ["bg-brand-deep", "bg-brand", "bg-primary", "bg-destructive"]) expect(classes).not.toContain(solid);
  });
  it("an older server that doesn't send the switch shows none", async () => {
    setup({ settings: { enabled: true, retentionDays: 90 } });
    await area();
    expect((await area()).queryByRole("switch", { name: "Allow AI to write group notes automatically" })).toBeNull();
  });

  it("the group-write switch shows the stored value and its help, and turning it off sends only that field", async () => {
    const { patches, invalidate } = setup({ settings: { enabled: true, retentionDays: 90, autoGroupWrites: true } });
    const sw = (await area()).getByRole("switch", { name: "Allow AI to write group notes automatically" });
    expect(sw).toBeChecked();
    expect(sw).toHaveAccessibleDescription(`${enManagement.settings.ai.chat.autoGroupHelp} ${enManagement.settings.ai.chat.autoGroupCaution}`);
    fireEvent.click(sw);
    await waitFor(() => expect(patches()).toEqual([{ autoGroupWrites: false }]));
    await waitFor(() => expect(sw).not.toBeChecked());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-chat"] });
  });

  it("a failed group-write change keeps the stored value and shows a toast", async () => {
    setup({
      settings: { enabled: true, retentionDays: 90, autoGroupWrites: true },
      patch: () => res(500, { error: { code: "internal", message: "boom" } }),
    });
    const sw = (await area()).getByRole("switch", { name: "Allow AI to write group notes automatically" });
    fireEvent.click(sw);
    expect(await screen.findByText(i18n.t("errors.internal"))).toBeInTheDocument();
    expect(sw).toBeChecked();
  });
});

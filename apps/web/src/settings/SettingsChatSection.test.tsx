import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatStatusDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { chatKeys } from "@/api/ai-chat-status";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { SettingsChatSection } from "./SettingsChatSection";

const ME: UserDto = {
  id: "u-alice", email: "alice@example.com", handle: "alice", displayName: "Alice",
  isAdmin: false, mustChangePassword: false, hasPassword: true, autoVersions: true, avatar: null,
};
const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const LABEL = "New conversations look only in their references";
const FAILED = "Couldn't save this setting. Try again.";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let answers: { status: () => Response | Promise<Response>; save: (value: boolean) => Response | Promise<Response> };
let saves: { url: string; method: string; body: unknown }[];

beforeEach(async () => {
  await i18n.changeLanguage("en");
  saves = [];
  answers = { status: () => json(ON), save: (value) => json({ referencesOnlyByDefault: value }) };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/me") return json(ME);
      if (url === "/api/ai/chat/status") return answers.status();
      const body = JSON.parse(String(init?.body)) as { references_only_by_default: boolean };
      saves.push({ url, method: init?.method ?? "GET", body });
      return answers.save(body.references_only_by_default);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const cached = (queryClient: QueryClient) => queryClient.getQueryData<ChatStatusDto>(chatKeys.status(ME.id));
const toggle = () => screen.findByRole("switch", { name: LABEL });

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, ME);
  render(
    <QueryClientProvider client={queryClient}>
      <SettingsChatSection />
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("SettingsChatSection", () => {
  it("off by default; turned on it is saved, and the cached chat status has it without another read", async () => {
    let read = 0;
    answers.status = () => (read++, json(ON));
    const queryClient = setup();
    expect(screen.getByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();
    const box = await toggle();
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleDescription(/Conversations you already have aren't changed/);
    fireEvent.click(box);
    await waitFor(() => expect(cached(queryClient)).toEqual({ ...ON, referencesOnlyByDefault: true }));
    expect(saves).toEqual([{ url: "/api/ai/chat/preferences", method: "PATCH", body: { references_only_by_default: true } }]);
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).toBeChecked();
    expect(read).toBe(1);
  });

  it("turned off, the cached status drops the field, as the server does", async () => {
    answers.status = () => json({ ...ON, referencesOnlyByDefault: true });
    const queryClient = setup();
    const box = await toggle();
    expect(box).toBeChecked();
    fireEvent.click(box);
    await waitFor(() => expect(cached(queryClient)).toEqual(ON));
    expect(cached(queryClient)).not.toHaveProperty("referencesOnlyByDefault");
    expect(saves[0]!.body).toEqual({ references_only_by_default: false });
  });

  it("while saving it shows the new value and is disabled; a failure puts it back with an error, which the next try clears", async () => {
    let finish!: (r: Response) => void;
    answers.save = () => new Promise((resolve) => (finish = resolve));
    const queryClient = setup();
    const box = await toggle();
    fireEvent.click(box);
    await waitFor(() => expect(box).toBeDisabled());
    expect(box).toBeChecked();
    await waitFor(() => expect(saves).toHaveLength(1));
    await act(async () => finish(json({ error: { code: "internal", message: "boom" } }, 500)));
    expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
    expect(box).toBeEnabled();
    expect(box).not.toBeChecked();
    expect(cached(queryClient)).toEqual(ON);
    fireEvent.click(box);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(saves).toHaveLength(2));
    await act(async () => finish(json({ referencesOnlyByDefault: true })));
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).toBeChecked();
  });

  it("a status read under way since before the save doesn't bring the old value back", async () => {
    const late: ((r: Response) => void)[] = [];
    answers.status = () => new Promise((resolve) => late.push(resolve));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(SESSION_QUERY_KEY, ME);
    queryClient.setQueryData(chatKeys.status(ME.id), ON);
    render(
      <QueryClientProvider client={queryClient}>
        <SettingsChatSection />
      </QueryClientProvider>,
    );
    const box = await toggle();
    await waitFor(() => expect(late).toHaveLength(1));
    fireEvent.click(box);
    await waitFor(() => expect(box).toBeEnabled());
    await act(async () => late[0]!(json(ON)));
    expect(cached(queryClient)).toEqual({ ...ON, referencesOnlyByDefault: true });
    expect(box).toBeChecked();
  });

  it("chat off: says so and offers no switch", async () => {
    answers.status = () => json({ ...ON, enabled: false, available: false });
    setup();
    expect(await screen.findByText("AI chat isn't turned on for this site.")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("the status can't be read: an error with a retry", async () => {
    answers.status = () => json({ error: { code: "internal", message: "boom" } }, 500);
    setup();
    await screen.findByRole("alert");
    answers.status = () => json(ON);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("app.retry") }));
    expect(await toggle()).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    setup();
    expect(await screen.findByRole("switch", { name: "新對話預設只查參考資料" })).toBeInTheDocument();
    expect(screen.getByText("你的新對話怎麼開始。")).toBeInTheDocument();
    expect(screen.getByText("打開後，新對話只查你加進參考資料的筆記與檔案。已有的對話不受影響；每條對話都可以用輸入框裡的按鈕切換。")).toBeInTheDocument();
  });
});

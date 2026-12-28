import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatConversationDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { Toaster } from "@/components/ui/toast";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { TITLE_DEBOUNCE_MS } from "@/components/TitleInput";
import { ConversationTitleInput } from "./ConversationTitleInput";

const CID = "11111111-1111-4111-8111-111111111111";
const URL = `/api/ai/chat/conversations/${CID}`;

function response(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

const patchOk = (title: string) => response(200, { id: CID, title });

type Fetch = ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;

function stubFetch(respond: (title: string) => Promise<Response> | Response): Fetch {
  const fetchMock: Fetch = vi.fn((_input, init) => Promise.resolve(respond((JSON.parse(String(init?.body)) as { title: string }).title)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function sentTitles(fetchMock: Fetch): string[] {
  return fetchMock.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { title: string }).title);
}

/** A fetch that stays pending until `release` is called; `started` resolves once the request has gone out. */
function pendingFetch() {
  let release: (r: Response) => void = () => undefined;
  const fetchMock = stubFetch(() => new Promise<Response>((resolve) => (release = resolve)));
  const started = () => waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  return { fetchMock, started, release: (r: Response) => act(async () => release(r)) };
}

function ui(title: string | null) {
  return <ConversationTitleInput userId="u1" conversationId={CID} title={title} />;
}

function renderField(title: string | null = "Old title") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const dto: ChatConversationDto = { id: CID, title, referencesOnly: false, messages: [] };
  queryClient.setQueryData(chatKeys.conversation("u1", CID), dto);
  const view = render(
    <QueryClientProvider client={queryClient}>
      {ui(title)}
      <Toaster />
    </QueryClientProvider>,
  );
  const rerenderWith = (next: string | null) =>
    view.rerender(
      <QueryClientProvider client={queryClient}>
        {ui(next)}
        <Toaster />
      </QueryClientProvider>,
    );
  return { queryClient, rerenderWith };
}

const field = () => screen.getByLabelText("Conversation title") as HTMLInputElement;
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const elapse = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
/** Lets a request that a save would start actually go out before asserting that none did. */
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(TITLE_DEBOUNCE_MS + 50)));

describe("ConversationTitleInput", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("PATCHes the typed title once, 800 ms after the last keystroke", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField();
    type("a");
    elapse(300);
    type("ab");
    elapse(TITLE_DEBOUNCE_MS - 50);
    expect(fetchMock).not.toHaveBeenCalled();
    elapse(60);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(URL);
    expect(init?.method).toBe("PATCH");
    expect(sentTitles(fetchMock)).toEqual(["ab"]);
  });

  it("sends the trimmed title", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField();
    type("  Plan B  ");
    fireEvent.blur(field());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sentTitles(fetchMock)).toEqual(["Plan B"]);
    await waitFor(() => expect(field().value).toBe("Plan B"));
  });

  it("blur saves at once and the timer does not send a second time", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField();
    type("Blurred");
    fireEvent.blur(field());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    elapse(TITLE_DEBOUNCE_MS + 100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a title that trims to the stored one", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField();
    type("Old title  ");
    await settle();
    fireEvent.blur(field());
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing for a blank title", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField();
    type("   ");
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an empty field on blur goes back to the stored title without a request", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField();
    type("");
    fireEvent.blur(field());
    expect(field().value).toBe("Old title");
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps what was typed since the save began", async () => {
    const pending = pendingFetch();
    renderField();
    type("First");
    fireEvent.blur(field());
    type("First and more");
    await pending.started();
    await pending.release(patchOk("First"));
    expect(field().value).toBe("First and more");
  });

  it("a failed save shows the error toast and puts the old title back", async () => {
    const fetchMock = stubFetch(() => response(429, { error: { code: "too_many_requests", message: "slow down" } }));
    renderField();
    type("Nope");
    fireEvent.blur(field());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Too many requests. Please slow down.")).toBeTruthy();
    expect(field().value).toBe("Old title");
  });

  it("a failed save leaves text typed afterwards alone", async () => {
    const pending = pendingFetch();
    renderField();
    type("Nope");
    fireEvent.blur(field());
    type("Something else");
    await pending.started();
    await pending.release(response(429, { error: { code: "too_many_requests", message: "slow down" } }));
    expect(await screen.findByText("Too many requests. Please slow down.")).toBeTruthy();
    expect(field().value).toBe("Something else");
  });

  it("an automatic title arriving while the field is focused with unsaved text leaves the text, which is then saved and shown", async () => {
    const fetchMock = stubFetch(patchOk);
    const { rerenderWith } = renderField(null);
    fireEvent.focus(field());
    type("My own title");
    rerenderWith("What is the plan for May");
    expect(field().value).toBe("My own title");
    elapse(TITLE_DEBOUNCE_MS + 10);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sentTitles(fetchMock)).toEqual(["My own title"]);
    await waitFor(() => expect(field().value).toBe("My own title"));
  });

  it("an automatic title arriving over unsaved text leaves the text even when the field is not focused", () => {
    const { rerenderWith } = renderField(null);
    type("My own title");
    rerenderWith("What is the plan for May");
    expect(field().value).toBe("My own title");
  });

  it("an automatic title arriving while the field is focused but untouched waits for the blur", () => {
    const fetchMock = stubFetch(patchOk);
    const { rerenderWith } = renderField(null);
    fireEvent.focus(field());
    rerenderWith("What is the plan for May");
    expect(field().value).toBe("");
    fireEvent.blur(field());
    expect(field().value).toBe("What is the plan for May");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a title arriving while the field is idle is shown at once", () => {
    const { rerenderWith } = renderField(null);
    expect(field().value).toBe("");
    rerenderWith("What is the plan for May");
    expect(field().value).toBe("What is the plan for May");
  });

  it("a refetch landing while a save is in flight does not overwrite the field, and the saved title wins afterwards", async () => {
    const pending = pendingFetch();
    const { rerenderWith } = renderField("Old title");
    fireEvent.focus(field());
    type("New title");
    fireEvent.blur(field());
    await pending.started();
    rerenderWith("Old title (stale refetch)");
    expect(field().value).toBe("New title");
    await pending.release(patchOk("New title"));
    expect(field().value).toBe("New title");
  });

  it("a stored title ending in a space or line break sends nothing when focused and left", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField("Cut here ");
    fireEvent.focus(field());
    fireEvent.blur(field());
    await settle();
    expect(field().value).toBe("Cut here");
    cleanup();
    renderField("Cut here\n");
    fireEvent.focus(field());
    fireEvent.blur(field());
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a field that only gained a trailing space is not unsaved: an arriving title replaces it and nothing is sent", async () => {
    const fetchMock = stubFetch(patchOk);
    const { rerenderWith } = renderField("abc");
    type("abc ");
    rerenderWith("What is the plan for May");
    expect(field().value).toBe("What is the plan for May");
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an older save answering after a newer one does not change what counts as stored", async () => {
    const resolvers: Array<(r: Response) => void> = [];
    const fetchMock = stubFetch(() => new Promise<Response>((resolve) => resolvers.push(resolve)));
    renderField("Old title");
    type("A");
    fireEvent.blur(field());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    type("B");
    fireEvent.blur(field());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => resolvers[1]!(patchOk("B")));
    await act(async () => resolvers[0]!(patchOk("A")));
    expect(field().value).toBe("B");
    type("B ");
    fireEvent.blur(field());
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("switching to another conversation with an edit still waiting for the debounce saves it once, for the conversation it was typed in", async () => {
    const fetchMock = stubFetch(patchOk);
    const other = "22222222-2222-4222-8222-222222222222";
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const page = (id: string, title: string) => (
      <QueryClientProvider client={queryClient}>
        <ConversationTitleInput key={id} userId="u1" conversationId={id} title={title} />
      </QueryClientProvider>
    );
    const view = render(page(CID, "Old title"));
    type("Typed name");
    elapse(TITLE_DEBOUNCE_MS - 100);
    view.rerender(page(other, "Other title"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]![0])).toBe(URL);
    expect(sentTitles(fetchMock)).toEqual(["Typed name"]);
    expect(field().value).toBe("Other title");
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaving the page with an edit still waiting for the debounce saves it", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField("Old title");
    type("  Unsaved ");
    cleanup();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sentTitles(fetchMock)).toEqual(["Unsaved"]);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaving with a blank or unchanged edit waiting sends nothing", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField("Old title");
    type("   ");
    cleanup();
    renderField("Old title");
    type("Old title ");
    cleanup();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaving after the waiting edit was already saved sends nothing more", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField("Old title");
    type("Saved");
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    cleanup();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a title that arrived during the save does not replace the saved one", async () => {
    const pending = pendingFetch();
    const { rerenderWith } = renderField("Old title");
    type("Mine");
    fireEvent.blur(field());
    rerenderWith("Elsewhere");
    await pending.started();
    await pending.release(patchOk("Mine"));
    expect(field().value).toBe("Mine");
  });

  it("shows line breaks in an automatic title as spaces and sends nothing when focused and left", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField("first line\r\nsecond\nthird\u2028fourth");
    expect(field().value).toBe("first line second third fourth");
    fireEvent.focus(field());
    fireEvent.blur(field());
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves the flattened text when the person edits a title that had line breaks", async () => {
    const fetchMock = stubFetch(patchOk);
    renderField("first line\nsecond");
    type("first line second!");
    fireEvent.blur(field());
    await waitFor(() => expect(sentTitles(fetchMock)).toEqual(["first line second!"]));
  });

  it("is labelled and has a placeholder in English and Traditional Chinese, and limits the length to 200", async () => {
    renderField(null);
    expect(field().placeholder).toBe("New chat");
    expect(field().maxLength).toBe(200);
    expect(field().getAttribute("dir")).toBe("auto");
    await act(() => i18n.changeLanguage("zh-TW"));
    const zh = screen.getByLabelText("對話標題") as HTMLInputElement;
    expect(zh.placeholder).toBe("新對話");
  });

  it("a saved title lands in the conversation cache and invalidates the lists, without cancelling queries", async () => {
    stubFetch(patchOk);
    const { queryClient } = renderField("Old title");
    const cancel = vi.spyOn(queryClient, "cancelQueries");
    queryClient.setQueryData(chatKeys.conversations("u1"), []);
    type("Renamed");
    fireEvent.blur(field());
    await waitFor(() => expect(queryClient.getQueryData<ChatConversationDto>(chatKeys.conversation("u1", CID))?.title).toBe("Renamed"));
    expect(queryClient.getQueryState(chatKeys.conversation("u1", CID))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(chatKeys.conversations("u1"))?.isInvalidated).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
  });
});

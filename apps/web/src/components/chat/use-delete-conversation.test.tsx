import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { editKeys } from "@/components/ai-edits/edits-api";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import type { ChatStore } from "./store";
import { chatErrorText, openConversationId, useDeleteConversation } from "./use-delete-conversation";

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const USER = "alice";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fail = (status: number, code: string) => json({ error: { code, message: code } }, status);

let deletes: string[];

function stubDelete(answer: () => Response | Promise<Response>): void {
  deletes = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "DELETE") {
        deletes.push(String(input));
        return answer();
      }
      return json({ conversations: [] });
    }),
  );
}

let hook: ReturnType<typeof useDeleteConversation>;

function Harness() {
  hook = useDeleteConversation();
  const navigate = useNavigate();
  return (
    <>
      <span data-testid="location">{useLocation().pathname}</span>
      <button type="button" onClick={() => void navigate(`/chat/${C2}`)}>
        open the other one
      </button>
    </>
  );
}

function setup(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holder = createChatHolder(USER);
  queryClient.setQueryData(chatKeys.conversation(USER, C1), { id: C1, title: "First", referencesOnly: false, messages: [] });
  queryClient.setQueryData(chatKeys.references(USER, C1), []);
  queryClient.setQueryData(editKeys.list("note-1", USER), []);
  queryClient.setQueryData(chatKeys.conversation(USER, C2), { id: C2, title: "Second", referencesOnly: false, messages: [] });
  render(
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="*" element={<Harness />} />
          </Routes>
        </MemoryRouter>
        <Toaster />
      </ChatHolderContext.Provider>
    </QueryClientProvider>,
  );
  const store = holder.store as ChatStore;
  act(() => {
    store.setDraft(C1, "half a question");
    store.setDraft(C2, "another draft");
  });
  return { queryClient, store };
}

const location = () => screen.getByTestId("location").textContent;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  dismissAllToasts();
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => dismissAllToasts());
});

describe("openConversationId", () => {
  it("reads the id of a chat page and nothing else", () => {
    expect(openConversationId(`/chat/${C1}`)).toBe(C1);
    expect(openConversationId("/")).toBeNull();
    expect(openConversationId(`/chat/${C1}/more`)).toBeNull();
    expect(openConversationId("/n/alice/a-note")).toBeNull();
  });
});

describe("chatErrorText", () => {
  it("uses the code's sentence, and the general one for a code without a string or for anything that isn't an ApiFail", () => {
    const t = i18n.t.bind(i18n) as (key: string, options?: Record<string, unknown>) => string;
    expect(chatErrorText(t, new ApiFail(409, "chat_busy", "x"))).toBe("This conversation is still being answered or condensed. Wait for it to finish; an answer can also be stopped.");
    expect(chatErrorText(t, new ApiFail(500, "no_such_code", "x"))).toBe("An unexpected error occurred.");
    expect(chatErrorText(t, new TypeError("Failed to fetch"))).toBe("An unexpected error occurred.");
  });
});

describe("useDeleteConversation", () => {
  it("deletes, drops that conversation's cache and unsent text, and leaves the others", async () => {
    stubDelete(() => new Response(null, { status: 204 }));
    const { queryClient, store } = setup("/");
    let result: boolean | undefined;
    await act(async () => {
      result = await hook.deleteConversation(C1);
    });
    expect(result).toBe(true);
    expect(deletes).toEqual([`/api/ai/chat/conversations/${C1}`]);
    expect(queryClient.getQueryData(chatKeys.conversation(USER, C1))).toBeUndefined();
    expect(queryClient.getQueryData(chatKeys.references(USER, C1))).toBeUndefined();
    expect(queryClient.getQueryData(chatKeys.conversation(USER, C2))).toBeDefined();
    expect(store.getSnapshot().drafts[C1]).toBeUndefined();
    expect(store.getSnapshot().drafts[C2]).toBe("another draft");
    expect(queryClient.getQueryState(editKeys.list("note-1", USER))?.isInvalidated).toBe(true);
    expect(location()).toBe("/");
  });

  it("leaves the open conversation's page for home, replacing the entry", async () => {
    stubDelete(() => new Response(null, { status: 204 }));
    setup(`/chat/${C1}`);
    await act(async () => {
      await hook.deleteConversation(C1);
    });
    expect(location()).toBe("/");
  });

  it("stays on another conversation's page", async () => {
    stubDelete(() => new Response(null, { status: 204 }));
    setup(`/chat/${C2}`);
    await act(async () => {
      await hook.deleteConversation(C1);
    });
    expect(location()).toBe(`/chat/${C2}`);
  });

  it("checks the page when the answer arrives, so opening another conversation meanwhile keeps it open", async () => {
    let answer!: (r: Response) => void;
    stubDelete(() => new Promise<Response>((r) => (answer = r)));
    setup(`/chat/${C1}`);
    let pending!: Promise<boolean>;
    act(() => {
      pending = hook.deleteConversation(C1);
    });
    await waitFor(() => expect(deletes).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "open the other one" }));
    expect(location()).toBe(`/chat/${C2}`);
    await act(async () => {
      answer(new Response(null, { status: 204 }));
      await pending;
    });
    expect(location()).toBe(`/chat/${C2}`);
  });

  it("treats a 404 as already deleted", async () => {
    stubDelete(() => fail(404, "not_found"));
    const { queryClient, store } = setup(`/chat/${C1}`);
    let result: boolean | undefined;
    await act(async () => {
      result = await hook.deleteConversation(C1);
    });
    expect(result).toBe(true);
    expect(queryClient.getQueryData(chatKeys.conversation(USER, C1))).toBeUndefined();
    expect(queryClient.getQueryData(chatKeys.references(USER, C1))).toBeUndefined();
    expect(store.getSnapshot().drafts[C1]).toBeUndefined();
    expect(location()).toBe("/");
    expect(screen.queryByText("We couldn't find what you were looking for.")).toBeNull();
    expect(queryClient.getQueryState(editKeys.list("note-1", USER))?.isInvalidated).toBe(true);
  });

  it("a conversation still being answered keeps everything and shows the busy message", async () => {
    stubDelete(() => fail(409, "chat_busy"));
    const { queryClient, store } = setup(`/chat/${C1}`);
    let result: boolean | undefined;
    await act(async () => {
      result = await hook.deleteConversation(C1);
    });
    expect(result).toBe(false);
    expect(await screen.findByText("This conversation is still being answered or condensed. Wait for it to finish; an answer can also be stopped.")).toBeInTheDocument();
    expect(queryClient.getQueryData(chatKeys.conversation(USER, C1))).toBeDefined();
    expect(store.getSnapshot().drafts[C1]).toBe("half a question");
    expect(location()).toBe(`/chat/${C1}`);
  });

  it("shows any other failure with the site's message for its code", async () => {
    stubDelete(() => fail(429, "too_many_requests"));
    setup("/");
    await act(async () => {
      await hook.deleteConversation(C1);
    });
    expect(await screen.findByText("Too many requests. Please slow down.")).toBeInTheDocument();
  });

  it("sends one request for a second call made before the first is answered", async () => {
    let answer!: (r: Response) => void;
    stubDelete(() => new Promise<Response>((r) => (answer = r)));
    setup("/");
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = hook.deleteConversation(C1);
      second = hook.deleteConversation(C1);
    });
    await waitFor(() => expect(deletes).toHaveLength(1));
    await act(async () => {
      answer(new Response(null, { status: 204 }));
      await first;
    });
    expect(await second).toBe(false);
    expect(deletes).toHaveLength(1);
  });
});

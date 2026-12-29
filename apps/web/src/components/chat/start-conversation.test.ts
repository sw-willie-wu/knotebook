import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { ChatStatusDto, NoteReferenceDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { toast } from "@/components/ui/toast";
import { createChatStore, type ChatStore } from "./store";
import { createAndOpenConversation, type StartOptions } from "./start-conversation";

vi.mock("@/components/ui/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/toast")>()),
  toast: vi.fn(),
}));

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const C3 = "33333333-3333-4333-8333-333333333333";
const N1 = "aaaaaaaa-1111-4111-8111-111111111111";
const N2 = "bbbbbbbb-2222-4222-8222-222222222222";
const ITEM = "cccccccc-3333-4333-8333-333333333333";
const LIST = "/api/ai/chat/conversations";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fail = (status: number, code: string) => json({ error: { code, message: code } }, status);
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

interface Call {
  method: string;
  url: string;
  body: unknown;
}
let calls: Call[];
let steps: string[];

function stubFetch(handler: (call: Call) => Response | Promise<Response>): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { method: (init?.method ?? "GET").toUpperCase(), url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      steps.push(`${call.method} ${call.url}`);
      return handler(call);
    }),
  );
}

const reference = (id: string): NoteReferenceDto => ({ id }) as unknown as NoteReferenceDto;

/** Creates C1; adding references answers with `add`; everything else 204. */
function stubServer(o: { create?: () => Response | Promise<Response>; add?: () => Response | Promise<Response> } = {}) {
  stubFetch(({ method, url }) => {
    if (method === "POST" && url === LIST) return o.create?.() ?? json({ id: C1 }, 201);
    if (method === "POST" && url === `${LIST}/${C1}/references`) return o.add?.() ?? json({ references: [reference("r1")] });
    if (method === "DELETE") return new Response(null, { status: 204 });
    return json({});
  });
}

let holder: ChatHolder;
let queryClient: QueryClient;
let store: ChatStore;
let navigate: ReturnType<typeof vi.fn>;

function setup(userId = "alice") {
  holder = createChatHolder(userId);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  store = createChatStore({ userId, queryClient, stream: () => new Promise(() => undefined) });
  holder.store = store;
  holder.abortRunning = () => store.abortRunning();
  const setDraft = store.setDraft.bind(store);
  const ask = store.ask.bind(store);
  store.setDraft = (id, text) => {
    steps.push(`setDraft ${id} ${text}`);
    setDraft(id, text);
  };
  store.ask = (id, question, writeMode) => {
    steps.push(`ask ${id} ${question}`);
    ask(id, question, writeMode);
  };
  navigate = vi.fn((to: unknown) => {
    steps.push(`navigate ${String(to)}`);
  });
}

const ctx = () => ({ holder, queryClient, navigate: navigate as never });
const cacheStatus = (answeringMax: number) =>
  queryClient.setQueryData<ChatStatusDto>(chatKeys.status("alice"), { enabled: true, available: true, questionMaxChars: 4000, answeringMax });
/** Each create answers the next id, after its own deferred when one is given. */
function stubCreates(...answers: Array<{ id: string; wait?: Promise<void> }>) {
  stubFetch(async ({ method, url }) => {
    if (method === "POST" && url === LIST) {
      const answer = answers.shift()!;
      await answer.wait;
      return json({ id: answer.id }, 201);
    }
    return json({ references: [reference("r1")] });
  });
}
const start = (o?: StartOptions) => createAndOpenConversation(ctx(), o);
const posts = (url: string) => calls.filter((c) => c.method === "POST" && c.url === url);
const LISTS_INVALIDATED = `invalidate ${JSON.stringify(chatKeys.conversations("alice"))}`;

/** Logs each invalidation into `steps`, so its place among the requests can be asserted. */
function logInvalidations(): void {
  const invalidate = queryClient.invalidateQueries.bind(queryClient);
  vi.spyOn(queryClient, "invalidateQueries").mockImplementation((filters, options) => {
    steps.push(`invalidate ${JSON.stringify(filters?.queryKey)}`);
    return invalidate(filters, options);
  });
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  steps = [];
  vi.mocked(toast).mockClear();
  setup();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createAndOpenConversation", () => {
  it("with nothing to carry creates a conversation, reads the lists again and opens it", async () => {
    stubServer();
    queryClient.setQueryData(chatKeys.conversations("alice"), []);
    queryClient.setQueryData(chatKeys.noteConversations("alice", N1), []);
    expect(await start()).toEqual({ ok: true, id: C1, opened: true });
    expect(posts(LIST).map((c) => c.body)).toEqual([{}]);
    expect(queryClient.getQueryState(chatKeys.conversations("alice"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(chatKeys.noteConversations("alice", N1))?.isInvalidated).toBe(true);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(`/chat/${C1}`, undefined);
    expect(store.getSnapshot().drafts[C1]).toBeUndefined();
  });

  it("with a question sets it as the draft, then asks it, then opens the conversation", async () => {
    stubServer();
    expect(await start({ question: "What changed?" })).toEqual({ ok: true, id: C1, opened: true });
    expect(steps).toEqual([`POST ${LIST}`, `setDraft ${C1} What changed?`, `ask ${C1} What changed?`, `navigate /chat/${C1}`]);
    expect(store.getSnapshot().runningIds).toEqual([C1]);
  });

  it.each([
    ["the chosen mode", "auto", { write_mode: "auto" }, "auto"],
    ["without a choice, the server's default, which the question names itself", undefined, {}, "custom"],
  ] as const)("the first question can write a note before the conversation is loaded: %s", async (_name, writeMode, created, asked) => {
    stubServer();
    queryClient.setQueryData<ChatStatusDto>(chatKeys.status("alice"), {
      enabled: true,
      available: true,
      questionMaxChars: 4000,
      answeringMax: 3,
      writing: { mode: "custom", newOwnNote: "auto", newGroupNote: "ask", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true },
    });
    await start({ question: "Q", writeMode });
    expect(posts(LIST).map((c) => c.body)).toEqual([created]);
    expect(store.getSnapshot().runningById[C1]?.writeMode).toBe(asked);
  });

  it("a server that can't write notes is sent no mode", async () => {
    stubServer();
    cacheStatus(3);
    await start({ question: "Q" });
    expect(posts(LIST).map((c) => c.body)).toEqual([{}]);
    expect(store.getSnapshot().runningById[C1]).toBeDefined();
    expect(store.getSnapshot().runningById[C1]?.writeMode).toBeUndefined();
  });

  it("with a draft only sets it and asks nothing", async () => {
    stubServer();
    await start({ draft: "half a question" });
    expect(store.getSnapshot().drafts[C1]).toBe("half a question");
    expect(store.getSnapshot().runningIds).toEqual([]);
    expect(steps).not.toContainEqual(expect.stringMatching(/^ask /));
  });

  it("below the limit a question goes ahead while another conversation is being answered", async () => {
    stubServer();
    cacheStatus(2);
    store.ask(C2, "Earlier question");
    expect(await start({ question: "What changed?" })).toEqual({ ok: true, id: C1, opened: true });
    expect(store.getSnapshot().runningIds).toEqual([C2, C1]);
  });

  it("at the limit a question is refused before creating anything, so its text stays with the caller", async () => {
    stubServer();
    cacheStatus(2);
    store.ask(C2, "Earlier question");
    store.ask(C3, "Another question");
    const result = await start({ question: "What changed?" });
    expect(result).toEqual({
      ok: false,
      code: "chat_answering_limit",
      message: "\u2039\u2068Earlier question\u2069\u203A and \u2039\u2068Another question\u2069\u203A are still being answered. Wait for one to finish, or stop one there.",
    });
    expect(calls).toHaveLength(0);
    expect(store.getSnapshot().drafts).toEqual({});
    expect(navigate).not.toHaveBeenCalled();
  });

  it("the refusal at the limit names the running conversations as a conversation's input does (#738)", async () => {
    stubServer();
    cacheStatus(2);
    queryClient.setQueryData(chatKeys.conversation("alice", C2), { id: C2, title: "Trip plan\nfor May" });
    store.ask(C2, "Earlier question");
    store.ask(C3, "Another question");
    expect(await start({ question: "Q" })).toMatchObject({
      message: "\u2039\u2068Trip plan for May\u2069\u203A and \u2039\u2068Another question\u2069\u203A are still being answered. Wait for one to finish, or stop one there.",
    });

    await i18n.changeLanguage("zh-TW");
    expect(await start({ question: "Q" })).toMatchObject({
      message: "\u3008\u2068Trip plan for May\u2069\u3009和\u3008\u2068Another question\u2069\u3009還在回答，請等其中一條結束或到那裡停止。",
    });
  });

  it("at limit 1 the refusal names the one running conversation with the sentence for one", async () => {
    stubServer();
    cacheStatus(1);
    queryClient.setQueryData(chatKeys.conversation("alice", C2), { id: C2, title: "Trip plan" });
    store.ask(C2, "Earlier question");
    expect(await start({ question: "Q" })).toMatchObject({
      code: "chat_answering_limit",
      message: "\u2039\u2068Trip plan\u2069\u203A is still being answered. Wait for it to finish, or stop it there.",
    });
  });

  it("at the limit with no name left for the running conversation the refusal says the limit is reached", async () => {
    stubServer();
    cacheStatus(1);
    queryClient.setQueryData(chatKeys.conversation("alice", C2), { id: C2, title: null });
    store.ask(C2, "\u202E\u202C");
    expect(await start({ question: "Q" })).toEqual({ ok: false, code: "chat_answering_limit", message: i18n.t("errors.chat_answering_limit") });
  });

  it("at the limit a start without a question still creates and opens", async () => {
    stubServer();
    cacheStatus(1);
    store.ask(C2, "Earlier question");
    expect(await start()).toEqual({ ok: true, id: C1, opened: true });
    expect(await start({ draft: "half a question" })).toEqual({ ok: true, id: C1, opened: true });
    expect(posts(LIST)).toHaveLength(2);
  });

  it("without a cached status a question goes ahead whatever is running: the server decides", async () => {
    stubServer();
    store.ask(C2, "Earlier question");
    store.ask(C3, "Another question");
    expect(await start({ question: "What changed?" })).toEqual({ ok: true, id: C1, opened: true });
    expect(store.getSnapshot().runningIds).toEqual([C2, C3, C1]);
  });

  it("the limit is read when the start is called: a question asked meanwhile elsewhere is left to the server, with the text as the draft", async () => {
    const created = deferred<void>();
    stubCreates({ id: C1, wait: created.promise });
    cacheStatus(1);
    const result = start({ question: "What changed?" });
    store.ask(C2, "Earlier question");
    created.resolve();
    expect(await result).toEqual({ ok: true, id: C1, opened: true });
    expect(store.getSnapshot().drafts[C1]).toBe("What changed?");
    expect(store.getSnapshot().runningIds).toEqual([C2, C1]);
  });

  it("an empty start while a question is being answered still opens a conversation", async () => {
    stubServer();
    store.ask(C2, "Earlier question");
    expect(await start()).toEqual({ ok: true, id: C1, opened: true });
  });

  it("a single note target is sent with the create, with no separate add", async () => {
    stubServer();
    await start({ targets: [{ kind: "note", noteId: N1 }], draft: "about this" });
    expect(posts(LIST).map((c) => c.body)).toEqual([{ note_id: N1 }]);
    expect(calls.filter((c) => c.url.endsWith("/references"))).toHaveLength(0);
    expect(store.getSnapshot().drafts[C1]).toBe("about this");
  });

  it("other targets are added after the create, the references cached, and the conversation opened with the panel", async () => {
    stubServer();
    logInvalidations();
    const targets = [
      { kind: "note" as const, noteId: N1 },
      { kind: "note" as const, noteId: N2 },
    ];
    expect(await start({ targets, openReferences: true })).toEqual({ ok: true, id: C1, opened: true });
    // Again after the add: which conversations a note is in changes with its references.
    expect(steps.slice(0, 4)).toEqual([`POST ${LIST}`, LISTS_INVALIDATED, `POST ${LIST}/${C1}/references`, LISTS_INVALIDATED]);
    expect(posts(LIST).map((c) => c.body)).toEqual([{}]);
    expect(posts(`${LIST}/${C1}/references`).map((c) => c.body)).toEqual([{ targets }]);
    expect(queryClient.getQueryData(chatKeys.references("alice", C1))).toEqual([reference("r1")]);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(`/chat/${C1}`, { state: { openReferences: true } });
  });

  it("a single library item is added after the create too", async () => {
    stubServer();
    await start({ targets: [{ kind: "item", itemId: ITEM }] });
    expect(posts(LIST).map((c) => c.body)).toEqual([{}]);
    expect(posts(`${LIST}/${C1}/references`)).toHaveLength(1);
  });

  it('a failed add with "open" toasts, keeps the conversation, sets the draft and opens it', async () => {
    stubServer({ add: () => fail(500, "internal") });
    const result = await start({ targets: [{ kind: "item", itemId: ITEM }], draft: "typed", openReferences: true, onAddFailed: "open" });
    expect(result).toEqual({ ok: true, id: C1, opened: true });
    expect(toast).toHaveBeenCalledExactlyOnceWith({ title: i18n.t("errors.chat_reference_not_added"), variant: "destructive" });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(store.getSnapshot().drafts[C1]).toBe("typed");
    expect(navigate).toHaveBeenCalledExactlyOnceWith(`/chat/${C1}`, { state: { openReferences: true } });
  });

  it('a failed add with "deleteAndFail" deletes the new conversation and returns the error, opening nothing', async () => {
    stubServer({ add: () => fail(403, "forbidden") });
    logInvalidations();
    const result = await start({ targets: [{ kind: "item", itemId: ITEM }], draft: "typed", onAddFailed: "deleteAndFail" });
    expect(result).toEqual({ ok: false, code: "forbidden", message: i18n.t("errors.forbidden") });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([`${LIST}/${C1}`]);
    // After the delete, so the list drops the conversation again.
    expect(steps.slice(-2)).toEqual([`DELETE ${LIST}/${C1}`, LISTS_INVALIDATED]);
    expect(store.getSnapshot().drafts[C1]).toBeUndefined();
    expect(navigate).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("the delete after a failed add is best effort: its own failure still returns the add's error", async () => {
    stubFetch(({ method, url }) => {
      if (method === "POST" && url === LIST) return json({ id: C1 }, 201);
      if (method === "DELETE") throw new TypeError("Failed to fetch");
      return fail(429, "too_many_requests");
    });
    const result = await start({ targets: [{ kind: "item", itemId: ITEM }] });
    expect(result).toEqual({ ok: false, code: "too_many_requests", message: i18n.t("errors.too_many_requests") });
  });

  it("a 404 on create reads the status again and returns the general message", async () => {
    stubServer({ create: () => fail(404, "not_found") });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const result = await start({ question: "What changed?" });
    expect(result).toEqual({ ok: false, code: "not_found", message: i18n.t("errors.fallback") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: chatKeys.status("alice") });
    expect(store.getSnapshot().drafts).toEqual({});
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a 404 on the add reads the status again but keeps the specific sentence: the item may be gone", async () => {
    stubServer({ add: () => fail(404, "not_found") });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const result = await start({ targets: [{ kind: "item", itemId: ITEM }] });
    expect(result).toEqual({ ok: false, code: "not_found", message: i18n.t("errors.not_found") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: chatKeys.status("alice") });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it("a 404 on a create with one note keeps the specific sentence too", async () => {
    stubServer({ create: () => fail(404, "not_found") });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const result = await start({ targets: [{ kind: "note", noteId: N1 }] });
    expect(result).toEqual({ ok: false, code: "not_found", message: i18n.t("errors.not_found") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: chatKeys.status("alice") });
  });

  it("other create failures return their translated sentence; a network error the general one", async () => {
    stubServer({ create: () => fail(409, "conversation_limit") });
    expect(await start()).toEqual({ ok: false, code: "conversation_limit", message: i18n.t("errors.conversation_limit") });
    stubServer({
      create: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(await start()).toEqual({ ok: false, code: "internal", message: i18n.t("errors.fallback") });
  });

  it("translates the message in the current language", async () => {
    await i18n.changeLanguage("zh-TW");
    stubServer({ create: () => fail(409, "conversation_limit") });
    const result = await start();
    expect(result.ok === false && result.message).toBe(i18n.t("errors.conversation_limit", { lng: "zh-TW" }));
    expect(result.ok === false && result.message).not.toBe(i18n.t("errors.conversation_limit", { lng: "en" }));
  });

  it("a second empty start while an empty one is pending shares its result, marked joined, and sends one create", async () => {
    const created = deferred<Response>();
    stubServer({ create: () => created.promise });
    const first = start();
    const second = start();
    created.resolve(json({ id: C1 }, 201));
    expect(await second).toEqual({ ok: true, id: C1, opened: true, joined: true });
    expect(await first).toEqual({ ok: true, id: C1, opened: true });
    expect(posts(LIST)).toHaveLength(1);
    expect(navigate).toHaveBeenCalledOnce();
  });

  it.each<[string, StartOptions]>([
    ["a question", { question: "What changed?" }],
    ["a draft", { draft: "typed" }],
    ["targets", { targets: [{ kind: "item", itemId: ITEM }] }],
  ])("a start with %s while an empty one is pending runs alongside it: two creates, neither joined", async (_label, options) => {
    const created = deferred<void>();
    stubCreates({ id: C1, wait: created.promise }, { id: C2 });
    const first = start();
    const second = start(options);
    await vi.waitFor(() => expect(posts(LIST)).toHaveLength(2));
    expect(await second).toEqual({ ok: true, id: C2, opened: true });
    created.resolve();
    expect(await first).toEqual({ ok: true, id: C1, opened: true });
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("an empty start while a start with a question is pending runs alongside it and doesn't share its result", async () => {
    const created = deferred<void>();
    stubCreates({ id: C1, wait: created.promise }, { id: C2 });
    const first = start({ question: "What changed?" });
    const second = start();
    expect(await second).toEqual({ ok: true, id: C2, opened: true });
    created.resolve();
    expect(await first).toEqual({ ok: true, id: C1, opened: true });
    expect(posts(LIST)).toHaveLength(2);
    expect(store.getSnapshot().runningIds).toEqual([C1]);
  });

  it("two starts with different questions run together, each in its own conversation", async () => {
    const created = deferred<void>();
    stubCreates({ id: C1, wait: created.promise }, { id: C2 });
    cacheStatus(3);
    const first = start({ question: "What changed?" });
    const second = start({ question: "Who decided?" });
    expect(await second).toEqual({ ok: true, id: C2, opened: true });
    created.resolve();
    expect(await first).toEqual({ ok: true, id: C1, opened: true });
    expect(store.getSnapshot().runningIds).toEqual([C2, C1]);
    expect(store.getSnapshot().runningById[C1]?.question).toBe("What changed?");
    expect(store.getSnapshot().runningById[C2]?.question).toBe("Who decided?");
  });

  it("once a start has finished, the next one creates again", async () => {
    stubServer();
    await start();
    await start();
    expect(posts(LIST)).toHaveLength(2);
  });

  it("after a start that threw, the next one starts again", async () => {
    stubServer();
    const thrown = await start({
      question: "What changed?",
      stillWanted: () => {
        throw new Error("boom");
      },
    });
    expect(thrown).toEqual({ ok: false, code: "internal", message: i18n.t("errors.fallback") });
    expect(await start()).toEqual({ ok: true, id: C1, opened: true });
    expect(posts(LIST)).toHaveLength(2);
  });

  it("starts for different holders don't wait for each other", async () => {
    const created = deferred<Response>();
    stubServer({ create: () => created.promise });
    const first = start();
    const other = createChatHolder("bob");
    const second = createAndOpenConversation({ holder: other, queryClient, navigate: navigate as never });
    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(posts(LIST)).toHaveLength(2));
    created.resolve(json({ id: C1 }, 201));
  });

  it("when the caller no longer wants it, only the draft is set: no question asked, nothing opened", async () => {
    let wanted = true;
    const created = deferred<Response>();
    stubServer({ create: () => created.promise });
    const result = start({ question: "What changed?", stillWanted: () => wanted });
    wanted = false;
    created.resolve(json({ id: C1 }, 201));
    expect(await result).toEqual({ ok: true, id: C1, opened: false });
    expect(store.getSnapshot().drafts[C1]).toBe("What changed?");
    expect(store.getSnapshot().runningIds).toEqual([]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("when the signed-in user changed meanwhile, only the draft is set: no question asked, nothing opened", async () => {
    const alice = { id: "alice" } as UserDto;
    queryClient.setQueryData(SESSION_QUERY_KEY, alice);
    const created = deferred<Response>();
    stubServer({ create: () => created.promise });
    const result = start({ question: "What changed?" });
    queryClient.setQueryData(SESSION_QUERY_KEY, { id: "bob" } as UserDto);
    created.resolve(json({ id: C1 }, 201));
    expect(await result).toEqual({ ok: true, id: C1, opened: false });
    expect(store.getSnapshot().drafts[C1]).toBe("What changed?");
    expect(store.getSnapshot().runningIds).toEqual([]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("after signing out meanwhile, nothing is asked or opened either", async () => {
    queryClient.setQueryData(SESSION_QUERY_KEY, { id: "alice" } as UserDto);
    const created = deferred<Response>();
    stubServer({ create: () => created.promise });
    const result = start({ question: "What changed?" });
    queryClient.setQueryData(SESSION_QUERY_KEY, null);
    created.resolve(json({ id: C1 }, 201));
    await result;
    expect(store.getSnapshot().runningIds).toEqual([]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("with the same user still signed in, asks and opens", async () => {
    queryClient.setQueryData(SESSION_QUERY_KEY, { id: "alice" } as UserDto);
    stubServer();
    await start({ question: "What changed?" });
    expect(store.getSnapshot().runningIds).toEqual([C1]);
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("never rejects: a holder without a signed-in user gets the general message", async () => {
    stubServer();
    const result = await createAndOpenConversation({ holder: createChatHolder(null), queryClient, navigate: navigate as never });
    expect(result).toEqual({ ok: false, code: "internal", message: i18n.t("errors.fallback") });
    expect(calls).toHaveLength(0);
  });
});

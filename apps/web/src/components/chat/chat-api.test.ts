import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatConversationDto, NoteReferenceDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import {
  addConversationReferences,
  ChatSendFail,
  createConversation,
  deleteConversation,
  deleteConversations,
  fetchConversation,
  fetchConversationReferences,
  fetchConversations,
  markConversationRead,
  removeConversationReference,
  streamChatCondense,
  streamChatQuestion,
  updateConversation,
  useAddConversationReferencesMutation,
  useConversationQuery,
  useConversationReferencesQuery,
  useConversationsQuery,
  useCreateNoteConversationMutation,
  useDeleteConversationMutation,
  useNoteConversationsQuery,
  useRemoveConversationReferenceMutation,
  useRenameConversationMutation,
  type ChatStreamEvent,
} from "./chat-api";

const CID = "11111111-1111-4111-8111-111111111111";
const NOTE = "22222222-2222-4222-8222-222222222222";
const OTHER_NOTE = "44444444-4444-4444-8444-444444444444";
const REF: NoteReferenceDto = { id: "33333333-3333-4333-8333-333333333333", kind: "note", accessible: true, noteId: NOTE, title: "Plan", path: `/notes/${NOTE}` };

type FetchMock = ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;

function jsonResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
    body: null,
  } as unknown as Response;
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return { ok: true, status: 200, json: () => Promise.reject(new Error("stream")), body } as unknown as Response;
}

function stubFetch(respond: (url: string, init: RequestInit | undefined) => Response): FetchMock {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(respond(String(input), init)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function call(fetchMock: FetchMock, i = 0) {
  const [input, init] = fetchMock.mock.calls[i]!;
  return {
    url: String(input),
    method: (init?.method ?? "GET").toUpperCase(),
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    headers: new Headers(init?.headers),
    init,
  };
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

async function streamAll(chunks: string[]) {
  const fetchMock = stubFetch(() => sseResponse(chunks));
  const events: ChatStreamEvent[] = [];
  const result = await streamChatQuestion({ conversationId: CID, question: "Q?", signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  return { events, result, fetchMock };
}

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

function wrapperFor(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chat REST functions", () => {
  it("fetchConversations: GET the list and return its items", async () => {
    const list = [{ id: CID, title: "Hi", updatedAt: "2026-01-01T00:00:00.000Z", unread: false }];
    const fetchMock = stubFetch(() => jsonResponse(200, { conversations: list }));
    await expect(fetchConversations()).resolves.toEqual(list);
    expect(call(fetchMock)).toMatchObject({ url: "/api/ai/chat/conversations", method: "GET", body: undefined });
  });

  it("createConversation: POST an empty JSON object", async () => {
    const fetchMock = stubFetch(() => jsonResponse(201, { id: CID }));
    await expect(createConversation()).resolves.toEqual({ id: CID });
    const c = call(fetchMock);
    expect(c).toMatchObject({ url: "/api/ai/chat/conversations", method: "POST", body: {} });
    expect(c.headers.get("Content-Type")).toBe("application/json");
  });

  it("fetchConversations with a note: GET the list filtered by the note query parameter", async () => {
    const fetchMock = stubFetch(() => jsonResponse(200, { conversations: [] }));
    await expect(fetchConversations(undefined, NOTE)).resolves.toEqual([]);
    expect(call(fetchMock)).toMatchObject({ url: `/api/ai/chat/conversations?note=${NOTE}`, method: "GET" });
    await fetchConversations(undefined, "a&b");
    expect(call(fetchMock, 1).url).toBe("/api/ai/chat/conversations?note=a%26b");
  });

  it("createConversation with a note: POST it as note_id", async () => {
    const fetchMock = stubFetch(() => jsonResponse(201, { id: CID }));
    await expect(createConversation({ noteId: NOTE })).resolves.toEqual({ id: CID });
    expect(call(fetchMock)).toMatchObject({ url: "/api/ai/chat/conversations", method: "POST" });
    expect(call(fetchMock).init?.body).toBe(JSON.stringify({ note_id: NOTE }));
  });

  it.each([true, false])("createConversation: references_only is sent as given (%s)", async (referencesOnly) => {
    const fetchMock = stubFetch(() => jsonResponse(201, { id: CID }));
    await createConversation({ referencesOnly });
    expect(call(fetchMock).body).toEqual({ references_only: referencesOnly });
  });

  it("fetchConversation: GET one conversation, id encoded", async () => {
    const dto: ChatConversationDto = { id: CID, title: null, referencesOnly: false, messages: [] };
    const fetchMock = stubFetch(() => jsonResponse(200, dto));
    await expect(fetchConversation(CID)).resolves.toEqual(dto);
    expect(call(fetchMock).url).toBe(`/api/ai/chat/conversations/${CID}`);
    await fetchConversation("a/b").catch(() => undefined);
    expect(call(fetchMock, 1).url).toBe("/api/ai/chat/conversations/a%2Fb");
  });

  it("deleteConversation: DELETE with no body", async () => {
    const fetchMock = stubFetch(() => jsonResponse(204));
    await expect(deleteConversation(CID)).resolves.toBeUndefined();
    expect(call(fetchMock)).toMatchObject({ url: `/api/ai/chat/conversations/${CID}`, method: "DELETE", body: undefined });
  });

  it("deleteConversations: POST the ids as JSON to the batch route and return what was deleted and skipped", async () => {
    const result = { deleted: [CID], skipped: [{ id: NOTE, reason: "chat_busy" }] };
    const fetchMock = stubFetch(() => jsonResponse(200, result));
    await expect(deleteConversations([CID, NOTE])).resolves.toEqual(result);
    const c = call(fetchMock);
    expect(c).toMatchObject({ url: "/api/ai/chat/conversations/delete", method: "POST", body: { ids: [CID, NOTE] } });
    expect(c.headers.get("Content-Type")).toBe("application/json");
  });

  it("deleteConversations: a refusal becomes ApiFail with its code", async () => {
    stubFetch(() => jsonResponse(429, { error: { code: "too_many_requests", message: "slow" } }));
    await expect(deleteConversations([CID])).rejects.toMatchObject({ status: 429, code: "too_many_requests" });
  });

  it("markConversationRead: POST message_id as JSON to the read route, id encoded; a 204 resolves with nothing, a 404 rejects", async () => {
    const fetchMock = stubFetch((url) => (url.includes("a%2Fb") ? jsonResponse(404, { error: { code: "not_found", message: "No conversation with that id." } }) : jsonResponse(204)));
    await expect(markConversationRead(CID, NOTE)).resolves.toBeUndefined();
    const c = call(fetchMock);
    expect(c).toMatchObject({ url: `/api/ai/chat/conversations/${CID}/read`, method: "POST", body: { message_id: NOTE } });
    expect(c.headers.get("Content-Type")).toBe("application/json");
    const gone = await markConversationRead("a/b", NOTE).catch((e: unknown) => e);
    expect(call(fetchMock, 1).url).toBe("/api/ai/chat/conversations/a%2Fb/read");
    expect(gone).toBeInstanceOf(ApiFail);
    expect(gone).toMatchObject({ status: 404, code: "not_found" });
  });

  it("updateConversation: PATCH only the fields given as JSON, id encoded, and return what is stored", async () => {
    const stored = { id: CID, title: "Plan", referencesOnly: true };
    const fetchMock = stubFetch(() => jsonResponse(200, stored));
    await expect(updateConversation(CID, { title: "Plan" })).resolves.toEqual(stored);
    const c = call(fetchMock);
    expect(c).toMatchObject({ url: `/api/ai/chat/conversations/${CID}`, method: "PATCH", body: { title: "Plan" } });
    expect(c.headers.get("Content-Type")).toBe("application/json");
    await updateConversation("a/b", { referencesOnly: false });
    expect(call(fetchMock, 1)).toMatchObject({ url: "/api/ai/chat/conversations/a%2Fb", method: "PATCH", body: { references_only: false } });
    expect(call(fetchMock, 1).body).not.toHaveProperty("title");
  });

  it("updateConversation: a refusal becomes ApiFail with its code", async () => {
    stubFetch(() => jsonResponse(400, { error: { code: "invalid_body", message: "bad" } }));
    await expect(updateConversation(CID, { title: "x" })).rejects.toMatchObject({ status: 400, code: "invalid_body" });
  });

  it("fetchConversationReferences: GET the conversation's references and return the list", async () => {
    const fetchMock = stubFetch(() => jsonResponse(200, { references: [REF] }));
    await expect(fetchConversationReferences(CID)).resolves.toEqual([REF]);
    expect(call(fetchMock)).toMatchObject({ url: `/api/ai/chat/conversations/${CID}/references`, method: "GET" });
  });

  it("addConversationReferences: POST the targets as given and return the new list", async () => {
    const fetchMock = stubFetch(() => jsonResponse(200, { references: [REF] }));
    await expect(addConversationReferences(CID, [{ kind: "note", noteId: NOTE }])).resolves.toEqual([REF]);
    expect(call(fetchMock)).toMatchObject({
      url: `/api/ai/chat/conversations/${CID}/references`,
      method: "POST",
      body: { targets: [{ kind: "note", noteId: NOTE }] },
    });
  });

  it("removeConversationReference: DELETE one reference", async () => {
    const fetchMock = stubFetch(() => jsonResponse(204));
    await removeConversationReference(CID, REF.id);
    expect(call(fetchMock)).toMatchObject({ url: `/api/ai/chat/conversations/${CID}/references/${REF.id}`, method: "DELETE" });
  });

  it("an error body becomes ApiFail with its code", async () => {
    stubFetch(() => jsonResponse(409, { error: { code: "conversation_limit", message: "full" } }));
    await expect(createConversation()).rejects.toMatchObject({ status: 409, code: "conversation_limit" });
  });
});

describe("chat query and mutation hooks", () => {
  it("queries are stored under keys that carry the user id", async () => {
    const dto: ChatConversationDto = { id: CID, title: null, referencesOnly: false, messages: [] };
    stubFetch((url) => (url.endsWith("/conversations") ? jsonResponse(200, { conversations: [] }) : jsonResponse(200, dto)));
    const queryClient = client();
    const list = renderHook(() => useConversationsQuery("u1"), { wrapper: wrapperFor(queryClient) });
    const one = renderHook(() => useConversationQuery("u1", CID), { wrapper: wrapperFor(queryClient) });
    await waitFor(() => expect(list.result.current.isSuccess && one.result.current.isSuccess).toBe(true));
    expect(queryClient.getQueryData(chatKeys.conversations("u1"))).toEqual([]);
    expect(queryClient.getQueryData(chatKeys.conversation("u1", CID))).toEqual(dto);
    expect(queryClient.getQueryData(chatKeys.conversations("u2"))).toBeUndefined();
  });

  it("a 404 is not retried even when the client retries", async () => {
    const fetchMock = stubFetch(() => jsonResponse(404, { error: { code: "not_found", message: "No conversation with that id." } }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } });
    const { result } = renderHook(() => useConversationQuery("u1", CID), { wrapper: wrapperFor(queryClient) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(ApiFail);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the references query is stored under the conversation's references key", async () => {
    stubFetch(() => jsonResponse(200, { references: [REF] }));
    const queryClient = client();
    const { result } = renderHook(() => useConversationReferencesQuery("u1", CID), { wrapper: wrapperFor(queryClient) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queryClient.getQueryData(chatKeys.references("u1", CID))).toEqual([REF]);
  });

  it("enabled: false sends nothing", async () => {
    const fetchMock = stubFetch(() => jsonResponse(200, { conversations: [] }));
    renderHook(() => useConversationsQuery("u1", { enabled: false }), { wrapper: wrapperFor(client()) });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("deleting a conversation drops its content and references from the cache and refetches the list", async () => {
    stubFetch(() => jsonResponse(204));
    const queryClient = client();
    queryClient.setQueryData(chatKeys.conversations("u1"), []);
    queryClient.setQueryData(chatKeys.conversation("u1", CID), { id: CID, title: null, referencesOnly: false, messages: [] });
    queryClient.setQueryData(chatKeys.references("u1", CID), [REF]);
    queryClient.setQueryData(chatKeys.noteSearch("u1", CID, "p"), []);
    const { result } = renderHook(() => useDeleteConversationMutation("u1"), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync(CID));
    expect(queryClient.getQueryData(chatKeys.conversation("u1", CID))).toBeUndefined();
    expect(queryClient.getQueryData(chatKeys.references("u1", CID))).toBeUndefined();
    expect(queryClient.getQueryData(chatKeys.noteSearch("u1", CID, "p"))).toBeUndefined();
    expect(queryClient.getQueryState(chatKeys.conversations("u1"))?.isInvalidated).toBe(true);
  });

  it("adding references stores the returned list and refetches the note search under it", async () => {
    stubFetch(() => jsonResponse(200, { references: [REF] }));
    const queryClient = client();
    queryClient.setQueryData(chatKeys.references("u1", CID), []);
    queryClient.setQueryData(chatKeys.noteSearch("u1", CID, "p"), []);
    const { result } = renderHook(() => useAddConversationReferencesMutation("u1", CID), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync([{ kind: "note", noteId: NOTE }]));
    expect(queryClient.getQueryData(chatKeys.references("u1", CID))).toEqual([REF]);
    expect(queryClient.getQueryState(chatKeys.noteSearch("u1", CID, "p"))?.isInvalidated).toBe(true);
  });

  it("renaming sets the title in the conversation's cache, refetches it and the lists, and cancels nothing", async () => {
    stubFetch(() => jsonResponse(200, { id: CID, title: "Plan" }));
    const queryClient = client();
    const messages = [{ id: "m1", role: "user", text: "Q?", status: "complete", createdAt: "2026-01-01T00:00:00.000Z", sources: [], unavailableSources: 0 }] as ChatConversationDto["messages"];
    queryClient.setQueryData(chatKeys.conversation("u1", CID), { id: CID, title: null, referencesOnly: false, messages });
    queryClient.setQueryData(chatKeys.conversations("u1"), []);
    queryClient.setQueryData(chatKeys.noteConversations("u1", NOTE), []);
    const cancel = vi.spyOn(queryClient, "cancelQueries");
    const { result } = renderHook(() => useRenameConversationMutation("u1", CID), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync("Plan"));
    expect(queryClient.getQueryData<ChatConversationDto>(chatKeys.conversation("u1", CID))).toEqual({ id: CID, title: "Plan", referencesOnly: false, messages });
    expect(queryClient.getQueryState(chatKeys.conversation("u1", CID))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(chatKeys.conversations("u1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(chatKeys.noteConversations("u1", NOTE))?.isInvalidated).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("renaming does not create a cache entry for a conversation that was never loaded", async () => {
    stubFetch(() => jsonResponse(200, { id: CID, title: "Plan" }));
    const queryClient = client();
    const { result } = renderHook(() => useRenameConversationMutation("u1", CID), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync("Plan"));
    expect(queryClient.getQueryData(chatKeys.conversation("u1", CID))).toBeUndefined();
  });

  it("a refused rename leaves the cache as it was", async () => {
    stubFetch(() => jsonResponse(400, { error: { code: "invalid_body", message: "bad" } }));
    const queryClient = client();
    queryClient.setQueryData(chatKeys.conversation("u1", CID), { id: CID, title: "Old", referencesOnly: false, messages: [] });
    queryClient.setQueryData(chatKeys.conversations("u1"), []);
    const { result } = renderHook(() => useRenameConversationMutation("u1", CID), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync("x").catch(() => undefined));
    expect(queryClient.getQueryData<ChatConversationDto>(chatKeys.conversation("u1", CID))?.title).toBe("Old");
    expect(queryClient.getQueryState(chatKeys.conversations("u1"))?.isInvalidated).toBe(false);
  });

  it("removing a reference refetches the references", async () => {
    stubFetch(() => jsonResponse(204));
    const queryClient = client();
    queryClient.setQueryData(chatKeys.references("u1", CID), [REF]);
    const { result } = renderHook(() => useRemoveConversationReferenceMutation("u1", CID), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync(REF.id));
    expect(queryClient.getQueryState(chatKeys.references("u1", CID))?.isInvalidated).toBe(true);
  });

  it("a note's list is stored under a key that carries the user id and the note id, and asks for that note", async () => {
    const list = [{ id: CID, title: "Hi", updatedAt: "2026-01-01T00:00:00.000Z", unread: false }];
    const fetchMock = stubFetch(() => jsonResponse(200, { conversations: list }));
    const queryClient = client();
    const { result } = renderHook(() => useNoteConversationsQuery("u1", NOTE), { wrapper: wrapperFor(queryClient) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(call(fetchMock).url).toBe(`/api/ai/chat/conversations?note=${NOTE}`);
    expect(chatKeys.noteConversations("u1", NOTE)).toEqual(expect.arrayContaining(["u1", { note: NOTE }]));
    expect(queryClient.getQueryData(chatKeys.noteConversations("u1", NOTE))).toEqual(list);
    expect(queryClient.getQueryData(chatKeys.noteConversations("u2", NOTE))).toBeUndefined();
    expect(queryClient.getQueryData(chatKeys.conversations("u1"))).toBeUndefined();
  });

  it("a note's list with enabled: false sends nothing", async () => {
    const fetchMock = stubFetch(() => jsonResponse(200, { conversations: [] }));
    renderHook(() => useNoteConversationsQuery("u1", NOTE, { enabled: false }), { wrapper: wrapperFor(client()) });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a note's list answered 404 is not retried even when the client retries", async () => {
    const fetchMock = stubFetch(() => jsonResponse(404, { error: { code: "not_found", message: "No note with that id." } }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } });
    const { result } = renderHook(() => useNoteConversationsQuery("u1", NOTE), { wrapper: wrapperFor(queryClient) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(ApiFail);
    expect(result.current.error).toMatchObject({ status: 404, code: "not_found" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("creating a conversation from a note sends the note and refetches the sidebar's list and the note lists", async () => {
    const fetchMock = stubFetch(() => jsonResponse(201, { id: CID }));
    const queryClient = client();
    queryClient.setQueryData(chatKeys.conversations("u1"), []);
    queryClient.setQueryData(chatKeys.noteConversations("u1", NOTE), []);
    queryClient.setQueryData(chatKeys.noteConversations("u1", OTHER_NOTE), []);
    const { result } = renderHook(() => useCreateNoteConversationMutation("u1", NOTE), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync());
    expect(call(fetchMock).init?.body).toBe(JSON.stringify({ note_id: NOTE }));
    expect(queryClient.getQueryState(chatKeys.conversations("u1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(chatKeys.noteConversations("u1", NOTE))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(chatKeys.noteConversations("u1", OTHER_NOTE))?.isInvalidated).toBe(true);
  });

  function seedLists(queryClient: QueryClient) {
    queryClient.setQueryData(chatKeys.conversations("u1"), []);
    queryClient.setQueryData(chatKeys.noteConversations("u1", NOTE), []);
    queryClient.setQueryData(chatKeys.noteConversations("u2", NOTE), []);
  }

  function expectOnlyNoteListsRefetched(queryClient: QueryClient) {
    expect(queryClient.getQueryState(chatKeys.noteConversations("u1", NOTE))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(chatKeys.conversations("u1"))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(chatKeys.noteConversations("u2", NOTE))?.isInvalidated).toBe(false);
  }

  it("adding references refetches the note lists but not the sidebar's list", async () => {
    stubFetch(() => jsonResponse(200, { references: [REF] }));
    const queryClient = client();
    seedLists(queryClient);
    const { result } = renderHook(() => useAddConversationReferencesMutation("u1", CID), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync([{ kind: "note", noteId: NOTE }]));
    expectOnlyNoteListsRefetched(queryClient);
  });

  it("removing a reference refetches the note lists but not the sidebar's list", async () => {
    stubFetch(() => jsonResponse(204));
    const queryClient = client();
    seedLists(queryClient);
    const { result } = renderHook(() => useRemoveConversationReferenceMutation("u1", CID), { wrapper: wrapperFor(queryClient) });
    await act(() => result.current.mutateAsync(REF.id));
    expectOnlyNoteListsRefetched(queryClient);
  });
});

describe("streamChatQuestion: before the stream", () => {
  it("sends the question as JSON with credentials, snake_case body and the given signal", async () => {
    const controller = new AbortController();
    const fetchMock = stubFetch(() => sseResponse([sse("end", { messageId: "m", status: "complete" })]));
    await streamChatQuestion({ conversationId: CID, question: "Q?", signal: controller.signal, onEvent: () => undefined });
    const c = call(fetchMock);
    expect(c).toMatchObject({ url: "/api/ai/chat/questions", method: "POST" });
    // Without a value the conversation's own counts, so the field is left out.
    expect(c.body).toEqual({ conversation_id: CID, question: "Q?" });
    expect(c.headers.get("Content-Type")).toBe("application/json");
    expect(c.init?.credentials).toBe("include");
    expect(c.init?.signal).toBe(controller.signal);
  });

  it("write_mode is sent as given when creating, changing and asking", async () => {
    const fetchMock = stubFetch(() => jsonResponse(200, { id: CID, title: null, referencesOnly: false, writeMode: "auto" }));
    await createConversation({ writeMode: "auto" });
    await updateConversation(CID, { writeMode: "custom" });
    expect([call(fetchMock).body, call(fetchMock, 1).body]).toEqual([{ write_mode: "auto" }, { write_mode: "custom" }]);
    const asked = stubFetch(() => sseResponse([sse("end", { messageId: "m", status: "complete" })]));
    await streamChatQuestion({ conversationId: CID, question: "Q?", writeMode: "ask", signal: new AbortController().signal, onEvent: () => undefined });
    expect(call(asked).body).toEqual({ conversation_id: CID, question: "Q?", write_mode: "ask" });
  });

  it.each([true, false])("sends references_only as given (%s)", async (referencesOnly) => {
    const fetchMock = stubFetch(() => sseResponse([sse("end", { messageId: "m", status: "complete" })]));
    await streamChatQuestion({ conversationId: CID, question: "Q?", referencesOnly, signal: new AbortController().signal, onEvent: () => undefined });
    expect(call(fetchMock).body).toEqual({ conversation_id: CID, question: "Q?", references_only: referencesOnly });
  });

  it("503 ai_chat_unavailable: the reason is read from inside the error object", async () => {
    stubFetch(() => jsonResponse(503, { error: { code: "ai_chat_unavailable", message: "x", reason: "not_checked" } }));
    const err = await streamChatQuestion({ conversationId: CID, question: "Q?", signal: new AbortController().signal, onEvent: () => undefined }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChatSendFail);
    expect(err).toBeInstanceOf(ApiFail);
    expect(err).toMatchObject({ status: 503, code: "ai_chat_unavailable", reason: "not_checked" });
  });

  it("a reason outside the error object, or an unknown one, is not taken", async () => {
    for (const body of [
      { error: { code: "ai_chat_unavailable", message: "x" }, reason: "no_model" },
      { error: { code: "ai_chat_unavailable", message: "x", reason: "something_else" } },
    ]) {
      stubFetch(() => jsonResponse(503, body));
      const err = await streamChatQuestion({ conversationId: CID, question: "Q?", signal: new AbortController().signal, onEvent: () => undefined }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "ai_chat_unavailable" });
      expect((err as ChatSendFail).reason).toBeUndefined();
    }
  });

  it("409 chat_answering_limit keeps the conversations being answered from inside the error object, and drops malformed ones (#738)", async () => {
    const OTHER = "33333333-3333-4333-8333-333333333333";
    stubFetch(() =>
      jsonResponse(409, {
        error: {
          code: "chat_answering_limit",
          message: "x",
          answering: [{ id: CID, title: "Trip plan" }, { id: OTHER, title: null }, { id: 7, title: "x" }, { id: NOTE, title: 3 }, "x", null],
        },
      }),
    );
    const err = await streamChatQuestion({ conversationId: NOTE, question: "Q?", signal: new AbortController().signal, onEvent: () => undefined }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChatSendFail);
    expect(err).toMatchObject({ status: 409, code: "chat_answering_limit" });
    expect((err as ChatSendFail).answering).toEqual([
      { id: CID, title: "Trip plan" },
      { id: OTHER, title: null },
    ]);
  });

  it("a list outside the error object, one that isn't a list, or one on another code is not taken", async () => {
    for (const [status, body] of [
      [409, { error: { code: "chat_answering_limit", message: "x" }, answering: [{ id: CID, title: "T" }] }],
      [409, { error: { code: "chat_answering_limit", message: "x", answering: { id: CID, title: "T" } } }],
      [409, { error: { code: "chat_busy", message: "x", answering: [{ id: CID, title: "T" }] } }],
    ] as const) {
      stubFetch(() => jsonResponse(status, body));
      const err = await streamChatQuestion({ conversationId: NOTE, question: "Q?", signal: new AbortController().signal, onEvent: () => undefined }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ChatSendFail);
      expect((err as ChatSendFail).answering).toBeUndefined();
    }
  });

  it("409 chat_busy keeps its code and status", async () => {
    stubFetch(() => jsonResponse(409, { error: { code: "chat_busy", message: "x" } }));
    await expect(
      streamChatQuestion({ conversationId: CID, question: "Q?", signal: new AbortController().signal, onEvent: () => undefined }),
    ).rejects.toMatchObject({ status: 409, code: "chat_busy" });
  });

  it("an error body that isn't JSON becomes internal", async () => {
    stubFetch(() => jsonResponse(502));
    await expect(
      streamChatQuestion({ conversationId: CID, question: "Q?", signal: new AbortController().signal, onEvent: () => undefined }),
    ).rejects.toMatchObject({ status: 502, code: "internal" });
  });

  it("an abort rejects with the abort error", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))),
    );
    const pending = streamChatQuestion({ conversationId: CID, question: "Q?", signal: controller.signal, onEvent: () => undefined });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("streamChatQuestion: the stream", () => {
  const conversation = { id: CID, title: "Q?", userMessageId: "u-msg" };
  const delta = { step: 1, text: "Hello" };
  const tool = { step: 1, display: { kind: "search", query: "plan", count: 2 } };
  const end = { messageId: "a-msg", status: "complete" };

  it("hands over the four events in order and resolves ended", async () => {
    const { events, result } = await streamAll([sse("conversation", conversation), sse("tool", tool), sse("delta", delta), sse("end", end)]);
    expect(events).toEqual([
      { type: "conversation", data: conversation },
      { type: "tool", data: tool },
      { type: "delta", data: delta },
      { type: "end", data: end },
    ]);
    expect(result).toBe("ended");
  });

  it("a keep-alive comment line produces no event", async () => {
    const { events } = await streamAll([sse("conversation", conversation), ": keep-alive\n\n", sse("delta", delta), ": keep-alive\n\n", sse("end", end)]);
    expect(events.map((e) => e.type)).toEqual(["conversation", "delta", "end"]);
  });

  it("closing without an end resolves closed", async () => {
    const { events, result } = await streamAll([sse("conversation", conversation), sse("delta", delta)]);
    expect(events.map((e) => e.type)).toEqual(["conversation", "delta"]);
    expect(result).toBe("closed");
  });

  it("nothing after end is handed over", async () => {
    const { events } = await streamAll([sse("end", end) + sse("delta", delta)]);
    expect(events.map((e) => e.type)).toEqual(["end"]);
  });

  it("activity carries only a known state; an unknown one is skipped", async () => {
    const { events } = await streamAll([sse("activity", { state: "thinking", note: "x" }), sse("activity", { state: "napping" }), sse("activity", {}), sse("end", end)]);
    expect(events.map((e) => [e.type, e.data])).toEqual([
      ["activity", { state: "thinking" }],
      ["end", end],
    ]);
  });

  it("an unknown event name is skipped", async () => {
    const { events } = await streamAll([sse("progress", { step: 1 }), sse("delta", delta), sse("end", end)]);
    expect(events.map((e) => e.type)).toEqual(["delta", "end"]);
  });

  it("an event whose data isn't the expected shape is skipped", async () => {
    const { events, result } = await streamAll([
      sse("conversation", { id: CID, title: 5, userMessageId: "u" }),
      sse("delta", { step: 1, text: 7 }),
      sse("delta", { step: -1, text: "x" }),
      sse("tool", { step: 1, display: { kind: "write_note" } }),
      sse("tool", { step: 1, display: { kind: "search", query: "q", count: "1" } }),
      sse("tool", { step: 1, display: { kind: "search", query: "q", count: 1, incomplete: "note" } }),
      sse("tool", { step: 1, display: { kind: "search_file", fileName: "a.pdf", query: "q", count: 1, noteId: null } }),
      sse("tool", { step: 1, display: { kind: "failed", reason: "boom" } }),
      sse("end", { messageId: "a", status: "done" }),
      sse("end", { messageId: "a", status: "stopped", code: null }),
      sse("end", { messageId: "a", status: "stopped", code: "weird" }),
      sse("delta", delta),
    ]);
    expect(events).toEqual([{ type: "delta", data: delta }]);
    expect(result).toBe("closed");
  });

  it("every display kind of a well-formed tool event is handed over", async () => {
    const displays = [
      { kind: "conversation_references", notes: 2, files: 0, links: 0, inaccessible: 1, more: false },
      { kind: "search", query: "q", count: 0 },
      { kind: "search", query: "q", count: 0, attachments: 1, library: 2, incomplete: ["note"] },
      { kind: "search", query: "q", library: 2 },
      { kind: "search_file", fileName: "a.pdf", query: "q", count: 3, noteId: null, source: "library" },
      { kind: "list", count: 5 },
      { kind: "outline", noteId: NOTE, title: "T" },
      { kind: "section", noteId: NOTE, title: "T" },
      { kind: "sections", noteId: NOTE, title: "T", count: 3 },
      { kind: "references", noteId: NOTE, title: "T", notes: 1, files: 1, links: 1, inaccessible: 0, more: true },
      { kind: "attachment", noteId: NOTE, title: "T", fileName: "a.pdf", readable: true },
      { kind: "attachment", noteId: NOTE, title: "T", fileName: "a.pdf", readable: false, reason: "pending" },
      { kind: "reference_file", noteId: NOTE, title: "T", fileName: "a.pdf", readable: true },
      { kind: "reference_file", noteId: null, title: null, fileName: "a.pdf", readable: true },
      { kind: "reference_file", noteId: NOTE, title: "", fileName: "a.pdf", readable: false, reason: "pending" },
      { kind: "reference_file", noteId: null, title: null, fileName: "a.pdf", readable: false, reason: "unsupported" },
      { kind: "reference_file", noteId: null, title: null, fileName: "a.pdf", readable: false, reason: "failed" },
      { kind: "failed", reason: "section_not_found" },
      { kind: "failed", reason: "out_of_scope" },
      { kind: "no_references" },
    ];
    const { events } = await streamAll(displays.map((display, i) => sse("tool", { step: i, display })));
    expect(events.map((e) => (e.type === "tool" ? e.data.display : null))).toEqual(displays);
  });

  it("a reference_file event with a mixed or malformed shape is dropped and the stream goes on", async () => {
    const good = { kind: "reference_file", noteId: null, title: null, fileName: "a.pdf", readable: true };
    const bad = [
      { ...good, noteId: null, title: "x" },
      { ...good, noteId: NOTE, title: null },
      { ...good, fileName: 5 },
      { ...good, readable: "yes" },
      { ...good, readable: false, reason: "other" },
    ];
    const { events } = await streamAll([...bad.map((display) => sse("tool", { step: 1, display })), sse("tool", { step: 2, display: good })]);
    expect(events).toEqual([{ type: "tool", data: { step: 2, display: good } }]);
  });

  it("the activities of writing a note are known, and a title comes along only when it is text", async () => {
    const { events } = await streamAll([
      sse("activity", { state: "drafting" }),
      sse("activity", { state: "preparing", title: "Plan" }),
      sse("activity", { state: "preparing", title: 5 }),
      sse("end", end),
    ]);
    expect(events.slice(0, 3).map((e) => e.data)).toEqual([{ state: "drafting" }, { state: "preparing", title: "Plan" }, { state: "preparing" }]);
  });

  describe("the end's note", () => {
    const note = {
      id: "d1",
      state: "created",
      title: "Plan",
      group: { id: "g1", name: "Team", members: 3 },
      leftOut: 1,
      sources: [{ noteId: NOTE, title: "T", groupId: null }],
      unavailableSources: 0,
      automatic: true,
      note: { id: NOTE, path: "/n/plan", trashed: false, canDelete: true },
    };
    const draft = { id: "d1", state: "draft", title: "Plan", markdown: "Text", group: null, leftOut: 0, sources: [], unavailableSources: 0 };
    const received = async (value: unknown) => {
      const { events } = await streamAll([sse("end", { ...end, note: value })]);
      expect(events).toHaveLength(1);
      return (events[0]!.data as { note?: unknown }).note;
    };

    it("is handed over whole", async () => {
      expect(await received(note)).toEqual(note);
      expect(await received({ ...draft, reason: "limit" })).toEqual({ ...draft, reason: "limit" });
    });

    it("a reason this page doesn't know is left out, the note stays", async () => {
      expect(await received({ ...draft, reason: "new_reason" })).toEqual(draft);
    });

    it("files this page can't show are left out, the note stays", async () => {
      const file = { fileName: "a.pdf", unit: "page", parts: 9, read: 1, partly: 1, noText: 2, cut: true };
      expect(await received({ ...draft, files: [file] })).toEqual({ ...draft, files: [file] });
      for (const files of [null, "a.pdf", [null], [{ ...file, unit: "chapter" }], [{ ...file, read: "1" }], [{ ...file, cut: 1 }]]) expect(await received({ ...draft, files })).toEqual(draft);
    });

    it.each([
      null,
      "note",
      { ...draft, state: "gone" },
      { ...draft, title: 1 },
      { ...draft, group: undefined },
      { ...draft, group: { id: "g1", name: "Team" } },
      { ...draft, sources: [{ noteId: NOTE }] },
      { ...draft, leftOut: -1 },
      { ...draft, markdown: 3 },
      { ...note, note: { id: NOTE } },
    ])("one the card can't draw is dropped and the end still counts: %j", async (value) => {
      expect(await received(value)).toBeUndefined();
    });
  });

  it("end: code is absent, not null, when the server leaves it out; kept when given; messageId may be null", async () => {
    const a = await streamAll([sse("end", { messageId: "a", status: "complete" })]);
    const ended = a.events[0]!;
    expect(ended.type === "end" && "code" in ended.data).toBe(false);
    const b = await streamAll([sse("end", { messageId: null, status: "error", code: "save_failed" })]);
    expect(b.events).toEqual([{ type: "end", data: { messageId: null, status: "error", code: "save_failed" } }]);
  });

  it("an abort while the stream is being read rejects with the abort error and hands over nothing more", async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        body = c;
        c.enqueue(encoder.encode(sse("conversation", conversation)));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        // What a browser does: aborting the request errors the body that is being read.
        init?.signal?.addEventListener("abort", () => body.error(init.signal!.reason));
        return Promise.resolve({ ok: true, status: 200, body: stream } as unknown as Response);
      }),
    );
    const events: ChatStreamEvent[] = [];
    const pending = streamChatQuestion({ conversationId: CID, question: "Q?", signal: controller.signal, onEvent: (e) => events.push(e) });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(() => body.enqueue(encoder.encode(sse("delta", delta)))).toThrow();
    expect(events.map((e) => e.type)).toEqual(["conversation"]);
  });

  it("an error thrown by onEvent cancels the response", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(sse("delta", delta)));
      },
      cancel() {
        cancelled = true;
      },
    });
    stubFetch(() => ({ ok: true, status: 200, body }) as unknown as Response);
    await expect(
      streamChatQuestion({
        conversationId: CID,
        question: "Q?",
        signal: new AbortController().signal,
        onEvent: () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(cancelled).toBe(true);
  });
});

const USAGE = { unit: "token", limit: 65_536, total: 18_000, parts: { fixed: 3_000, memory: 6_000, question: 100, read: 8_900 }, reported: true, condense: "ready" };
const SUMMARY = { throughMessageId: "a0", text: "- Alice announces it", skipped: 0, sources: [{ noteId: NOTE, title: "Plan" }], fileNames: ["plan.pdf"] };
const ANSWER = { id: "a0", role: "assistant", text: "Hi", status: "complete", createdAt: "2026-01-01T00:00:00.000Z", sources: [], unavailableSources: 0 };

async function fetched(extra: object, answer: object = {}) {
  stubFetch(() => jsonResponse(200, { id: CID, title: "Q", referencesOnly: false, messages: [{ ...ANSWER, ...answer }], ...extra }));
  return fetchConversation(CID);
}

describe("usage and summary in the chat API", () => {
  it.each(["room", "calls", "time"])("keeps usage, summary, omitted and readCut: %s", async (readCut) => {
    const usage = { ...USAGE, summary: true, estimatedAfterCondensing: true };
    const omitted = { throughMessageId: "a0", count: 6 };
    const conversation = await fetched({ usage, summary: SUMMARY, omitted }, { readCut });
    expect(conversation).toMatchObject({ usage, summary: SUMMARY, omitted });
    expect(conversation.messages[0]!.readCut).toBe(readCut);
  });

  it("keeps the kinds that weren't fully searched, of an answer and of the end; one it doesn't know is left out", async () => {
    expect((await fetched({}, { searchCut: ["library", "later", "note"] })).messages[0]!.searchCut).toEqual(["note", "library"]);
    for (const searchCut of ["note", ["later"], [], null]) expect((await fetched({}, { searchCut })).messages[0]).toEqual(ANSWER);
    const end = { messageId: "a0", status: "complete" };
    expect((await streamAll([sse("end", { ...end, searchCut: ["attachment"] })])).events).toEqual([{ type: "end", data: { ...end, searchCut: ["attachment"] } }]);
    expect((await streamAll([sse("end", { ...end, searchCut: ["later"] })])).events).toEqual([{ type: "end", data: end }]);
  });

  it("adds no field for a server that sends none", async () => {
    const conversation = await fetched({});
    expect(Object.keys(conversation).sort()).toEqual(["id", "messages", "referencesOnly", "title"]);
    expect(conversation.messages[0]).toEqual(ANSWER);
  });

  it.each([
    ["an unknown unit", { ...USAGE, unit: "word" }],
    ["a zero limit", { ...USAGE, limit: 0 }],
    ["a total that is text", { ...USAGE, total: "1" }],
    ["a missing part", { ...USAGE, parts: { fixed: 1, memory: 1, question: 1 } }],
    ["no reported flag", { ...USAGE, reported: undefined }],
    ["an unknown condense state", { ...USAGE, condense: "maybe" }],
    ["null", null],
  ])("leaves out usage with %s and keeps the rest", async (_name, usage) => {
    const conversation = await fetched({ usage, summary: SUMMARY });
    expect(conversation).not.toHaveProperty("usage");
    expect(conversation.summary).toEqual(SUMMARY);
    expect(conversation.messages).toHaveLength(1);
  });

  it("leaves out a malformed summary, omitted or readCut and keeps the rest", async () => {
    const conversation = await fetched({ usage: USAGE, summary: { ...SUMMARY, sources: [{ noteId: NOTE }] }, omitted: { count: 2 } }, { readCut: "later" });
    expect(conversation.usage).toEqual(USAGE);
    expect(conversation).not.toHaveProperty("summary");
    expect(conversation).not.toHaveProperty("omitted");
    expect(conversation.messages[0]).not.toHaveProperty("readCut");
  });

  it("passes the end's usage on, leaves out a malformed one, and knows the condensing activity", async () => {
    const end = { messageId: "a0", status: "complete" };
    const good = await streamAll([sse("activity", { state: "condensing" }), sse("end", { ...end, usage: USAGE })]);
    expect(good.events).toEqual([
      { type: "activity", data: { state: "condensing" } },
      { type: "end", data: { ...end, usage: USAGE } },
    ]);
    const bad = await streamAll([sse("end", { ...end, usage: { unit: "token" } })]);
    expect(bad.events).toEqual([{ type: "end", data: end }]);
  });
});

describe("streamChatCondense", () => {
  const condense = () => {
    const onActivity = vi.fn();
    return { onActivity, result: streamChatCondense({ conversationId: CID, signal: new AbortController().signal, onActivity }) };
  };

  it("posts with no body, reports each activity and resolves with the end", async () => {
    const fetchMock = stubFetch(() => sseResponse([sse("activity", { state: "condensing" }), ": keep\n\n", sse("activity", { state: "condensing" }), sse("end", { ok: true, usage: USAGE, summary: SUMMARY })]));
    const { onActivity, result } = condense();
    expect(await result).toEqual({ ok: true, usage: USAGE, summary: SUMMARY });
    expect(onActivity).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/api/ai/chat/conversations/${CID}/condense`);
    expect(init).toMatchObject({ method: "POST", credentials: "include" });
    expect(init).not.toHaveProperty("body");
    expect(init).not.toHaveProperty("headers");
  });

  it("resolves with a reported failure, and with closed when there is no end", async () => {
    stubFetch(() => sseResponse([sse("end", { ok: false })]));
    expect(await condense().result).toEqual({ ok: false });
    stubFetch(() => sseResponse([sse("activity", { state: "condensing" })]));
    expect(await condense().result).toBe("closed");
  });

  it("leaves out a malformed field of a successful end", async () => {
    stubFetch(() => sseResponse([sse("end", { ok: true, usage: USAGE, summary: { text: 1 } })]));
    expect(await condense().result).toEqual({ ok: true, usage: USAGE });
  });

  it("throws the refusal", async () => {
    stubFetch(() => jsonResponse(409, { error: { code: "nothing_to_condense", message: "x" } }));
    await expect(condense().result).rejects.toMatchObject({ status: 409, code: "nothing_to_condense" });
  });
});

describe("suggested changes to notes in the chat API", () => {
  const PLACE = { id: "s1", state: "applied", blockId: "b1", canRevert: true };
  const ENTRY = { note: { id: NOTE, title: "Plan", path: `/notes/${NOTE}`, groupName: null, own: true, canEdit: true }, automatic: true, leftOut: 0, places: [PLACE] };

  async function endWith(edits: unknown) {
    const { events } = await streamAll([`event: end\ndata: ${JSON.stringify({ messageId: "m1", status: "complete", edits })}\n\n`]);
    expect(events).toHaveLength(1);
    return events[0]!.type === "end" ? events[0]!.data : undefined;
  }

  it("the question carries edits and note_id only when they are given", async () => {
    const fetchMock = stubFetch(() => sseResponse([]));
    const ask = (extra: { edits?: true; noteId?: string }) =>
      streamChatQuestion({ conversationId: CID, question: "Q?", signal: new AbortController().signal, onEvent: () => {}, ...extra });
    await ask({});
    await ask({ edits: true, noteId: NOTE });
    expect(call(fetchMock).body).toEqual({ conversation_id: CID, question: "Q?" });
    expect(call(fetchMock, 1).body).toEqual({ conversation_id: CID, question: "Q?", edits: true, note_id: NOTE });
  });

  it("the end event carries the notes changed, a note the reader can't open without one", async () => {
    const closed = { automatic: false, reason: "not_named", leftOut: 2, places: [{ ...PLACE, state: "pending", blockId: null, canRevert: false }] };
    expect((await endWith([ENTRY, closed]))?.edits).toEqual([ENTRY, closed]);
  });

  it("leaves out a reason and a state it doesn't know, and keeps the rest", async () => {
    const data = await endWith([
      { ...ENTRY, reason: "new_reason", places: [PLACE, { ...PLACE, id: "s2", state: "queued" }] },
      { ...ENTRY, places: [{ ...PLACE, state: "queued" }] },
      { ...ENTRY, places: "none" },
      { ...ENTRY, note: { id: NOTE } },
    ]);
    expect(data?.edits).toEqual([ENTRY]);
  });

  it("a place can name its section, and one that names it wrongly is left out", async () => {
    const named = { ...PLACE, id: "s2", section: "" };
    expect((await endWith([{ ...ENTRY, places: [named, { ...PLACE, section: 3 }] }]))?.edits).toEqual([{ ...ENTRY, places: [named] }]);
  });

  it.each([[undefined], [null], ["x"], [[]]])("an end with edits %j has none", async (edits) => {
    expect(await endWith(edits)).not.toHaveProperty("edits");
  });

  it("a read conversation is checked the same way", async () => {
    const stored = { id: "m1", role: "assistant", text: "Done", status: "complete", createdAt: "2026-01-01T00:00:00.000Z", sources: [], unavailableSources: 0 };
    stubFetch(() =>
      jsonResponse(200, { id: CID, title: null, referencesOnly: false, messages: [{ ...stored, edits: [{ ...ENTRY, reason: "new_reason" }] }, { ...stored, id: "m2", edits: [{}] }] }),
    );
    const read = await fetchConversation(CID);
    expect(read.messages[0]!.edits).toEqual([ENTRY]);
    expect(read.messages[1]).toEqual({ ...stored, id: "m2" });
  });
});

import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatStatusDto } from "@knotebook/shared";
import { chatKeys, chatShown, useChatQueryRetry, useChatStatus } from "./ai-chat-status";
import { ApiFail } from "./client";

function fakeResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as unknown as Response;
}

function wrapperFor(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
}

const STATUS: ChatStatusDto = { enabled: true, available: false, reason: "not_checked", questionMaxChars: 4000, answeringMax: 3 };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chatKeys", () => {
  it("every key starts with the chat root and the user id", () => {
    const keys = [
      chatKeys.root("u1"),
      chatKeys.status("u1"),
      chatKeys.conversations("u1"),
      chatKeys.conversation("u1", "c1"),
      chatKeys.references("u1", "c1"),
      chatKeys.noteSearch("u1", "c1", "q"),
    ];
    for (const key of keys) expect(key.slice(0, 2)).toEqual(["ai-chat", "u1"]);
  });

  it("note search keys sit under the conversation's references key", () => {
    expect(chatKeys.noteSearch("u1", "c1", "q").slice(0, chatKeys.references("u1", "c1").length)).toEqual(chatKeys.references("u1", "c1"));
  });

  it("two users never share a key", () => {
    expect(chatKeys.conversations("u1")).not.toEqual(chatKeys.conversations("u2"));
    expect(chatKeys.conversation("u1", "c1")).not.toEqual(chatKeys.conversation("u2", "c1"));
  });
});

describe("chatShown", () => {
  it.each([
    ["off", { enabled: false, available: false }, false],
    ["on and answering", { enabled: true, available: true }, true],
    ["can't answer, no conversation", { enabled: true, available: false, hasConversations: false }, false],
    ["can't answer, with a conversation", { enabled: true, available: false, hasConversations: true }, true],
    ["can't answer, an older server that doesn't say", { enabled: true, available: false }, true],
  ])("%s", (_name, status, shown) => {
    expect(chatShown({ ...status, questionMaxChars: 4000, answeringMax: 3 })).toBe(shown);
  });
});

describe("useChatStatus", () => {
  it("sends no request without a user", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useChatStatus(null), { wrapper: wrapperFor(queryClient) });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe("idle");
  });

  it("reads the status route under the user's key and hands back the body as it is", async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(() => Promise.resolve(fakeResponse(200, STATUS)));
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useChatStatus("u1"), { wrapper: wrapperFor(queryClient) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(STATUS);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/ai/chat/status");
    expect(queryClient.getQueryData(chatKeys.status("u1"))).toEqual(STATUS);
  });

  it("a 4xx from the status route fails at once even when the client retries", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(fakeResponse(401, { error: { code: "unauthorized", message: "x" } })));
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } });
    const { result } = renderHook(() => useChatStatus("u1"), { wrapper: wrapperFor(queryClient) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("useChatQueryRetry", () => {
  function retryWith(retry: number | boolean | undefined) {
    const queryClient = new QueryClient({ defaultOptions: { queries: retry === undefined ? {} : { retry } } });
    return renderHook(() => useChatQueryRetry(), { wrapper: wrapperFor(queryClient) }).result.current;
  }

  it("never retries a 4xx", () => {
    const retry = retryWith(undefined);
    expect(retry(0, new ApiFail(404, "not_found", "x"))).toBe(false);
    expect(retry(0, new ApiFail(429, "too_many_requests", "x"))).toBe(false);
  });

  it("follows the client's default for anything else", () => {
    expect(retryWith(undefined)(2, new ApiFail(500, "internal", "x"))).toBe(true);
    expect(retryWith(undefined)(3, new ApiFail(500, "internal", "x"))).toBe(false);
    expect(retryWith(false)(0, new ApiFail(500, "internal", "x"))).toBe(false);
    expect(retryWith(1)(0, new ApiFail(503, "server_busy", "x"))).toBe(true);
  });
});

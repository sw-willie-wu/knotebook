import { createElement, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditSuggestionDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { NOTE_EDITS_QUERY_KEY } from "@/api/noteEdits";
import { ChatHolderContext, createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { editKeys, streamRegenerate, useEditAction, useEditSuggestions } from "./edits-api";

const NOTE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CID = "11111111-1111-4111-8111-111111111111";

const suggestion = (id: string, more: Partial<EditSuggestionDto> = {}): EditSuggestionDto => ({
  id, kind: "rewrite", baseIds: ["b1"], prevId: null, nextId: null, blocks: [], leftOut: 0, stale: false, ...more,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const sse = (...frames: [string, unknown][]) =>
  new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });

function stubFetch(respond: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => respond(String(input), init));
  vi.stubGlobal("fetch", mock);
  return mock;
}

function setup(userId: string | null = "alice") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  let holder: ChatHolder = createChatHolder(userId);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, createElement(ChatHolderContext.Provider, { value: holder }, children));
  return { queryClient, wrapper, signIn: (next: string | null) => (holder = createChatHolder(next)) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useEditSuggestions", () => {
  it("reads the note's suggestions, the note id encoded", async () => {
    const fetchMock = stubFetch(() => json({ suggestions: [suggestion("s1"), suggestion("s2", { stale: true })] }));
    const s = setup();
    const { result } = renderHook(() => useEditSuggestions("a/b", true), { wrapper: s.wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([suggestion("s1"), suggestion("s2", { stale: true })]);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/notes/a%2Fb/edit-suggestions");
  });

  it("leaves out what it can't draw", async () => {
    stubFetch(() => json({ suggestions: [suggestion("s1"), { ...suggestion("s2"), kind: "move" }, { ...suggestion("s3"), blocks: null }, null] }));
    const s = setup();
    const { result } = renderHook(() => useEditSuggestions(NOTE, true), { wrapper: s.wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([suggestion("s1")]);
  });

  it.each([
    ["not enabled", "alice", false],
    ["nobody is signed in", null, true],
  ] as const)("asks for nothing when %s", async (_name, userId, enabled) => {
    const fetchMock = stubFetch(() => json({ suggestions: [] }));
    const s = setup(userId);
    const { result } = renderHook(() => useEditSuggestions(NOTE, enabled), { wrapper: s.wrapper });
    expect(result.current.fetchStatus).toBe("idle");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never shows one account's suggestions to the next", async () => {
    let answer: () => Response | Promise<Response> = () => json({ suggestions: [suggestion("alices")] });
    stubFetch(() => answer());
    const s = setup("alice");
    const { result, rerender } = renderHook(() => useEditSuggestions(NOTE, true), { wrapper: s.wrapper });
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    answer = () => new Promise<Response>(() => {});
    s.signIn("bob");
    rerender();
    expect(result.current.data).toBeUndefined();
  });
});

describe("useEditAction", () => {
  it.each(["apply", "drop", "revert"] as const)("%s: posts the ids and returns each place's outcome", async (action) => {
    const results = [{ id: "s1", ok: true }, { id: "s2", ok: false, code: "changed" }];
    const fetchMock = stubFetch(() => json({ results }));
    const s = setup();
    const { result } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ action, ids: ["s1", "s2"] })).resolves.toEqual(results);
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/api/ai/edit-suggestions/${action}`);
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ ids: ["s1", "s2"] }));
  });

  it.each([
    ["success", () => json({ results: [] })],
    ["a refusal", () => json({ error: { code: "too_many_requests", message: "slow" } }, 429)],
  ])("after %s, rereads the suggestions, the conversations' content and the notes' edits", async (_name, respond) => {
    stubFetch(respond);
    const s = setup();
    const stale = [editKeys.list(NOTE, "alice"), chatKeys.conversation("alice", CID), NOTE_EDITS_QUERY_KEY(NOTE)];
    const kept = [chatKeys.conversations("alice"), chatKeys.conversation("bob", CID)];
    for (const key of [...stale, ...kept]) s.queryClient.setQueryData(key, []);
    const { result } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    await act(() => result.current.mutateAsync({ action: "apply", ids: ["s1"] }).catch(() => undefined));
    for (const key of stale) expect(s.queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    for (const key of kept) expect(s.queryClient.getQueryState(key)?.isInvalidated).toBe(false);
  });

  const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
  const sent = (init?: RequestInit) => (JSON.parse(init!.body as string) as { ids: string[] }).ids;
  const done = (some: string[]) => some.map((id) => ({ id, ok: true }));

  it("sends more than 40 ids in turn and joins the outcomes", async () => {
    const fetchMock = stubFetch((_url, init) => json({ results: done(sent(init)) }));
    const s = setup();
    const { result } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ action: "apply", ids: ids(41) })).resolves.toEqual(done(ids(41)));
    });
    expect(fetchMock.mock.calls.map(([, init]) => sent(init))).toEqual([ids(41).slice(0, 40), ["s40"]]);
  });

  it("keeps what went through when a later batch is refused, and sends nothing after it", async () => {
    let requests = 0;
    const fetchMock = stubFetch((_url, init) =>
      ++requests === 1 ? json({ results: done(sent(init)) }) : json({ error: { code: "too_many_requests", message: "slow" } }, 429),
    );
    const s = setup();
    s.queryClient.setQueryData(editKeys.list(NOTE, "alice"), []);
    const { result } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ action: "apply", ids: ids(81) })).resolves.toEqual([
        ...done(ids(40)),
        ...ids(81).slice(40).map((id) => ({ id, ok: false, code: "failed" })),
      ]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(s.queryClient.getQueryState(editKeys.list(NOTE, "alice"))?.isInvalidated).toBe(true);
  });

  /** Answers each request with the first `counts[i]` of its ids; past the end of `counts`, `otherwise` decides. */
  const inBatches = (counts: number[], otherwise: () => Response | Promise<Response> = () => json({ results: [] })) => {
    let requests = 0;
    return stubFetch((_url, init) => {
      const count = counts[requests++];
      return count === undefined ? otherwise() : json({ results: done(sent(init).slice(0, count)) });
    });
  };

  it.each(["apply", "revert"] as const)("%s: sends what an answer left out again, in the order given", async (action) => {
    const fetchMock = inBatches([2, 1, 2]);
    const s = setup();
    const { result } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    const given = ["s5", "s1", "s4", "s2", "s3"];
    await act(async () => {
      await expect(result.current.mutateAsync({ action, ids: given })).resolves.toEqual(done(given));
    });
    expect(fetchMock.mock.calls.map(([, init]) => sent(init))).toEqual([given, ["s4", "s2", "s3"], ["s2", "s3"]]);
  });

  it("what an answer left out of the first 40 goes before the ids not sent yet", async () => {
    const fetchMock = inBatches([39, 40]);
    const s = setup();
    const { result } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    await act(() => result.current.mutateAsync({ action: "apply", ids: ids(42) }));
    expect(fetchMock.mock.calls.map(([, init]) => sent(init))).toEqual([ids(42).slice(0, 40), ["s39", "s40", "s41"]]);
  });

  it("keeps the outcomes it has when the connection drops", async () => {
    const fetchMock = inBatches([2], () => Promise.reject(new TypeError("Failed to fetch")));
    const s = setup();
    const { result } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ action: "revert", ids: ids(4) })).resolves.toEqual([
        ...done(ids(2)),
        { id: "s2", ok: false, code: "failed" },
        { id: "s3", ok: false, code: "failed" },
      ]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([[[]], [[1]]])("stops at an answer without any outcome (answered before: %j)", async (counts) => {
    const fetchMock = inBatches(counts);
    const s = setup();
    const { result } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    const answered = counts.length;
    await act(async () => {
      await expect(result.current.mutateAsync({ action: "apply", ids: ids(3) })).resolves.toEqual([
        ...done(ids(answered)),
        ...ids(3).slice(answered).map((id) => ({ id, ok: false, code: "failed" })),
      ]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(counts.length + 1);
  });

  it.each([
    ["apply", 1],
    ["drop", 2],
  ] as const)("%s: once the control is gone, %i request(s) in all", async (action, requests) => {
    let release: (() => void) | undefined;
    const fetchMock = stubFetch((_url, init) => new Promise<Response>((resolve) => (release = () => resolve(json({ results: done(sent(init)) })))));
    const s = setup();
    const { result, unmount } = renderHook(() => useEditAction(), { wrapper: s.wrapper });
    const outcome = result.current.mutateAsync({ action, ids: ids(41) });
    await waitFor(() => expect(release).toBeDefined());
    unmount();
    for (let sentSoFar = 1; sentSoFar <= requests; sentSoFar++) {
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(sentSoFar));
      release!();
    }
    const results = await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(requests);
    expect(results.filter((r) => !r.ok).map((r) => r.id)).toEqual(requests === 1 ? ["s40"] : []);
  });

  it("stays pending until the list on screen has been read again", async () => {
    let release: (() => void) | undefined;
    let reads = 0;
    stubFetch((url) => {
      if (url.endsWith("/apply")) return json({ results: [{ id: "s1", ok: true }] });
      if (++reads === 1) return json({ suggestions: [suggestion("s1")] });
      return new Promise<Response>((resolve) => (release = () => resolve(json({ suggestions: [] }))));
    });
    const s = setup();
    const { result } = renderHook(() => ({ list: useEditSuggestions(NOTE, true), action: useEditAction() }), { wrapper: s.wrapper });
    await waitFor(() => expect(result.current.list.data).toHaveLength(1));
    act(() => result.current.action.mutate({ action: "apply", ids: ["s1"] }));
    await waitFor(() => expect(reads).toBe(2));
    expect(result.current.action.isPending).toBe(true);
    act(() => release!());
    await waitFor(() => expect(result.current.action.isPending).toBe(false));
    expect(result.current.list.data).toEqual([]);
  });
});

describe("streamRegenerate", () => {
  const signal = () => new AbortController().signal;

  it("posts with no body, hands on each piece and returns the suggestion as it is now", async () => {
    const fetchMock = stubFetch(() => sse(["delta", { text: "New " }], ["delta", { text: "text" }], ["done", { suggestion: suggestion("s1") }]));
    const pieces: string[] = [];
    await expect(streamRegenerate("a/b", { onDelta: (t) => pieces.push(t) }, signal())).resolves.toEqual(suggestion("s1"));
    expect(pieces).toEqual(["New ", "text"]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/ai/edit-suggestions/a%2Fb/regenerate");
    expect(init).toMatchObject({ method: "POST", credentials: "include" });
    expect(init?.body).toBeUndefined();
  });

  it.each([
    ["an error event", () => sse(["delta", { text: "x" }], ["error", { code: "changed", message: "m" }]), 200, "changed"],
    ["a refusal", () => json({ error: { code: "gone", message: "m" } }, 409), 409, "gone"],
    ["a stream that ends early", () => sse(["delta", { text: "x" }]), 200, "internal"],
    ["a suggestion it can't draw", () => sse(["done", { suggestion: { id: "s1" } }]), 200, "internal"],
  ])("rejects on %s", async (_name, respond, status, code) => {
    stubFetch(respond);
    const failed = await streamRegenerate("s1", { onDelta: () => {} }, signal()).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(ApiFail);
    expect(failed).toMatchObject({ status, code });
  });

  it("closes a stream that reports an error and stays open", async () => {
    const cancel = vi.fn();
    const frame = new TextEncoder().encode('event: error\ndata: {"code":"changed","message":"m"}\n\n');
    stubFetch(() => new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(frame), cancel })));
    await expect(streamRegenerate("s1", { onDelta: () => {} }, signal())).rejects.toMatchObject({ code: "changed" });
    expect(cancel).toHaveBeenCalled();
  });

  it("hands the signal to the request", async () => {
    const controller = new AbortController();
    const fetchMock = stubFetch(() => sse(["done", { suggestion: suggestion("s1") }]));
    await streamRegenerate("s1", { onDelta: () => {} }, controller.signal);
    expect(fetchMock.mock.calls[0]![1]?.signal).toBe(controller.signal);
  });
});

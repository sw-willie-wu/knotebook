import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { UserDto } from "@knotebook/shared";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { foundNote, group, groupsBody, jsonResponse, lineReply, place, searchNote } from "@/test/search-fixtures";
import { ApiFail } from "./client";
import { retryNoteSearch, searchNotes, searchProblem, useGroupedSearch, useMorePlaces, useMoreResults, type GroupedSearch } from "./search";

interface Call {
  url: URL;
  accept: string | null;
  signal: AbortSignal | null | undefined;
  resolve: (r: Response) => void;
  reject: (err: unknown) => void;
}
let calls: Call[] = [];
beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          calls.push({ url: new URL(String(input), "http://x"), accept: new Headers(init?.headers).get("Accept"), signal: init?.signal, resolve, reject });
        }),
    ),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
});

const nextCall = async (n: number) => {
  await waitFor(() => expect(calls.length).toBe(n));
  return calls[n - 1]!;
};
const reply = async (call: Call) => {
  const lines = lineReply(call.signal);
  await act(async () => call.resolve(lines.response));
  return lines;
};
const pause = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

function wrap(userId = "u1") {
  // Not `retry: false`: that the hooks turn retries off themselves is part of what is tested.
  const client = new QueryClient();
  client.setQueryData<UserDto | null>(SESSION_QUERY_KEY, { id: userId } as UserDto);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}
type Props = { text: string; tagIds?: string[]; enabled?: boolean };
function setup(initial: Props) {
  const { client, wrapper } = wrap();
  return { client, ...renderHook((p: Props) => useGroupedSearch(p), { initialProps: initial, wrapper }) };
}
const statesOf = (s: GroupedSearch) => Object.fromEntries(Object.entries(s.kinds).map(([k, v]) => [k, v.state]));

const NOTE_A = group("note", [foundNote(searchNote("a"), [place("x")])]);

describe("searchProblem", () => {
  it.each([
    ["ab", null],
    ["  ", "empty"],
    ["-ab", "only_excluded"],
    ["a b c d e f g h i", "too_many"],
    ["a".repeat(201), "too_long"],
    ["a".repeat(200), null],
  ] as const)("%j -> %s", (text, problem) => {
    expect(searchProblem(text)).toBe(problem);
  });
});

describe("useGroupedSearch", () => {
  it("a character cut in two by the network is put together again", async () => {
    const { result } = setup({ text: "ab" });
    const lines = await reply(await nextCall(1));
    const bytes = new TextEncoder().encode(`${JSON.stringify({ group: group("note", [foundNote(searchNote("a", "高"))]) })}\n`);
    const cut = bytes.findIndex((b) => b > 0x7f) + 1;
    await act(async () => lines.raw(bytes.slice(0, cut)));
    await act(async () => lines.raw(bytes.slice(cut)));
    await waitFor(() => expect(result.current.kinds.note).toMatchObject({ state: "found", group: { results: [{ note: { title: "高" } }] } }));
  });

  it("asks for the three kinds at once, as lines, with special characters encoded", async () => {
    setup({ text: "a&b#c%" });
    const call = await nextCall(1);
    expect(call.url.pathname).toBe("/api/search/groups");
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ q: "a&b#c%", kinds: "note,attachment,library", limit: "20" });
    expect(call.accept).toBe("application/x-ndjson");
  });

  it("sends nothing for text the server would refuse, or when not enabled", async () => {
    const { rerender, result } = setup({ text: "-ab" });
    rerender({ text: "ab", enabled: false });
    await pause(30);
    expect(calls).toEqual([]);
    expect(result.current.waiting).toBe(false);
  });

  it("each kind is there when its line arrives, whatever the order, even when a line comes in two pieces", async () => {
    const { result } = setup({ text: "ab" });
    const lines = await reply(await nextCall(1));
    expect(statesOf(result.current)).toEqual({ note: "searching", attachment: "searching", library: "searching" });
    await act(async () => lines.group(group("library")));
    await waitFor(() => expect(statesOf(result.current)).toEqual({ note: "searching", attachment: "searching", library: "found" }));
    const text = `${JSON.stringify({ group: NOTE_A })}\n`;
    await act(async () => lines.raw(text.slice(0, 20)));
    await act(async () => lines.raw(text.slice(20)));
    await waitFor(() => expect(statesOf(result.current)).toEqual({ note: "found", attachment: "searching", library: "found" }));
    expect(result.current.waiting).toBe(true);
    await act(async () => {
      lines.group(group("attachment"));
      lines.done(false);
    });
    await waitFor(() => expect(result.current.waiting).toBe(false));
    expect(result.current.fileText).toBe(false);
    expect(result.current.kinds.note).toEqual({ state: "found", group: NOTE_A });
  });

  it("a plain JSON reply works too", async () => {
    const { result } = setup({ text: "ab" });
    (await nextCall(1)).resolve(jsonResponse(groupsBody([NOTE_A])));
    await waitFor(() => expect(statesOf(result.current)).toEqual({ note: "found", attachment: "found", library: "found" }));
  });

  it("cut off before the end: what arrived stays, the rest has failed, and trying again asks only for the rest", async () => {
    const { result } = setup({ text: "ab" });
    const lines = await reply(await nextCall(1));
    await act(async () => lines.group(NOTE_A));
    await waitFor(() => expect(result.current.kinds.note.state).toBe("found"));
    await act(async () => lines.cut());
    await waitFor(() => expect(statesOf(result.current)).toEqual({ note: "found", attachment: "failed", library: "failed" }));
    act(() => result.current.retry());
    const again = await nextCall(2);
    expect(again.url.searchParams.get("kinds")).toBe("attachment,library");
    await waitFor(() => expect(statesOf(result.current)).toEqual({ note: "found", attachment: "searching", library: "searching" }));
    await act(async () => again.resolve(jsonResponse({ groups: [group("attachment"), group("library")], fileText: true })));
    await waitFor(() => expect(statesOf(result.current)).toEqual({ note: "found", attachment: "found", library: "found" }));
  });

  it("the end of the reply without a kind counts as failed for that kind, not as nothing found", async () => {
    const { result } = setup({ text: "ab" });
    const lines = await reply(await nextCall(1));
    await act(async () => {
      lines.group(NOTE_A);
      lines.done();
    });
    await waitFor(() => expect(statesOf(result.current)).toEqual({ note: "found", attachment: "failed", library: "failed" }));
  });

  it("a kind the server says failed has failed; it is asked for again on its own", async () => {
    const { result } = setup({ text: "ab" });
    (await nextCall(1)).resolve(jsonResponse(groupsBody([group("library", [], { failed: true })])));
    await waitFor(() => expect(statesOf(result.current)).toEqual({ note: "found", attachment: "found", library: "failed" }));
    act(() => result.current.retry());
    expect((await nextCall(2)).url.searchParams.get("kinds")).toBe("library");
  });

  it.each([
    [429, true],
    [500, false],
  ])("%i: every kind has failed, after one request; rate limited: %s", async (status, rateLimited) => {
    const { result } = setup({ text: "ab" });
    (await nextCall(1)).resolve(jsonResponse({ error: { code: "x", message: "y" } }, status));
    await waitFor(() => expect(result.current.kinds.note).toEqual({ state: "failed", rateLimited }));
    await pause(1200);
    expect(calls.length).toBe(1);
  });

  it("invalid tags are told apart", async () => {
    const { result } = setup({ text: "ab", tagIds: ["gone"] });
    (await nextCall(1)).resolve(jsonResponse({ error: { code: "invalid_tags", message: "y" } }, 400));
    await waitFor(() => expect(result.current.invalidTags).toBe(true));
  });

  it("a new search stops the one before it, and until a kind arrives gives what the last search found", async () => {
    const { result, rerender } = setup({ text: "ab" });
    (await nextCall(1)).resolve(jsonResponse(groupsBody([NOTE_A])));
    await waitFor(() => expect(result.current.kinds.note.state).toBe("found"));
    rerender({ text: "abc" });
    const second = await nextCall(2);
    expect(result.current.kinds.note).toEqual({ state: "searching", before: NOTE_A });
    rerender({ text: "abcd" });
    await nextCall(3);
    expect(second.signal?.aborted).toBe(true);
    expect(result.current.kinds.note).toEqual({ state: "searching", before: NOTE_A });
  });

  it("a complete search is reused, whatever the order of the tags; one with a failed kind is not", async () => {
    const { rerender } = setup({ text: "ab", tagIds: ["t1", "t2"] });
    const first = await nextCall(1);
    expect(first.url.searchParams.get("tags")).toBe("t1,t2");
    await act(async () => first.resolve(jsonResponse(groupsBody())));
    rerender({ text: "abc" });
    const second = await nextCall(2);
    await act(async () => second.resolve(jsonResponse(groupsBody([group("note", [], { failed: true })]))));
    rerender({ text: "ab", tagIds: ["t2", "t1"] });
    await pause(30);
    expect(calls.length).toBe(2);
    rerender({ text: "abc" });
    expect((await nextCall(3)).url.searchParams.get("kinds")).toBe("note");
  });

  it("isn't sent again when the window gets focus or the network comes back, and is sent while offline", async () => {
    onlineManager.setOnline(false);
    setup({ text: "ab" });
    const call = await nextCall(1);
    await act(async () => call.resolve(jsonResponse(groupsBody([group("note", [], { failed: true })]))));
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      onlineManager.setOnline(true);
    });
    await pause(30);
    expect(calls.length).toBe(1);
  });
});

describe("useMoreResults and useMorePlaces", () => {
  it.each([400, 404])("a %i can't be put right by asking again: it says so, and the same search is sent anew", async (status) => {
    const { client, wrapper } = wrap();
    const { result, rerender } = renderHook(({ text }) => ({ search: useGroupedSearch({ text }), more: useMorePlaces({ kind: "note", id: "a", text: "ab", cursor: "p1" }) }), { initialProps: { text: "ab" }, wrapper });
    await act(async () => calls[0]!.resolve(jsonResponse(groupsBody([NOTE_A]))));
    await waitFor(() => expect(result.current.search.waiting).toBe(false));
    act(() => result.current.more.fetchMore());
    await act(async () => calls[1]!.resolve(jsonResponse({ error: { code: "invalid_body", message: "y" } }, status)));
    await waitFor(() => expect(result.current.more.trouble).toBe("outdated"));
    expect(calls.length).toBe(2);
    expect(client.isFetching()).toBe(0);
    rerender({ text: "" });
    rerender({ text: "ab" });
    expect((await nextCall(3)).url.pathname).toBe("/api/search/groups");
  });

  const results = () => renderHook(() => useMoreResults({ kind: "note", text: "ab", tagIds: ["t1"], cursor: "c1" }), { wrapper: wrap().wrapper });

  it("asks for nothing by itself, then for one page a time until there is no cursor", async () => {
    const { result } = results();
    await pause(30);
    expect(calls).toEqual([]);
    expect(result.current).toMatchObject({ items: [], hasMore: true, trouble: null });
    act(() => result.current.fetchMore());
    const first = await nextCall(1);
    expect(Object.fromEntries(first.url.searchParams)).toEqual({ q: "ab", kinds: "note", limit: "20", tags: "t1", cursor: "c1" });
    await act(async () => first.resolve(jsonResponse({ groups: [{ ...NOTE_A, nextCursor: "c2" }], fileText: true })));
    await waitFor(() => expect(result.current.items.map((r) => r.id)).toEqual(["a"]));
    act(() => result.current.fetchMore());
    const second = await nextCall(2);
    expect(second.url.searchParams.get("cursor")).toBe("c2");
    await act(async () => second.resolve(jsonResponse({ groups: [group("note", [foundNote(searchNote("b"))])], fileText: true })));
    await waitFor(() => expect(result.current).toMatchObject({ hasMore: false, trouble: null }));
    expect(result.current.items.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it.each([
    ["timedOut", { timedOut: true as const }],
    ["failed", { failed: true as const }],
  ])("a page that brought nothing (%s) can be asked for again with the same cursor", async (trouble, over) => {
    const { result } = results();
    act(() => result.current.fetchMore());
    await act(async () => calls[0]!.resolve(jsonResponse({ groups: [group("note", [], { ...over, nextCursor: "c1" })], fileText: true })));
    await waitFor(() => expect(result.current).toMatchObject({ trouble, hasMore: true }));
    act(() => result.current.fetchMore());
    expect((await nextCall(2)).url.searchParams.get("cursor")).toBe("c1");
  });

  it("a page of name matches with timedOut is no trouble", async () => {
    const { result } = results();
    act(() => result.current.fetchMore());
    await act(async () => calls[0]!.resolve(jsonResponse({ groups: [{ ...NOTE_A, timedOut: true }], fileText: true })));
    await waitFor(() => expect(result.current).toMatchObject({ trouble: null, hasMore: false }));
  });

  it("the places of one result", async () => {
    const { result } = renderHook(() => useMorePlaces({ kind: "attachment", id: "f1", text: "ab", cursor: "p1" }), { wrapper: wrap().wrapper });
    act(() => result.current.fetchMore());
    const call = await nextCall(1);
    expect(call.url.pathname).toBe("/api/search/places");
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ q: "ab", kind: "attachment", id: "f1", limit: "20", cursor: "p1" });
    await act(async () => call.resolve(jsonResponse({ error: { code: "x", message: "y" } }, 429)));
    await waitFor(() => expect(result.current.trouble).toBe("rateLimited"));
  });
});

describe("retryNoteSearch", () => {
  it("not after a 429 or a 503; otherwise three times", () => {
    const fail = (status: number) => new ApiFail(status, "internal", "x");
    expect([fail(429), fail(503)].map((err) => retryNoteSearch(0, err))).toEqual([false, false]);
    expect([0, 2, 3].map((n) => retryNoteSearch(n, fail(500)))).toEqual([true, true, false]);
    expect(retryNoteSearch(0, new TypeError("network"))).toBe(true);
  });
});

describe("searchNotes", () => {
  it("gives the notes found, asking for that kind only", async () => {
    const found = searchNotes("ab");
    const call = await nextCall(1);
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ q: "ab", kinds: "note", limit: "50" });
    call.resolve(jsonResponse({ groups: [NOTE_A], fileText: true }));
    expect((await found).map((n) => n.id)).toEqual(["a"]);
  });

  it("finds nothing, without asking, for text the server would refuse", async () => {
    expect(await searchNotes("-ab")).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("is sent once more after a 429, and only once", async () => {
    const found = searchNotes("ab").catch((err: unknown) => err);
    (await nextCall(1)).resolve(jsonResponse({ error: { code: "too_many_requests", message: "y" } }, 429));
    (await nextCall(2)).resolve(jsonResponse({ error: { code: "too_many_requests", message: "y" } }, 429));
    expect(await found).toMatchObject({ status: 429 });
    expect(calls.length).toBe(2);
  });

  it.each([{ timedOut: true as const }, { failed: true as const }])("%o is an error, not an empty list", async (over) => {
    const found = searchNotes("ab").catch((err: unknown) => err);
    (await nextCall(1)).resolve(jsonResponse({ groups: [group("note", [], over)], fileText: true }));
    expect(await found).toBeInstanceOf(ApiFail);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  spaceItemFileUrl,
  spaceRefOf,
  uploadLibraryFile,
  useAddLibraryLink,
  useDeleteSpaceItem,
  useItemReferrers,
  useRenameLink,
  useSpaceItems,
} from "./space-items";

function jsonResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

function stubFetch(status: number, body?: unknown) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        method: (init?.method ?? "GET").toUpperCase(),
        url: String(input),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return Promise.resolve(jsonResponse(status, body));
    }),
  );
  return calls;
}

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return { queryClient, wrapper };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("spaceRefOf", () => {
  it("maps a personal space to the owner's library", () => {
    expect(spaceRefOf({ kind: "user", id: "u1" })).toEqual({ kind: "user" });
  });
  it("maps a group space to that group", () => {
    expect(spaceRefOf({ kind: "group", id: "g1" })).toEqual({ kind: "group", groupId: "g1" });
  });
});

describe("spaceItemFileUrl", () => {
  it("has no query without a note", () => {
    expect(spaceItemFileUrl("i1", null)).toBe("/api/space-items/i1/file");
  });
  it("adds only ?note when given one", () => {
    expect(spaceItemFileUrl("i1", "n1")).toBe("/api/space-items/i1/file?note=n1");
  });
});

describe("space items api", () => {
  it("lists a personal library with its filters and pages by cursor", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(200, { items: [], nextCursor: "c1" });
    const { result } = renderHook(() => useSpaceItems({ kind: "user" }, { kind: "file", q: "x", type: "image", sort: "size" }, true), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await act(() => result.current.fetchNextPage());
    expect(calls[0]!.url).toBe("/api/spaces/me/items?kind=file&sort=size&q=x&type=image");
    expect(calls[1]!.url).toBe("/api/spaces/me/items?kind=file&sort=size&q=x&type=image&cursor=c1");
  });

  it("asks for the files whose text wasn't read in full, apart from the unfiltered list", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(200, { items: [], nextCursor: null });
    const { result, rerender } = renderHook(({ text }: { text?: "unread" }) => useSpaceItems({ kind: "user" }, { kind: "file", q: "x", text, sort: "created" }, true), {
      wrapper,
      initialProps: {},
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    rerender({ text: "unread" });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map((c) => c.url)).toEqual(["/api/spaces/me/items?kind=file&sort=created&q=x", "/api/spaces/me/items?kind=file&sort=created&q=x&text=unread"]);
  });

  it("lists a group library under the group path", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(200, { items: [], nextCursor: null });
    const { result } = renderHook(() => useSpaceItems({ kind: "group", groupId: "g1" }, { kind: "link", q: "", sort: "created" }, true), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(calls[0]!.url).toBe("/api/spaces/groups/g1/items?kind=link&sort=created");
  });

  it("adds a library link by POST and refreshes that library and the references", async () => {
    const { wrapper, queryClient } = setup();
    const calls = stubFetch(201, { item: {}, created: true });
    queryClient.setQueryData(["space-items", "group:g1", "link"], { stale: true });
    queryClient.setQueryData(["references", "n1"], { stale: true });
    const { result } = renderHook(() => useAddLibraryLink({ kind: "group", groupId: "g1" }), { wrapper });
    await act(() => result.current.mutateAsync({ url: "https://example.org/", title: "t" }));
    expect(calls[0]).toMatchObject({ method: "POST", url: "/api/spaces/groups/g1/items/links", body: { url: "https://example.org/", title: "t" } });
    expect(queryClient.getQueryState(["space-items", "group:g1", "link"])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["references", "n1"])?.isInvalidated).toBe(true);
  });

  it("renames a link by PATCH", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(200, { item: {} });
    const { result } = renderHook(() => useRenameLink(), { wrapper });
    await act(() => result.current.mutateAsync({ itemId: "i1", title: null }));
    expect(calls[0]).toMatchObject({ method: "PATCH", url: "/api/space-items/i1", body: { title: null } });
  });

  it("deletes an item by DELETE and refreshes every library", async () => {
    const { wrapper, queryClient } = setup();
    const calls = stubFetch(204);
    queryClient.setQueryData(["space-items", "me", "file"], { stale: true });
    const { result } = renderHook(() => useDeleteSpaceItem(), { wrapper });
    await act(() => result.current.mutateAsync("i1"));
    expect(calls[0]).toMatchObject({ method: "DELETE", url: "/api/space-items/i1" });
    expect(queryClient.getQueryState(["space-items", "me", "file"])?.isInvalidated).toBe(true);
  });

  it("reads an item's referrers, only when enabled", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(200, { notes: [], hiddenCount: 0, nextCursor: null });
    const { result, rerender } = renderHook(({ on }) => useItemReferrers("i1", on), { wrapper, initialProps: { on: false } });
    expect(calls).toHaveLength(0);
    rerender({ on: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(calls[0]).toMatchObject({ method: "GET", url: "/api/space-items/i1/referrers" });
  });

  it("follows the referrers' nextCursor page by page", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(200, { notes: [], hiddenCount: 1, nextCursor: "c/1" });
    const { result } = renderHook(() => useItemReferrers("i1", true), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.hasNextPage).toBe(true);
    await act(() => result.current.fetchNextPage());
    expect(calls.map((c) => c.url)).toEqual(["/api/space-items/i1/referrers", "/api/space-items/i1/referrers?cursor=c%2F1"]);
  });

  it("library writes refresh an item's open referrers list", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(200, { notes: [], hiddenCount: 0, nextCursor: null });
    const referrers = renderHook(() => useItemReferrers("i1", true), { wrapper });
    await waitFor(() => expect(referrers.result.current.isSuccess).toBe(true));
    const rename = renderHook(() => useRenameLink(), { wrapper });
    await act(() => rename.result.current.mutateAsync({ itemId: "i1", title: "t" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "GET" && c.url.endsWith("/referrers"))).toHaveLength(2));
  });

  it("uploads to the group's files path", async () => {
    const sent: Array<{ method: string; url: string }> = [];
    class FakeXhr {
      upload: Record<string, unknown> = {};
      status = 201;
      responseText = JSON.stringify({ item: { id: "i1" } });
      onload: (() => void) | null = null;
      m = "";
      u = "";
      open(method: string, url: string) {
        this.m = method;
        this.u = url;
      }
      send() {
        sent.push({ method: this.m, url: this.u });
        this.onload?.();
      }
      abort() {}
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const file = new File(["x"], "a.txt", { type: "text/plain" });
    await uploadLibraryFile({ kind: "group", groupId: "g1" }, file, () => {});
    await uploadLibraryFile({ kind: "user" }, file, () => {});
    expect(sent).toEqual([
      { method: "POST", url: "/api/spaces/groups/g1/items/files" },
      { method: "POST", url: "/api/spaces/me/items/files" },
    ]);
  });
});

describe("a refused library list", () => {
  it.each([
    [429, 1],
    [500, 4],
  ])("%i makes %i request(s)", async (status, requests) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    const calls = stubFetch(status, { error: { code: "x", message: "x" } });
    const { result } = renderHook(() => useSpaceItems({ kind: "user" }, { kind: "file", q: "", sort: "created" }, true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(calls).toHaveLength(requests);
  });
});

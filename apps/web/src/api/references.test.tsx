import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  referencesKey,
  uploadReferenceFile,
  useAddLinkReference,
  useAddReferences,
  useNoteReferences,
  fetchReferenceCandidates,
  useReferenceEvents,
  useRemoveReference,
} from "./references";

function jsonResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

function stubFetch(reply: (key: string) => Response) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = String(input);
      calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      return Promise.resolve(reply(`${method} ${url}`));
    }),
  );
  return calls;
}

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return { queryClient, wrapper };
}

describe("references api", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the list, only when enabled", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(() => jsonResponse(200, { references: [], canEdit: true, isLibraryMember: true, space: { kind: "user", id: "u1" } }));
    const { result, rerender } = renderHook(({ on }) => useNoteReferences("n1", on), { wrapper, initialProps: { on: false } });
    expect(calls).toHaveLength(0);
    rerender({ on: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /api/notes/n1/references"]);
  });

  it("adds references by POSTing targets and refreshes the list and the log", async () => {
    const { wrapper, queryClient } = setup();
    const calls = stubFetch(() => jsonResponse(201, { references: [] }));
    queryClient.setQueryData(referencesKey("n1"), { stale: true });
    queryClient.setQueryData([...referencesKey("n1"), "events"], { stale: true });
    const { result } = renderHook(() => useAddReferences("n1"), { wrapper });
    await act(() => result.current.mutateAsync([{ kind: "note", noteId: "n2" }]));
    expect(calls[0]).toMatchObject({ method: "POST", url: "/api/notes/n1/references", body: { targets: [{ kind: "note", noteId: "n2" }] } });
    expect(queryClient.getQueryState(referencesKey("n1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState([...referencesKey("n1"), "events"])?.isInvalidated).toBe(true);
  });

  it("removes a reference with DELETE on its id", async () => {
    const { wrapper } = setup();
    const calls = stubFetch(() => jsonResponse(204));
    const { result } = renderHook(() => useRemoveReference("n1"), { wrapper });
    await act(() => result.current.mutateAsync("r1"));
    expect(calls[0]).toMatchObject({ method: "DELETE", url: "/api/notes/n1/references/r1" });
  });

  it("adds a link reference through /links and refreshes the libraries", async () => {
    const { wrapper, queryClient } = setup();
    const calls = stubFetch(() => jsonResponse(201, { reference: {}, created: true, alreadyReferenced: false }));
    queryClient.setQueryData(["space-items", "me", "link"], { stale: true });
    const { result } = renderHook(() => useAddLinkReference("n1"), { wrapper });
    await act(() => result.current.mutateAsync({ url: "https://example.org/", title: null }));
    expect(calls[0]).toMatchObject({ method: "POST", url: "/api/notes/n1/references/links", body: { url: "https://example.org/", title: null } });
    expect(queryClient.getQueryState(["space-items", "me", "link"])?.isInvalidated).toBe(true);
  });

  it("asks for candidates with q", async () => {
    const calls = stubFetch(() => jsonResponse(200, { notes: [] }));
    await expect(fetchReferenceCandidates("n1", "a b", new AbortController().signal)).resolves.toEqual([]);
    expect(calls[0]).toMatchObject({ method: "GET", url: "/api/notes/n1/references/candidates?q=a+b&limit=50" });
  });

  it("pages the event log by cursor", async () => {
    const { wrapper } = setup();
    const calls = stubFetch((key) =>
      jsonResponse(200, { events: [], nextCursor: key.endsWith("/events") ? "c1" : null }),
    );
    const { result } = renderHook(() => useReferenceEvents("n1", true), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await act(() => result.current.fetchNextPage());
    expect(calls.map((c) => c.url)).toEqual(["/api/notes/n1/references/events", "/api/notes/n1/references/events?cursor=c1"]);
  });
});

describe("uploadReferenceFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs the file as multipart field `file` to /files", async () => {
    const sent: Array<{ method: string; url: string; form: FormData }> = [];
    class FakeXhr {
      upload: Record<string, unknown> = {};
      status = 201;
      responseText = JSON.stringify({ item: { id: "i1" }, reference: { id: "r1" } });
      onload: (() => void) | null = null;
      open(method: string, url: string) {
        this.m = method;
        this.u = url;
      }
      m = "";
      u = "";
      send(form: FormData) {
        sent.push({ method: this.m, url: this.u, form });
        this.onload?.();
      }
      abort() {}
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const file = new File(["x"], "a.txt", { type: "text/plain" });
    const result = await uploadReferenceFile("n1", file, () => {});
    expect(result.reference.id).toBe("r1");
    expect(sent[0]).toMatchObject({ method: "POST", url: "/api/notes/n1/references/files" });
    expect((sent[0]!.form.get("file") as File).name).toBe("a.txt");
  });
});

describe("a refused references list", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a 429 is one request, not one and three retries", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    const calls = stubFetch(() => jsonResponse(429, { error: { code: "too_many_requests", message: "x" } }));
    const { result } = renderHook(() => useNoteReferences("n1", true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(calls).toHaveLength(1);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AUTH_CONFIG_QUERY_KEY } from "./authConfig";
import { CONTENT_SETTINGS_QUERY_KEY, useContentSettings, useUpdateContentSettings } from "./contentSettings";

function fakeResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

function stubFetch(routes: Record<string, () => Response>) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const route = routes[`${method} ${url}`];
      if (!route) throw new Error(`unexpected fetch: ${method} ${url}`);
      return Promise.resolve(route());
    }),
  );
  return calls;
}

function wrapper(qc: QueryClient) {
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("content settings API hooks", () => {
  it("GET /api/admin/content-settings; a successful PATCH sends exactly { frameScripts }, caches the returned value and invalidates ['auth-config']", async () => {
    const calls = stubFetch({
      "GET /api/admin/content-settings": () => fakeResponse(200, { frameScripts: "members" }),
      "PATCH /api/admin/content-settings": () => fakeResponse(200, { frameScripts: "off" }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const read = renderHook(() => useContentSettings(), { wrapper: wrapper(qc) });
    await waitFor(() => expect(read.result.current.data).toEqual({ frameScripts: "members" }));
    const spy = vi.spyOn(qc, "invalidateQueries");
    const write = renderHook(() => useUpdateContentSettings(), { wrapper: wrapper(qc) });
    await write.result.current.mutateAsync("off");
    expect(calls.find((c) => c.method === "PATCH")).toEqual({ method: "PATCH", url: "/api/admin/content-settings", body: { frameScripts: "off" } });
    expect(qc.getQueryData(CONTENT_SETTINGS_QUERY_KEY)).toEqual({ frameScripts: "off" });
    expect(spy).toHaveBeenCalledWith({ queryKey: AUTH_CONFIG_QUERY_KEY });
  });

  it("a failed PATCH leaves the cache and ['auth-config'] alone", async () => {
    stubFetch({
      "GET /api/admin/content-settings": () => fakeResponse(200, { frameScripts: "members" }),
      "PATCH /api/admin/content-settings": () => fakeResponse(500, { error: { code: "internal", message: "x" } }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const read = renderHook(() => useContentSettings(), { wrapper: wrapper(qc) });
    await waitFor(() => expect(read.result.current.data).toEqual({ frameScripts: "members" }));
    const spy = vi.spyOn(qc, "invalidateQueries");
    const write = renderHook(() => useUpdateContentSettings(), { wrapper: wrapper(qc) });
    await expect(write.result.current.mutateAsync("everyone")).rejects.toThrow();
    expect(qc.getQueryData(CONTENT_SETTINGS_QUERY_KEY)).toEqual({ frameScripts: "members" });
    expect(spy).not.toHaveBeenCalled();
  });
});

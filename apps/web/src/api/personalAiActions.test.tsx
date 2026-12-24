import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { PersonalAiActionDto } from "@knotebook/shared";
import { ApiFail } from "./client";
import {
  personalAiActionsKey,
  fetchPersonalAiActions,
  useCreatePersonalAiAction,
  useDeletePersonalAiAction,
  usePatchPersonalAiAction,
  useReorderPersonalAiActions,
} from "./personalAiActions";

function fakeResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

type Handler = () => Response | Promise<Response>;

function stubFetch(routes: Record<string, Handler>) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const handler = routes[`${method} ${url}`];
      if (!handler) throw new Error(`unexpected fetch: ${method} ${url}`);
      return Promise.resolve(handler());
    }),
  );
  return calls;
}

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

function wrapper(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

const summarize: PersonalAiActionDto = { id: "a1", name: "Summarize", instruction: "Summarize in one line" };
const ID_A = "0b9f3c3e-1111-4222-8333-444455556666";
const ID_B = "1c0a4d4f-1111-4222-8333-444455556666";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("personal AI actions API", () => {
  it("fetch reads the actions array from GET /api/ai/personal-actions", async () => {
    const calls = stubFetch({ "GET /api/ai/personal-actions": () => fakeResponse(200, { actions: [summarize] }) });
    await expect(fetchPersonalAiActions()).resolves.toEqual([summarize]);
    expect(calls).toEqual([{ method: "GET", url: "/api/ai/personal-actions", body: undefined }]);
  });

  it("create, patch, delete and reorder send the documented method, URL and body", async () => {
    const calls = stubFetch({
      "POST /api/ai/personal-actions": () => fakeResponse(201, summarize),
      [`PATCH /api/ai/personal-actions/${ID_A}`]: () => fakeResponse(200, summarize),
      [`DELETE /api/ai/personal-actions/${ID_A}`]: () => fakeResponse(204),
      "PUT /api/ai/personal-actions/order": () => fakeResponse(200, { actions: [summarize] }),
    });
    const queryClient = client();
    const create = renderHook(() => useCreatePersonalAiAction(), { wrapper: wrapper(queryClient) });
    const patch = renderHook(() => usePatchPersonalAiAction(), { wrapper: wrapper(queryClient) });
    const del = renderHook(() => useDeletePersonalAiAction(), { wrapper: wrapper(queryClient) });
    const reorder = renderHook(() => useReorderPersonalAiActions(), { wrapper: wrapper(queryClient) });

    await act(async () => {
      await create.result.current.mutateAsync({ name: "Summarize", instruction: "Summarize in one line" });
      await patch.result.current.mutateAsync({ id: ID_A, patch: { name: "Short" } });
      await del.result.current.mutateAsync(ID_A);
      await reorder.result.current.mutateAsync([ID_B, ID_A]);
    });

    expect(calls).toEqual([
      { method: "POST", url: "/api/ai/personal-actions", body: { name: "Summarize", instruction: "Summarize in one line" } },
      { method: "PATCH", url: `/api/ai/personal-actions/${ID_A}`, body: { name: "Short" } },
      { method: "DELETE", url: `/api/ai/personal-actions/${ID_A}`, body: undefined },
      { method: "PUT", url: "/api/ai/personal-actions/order", body: { ids: [ID_B, ID_A] } },
    ]);
  });

  it("reorder returns the server's ordered list", async () => {
    stubFetch({ "PUT /api/ai/personal-actions/order": () => fakeResponse(200, { actions: [summarize] }) });
    const { result } = renderHook(() => useReorderPersonalAiActions(), { wrapper: wrapper(client()) });
    let returned: PersonalAiActionDto[] = [];
    await act(async () => {
      returned = await result.current.mutateAsync([summarize.id]);
    });
    expect(returned).toEqual([summarize]);
  });

  it.each([
    ["create", () => useCreatePersonalAiAction(), (r: { mutateAsync: (v: never) => Promise<unknown> }) => r.mutateAsync({ name: "x", instruction: "y" } as never), "POST /api/ai/personal-actions", 201, summarize],
    ["patch", () => usePatchPersonalAiAction(), (r: { mutateAsync: (v: never) => Promise<unknown> }) => r.mutateAsync({ id: ID_A, patch: { name: "x" } } as never), `PATCH /api/ai/personal-actions/${ID_A}`, 200, summarize],
    ["delete", () => useDeletePersonalAiAction(), (r: { mutateAsync: (v: never) => Promise<unknown> }) => r.mutateAsync(ID_A as never), `DELETE /api/ai/personal-actions/${ID_A}`, 204, undefined],
    ["reorder", () => useReorderPersonalAiActions(), (r: { mutateAsync: (v: never) => Promise<unknown> }) => r.mutateAsync([ID_A] as never), "PUT /api/ai/personal-actions/order", 200, { actions: [] }],
  ] as const)("every mutation invalidates personal-ai-actions and not ai-actions (%s)", async (_name, useHook, run, route, status, body) => {
    stubFetch({ [route]: () => fakeResponse(status, body) });
    const queryClient = client();
    queryClient.setQueryData(personalAiActionsKey("alice"), [summarize]);
    queryClient.setQueryData(["ai-actions"], [{ id: "x" }]);
    const { result } = renderHook(() => useHook() as { mutateAsync: (v: never) => Promise<unknown> }, { wrapper: wrapper(queryClient) });
    await act(async () => {
      await run(result.current);
    });
    expect(queryClient.getQueryState(personalAiActionsKey("alice"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["ai-actions"])?.isInvalidated).toBe(false);
  });

  it("a failed mutation also invalidates the list", async () => {
    stubFetch({ "POST /api/ai/personal-actions": () => fakeResponse(409, { error: { code: "ai_action_limit", message: "full" } }) });
    const queryClient = client();
    queryClient.setQueryData(personalAiActionsKey("alice"), [summarize]);
    const { result } = renderHook(() => useCreatePersonalAiAction(), { wrapper: wrapper(queryClient) });
    await act(async () => {
      await result.current.mutateAsync({ name: "x", instruction: "y" }).catch(() => undefined);
    });
    expect(queryClient.getQueryState(personalAiActionsKey("alice"))?.isInvalidated).toBe(true);
  });

  it.each(["ai_action_limit", "ai_action_name_taken", "server_busy", "too_many_requests"])(
    "a failed request rejects with ApiFail carrying status and code (%s)",
    async (code) => {
      const status = code === "too_many_requests" ? 429 : 409;
      stubFetch({ "POST /api/ai/personal-actions": () => fakeResponse(status, { error: { code, message: "no" } }) });
      const { result } = renderHook(() => useCreatePersonalAiAction(), { wrapper: wrapper(client()) });
      let error: unknown;
      await act(async () => {
        error = await result.current.mutateAsync({ name: "x", instruction: "y" }).catch((e: unknown) => e);
      });
      expect(error).toBeInstanceOf(ApiFail);
      expect(error).toMatchObject({ status, code });
    },
  );

  it.each([
    ["patch", () => usePatchPersonalAiAction(), (r: { mutateAsync: (v: never) => Promise<unknown> }) => r.mutateAsync({ id: ID_A, patch: { name: "x" } } as never), `PATCH /api/ai/personal-actions/${ID_A}`, 404, "not_found"],
    ["delete", () => useDeletePersonalAiAction(), (r: { mutateAsync: (v: never) => Promise<unknown> }) => r.mutateAsync(ID_A as never), `DELETE /api/ai/personal-actions/${ID_A}`, 404, "not_found"],
    ["reorder", () => useReorderPersonalAiActions(), (r: { mutateAsync: (v: never) => Promise<unknown> }) => r.mutateAsync([ID_A] as never), "PUT /api/ai/personal-actions/order", 409, "conflict"],
  ] as const)("a failed %s rejects with ApiFail carrying status and code", async (_name, useHook, run, route, status, code) => {
    stubFetch({ [route]: () => fakeResponse(status, { error: { code, message: "no" } }) });
    const { result } = renderHook(() => useHook() as { mutateAsync: (v: never) => Promise<unknown> }, { wrapper: wrapper(client()) });
    let error: unknown;
    await act(async () => {
      error = await run(result.current).catch((e: unknown) => e);
    });
    expect(error).toBeInstanceOf(ApiFail);
    expect(error).toMatchObject({ status, code });
  });

  it("the cached list is kept per account", () => {
    const queryClient = client();
    queryClient.setQueryData(personalAiActionsKey("alice"), [summarize]);
    expect(queryClient.getQueryData(personalAiActionsKey("bob"))).toBeUndefined();
  });

  it("fetch rejects with ApiFail on 401", async () => {
    stubFetch({ "GET /api/ai/personal-actions": () => fakeResponse(401, { error: { code: "unauthorized", message: "no" } }) });
    await expect(fetchPersonalAiActions()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });
});

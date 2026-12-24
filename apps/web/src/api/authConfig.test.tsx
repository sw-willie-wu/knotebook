import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { CancelledError, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { AuthConfigDto } from "@knotebook/shared";
import { AUTH_CONFIG_QUERY_KEY, fetchAuthConfig, useAuthConfig } from "./authConfig";

function config(frameScripts: AuthConfigDto["frameScripts"]): AuthConfigDto {
  return { providers: [], registration: { enabled: false, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true, frameScripts };
}

function stubConfigFetch(...answers: AuthConfigDto[]) {
  const fetchMock = vi.fn(() => {
    const body = answers.length > 1 ? answers.shift()! : answers[0]!;
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function wrapperFor(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

afterEach(() => vi.unstubAllGlobals());

describe("useAuthConfig", () => {
  it("fetches by default, as every existing caller expects", async () => {
    const fetchMock = stubConfigFetch(config("members"));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useAuthConfig(), { wrapper: wrapperFor(queryClient) });
    await waitFor(() => expect(result.current.data?.frameScripts).toBe("members"));
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/config", expect.anything());
  });

  it("enabled false sends no request", async () => {
    const fetchMock = stubConfigFetch(config("members"));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useAuthConfig({ enabled: false }), { wrapper: wrapperFor(queryClient) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });
});

describe("fetchAuthConfig", () => {
  it("asks the server even when the cache is fresh, and readers see the answer", async () => {
    const fetchMock = stubConfigFetch(config("off"));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(AUTH_CONFIG_QUERY_KEY, config("members"));
    const { result } = renderHook(() => useAuthConfig({ enabled: false }), { wrapper: wrapperFor(queryClient) });
    expect(result.current.data?.frameScripts).toBe("members");

    await expect(fetchAuthConfig(queryClient)).resolves.toMatchObject({ frameScripts: "off" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.data?.frameScripts).toBe("off"));
  });

  it("sends its own request instead of joining one that was sent earlier", async () => {
    let earlier!: (body: AuthConfigDto) => void;
    const earlierAnswer = new Promise<AuthConfigDto>((resolve) => (earlier = resolve));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const earlierFetch = queryClient.fetchQuery({ queryKey: AUTH_CONFIG_QUERY_KEY, queryFn: () => earlierAnswer }).catch((error: unknown) => error);
    const fetchMock = stubConfigFetch(config("off"));

    const fresh = fetchAuthConfig(queryClient);
    earlier(config("members"));
    await expect(fresh).resolves.toMatchObject({ frameScripts: "off" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData<AuthConfigDto>(AUTH_CONFIG_QUERY_KEY)?.frameScripts).toBe("off");
    expect(await earlierFetch).toBeInstanceOf(CancelledError);
  });

  it("a request cancelled by a later one rejects instead of returning the cache from before the call", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(AUTH_CONFIG_QUERY_KEY, config("everyone"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal("fetch", vi.fn(async () => {
      await gate;
      return new Response(JSON.stringify(config("members")), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const first = fetchAuthConfig(queryClient).then((v) => v.frameScripts, (e: unknown) => `rejected:${String(e)}`);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = fetchAuthConfig(queryClient).then((v) => v.frameScripts);
    release();
    expect(await first).toMatch(/^rejected:/);
    expect(await second).toBe("members");
  });
});

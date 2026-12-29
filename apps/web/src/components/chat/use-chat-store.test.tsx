import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatHolderContext, createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import type { ChatStore, ChatStoreSnapshot } from "./store";
import { useChatStore } from "./use-chat-store";

const CID = "11111111-1111-4111-8111-111111111111";

let signals: AbortSignal[];

beforeEach(() => {
  signals = [];
  // A question that never answers: the store stays running until something aborts it.
  vi.stubGlobal(
    "fetch",
    vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function Providers({ holder, queryClient, children }: { holder: ChatHolder; queryClient: QueryClient; children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>{children}</ChatHolderContext.Provider>
    </QueryClientProvider>
  );
}

describe("useChatStore", () => {
  it("two components under one holder get the same store", () => {
    const holder = createChatHolder("u1");
    const queryClient = new QueryClient();
    const seen: ChatStore[] = [];
    function Probe() {
      seen.push(useChatStore().store);
      return null;
    }
    render(
      <Providers holder={holder} queryClient={queryClient}>
        <Probe />
        <Probe />
      </Providers>,
    );
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(new Set(seen).size).toBe(1);
    expect(holder.store).toBe(seen[0]);
  });

  it("a component that unmounts and mounts again finds the question still running", async () => {
    const holder = createChatHolder("u1");
    const queryClient = new QueryClient();
    let latest: { store: ChatStore; snapshot: ChatStoreSnapshot } | null = null;
    function Probe() {
      latest = useChatStore();
      return null;
    }
    const first = render(
      <Providers holder={holder} queryClient={queryClient}>
        <Probe />
      </Providers>,
    );
    await act(async () => {
      latest!.store.setDraft(CID, "Next");
      latest!.store.ask(CID, "Q");
    });
    const running = latest!.snapshot.runningById[CID];
    expect(running?.question).toBe("Q");
    first.unmount();

    latest = null;
    render(
      <Providers holder={holder} queryClient={queryClient}>
        <Probe />
      </Providers>,
    );
    expect(latest!.snapshot.runningById[CID]).toBe(running);
    expect(latest!.snapshot.runningIds).toEqual([CID]);
    expect(latest!.snapshot.drafts[CID]).toBe("Next");
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
  });

  it("the snapshot it returns follows the store", async () => {
    const { result } = renderHook(() => useChatStore(), {
      wrapper: ({ children }) => (
        <Providers holder={createChatHolder("u1")} queryClient={new QueryClient()}>
          {children}
        </Providers>
      ),
    });
    act(() => result.current.store.setDraft(CID, "typed"));
    expect(result.current.snapshot.drafts[CID]).toBe("typed");
  });

  it("a new holder gives a new, empty store", async () => {
    const queryClient = new QueryClient();
    const holderA = createChatHolder("u1");
    let latest: { store: ChatStore; snapshot: ChatStoreSnapshot } | null = null;
    function Probe() {
      latest = useChatStore();
      return null;
    }
    const view = render(
      <Providers holder={holderA} queryClient={queryClient}>
        <Probe />
      </Providers>,
    );
    const storeA = latest!.store;
    await act(async () => {
      storeA.setDraft(CID, "A's draft");
      storeA.ask(CID, "A's question");
    });

    const holderB = createChatHolder("u2");
    view.rerender(
      <Providers holder={holderB} queryClient={queryClient}>
        <Probe />
      </Providers>,
    );
    expect(latest!.store).not.toBe(storeA);
    expect(holderB.store).toBe(latest!.store);
    expect(latest!.snapshot).toEqual({ runningById: {}, runningIds: [], runs: {}, drafts: {}, sendError: {}, onScreen: {}, markingRead: {}, referencesOnly: {}, writeMode: {}, condensing: {}, condensingHeard: {} });
  });

  it("without a provider there is no user, so no store is made", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() =>
      renderHook(() => useChatStore(), { wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider> }),
    ).toThrow(/signed-in user/);
    error.mockRestore();
  });
});
